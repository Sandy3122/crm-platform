// The work kind that writes a tenant export (M11-11; PADR-030, PADR-049 attributes, PADR-074 delivery fence).
//
// Bulk pool (d), priority 3. It runs while the tenant is suspended (an admin may still take the tenant's data out,
// PADR-031) and holds during maintenance. Each page of each entity type is read in its own short tenant transaction
// (keyset pages in key order, so the files are in stable UUID order) and streamed into the files helper, hashed as it
// goes. The result is handed over ONLY through `deliverIn`: the requester's Membership and every export permission
// (EXPORT_PERMISSIONS, tenant-wide) are re-checked there (PADR-074), and the export becomes `done` with its manifest in
// that same transaction. Whenever the item ends without a delivery (withheld, dead, dropped, expired) the export row ends
// `failed` and, in that same transaction, a `tenant.export_cleanup` item is queued that removes its files through the
// files helper (never an outside call inside the fence). Withheld by the fence: error_code `permission_revoked`.
//
// Logs nothing itself; codes only reach the work item (`last_error_code`) and the export row (`error_code`).
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Files } from '../files/index.ts';
import {
  type ClaimedItem,
  enqueue,
  FencedOut,
  type WorkContext,
  type WorkKind,
  type WorkRegistry,
} from '../work/index.ts';
import {
  checkSources,
  countWaiting,
  EXPORT_FORMAT,
  EXPORT_FORMAT_VERSION,
  EXPORT_PERMISSIONS,
  type ExportManifest,
  type ExportSource,
  exportPrefix,
  MANIFEST_NAME,
  type ManifestFile,
  TENANT_EXPORT_CLEANUP_KIND,
  TENANT_EXPORT_KIND,
} from './core.ts';

export const EXPORT_PAGE_SIZE = 500;

/**
 * Marks the export of this item failed, unless it already ended (a done export is never undone), and queues the removal
 * of its files in the same transaction. Database writes only: it runs inside the delivery fence and the recorder.
 */
async function failExport(
  tx: TenantTx,
  deps: { clock: Clock; registry: () => WorkRegistry },
  item: ClaimedItem,
  fallbackCode: string,
): Promise<void> {
  const ref = await tx.db
    .selectFrom('platform.work_item')
    .select(['ref_id', 'correlation_id'])
    .where('id', '=', item.id)
    .executeTakeFirst();
  if (!ref?.ref_id) return;
  const clock = deps.clock;
  const r = await tx.db
    .updateTable('platform.tenant_export')
    .set({
      state: 'failed',
      finished_at: clock.now(),
      manifest: null,
      error_code: sql<string>`coalesce(error_code, ${fallbackCode})`,
    })
    .where('id', '=', ref.ref_id)
    .where('state', 'in', ['queued', 'running'])
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) return;
  await enqueue(tx, deps.registry(), clock, {
    kind: TENANT_EXPORT_CLEANUP_KIND,
    correlationId: ref.correlation_id,
    refType: 'tenant_export',
    refId: ref.ref_id,
    dedupeKey: `cleanup:${ref.ref_id}`,
  });
}

/** Notes why the export will not finish; the row ends `failed` with it when the item ends (deleteWithheldResult). */
async function noteError(ctx: WorkContext, exportId: string, code: string): Promise<void> {
  await ctx.inTenant((tx) =>
    tx.db
      .updateTable('platform.tenant_export')
      .set({ error_code: code })
      .where('id', '=', exportId)
      .where('state', 'in', ['queued', 'running'])
      .execute(),
  );
}

/**
 * After each file: a run that was timed out or lost its claim may still be writing when its export has ended `failed` and
 * the cleanup has already been through the folder. It then removes the file it just wrote itself. When the export is not
 * failed yet, the cleanup comes later and finds the file. A file of an export that runs again or is done is never touched.
 */
async function removeIfEnded(ctx: WorkContext, files: Files, exportId: string, key: string): Promise<void> {
  const row = await ctx.inTenant((tx) =>
    tx.db.selectFrom('platform.tenant_export').select('state').where('id', '=', exportId).executeTakeFirst(),
  );
  if (row?.state !== 'failed') return;
  await files.delete(ctx.item.tenantId, key);
  throw new FencedOut(ctx.item.id, ctx.item.attempt);
}

/**
 * Removes every file of a failed export (idempotent: deleting a missing file is not an error, and a second item finds an
 * empty folder). Only an export whose row is `failed`: a done export's files are the tenant's result.
 */
export function tenantExportCleanupKind(opts: { files: Files | undefined }): WorkKind {
  return {
    name: TENANT_EXPORT_CLEANUP_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'the files of a failed export must go whenever the item can run; late is still right',
    },
    pause: { maintenance: 'hold', suspended: 'run', offboarding: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 300_000,
    timeoutMs: 240_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const exportId = (await ctx.details()).refId;
      if (exportId === null) return { status: 'dead', errorCode: 'export_no_ref' };
      const state = await ctx.inTenant(
        async (tx) =>
          (
            await tx.db
              .selectFrom('platform.tenant_export')
              .select(['state'])
              .where('id', '=', exportId)
              .executeTakeFirst()
          )?.state,
      );
      const files = opts.files;
      if (state === 'failed' && files) {
        const tenantId = ctx.item.tenantId;
        for (const key of await files.list(tenantId, exportPrefix(exportId)))
          await files.delete(tenantId, key);
      }
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    },
  };
}

export function tenantExportKind(opts: {
  clock: Clock;
  /** the registry the cleanup item is queued in (late-bound: the kind is registered into it) */
  registry: () => WorkRegistry;
  /** the one files helper; absent (production before the S3 adapter) = the item ends dead with files_unavailable */
  files: Files | undefined;
  sources: readonly ExportSource[];
  pageSize?: number;
}): WorkKind {
  const sources = checkSources(opts.sources);
  const pageSize = opts.pageSize ?? EXPORT_PAGE_SIZE;
  return {
    name: TENANT_EXPORT_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 24 * 3_600_000 },
    // an admin of a suspended tenant may still take its data out (PADR-031); maintenance holds every bulk job. M11-14:
    // the offboarding export (step 3) runs while the tenant is offboarding
    pause: { maintenance: 'hold', suspended: 'run', offboarding: 'run' },
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 1_800_000 },
    // long: a whole tenant, page by page; the lease is renewed after every page
    leaseMs: 1_800_000,
    timeoutMs: 1_500_000,
    // a file that cannot be written or a source that fails is a platform defect, not something the clinic can fix
    deadLetterOwner: 'platform_operations',
    deliverPermission: EXPORT_PERMISSIONS,
    // PADR-074: whenever the item ends without a delivery (withheld, dropped, expired, dead), the export row ends failed
    // and the removal of its files is queued in the same transaction (an outside call never runs inside the fence)
    deleteWithheldResult: (tx, item) => failExport(tx, opts, item, 'not_delivered'),
    handler: async (ctx) => {
      const details = await ctx.details();
      const exportId = details.refId;
      if (details.refType !== 'tenant_export' || exportId === null)
        return { status: 'dead', errorCode: 'export_no_ref' };
      const tenantId = ctx.item.tenantId;

      const start = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) throw new FencedOut(ctx.item.id, ctx.item.attempt);
        const row = await tx.db
          .selectFrom('platform.tenant_export')
          .select(['state'])
          .where('id', '=', exportId)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return 'missing' as const;
        if (row.state === 'done' || row.state === 'failed') return 'ended' as const;
        if (row.state === 'queued')
          await tx.db
            .updateTable('platform.tenant_export')
            .set({ state: 'running' })
            .where('id', '=', exportId)
            .execute();
        return 'run' as const;
      });
      if (start === 'missing') return { status: 'dead', errorCode: 'export_unknown' };
      if (start === 'ended') return { status: 'dropped', reason: 'export_already_ended' };
      const files = opts.files;
      if (!files) {
        await noteError(ctx, exportId, 'files_unavailable');
        return { status: 'dead', errorCode: 'files_unavailable' };
      }

      const prefix = exportPrefix(exportId);
      const written: ManifestFile[] = [];
      for (const source of sources) {
        const name = `${source.entity}.jsonl`;
        const hash = createHash('sha256');
        const stats = { rows: 0, bytes: 0 };
        // an error inside the stream reaches the files helper as a storage error: keep the real one
        let failure: unknown;
        async function* lines(): AsyncGenerator<Uint8Array> {
          try {
            let after: string | null = null;
            for (;;) {
              if (ctx.signal.aborted) throw new Error('export_timeout');
              const page = await ctx.inTenant((tx) => source.read(tx, { after, limit: pageSize }));
              if (page.length > 0) {
                const chunk = Buffer.from(page.map((r) => `${JSON.stringify(r.row)}\n`).join(''), 'utf8');
                hash.update(chunk);
                stats.rows += page.length;
                stats.bytes += chunk.length;
                yield chunk;
              }
              if (page.length < pageSize) return;
              after = (page[page.length - 1] as { cursor: string }).cursor;
              if (!(await ctx.heartbeat())) throw new FencedOut(ctx.item.id, ctx.item.attempt);
            }
          } catch (e) {
            failure = e;
            throw e;
          }
        }
        try {
          await files.put(tenantId, `${prefix}${name}`, lines());
        } catch (e) {
          throw failure ?? e;
        }
        await removeIfEnded(ctx, files, exportId, `${prefix}${name}`);
        written.push({
          name,
          entity: source.entity,
          rows: stats.rows,
          bytes: stats.bytes,
          sha256: hash.digest('hex'),
        });
      }

      const schemaVersion = await ctx.inTenant(
        async (tx) =>
          (await sql<{ v: number }>`select platform.schema_version() as v`.execute(tx.db)).rows[0]?.v ?? 0,
      );
      const waiting = await ctx.inTenant(countWaiting);
      const manifest: ExportManifest = {
        format: EXPORT_FORMAT,
        format_version: EXPORT_FORMAT_VERSION,
        schema_version: schemaVersion,
        export_id: exportId,
        generated_at: ctx.clock.now().toISOString(),
        files: written,
        waiting,
      };
      const manifestText = JSON.stringify(manifest);
      await files.put(tenantId, `${prefix}${MANIFEST_NAME}`, Buffer.from(manifestText, 'utf8'));
      await removeIfEnded(ctx, files, exportId, `${prefix}${MANIFEST_NAME}`);

      let delivered = false;
      await ctx.inTenant(async (tx) => {
        await ctx.deliverIn(tx, async () => {
          await tx.db
            .updateTable('platform.tenant_export')
            .set({ state: 'done', finished_at: ctx.clock.now(), manifest: manifestText, error_code: null })
            .where('id', '=', exportId)
            .where('state', '=', 'running')
            .execute();
          delivered = true;
        });
        // held back: the fence already ended the row failed (deleteWithheldResult); say why
        if (!delivered)
          await tx.db
            .updateTable('platform.tenant_export')
            .set({ error_code: 'permission_revoked' })
            .where('id', '=', exportId)
            .where('state', '=', 'failed')
            .execute();
      });
      // deliverIn recorded the outcome (done or withheld); the pool reads it from there
      return { status: 'done' };
    },
  };
}
