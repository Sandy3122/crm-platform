// The operator command that moves a tenant to a plan and sets its per-limit overrides (PADR-097, M11-02). Not an HTTP
// route: tools/ops/set-plan.ts is a thin command line over it. Every refusal is decided before anything is written, on a
// dry run too, and the database trigger refuses the same values again (23514). A real run writes the row and ONE audit
// row in the tenant, with codes and numbers only (operator handle, ticket, plan code, override names and values).
import { type Clock, systemClock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { sql } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { writeTenantPlan } from '../tenancy/plan.ts';
import { LIMITS, type LimitName, type PlanLimits } from './index.ts';
import { mergeLimits } from './resolver.ts';

export type SetPlanRefusal = 'unknown_plan' | 'unknown_limit' | 'not_overridable' | 'override_out_of_bounds';

export class SetPlanRefused extends Error {
  readonly code: SetPlanRefusal;
  constructor(code: SetPlanRefusal) {
    super(`set plan refused: ${code}`);
    this.code = code;
    this.name = 'SetPlanRefused';
  }
}

export interface SetTenantPlanInput {
  tenantId: string;
  plan: string;
  overrides: Record<string, number>;
  /** short codes only (letters, digits, . _ : -): they are stored in the tenant's audit log */
  actor: { operator: string; ticket: string };
  /** false = dry run: the same checks, nothing written, no audit row */
  confirm: boolean;
  clock?: Clock;
}

export interface SetTenantPlanResult {
  applied: boolean;
  plan: string;
  overrides: Record<string, number>;
  limits: PlanLimits;
}

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export async function setTenantPlan(db: Database, input: SetTenantPlanInput): Promise<SetTenantPlanResult> {
  const { tenantId, plan, overrides, actor, confirm } = input;
  if (!isUuid(tenantId)) throw new Error('tenant id must be a uuid');
  if (!CODE.test(actor.operator) || !CODE.test(actor.ticket))
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');

  const row = await db.withPlatform(
    async ({ db: tx }) =>
      (
        await sql<{
          limits: Record<string, number>;
          bounds: Record<string, { min: number; max: number }>;
        }>`select limits, bounds from platform.plan where code = ${plan}`.execute(tx)
      ).rows[0],
  );
  if (!row) throw new SetPlanRefused('unknown_plan');
  for (const [name, value] of Object.entries(overrides)) {
    if (!(name in LIMITS)) throw new SetPlanRefused('unknown_limit');
    // rate limits are read before the database, from the code (http/rate-limit.ts): an override would do nothing
    if (LIMITS[name as LimitName].kind === 'rate') throw new SetPlanRefused('not_overridable');
    const b = row.bounds[name];
    if (!b) throw new SetPlanRefused('unknown_limit');
    if (!Number.isInteger(value) || value < b.min || value > b.max)
      throw new SetPlanRefused('override_out_of_bounds');
  }
  const limits = mergeLimits(row.limits, overrides);
  if (!confirm) return { applied: false, plan, overrides, limits };

  const now = (input.clock ?? systemClock).now();
  const names = Object.keys(overrides).sort();
  await writeTenantPlan(db, tenantId, {
    plan,
    overrides,
    effectiveFrom: now.toISOString().slice(0, 10),
    now,
    updatedBy: actor.operator,
    audit: {
      action: 'tenant.plan_set',
      correlationId: uuidv7(),
      data: {
        operator: actor.operator,
        ticket: actor.ticket,
        plan,
        overridden: names,
        override_values: names.map((n) => overrides[n] ?? null),
      },
    },
  });
  return { applied: true, plan, overrides, limits };
}
