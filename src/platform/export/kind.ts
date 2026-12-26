// The work kind that writes a tenant export (M11-11; PADR-030, PADR-049 attributes, PADR-074 delivery fence).
//
// Bulk pool (d), priority 3. It runs while the tenant is suspended (an admin may still take the tenant's data out,
// PADR-031) and holds during maintenance, except the one export the operator asks for a move (M12-02d, PADR-100): that one is
// handed over only when the clinic did not change while it was written. No export runs beside a load into the same clinic. Each page of each entity type is read in its own short tenant transaction
// (keyset pages in key order, so the files are in stable UUID order) and streamed into the files helper, hashed as it
// goes. The result is handed over ONLY through `deliverIn`: the requester's Membership and every export permission
// (EXPORT_PERMISSIONS, tenant-wide) are re-checked there (PADR-074), and the export becomes `done` with its manifest in
// that same transaction. Whenever the item ends without a delivery (withheld, dead, dropped, expired) the export row ends
// `failed` and, in that same transaction, a `tenant.export_cleanup` item is queued that removes its files (M12-05: the
// files of all its runs, and those of the unfinished runs of an export that ends `done`) through the
// files helper (never an outside call inside the fence). Withheld by the fence: error_code `permission_revoked`.
//
// Logs nothing itself; codes only reach the work item (`last_error_code`) and the export row (`error_code`).
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Files } from '../files/index.ts';
import { uuidv7 } from '../ids.ts';
import { lifecycleLock, tryLoadLock } from '../tenancy/lifecycle-lock.ts';
import { loadBegunAfter, moveExportMark } from '../tenancy/move-export-mark.ts';
import { restoresBegun, restoreUnfinished } from '../tenancy/restore-marker.ts';
import {
  type ClaimedItem,
  enqueue,
  FencedOut,
  type FirstLook,
  firstLook,
  sameSince,
  type WorkContext,
  type WorkKind,
  type WorkRegistry,
} from '../work/index.ts';
import {
  checkSources,
  countWaiting,
  EXPORT_FILES_DAYS,
  EXPORT_FILES_EXPIRED,
  EXPORT_FORMAT,
  EXPORT_FORMAT_VERSION,
  EXPORT_PERMISSIONS,
  type ExportManifest,
  type ExportSource,
  exportFilesEndAt,
  exportFolder,
  exportPrefix,
  MANIFEST_NAME,
  type ManifestFile,
  TENANT_EXPORT_CLEANUP_KIND,
  TENANT_EXPORT_KIND,
  tenantOffboarding,
} from './core.ts';

export const EXPORT_PAGE_SIZE = 500;
const RUN_TIMEOUT_MS = 1_500_000;
/** an export that may not start yet asks again after this */
const WAIT_MS = 60_000;
/**
 * The cleanup looks once more this long after the export ended. By then no earlier run writes any more: a run stops at its
 * timeout, so a file it finished and could not remove itself (its worker died just then) is there to be found.
 */
export const EXPORT_LATE_FILES_MS = 2 * RUN_TIMEOUT_MS;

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
  await queueCleanup(tx, deps, ref.ref_id, ref.correlation_id);
}

async function queueCleanup(
  tx: TenantTx,
  deps: { clock: Clock; registry: () => WorkRegistry },
  exportId: string,
  correlationId: string,
  dedupeKey = `cleanup:${exportId}`,
): Promise<void> {
  await enqueue(tx, deps.registry(), deps.clock, {
    kind: TENANT_EXPORT_CLEANUP_KIND,
    correlationId,
    refType: 'tenant_export',
    refId: exportId,
    dedupeKey,
  });
}

/**
 * M12-05: ends an export of an offboarding that nothing stands on: a damaged one after another took its place, or a new one that could
 * not be recorded. It is `failed` with `code`, so nobody downloads it and its work item drops, and its files are removed. False when it
 * has already failed.
 */
export async function retireExport(
  tx: TenantTx,
  deps: { clock: Clock; registry: () => WorkRegistry },
  exportId: string,
  correlationId: string,
  code: 'export_damaged' | 'not_recorded',
): Promise<boolean> {
  const row = await tx.db
    .selectFrom('platform.tenant_export')
    .select('state')
    .where('id', '=', exportId)
    .where('state', '<>', 'failed')
    .forUpdate()
    .executeTakeFirst();
  if (!row) return false;
  await tx.db
    .updateTable('platform.tenant_export')
    .set({ state: 'failed', finished_at: deps.clock.now(), manifest: null, error_code: code })
    .where('id', '=', exportId)
    .execute();
  // one that no worker took yet has no files
  if (row.state !== 'queued')
    await queueCleanup(tx, deps, exportId, correlationId, `cleanup:${exportId}:${code}`);
  return true;
}

/** what an export compares the clinic with when it is done */
interface Began {
  begins: true;
  restores: number;
  /** the export of a move: the stay in maintenance, and the work that could still have written */
  move?: { modeChanges: number; work: FirstLook };
  /** M12-28: an export of a clinic that is being offboarded: the work that could still have written */
  closing?: FirstLook;
}
type Start = Began | { begins: false; wait: boolean; code: string };

const ofTheTenant = (tx: TenantTx) =>
  tx.db
    .selectFrom('platform.tenant')
    .select(['state', 'mode', 'mode_changes', 'moved_to'])
    .executeTakeFirstOrThrow();

/**
 * Under the load lock and the lifecycle lock, before the first page. No export starts while a load into the clinic is unfinished, or
 * when one began after the export was asked for. The export of a move (its item runs in maintenance) also waits until no worker
 * holds work of the clinic, and starts only in the stay it was asked for (PADR-100 points 6 and 8). While offboarding every export waits
 * for that work too (M12-28): it is all the clinic keeps, and a message a worker still sends would be in it as not sent.
 */
async function mayStart(
  tx: TenantTx,
  deps: { clock: Clock; registry: () => WorkRegistry },
  itemId: string,
  exportId: string,
): Promise<Start> {
  const wait = (code: string): Start => ({ begins: false, wait: true, code });
  const fail = (code: string): Start => ({ begins: false, wait: false, code });
  if (await restoreUnfinished(tx)) return wait('restore_unfinished');
  const restores = await restoresBegun(tx);
  const { runs_in_maintenance: forMove } = await tx.db
    .selectFrom('platform.work_item')
    .select('runs_in_maintenance')
    .where('id', '=', itemId)
    .executeTakeFirstOrThrow();
  const now = await ofTheTenant(tx);
  if (!forMove) {
    if (await loadBegunAfter(tx, exportId)) return fail('restored_meanwhile');
    if (now.state !== 'offboarding') return { begins: true, restores };
    const closing = await firstLook(tx, deps.registry(), deps.clock.now(), 'closing');
    return closing.held ? wait('work_in_flight') : { begins: true, restores, closing };
  }
  const asked = await moveExportMark(tx, exportId);
  if (!asked || now.mode !== 'maintenance' || now.moved_to || now.mode_changes !== asked.modeChanges)
    return fail('changed_meanwhile');
  if (restores !== asked.restores) return fail('restored_meanwhile');
  const work = await firstLook(tx, deps.registry(), deps.clock.now());
  if (work.held) return wait('work_in_flight');
  return { begins: true, restores, move: { modeChanges: now.mode_changes, work } };
}

/** Before the hand-over: what the clinic went through while the pages were read, or null. */
async function changedSince(
  tx: TenantTx,
  deps: { clock: Clock; registry: () => WorkRegistry },
  began: Began,
): Promise<string | null> {
  if ((await restoresBegun(tx)) !== began.restores) return 'restored_meanwhile';
  if (began.closing && !(await sameSince(tx, deps.registry(), began.closing, deps.clock.now(), 'closing')))
    return 'changed_meanwhile';
  if (!began.move) return null;
  const now = await ofTheTenant(tx);
  const same =
    now.mode === 'maintenance' &&
    !now.moved_to &&
    now.mode_changes === began.move.modeChanges &&
    (await sameSince(tx, deps.registry(), began.move.work, deps.clock.now()));
  return same ? null : 'changed_meanwhile';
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
 * After each file: a run that lost its claim (or whose export has ended) stops, and takes its own folder with it. Nobody else
 * writes or reads there, so this can never touch the files of the run that finished.
 */
async function stopIfLost(ctx: WorkContext, files: Files, exportId: string, folder: string): Promise<void> {
  const mine = await ctx.inTenant(async (tx) => {
    const row = await tx.db
      .selectFrom('platform.tenant_export')
      .select('state')
      .where('id', '=', exportId)
      .executeTakeFirst();
    return row?.state === 'running' && (await ctx.stillClaimedIn(tx));
  });
  if (mine) return;
  const tenantId = ctx.item.tenantId;
  for (const key of await files.list(tenantId, folder)) await files.delete(tenantId, key);
  throw new FencedOut(ctx.item.id, ctx.item.attempt);
}

/**
 * Removes the files nobody will ask for: all of a failed export, and of a done one those of the runs that did not finish it
 * (never the folder its manifest names), and all of a done one past the end date of its files (M12-20-F4). Idempotent: deleting a missing file is not an error. It looks a second time
 * EXPORT_LATE_FILES_MS after the export ended, for a file a run finished after the first look.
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
    // it removes files no manifest names, so it disturbs no export and no restore (PADR-100)
    pause: { maintenance: 'run', besideExport: 'harmless', suspended: 'run', offboarding: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
    leaseMs: 300_000,
    timeoutMs: 240_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const exportId = (await ctx.details()).refId;
      if (exportId === null) return { status: 'dead', errorCode: 'export_no_ref' };
      const row = await ctx.inTenant((tx) =>
        tx.db
          .selectFrom('platform.tenant_export')
          .select(['state', 'manifest', 'finished_at'])
          .where('id', '=', exportId)
          .executeTakeFirst(),
      );
      const run = (row?.manifest as ExportManifest | null | undefined)?.run;
      const files = opts.files;
      // M12-20-F4: a done export past the end date of its files loses all of them, and says so (files_expired); not while the
      // tenant is being offboarded, whose deletion takes them
      if (
        files &&
        row?.state === 'done' &&
        row.finished_at &&
        ctx.clock.now() >= exportFilesEndAt(row.finished_at)
      ) {
        if (await ctx.inTenant(tenantOffboarding)) {
          await ctx.inTenant((tx) => ctx.completeIn(tx));
          return { status: 'done' };
        }
        const tenantId = ctx.item.tenantId;
        for (const key of await files.list(tenantId, exportPrefix(exportId)))
          await files.delete(tenantId, key);
        await ctx.inTenant(async (tx) => {
          await tx.db
            .updateTable('platform.tenant_export')
            .set({ error_code: EXPORT_FILES_EXPIRED })
            .where('id', '=', exportId)
            .where('state', '=', 'done')
            .execute();
          await ctx.completeIn(tx);
        });
        return { status: 'done' };
      }
      // a done export that names no run was made before each run had its folder: nothing of it is left over
      if (files && row?.finished_at && (row.state === 'failed' || (row.state === 'done' && run))) {
        const tenantId = ctx.item.tenantId;
        const keep = row.state === 'done' ? exportFolder(exportId, { run }) : undefined;
        for (const key of await files.list(tenantId, exportPrefix(exportId)))
          if (!keep || !key.startsWith(keep)) await files.delete(tenantId, key);
        const lastLook = new Date(row.finished_at.getTime() + EXPORT_LATE_FILES_MS);
        if (ctx.clock.now() < lastLook) return { status: 'reschedule', notBefore: lastLook };
      }
      await ctx.inTenant((tx) => ctx.completeIn(tx));
      return { status: 'done' };
    },
  };
}

/** how many expired exports one hourly check arms at most (the rest come the next hour) */
const EXPIRY_ARM_BATCH = 100;

/**
 * M12-20-F4: the worker's hourly call for each runnable tenant when a files helper exists. Every done export past the end date
 * of its files that still has them gets a cleanup item (one per export: the dedupe key), which removes them and marks the
 * export `files_expired`. Nothing while the tenant is being offboarded. Answers how many it armed.
 */
export async function ensureExportFilesExpiry(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<number> {
  if (await tenantOffboarding(tx)) return 0;
  const cutoff = new Date(clock.now().getTime() - EXPORT_FILES_DAYS * 86_400_000);
  const due = await tx.db
    .selectFrom('platform.tenant_export')
    .select('id')
    .where('state', '=', 'done')
    .where('finished_at', '<=', cutoff)
    .where('error_code', 'is', null)
    .orderBy('finished_at')
    .limit(EXPIRY_ARM_BATCH)
    .execute();
  for (const { id } of due)
    await queueCleanup(tx, { clock, registry: () => registry }, id, correlationId, `expire:${id}`);
  return due.length;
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
    // an admin of a suspended tenant may still take its data out (PADR-031); maintenance holds every bulk job but
    // the export of a move, item by item (PADR-100). M11-14:
    // the offboarding export (step 3) runs while the tenant is offboarding
    pause: {
      maintenance: 'hold',
      maintenanceByItem: true,
      besideExport: 'harmless',
      suspended: 'run',
      offboarding: 'run',
    },
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 1_800_000 },
    // long: a whole tenant, page by page; the lease is renewed after every page
    leaseMs: 1_800_000,
    timeoutMs: RUN_TIMEOUT_MS,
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
        // a load holds this lock for a batch at a time, and begins under it: one of the two is first and the other sees it
        if (!(await tryLoadLock(tx, tenantId))) return 'wait' as const;
        await lifecycleLock(tx, tenantId, 'shared');
        if (!(await ctx.stillClaimedIn(tx))) throw new FencedOut(ctx.item.id, ctx.item.attempt);
        const row = await tx.db
          .selectFrom('platform.tenant_export')
          .select(['state'])
          .where('id', '=', exportId)
          .forUpdate()
          .executeTakeFirst();
        if (!row) return 'missing' as const;
        if (row.state === 'done' || row.state === 'failed') return 'ended' as const;
        const ready = await mayStart(tx, opts, ctx.item.id, exportId);
        await tx.db
          .updateTable('platform.tenant_export')
          .set(ready.begins ? { state: 'running', error_code: null } : { error_code: ready.code })
          .where('id', '=', exportId)
          .execute();
        return ready;
      });
      if (start === 'wait' || (typeof start === 'object' && !start.begins && start.wait))
        return { status: 'reschedule', notBefore: new Date(ctx.clock.now().getTime() + WAIT_MS) };
      if (start === 'missing') return { status: 'dead', errorCode: 'export_unknown' };
      if (start === 'ended') return { status: 'dropped', reason: 'export_already_ended' };
      // the row says why; it ends failed with that code (deleteWithheldResult)
      if (!start.begins) return { status: 'dropped', reason: start.code };
      const began = start;
      const files = opts.files;
      if (!files) {
        await noteError(ctx, exportId, 'files_unavailable');
        return { status: 'dead', errorCode: 'files_unavailable' };
      }

      const run = uuidv7();
      const folder = exportFolder(exportId, { run });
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
          await files.put(tenantId, `${folder}${name}`, lines());
        } catch (e) {
          throw failure ?? e;
        }
        await stopIfLost(ctx, files, exportId, folder);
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
        run,
        generated_at: ctx.clock.now().toISOString(),
        files: written,
        waiting,
      };
      const manifestText = JSON.stringify(manifest);
      await files.put(tenantId, `${folder}${MANIFEST_NAME}`, Buffer.from(manifestText, 'utf8'));
      await stopIfLost(ctx, files, exportId, folder);

      let delivered = false;
      const changed = await ctx.inTenant(async (tx) => {
        await lifecycleLock(tx, tenantId, 'shared');
        if (!(await ctx.stillClaimedIn(tx))) throw new FencedOut(ctx.item.id, ctx.item.attempt);
        const code = await changedSince(tx, opts, began);
        if (code !== null) {
          await tx.db
            .updateTable('platform.tenant_export')
            .set({ error_code: code })
            .where('id', '=', exportId)
            .where('state', '=', 'running')
            .execute();
          return code;
        }
        await ctx.deliverIn(tx, async () => {
          await tx.db
            .updateTable('platform.tenant_export')
            .set({ state: 'done', finished_at: ctx.clock.now(), manifest: manifestText, error_code: null })
            .where('id', '=', exportId)
            .where('state', '=', 'running')
            .execute();
          // an earlier run may have left its folder, or still be writing in it
          if (ctx.item.attempt > 1) await queueCleanup(tx, opts, exportId, details.correlationId);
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
        return null;
      });
      if (changed !== null) return { status: 'dropped', reason: changed };
      // deliverIn recorded the outcome (done or withheld); the pool reads it from there
      return { status: 'done' };
    },
  };
}
