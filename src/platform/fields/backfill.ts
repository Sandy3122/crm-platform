// The field-index backfill (M7-12b; M6-04 isolation review item 3). `platform.field_value_index` holds a value only for
// fields that are filterable or unique. When `filterable` is switched on, `updateFieldDefinition` removes any rows the
// field still had, marks the definition "index building" (a reserved key in its own `validation` jsonb, no new column)
// and enqueues this kind in the same transaction. The kind rewrites the field's rows from the values each owning module
// stores, in batches, and clears the mark when the last batch is done. Until then every reader that depends on the
// index answers "not ready" (a condition blocks, a filter or breakdown is refused), never "empty".
//
// The platform never reads a module's table: each module gives a `FieldValueSource` (its records holding a value for
// the field, oldest id first, locked FOR SHARE so a write in flight is waited for and its new value read), wired by the
// composition root. A run is idempotent: an upsert of the stored value, a cursor kept on the definition. No business
// event and no change entry is written (derived data, like a restore's rebuild). Work items carry ids only.
import type { TenantTx } from '../db/index.ts';
import { sql } from '../db/index.ts';
import type { BoundLogger, Logger, MetricsRegistry } from '../log/index.ts';
import { FencedOut, type WorkKind } from '../work/index.ts';
import {
  FIELD_INDEX_BACKFILL_KIND,
  type FieldDefinition,
  FieldRejected,
  getFieldDefinition,
  INDEX_BUILD_KEY,
  type IndexBuild,
  typed,
} from './index.ts';

/** One page of a module's records that hold a value for `fieldId`: ids after `after`, ascending, at most `limit`. */
export type FieldValueSource = (
  tx: TenantTx,
  q: { fieldId: string; after: string | null; limit: number },
) => Promise<{ id: string; values: unknown }[]>;

export const FIELD_INDEX_BACKFILL_BATCH = 500;

/**
 * The value as it is indexed: the stored value was valid when it was written, so a later narrower limit or a retired
 * option must not keep it out of the index (a live write keeps a retired option's row too). Only a value of the wrong
 * shape for the type is refused.
 */
const relaxed = (def: FieldDefinition): FieldDefinition => ({
  ...def,
  validation: {},
  options: def.options.map((o) => ({ ...o, retired: false })),
});

/** Said when a backfill ends dead: its field stays "not ready", so readers keep blocking until someone acts. */
export type BackfillDeadAlert = (a: { tenantId: string; workItemId: string; errorCode: string }) => void;

/** The worker's alert: an event code, the work item id and the error code on the tenant's line, and a counter. */
export function fieldIndexBackfillAlert(
  log: Logger | BoundLogger,
  metrics: MetricsRegistry,
): BackfillDeadAlert {
  let dead: ReturnType<MetricsRegistry['counter']> | undefined; // made on first use
  return ({ tenantId, workItemId, errorCode }) => {
    dead ??= metrics.counter('fields_index_backfill_dead_total');
    dead.inc();
    const line = 'with' in log ? log.with({ tenantId, correlationId: workItemId }) : log;
    line.warn('fields.index_backfill_dead', {
      ref_type: 'work_item',
      ref_id: workItemId,
      reason_code: errorCode,
    });
  };
}

export function fieldIndexBackfillKind(opts: {
  /** the owning module's stored values, by entity type (contact, company, inquiry, deal) */
  sources: Record<string, FieldValueSource>;
  batchSize?: number;
  /** the worker passes one; the API only enqueues and never sees a dead item */
  alert?: BackfillDeadAlert;
}): WorkKind {
  const batch = opts.batchSize ?? FIELD_INDEX_BACKFILL_BATCH;
  return {
    name: FIELD_INDEX_BACKFILL_KIND,
    pool: 'd',
    // above the search rebuild (3): while it runs, workflow conditions on the field block and its filter is refused
    priority: 2,
    orderingKey: 'required',
    expiry: {
      kind: 'never',
      reason: 'readers of the field stay blocked until its index is rebuilt; a late backfill is still right',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    // a stored value the index cannot hold is a platform defect, not something a clinic can fix
    deadLetterOwner: 'platform_operations',
    // ids and codes only: a dead backfill must not leave its readers blocked without anyone being told
    onDeadLetter: (item, errorCode) =>
      opts.alert?.({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const fieldId = (await ctx.details()).refId;
      if (fieldId === null) return { status: 'dead', errorCode: 'field_index_no_field' };
      return ctx.inTenant(async (tx) => {
        // fenced by attempt: this worker's claim is locked until the batch commits, or nothing is written
        if (!(await ctx.stillClaimedIn(tx))) throw new FencedOut(ctx.item.id, ctx.item.attempt);
        // a share lock: a `filterable` switch (FOR UPDATE) waits for this batch, and this batch for the switch
        const row = await tx.db
          .selectFrom('platform.field_definition')
          .select(['validation'])
          .where('id', '=', fieldId)
          .forShare()
          .executeTakeFirst();
        // the definition is never deleted: one that is not there is an error, not "nothing to do" (PADR-019)
        if (!row) return { status: 'dead' as const, errorCode: 'field_index_unknown_field' };
        const build = (row.validation as Record<string, unknown>)[INDEX_BUILD_KEY] as IndexBuild | undefined;
        const def = await getFieldDefinition(tx, fieldId);
        // switched off again, finished by an earlier item, or purged: nothing left to do
        if (build === undefined || def === undefined) {
          await ctx.completeIn(tx);
          return { status: 'done' as const };
        }
        const source = opts.sources[def.entityType];
        if (!source) return { status: 'dead' as const, errorCode: 'field_index_no_source' };
        const page = await source(tx, { fieldId, after: build.after, limit: batch });
        const loose = relaxed(def);
        const rows: { recordId: string; t: ReturnType<typeof typed> }[] = [];
        for (const r of page) {
          const value = ((r.values ?? {}) as Record<string, unknown>)[fieldId];
          if (value === undefined || value === null) continue;
          try {
            rows.push({ recordId: r.id, t: typed(loose, value) });
          } catch (e) {
            if (!(e instanceof FieldRejected)) throw e;
            // nothing of this batch is written; the field stays "not ready" (fail closed) for its dead-letter owner
            return { status: 'dead' as const, errorCode: 'field_index_value_invalid' };
          }
        }
        const now = ctx.clock.now();
        for (const { recordId, t } of rows) {
          const values = {
            value_text: t.text ?? null,
            value_number: t.number ?? null,
            value_bool: t.bool ?? null,
            value_date: t.date ?? null,
            value_ts: t.ts ?? null,
            unique_key: null,
            updated_at: now,
          };
          await tx.db
            .insertInto('platform.field_value_index')
            .values({ entity_type: def.entityType, record_id: recordId, field_id: fieldId, ...values })
            .onConflict((oc) =>
              oc.columns(['tenant_id', 'entity_type', 'record_id', 'field_id']).doUpdateSet(values),
            )
            .execute();
        }
        const last = page.at(-1);
        if (page.length === batch && last) {
          const next: IndexBuild = { after: last.id };
          await tx.db
            .updateTable('platform.field_definition')
            .set({ validation: sql`validation || ${JSON.stringify({ [INDEX_BUILD_KEY]: next })}::jsonb` })
            .where('id', '=', fieldId)
            .execute();
          return { status: 'reschedule' as const, notBefore: now };
        }
        // the last batch: the index of this field is complete, readers may use it from this commit on
        await tx.db
          .updateTable('platform.field_definition')
          .set({ validation: sql`validation - ${INDEX_BUILD_KEY}::text` })
          .where('id', '=', fieldId)
          .execute();
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}
