// The Contact search rebuild (M8-04; PADR-053: "a change to the packs rebuilds the search table"). Every search row
// carries the pack and engine version it was written with (`index_version`); this job rewrites, in batches, the rows of
// live Contacts whose version is not the build's, and the live Contacts that have no row. It goes through
// `indexContact`, the same writer every Contact change uses, so a rebuilt row is exactly what a fresh change writes
// (name, phone, External References, Location, held flag). Erased Contacts are never indexed (the ledger is checked).
//
// Pool d (bulk), priority 3, one at a time per tenant (ordering key) and at most one waiting (dedupe key). The item holds
// no personal data: it carries no payload at all. Running it twice changes nothing: the second run finds no stale row.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { erasedAmong } from '../../platform/retention/index.ts';
import { deleteSearchRows, INDEX_VERSION } from '../../platform/search/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { indexContact } from './search-index.ts';

export const CONTACT_SEARCH_REBUILD_KIND = 'contact.search_rebuild';
const ORDERING_KEY = 'contact.search_rebuild';
export const SEARCH_REBUILD_BATCH = 500;
const NEXT_BATCH_MS = 1_000;

/** The ids of live Contacts whose search row is missing or of another version, oldest id first. */
export async function staleContactIds(tx: TenantTx, limit: number): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('contact.contact as c')
    .select('c.id')
    .where('c.status', '=', 'active')
    .where(
      sql<boolean>`not exists (select 1 from platform.search_entry s
        where s.entity_type = 'contact' and s.record_id = c.id and s.index_version = ${INDEX_VERSION})`,
    )
    // an erased person is never indexed: left out here, or the job would find the same rows stale forever (review L2)
    .where(
      sql<boolean>`not exists (select 1 from platform.erasure_ledger e
        where e.record_id = c.id or c.id = any(e.related_ids))`,
    )
    .orderBy('c.id')
    .limit(limit)
    .execute();
  return rows.map((r) => r.id);
}

/** Rewrite one batch; returns how many Contacts it looked at (a full batch means there may be more). */
export async function rebuildContactSearchBatch(tx: TenantTx, clock: Clock, limit: number): Promise<number> {
  const ids = await staleContactIds(tx, limit);
  const erased = await erasedAmong(tx, ids);
  for (const id of ids) {
    if (erased.has(id)) await deleteSearchRows(tx, 'contact', id);
    else await indexContact(tx, clock, id);
  }
  return ids.length;
}

/** Enqueue the rebuild for this tenant, once: a waiting one is not duplicated. */
export async function enqueueContactSearchRebuild(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<string | null> {
  return enqueue(tx, registry, clock, {
    kind: CONTACT_SEARCH_REBUILD_KIND,
    orderingKey: ORDERING_KEY,
    dedupeKey: ORDERING_KEY,
    correlationId,
  });
}

/** The worker's hourly check: enqueue a rebuild only when a stale row exists (one cheap query). */
export async function ensureContactSearchCurrent(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  if ((await staleContactIds(tx, 1)).length === 0) return false;
  await enqueueContactSearchRebuild(tx, registry, clock, correlationId);
  return true;
}

export function contactSearchRebuildKind(opts: { batchSize?: number } = {}): WorkKind {
  const batch = opts.batchSize ?? SEARCH_REBUILD_BATCH;
  return {
    name: CONTACT_SEARCH_REBUILD_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'required',
    expiry: {
      kind: 'never',
      reason: 'stale search rows stay stale until rewritten; a late rebuild is still right',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 10, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) =>
      ctx.inTenant(async (tx) => {
        const seen = await rebuildContactSearchBatch(tx, ctx.clock, batch);
        if (seen === batch) {
          return {
            status: 'reschedule' as const,
            notBefore: new Date(ctx.clock.now().getTime() + NEXT_BATCH_MS),
          };
        }
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      }),
  };
}
