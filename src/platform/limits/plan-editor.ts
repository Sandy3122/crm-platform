// M17-08 (PADR-097, PADR-102): the plan catalogue for the operator console. Every role reads it (platform data, the same for
// every business); only an owner edits it (Platform -> Plans): the values of a plan's limits and their bounds (the range a
// business's override must stay in), or a new plan. Checked here before anything is written, and again by the database
// (platform.plan_guard: whole numbers, a bounds entry per limit, min <= value <= max). A change of bounds that would leave a
// business's override outside them is refused (`overrides_outside_bounds`): change those businesses first. Rate limits are
// read from the code before the database (http/rate-limit.ts), so their bounds always say overridable false.
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { lockPlanCatalogue } from '../tenancy/plan.ts';
import { LIMITS, type LimitKind, type LimitName, type PlanLimits } from './index.ts';
import { mergeLimits } from './resolver.ts';

export interface PlanBound {
  min: number;
  max: number;
  /** false: no business may override this limit (the rate limits) */
  overridable?: false;
}

export interface CataloguePlan {
  code: string;
  limits: Record<string, number>;
  bounds: Record<string, PlanBound>;
}

export interface LimitInfo {
  name: LimitName;
  kind: LimitKind;
  /** false: the rate limits, read from the code before the database */
  overridable: boolean;
}

export const LIMIT_INFO: readonly LimitInfo[] = (Object.keys(LIMITS) as LimitName[]).map((name) => ({
  name,
  kind: LIMITS[name].kind,
  overridable: LIMITS[name].kind !== 'rate',
}));

export type PlanEditRefusal =
  | 'unknown_limit'
  | 'missing_limit'
  | 'not_whole_number'
  | 'value_outside_bounds'
  | 'overrides_outside_bounds';

export class PlanEditRefused extends Error {
  readonly code: PlanEditRefusal;
  /** the limit it is about (a code), when it is about one */
  readonly limit: string | undefined;
  constructor(code: PlanEditRefusal, limit?: string) {
    super(`plan edit refused: ${code}`);
    this.code = code;
    this.limit = limit;
    this.name = 'PlanEditRefused';
  }
}

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Every plan, by code. */
export async function listPlans(db: Database): Promise<CataloguePlan[]> {
  const rows = await db.withPlatform(
    async ({ db: tx }) =>
      (await sql<CataloguePlan>`select code, limits, bounds from platform.plan order by code`.execute(tx))
        .rows,
  );
  return rows.map((r) => ({ code: r.code, limits: r.limits, bounds: r.bounds }));
}

/**
 * The checks of an edit, before anything is read or written: every limit of the code named once (no unknown, none left
 * out), whole numbers, min <= value <= max. Returns the bounds as they are stored (rate limits not overridable).
 */
export function checkPlanValues(
  limits: Record<string, unknown>,
  bounds: Record<string, { min?: unknown; max?: unknown }>,
): { limits: PlanLimits; bounds: Record<string, PlanBound> } {
  for (const name of [...Object.keys(limits), ...Object.keys(bounds)])
    if (!Object.hasOwn(LIMITS, name)) throw new PlanEditRefused('unknown_limit', name);
  const outLimits = {} as PlanLimits;
  const outBounds: Record<string, PlanBound> = {};
  for (const { name, overridable } of LIMIT_INFO) {
    const v = limits[name];
    const b = bounds[name];
    if (v === undefined || b === undefined) throw new PlanEditRefused('missing_limit', name);
    if (!whole(v) || !whole(b.min) || !whole(b.max)) throw new PlanEditRefused('not_whole_number', name);
    if (b.min > v || v > b.max) throw new PlanEditRefused('value_outside_bounds', name);
    outLimits[name] = v;
    outBounds[name] = overridable
      ? { min: b.min, max: b.max }
      : { min: b.min, max: b.max, overridable: false };
  }
  return { limits: outLimits, bounds: outBounds };
}

/** The businesses on `code`, and how many of them hold an override the new bounds would not allow (read per business). */
export async function businessesOnPlan(
  db: Database,
  code: string,
  bounds: Record<string, PlanBound>,
): Promise<{ onPlan: number; overridesOutside: number }> {
  // ids only, as the dispatcher (the one role that sees every tenant's id); each plan row is read in its own business
  const ids = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select('id').where('state', '<>', 'deleted').execute(),
  );
  let onPlan = 0;
  let overridesOutside = 0;
  for (const { id } of ids) {
    const row = await db.withTenant(id, (tx: TenantTx) =>
      tx.db.selectFrom('platform.tenant_plan').select(['plan_code', 'overrides']).executeTakeFirst(),
    );
    // a business without a row is on plan 1 with no overrides
    const planCode = row?.plan_code ?? 'plan1';
    if (planCode !== code) continue;
    onPlan++;
    const outside = Object.entries(row?.overrides ?? {}).some(([name, value]) => {
      const b = bounds[name];
      return !b || b.overridable === false || value < b.min || value > b.max;
    });
    if (outside) overridesOutside++;
  }
  return { onPlan, overridesOutside };
}

export interface PlanEditPreview {
  code: string;
  created: boolean;
  limits: PlanLimits;
  bounds: Record<string, PlanBound>;
  businessesOnPlan: number;
  overridesOutside: number;
}

/** The dry run of an edit: the checks, whether it makes a new plan, and the businesses it touches. Writes nothing. */
export async function previewPlanEdit(
  db: Database,
  code: string,
  limits: Record<string, unknown>,
  bounds: Record<string, { min?: unknown; max?: unknown }>,
): Promise<PlanEditPreview> {
  const checked = checkPlanValues(limits, bounds);
  const exists = (await listPlans(db)).some((p) => p.code === code);
  const { onPlan, overridesOutside } = exists
    ? await businessesOnPlan(db, code, checked.bounds)
    : { onPlan: 0, overridesOutside: 0 };
  return {
    code,
    created: !exists,
    ...checked,
    businessesOnPlan: onPlan,
    overridesOutside,
  };
}

/**
 * Writes the plan (a new one, or new values and bounds) as the provisioning role, the one role that writes the plan data
 * (PADR-097: it writes platform.tenant_plan for provisioning and set-plan; column grants on platform.plan for this). The
 * application role only reads the catalogue. The role's transaction carries a fresh id as its context: the catalogue has
 * no tenant_id, so no business's rows are in reach. Refused like the preview.
 */
export async function savePlan(db: Database, preview: PlanEditPreview): Promise<{ created: boolean }> {
  if (preview.overridesOutside > 0) throw new PlanEditRefused('overrides_outside_bounds');
  return db.withProvisioner(uuidv7(), async (tx) => {
    // under the lock set-plan also takes: count again, so an override set since the preview is not left outside. The
    // count opens dispatcher and tenant transactions while this provisioner one is open: they come from other pools than
    // the provisioner's (src/platform/db), so this cannot wait on itself; set-plan waits on the lock, not on a pool.
    await lockPlanCatalogue(tx);
    if (!preview.created) {
      const { overridesOutside } = await businessesOnPlan(db, preview.code, preview.bounds);
      if (overridesOutside > 0) throw new PlanEditRefused('overrides_outside_bounds');
    }
    return writePlan(tx, preview);
  });
}

async function writePlan(tx: TenantTx, preview: PlanEditPreview): Promise<{ created: boolean }> {
  const limits = JSON.stringify(preview.limits);
  const bounds = JSON.stringify(preview.bounds);
  const r = await sql<{ inserted: boolean }>`
    insert into platform.plan (code, limits, bounds) values (${preview.code}, ${limits}::jsonb, ${bounds}::jsonb)
    on conflict (code) do update set limits = excluded.limits, bounds = excluded.bounds
    returning (xmax = 0) as inserted`.execute(tx.db);
  return { created: r.rows[0]?.inserted === true };
}

/** A business's plan, its overrides and the limits it has (inside its own transaction). */
export async function planOfBusiness(
  db: Database,
  businessId: string,
): Promise<{
  planCode: string;
  overrides: Record<string, number>;
  effectiveFrom: string | null;
  limits: PlanLimits;
}> {
  return db.withTenant(businessId, async (tx) => {
    const row = await tx.db
      .selectFrom('platform.tenant_plan')
      .select(['plan_code', 'overrides', sql<string>`effective_from::text`.as('effective_from')])
      .executeTakeFirst();
    const planCode = row?.plan_code ?? 'plan1';
    const plan = await tx.db
      .selectFrom('platform.plan')
      .select('limits')
      .where('code', '=', planCode)
      .executeTakeFirst();
    const overrides = row?.overrides ?? {};
    const effectiveFrom = row?.effective_from ?? null;
    return { planCode, overrides, effectiveFrom, limits: mergeLimits(plan?.limits, overrides) };
  });
}
