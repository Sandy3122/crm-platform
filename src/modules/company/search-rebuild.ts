// The Company search rebuild (M8-09, like contact.search_rebuild of M8-04): rewrites, in batches, the rows of Companies
// whose row is missing or of another index version, and removes rows an archived Company still has. It goes through
// `indexCompany`, the same writer every Company change uses. Pool d (bulk), priority 3, one at a time per tenant
// (ordering key) and at most one waiting (dedupe key); the item carries no payload. Running it twice changes nothing.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { searchRowsStale } from '../../platform/search/index.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import { COMPANY_ENTITY, indexCompany } from './search-index.ts';

export const COMPANY_SEARCH_REBUILD_KIND = 'company.search_rebuild';
const ORDERING_KEY = 'company.search_rebuild';
export const COMPANY_SEARCH_REBUILD_BATCH = 500;
const NEXT_BATCH_MS = 1_000;

/** The ids of Companies whose search row must be written or removed, oldest id first. */
export async function staleCompanyIds(tx: TenantTx, limit: number): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('company.company as co')
    .select('co.id')
    .where(searchRowsStale(COMPANY_ENTITY, 'co.id', sql<boolean>`co.status = 'active'`))
    .orderBy('co.id')
    .limit(limit)
    .execute();
  return rows.map((r) => r.id);
}

/** Rewrite one batch; returns how many Companies it looked at (a full batch means there may be more). */
export async function rebuildCompanySearchBatch(tx: TenantTx, clock: Clock, limit: number): Promise<number> {
  const ids = await staleCompanyIds(tx, limit);
  for (const id of ids) await indexCompany(tx, clock, id);
  return ids.length;
}

/** Enqueue the rebuild for this tenant, once: a waiting one is not duplicated. */
export async function enqueueCompanySearchRebuild(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<string | null> {
  return enqueue(tx, registry, clock, {
    kind: COMPANY_SEARCH_REBUILD_KIND,
    orderingKey: ORDERING_KEY,
    dedupeKey: ORDERING_KEY,
    correlationId,
  });
}

/** The worker's hourly check: enqueue a rebuild only when a stale row exists (one cheap query). */
export async function ensureCompanySearchCurrent(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  if ((await staleCompanyIds(tx, 1)).length === 0) return false;
  await enqueueCompanySearchRebuild(tx, registry, clock, correlationId);
  return true;
}

export function companySearchRebuildKind(opts: { batchSize?: number } = {}): WorkKind {
  const batch = opts.batchSize ?? COMPANY_SEARCH_REBUILD_BATCH;
  return {
    name: COMPANY_SEARCH_REBUILD_KIND,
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
        const seen = await rebuildCompanySearchBatch(tx, ctx.clock, batch);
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

/** The Company module's work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function registerCompanyKinds(registry: WorkRegistry): void {
  registry.register(companySearchRebuildKind());
}
