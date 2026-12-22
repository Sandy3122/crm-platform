// Plan-limit check (PADR-022, 05e §4; values from blueprint §K9:388). One component answers "may this tenant
// add / use / send this?". Three kinds: a CAP blocks additions only (existing things keep working), an ALLOWANCE
// is a monthly budget that never blocks transactional patient messages, a RATE throttles (token buckets stay in
// http/rate-limit.ts and read their per-minute values from here). Bulk work is checked BEFORE any row is
// written. Security and data-protection capabilities are never limited: they have no entry here.
import { ProblemError } from '../http/problems.ts';

export type LimitKind = 'cap' | 'allowance' | 'rate';

export const LIMITS = {
  locations: { kind: 'cap' },
  staff: { kind: 'cap' },
  webhook_endpoints: { kind: 'cap' },
  automation_actions_month: { kind: 'allowance' },
  ai_requests_month: { kind: 'allowance' },
  partner_api_per_minute: { kind: 'rate' },
  ui_per_minute: { kind: 'rate' },
  /** searches (and autocomplete) per minute per user, inside the UI's share (M8-08; PROPOSED, owner row 4) */
  search_per_user_per_minute: { kind: 'rate' },
  /** Contact tag definitions a tenant may keep (PADR-086 point 10) */
  contact_tag_definitions: { kind: 'cap' },
  /** tags one Contact may carry (PADR-086 point 10) */
  tags_per_contact: { kind: 'cap' },
  /**
   * tenant exports a tenant may ask for per platform-clock day, UTC (M11-11, PADR-030): a cap whose count is the
   * exports requested today, checked before the export is queued (src/platform/export)
   */
  exports_per_day: { kind: 'cap' },
} as const satisfies Record<string, { kind: LimitKind }>;
export type LimitName = keyof typeof LIMITS;

export type PlanLimits = Record<LimitName, number>;

export const PLANS: Record<'plan1' | 'plan2', PlanLimits> = {
  plan1: {
    locations: 3,
    staff: 50,
    webhook_endpoints: 3,
    automation_actions_month: 10_000,
    ai_requests_month: 2_000,
    partner_api_per_minute: 60,
    ui_per_minute: 600,
    search_per_user_per_minute: 60,
    contact_tag_definitions: 200,
    tags_per_contact: 50,
    exports_per_day: 10,
  },
  plan2: {
    locations: 10,
    staff: 200,
    webhook_endpoints: 10,
    automation_actions_month: 50_000,
    ai_requests_month: 10_000,
    partner_api_per_minute: 300,
    ui_per_minute: 600,
    search_per_user_per_minute: 60,
    contact_tag_definitions: 200,
    tags_per_contact: 50,
    exports_per_day: 10,
  },
};

/** Warning thresholds as a share of an allowance; at 100% a 7-day grace starts (then non-transactional stops). */
export const WARN_AT = [0.8, 0.95] as const;
export const GRACE_DAYS = 7;

export type Decision =
  | { ok: true; warn: 0.8 | 0.95 | 1 | null }
  | { ok: false; limit: LimitName; max: number; used: number };

/**
 * The tenant's limits from the database (PADR-097, M11-02): platform.tenant_plan (plan code and per-limit overrides,
 * set by the operator command tools/ops/set-plan.ts) over platform.plan. `resolver.ts` implements it; a tenant with no
 * row resolves to plan 1, never unlimited. PLANS above are the seed values of platform.plan and the unit-test default.
 */
export interface PlanResolver {
  limitsFor(tenantId: string): Promise<PlanLimits>;
}

function kindOf(name: LimitName, expected: LimitKind): void {
  if (LIMITS[name].kind !== expected)
    throw new Error(`limit "${name}" is a ${LIMITS[name].kind}, not a ${expected}`);
}

/**
 * Caps: `current` things exist, `adding` more are wanted. Blocks only the addition; the caller checks the whole
 * batch up front so a bulk import is refused before any row is written.
 */
export function checkCap(plan: PlanLimits, name: LimitName, current: number, adding = 1): Decision {
  kindOf(name, 'cap');
  if (![current, adding].every((n) => Number.isFinite(n) && n >= 0))
    throw new Error('counts must be finite and not negative');
  const max = plan[name];
  if (adding === 0) return { ok: true, warn: null };
  return current + adding > max ? { ok: false, limit: name, max, used: current } : { ok: true, warn: null };
}

/**
 * Allowances: `used` so far this month, `requested` more wanted. Transactional messages (booking reminders and
 * confirmations) are always allowed, whatever the budget. Past 100% non-transactional work stops (the grace
 * period is applied by the caller, which knows when 100% was first reached).
 */
export function checkAllowance(
  plan: PlanLimits,
  name: LimitName,
  used: number,
  requested: number,
  opts: { transactional?: boolean; graceOver: boolean },
): Decision {
  kindOf(name, 'allowance');
  if (![used, requested].every((n) => Number.isFinite(n) && n >= 0))
    throw new Error('counts must be finite and not negative');
  const max = plan[name];
  if (opts.transactional) return { ok: true, warn: null };
  const after = used + requested;
  if (after > max && opts.graceOver) return { ok: false, limit: name, max, used };
  const share = max > 0 ? after / max : Number.POSITIVE_INFINITY;
  const warn = share >= 1 ? 1 : share >= WARN_AT[1] ? 0.95 : share >= WARN_AT[0] ? 0.8 : null;
  return { ok: true, warn };
}

/** Turns a refusal into the API answer. */
export function enforce(d: Decision): void {
  if (!d.ok) {
    throw new ProblemError('plan_limit_reached', {
      errors: [{ field: d.limit, code: 'plan_limit_reached' }],
    });
  }
}

/** Per-minute values for the rate limiter (it divides them by the number of API copies). */
export function rateValues(plan: PlanLimits): { partnerPerMinute: number; uiPerMinute: number } {
  return { partnerPerMinute: plan.partner_api_per_minute, uiPerMinute: plan.ui_per_minute };
}

/** The per-user search rate the limiter uses when the operator sets none (the same on both plans for now). */
export const DEFAULT_SEARCH_PER_USER_PER_MINUTE = PLANS.plan1.search_per_user_per_minute;
