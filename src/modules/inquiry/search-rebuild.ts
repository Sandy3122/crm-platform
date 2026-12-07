// The Lead search rebuild (M8-09, like contact.search_rebuild of M8-04): rewrites, in batches, the rows of Leads whose
// row is missing, of another index version or older than its Contact (a rename the Contact module cannot tell this
// module about), or does not follow its Contact's hold (M8 gap 3), and removes rows a Lead of an inactive Contact still
// has. It goes through `indexInquiry`, the same writer every Inquiry change uses. Pool d (bulk), priority 3, one at a
// time per tenant (ordering key) and at most one waiting (dedupe key); the item carries no payload. Running it twice
// changes nothing.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { CONTACT_LOCATION, HELD_BY, searchRowsStale } from '../../platform/search/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { INQUIRY_ENTITY, indexInquiry } from './search-index.ts';

export const INQUIRY_SEARCH_REBUILD_KIND = 'inquiry.search_rebuild';
const ORDERING_KEY = 'inquiry.search_rebuild';
export const INQUIRY_SEARCH_REBUILD_BATCH = 500;
const NEXT_BATCH_MS = 1_000;

/** The ids of Leads whose search row must be written or removed, oldest id first. */
export async function staleInquiryIds(tx: TenantTx, limit: number): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('inquiry.inquiry as i')
    .leftJoin('contact.contact as c', (j) =>
      j.onRef('c.tenant_id', '=', 'i.tenant_id').onRef('c.id', '=', 'i.contact_id'),
    )
    .select('i.id')
    .where(
      sql<boolean>`(${searchRowsStale(INQUIRY_ENTITY, 'i.id', sql<boolean>`c.status = 'active'`, 'c.updated_at')}
        -- a live Lead whose row does not carry its Contact's CURRENT Location (a row written before the marker
        -- existed, or a Contact moved since): the search query filters on that marker, so the row must be rewritten
        or (c.status = 'active' and not exists (
          select 1 from platform.search_entry m
           where m.entity_type = ${INQUIRY_ENTITY} and m.record_id = i.id
             and m.field_values @> array[${`${CONTACT_LOCATION}=`} || coalesce(c.location_id::text, 'none')]::text[]))
        -- M8 gap 3: a live Lead whose row does not follow its Contact's hold (no held_by marker: written before it
        -- existed) or whose held flag differs from the Contact's open hold
        or (c.status = 'active' and exists (
          select 1 from platform.search_entry h
           where h.entity_type = ${INQUIRY_ENTITY} and h.record_id = i.id
             and (not h.field_values @> array[${`${HELD_BY}=contact:`} || c.id::text]::text[]
                  or h.held is distinct from exists (
                    select 1 from platform.retention_hold r
                     where r.entity_type = 'contact' and r.record_id = c.id and r.released_at is null)))))`,
    )
    .orderBy('i.id')
    .limit(limit)
    .execute();
  return rows.map((r) => r.id);
}

/** Rewrite one batch; returns how many Leads it looked at (a full batch means there may be more). */
export async function rebuildInquirySearchBatch(tx: TenantTx, clock: Clock, limit: number): Promise<number> {
  const ids = await staleInquiryIds(tx, limit);
  for (const id of ids) await indexInquiry(tx, clock, id);
  return ids.length;
}

/** Enqueue the rebuild for this tenant, once: a waiting one is not duplicated. */
export async function enqueueInquirySearchRebuild(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<string | null> {
  return enqueue(tx, registry, clock, {
    kind: INQUIRY_SEARCH_REBUILD_KIND,
    orderingKey: ORDERING_KEY,
    dedupeKey: ORDERING_KEY,
    correlationId,
  });
}

/** The worker's hourly check: enqueue a rebuild only when a stale row exists (one cheap query). */
export async function ensureInquirySearchCurrent(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  if ((await staleInquiryIds(tx, 1)).length === 0) return false;
  await enqueueInquirySearchRebuild(tx, registry, clock, correlationId);
  return true;
}

export function inquirySearchRebuildKind(opts: { batchSize?: number } = {}): WorkKind {
  const batch = opts.batchSize ?? INQUIRY_SEARCH_REBUILD_BATCH;
  return {
    name: INQUIRY_SEARCH_REBUILD_KIND,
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
        const seen = await rebuildInquirySearchBatch(tx, ctx.clock, batch);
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
