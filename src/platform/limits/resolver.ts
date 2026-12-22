// The tenant's plan limits, read from the database (PADR-022, PADR-097, M11-02). platform.tenant_plan holds the
// tenant's plan code and its per-limit overrides; platform.plan holds each plan's values. One answer for every caller:
// the plan's values with the tenant's overrides on top. A tenant without a row, an unknown plan code or a limit the
// catalogue does not hold yet resolves to the plan 1 code value: never unlimited, never another tenant's values (the
// read is inside the tenant's own transaction, under row level security).
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { LIMITS, type LimitName, PLANS, type PlanLimits, type PlanResolver } from './index.ts';

const NAMES = Object.keys(LIMITS) as LimitName[];

const usable = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Merges a plan's values and a tenant's overrides; anything missing or unusable takes the plan 1 code value. */
export function mergeLimits(
  limits: Record<string, unknown> | null | undefined,
  overrides: Record<string, unknown> | null | undefined,
): PlanLimits {
  const out = { ...PLANS.plan1 };
  for (const n of NAMES) {
    const o = overrides?.[n];
    const l = limits?.[n];
    if (usable(o)) out[n] = o;
    else if (usable(l)) out[n] = l;
  }
  return out;
}

/** The current tenant's limits, inside a transaction the caller already holds (the engine's run, a tag command). */
export async function limitsIn(tx: TenantTx): Promise<PlanLimits> {
  const row = await tx.db
    .selectFrom('platform.tenant_plan as tp')
    .innerJoin('platform.plan as p', 'p.code', 'tp.plan_code')
    .select(['p.limits', 'tp.overrides'])
    .executeTakeFirst();
  return row ? mergeLimits(row.limits, row.overrides) : { ...PLANS.plan1 };
}

/**
 * The resolver for callers outside a transaction: one short tenant transaction per question. Used by tests and by later
 * tasks that ask outside a transaction; production code inside a tenant transaction (the engine, the tag caps) uses
 * `limitsIn` so it never opens a second transaction.
 */
export function createPlanResolver(db: Database): PlanResolver {
  return {
    async limitsFor(tenantId: string): Promise<PlanLimits> {
      if (!isUuid(tenantId)) return { ...PLANS.plan1 };
      return db.withTenant(tenantId, limitsIn);
    },
  };
}
