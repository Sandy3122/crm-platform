// Plan-limit check (S17-11): caps block additions only, allowances protect transactional messages,
// bulk work is refused whole before any row is written.
import { describe, expect, it } from 'vitest';
import { ProblemError } from '../src/platform/http/problems.ts';
import {
  checkAllowance,
  checkCap,
  enforce,
  LIMITS,
  PLANS,
  rateValues,
} from '../src/platform/limits/index.ts';

const p1 = PLANS.plan1;

describe('caps', () => {
  it('allow up to the cap and refuse the addition beyond it', () => {
    expect(checkCap(p1, 'locations', 2).ok).toBe(true);
    expect(checkCap(p1, 'locations', 3)).toMatchObject({ ok: false, limit: 'locations', max: 3 });
  });
  it('a bulk add is refused whole when any part would not fit', () => {
    expect(checkCap(p1, 'staff', 45, 5).ok).toBe(true);
    expect(checkCap(p1, 'staff', 45, 6).ok).toBe(false);
  });
  it('an existing tenant already over a lowered cap is blocked from adding, not broken', () => {
    expect(checkCap(p1, 'webhook_endpoints', 5, 0).ok).toBe(true);
    expect(checkCap(p1, 'webhook_endpoints', 5, 1).ok).toBe(false);
  });
  it('plan 2 is larger', () => expect(checkCap(PLANS.plan2, 'locations', 9).ok).toBe(true));
  it('enforce turns a refusal into 403 plan_limit_reached', () => {
    expect(() => enforce(checkCap(p1, 'locations', 3))).toThrow(ProblemError);
    try {
      enforce(checkCap(p1, 'locations', 3));
    } catch (e) {
      expect((e as ProblemError).code).toBe('plan_limit_reached');
    }
  });
  it('asking the wrong kind is a programming error', () => {
    expect(() => checkCap(p1, 'ai_requests_month', 0)).toThrow(/not a cap/);
    expect(() => checkAllowance(p1, 'locations', 0, 1, { graceOver: false })).toThrow(/not a allowance/);
  });
});

describe('allowances', () => {
  it('warn at 80%, 95% and 100%', () => {
    expect(checkAllowance(p1, 'automation_actions_month', 7_000, 100, { graceOver: false })).toEqual({
      ok: true,
      warn: null,
    });
    expect(checkAllowance(p1, 'automation_actions_month', 7_950, 100, { graceOver: false })).toEqual({
      ok: true,
      warn: 0.8,
    });
    expect(checkAllowance(p1, 'automation_actions_month', 9_450, 100, { graceOver: false })).toEqual({
      ok: true,
      warn: 0.95,
    });
    expect(checkAllowance(p1, 'automation_actions_month', 9_950, 100, { graceOver: false })).toEqual({
      ok: true,
      warn: 1,
    });
  });
  it('after grace, non-transactional work stops but transactional messages always go', () => {
    const over = { graceOver: true };
    expect(() => checkAllowance(p1, 'ai_requests_month', Number.NaN, 1, over)).toThrow();
    expect(() => checkCap(p1, 'locations', Number.NaN)).toThrow();
    expect(checkAllowance(p1, 'automation_actions_month', 10_000, 1, over).ok).toBe(false);
    expect(
      checkAllowance(p1, 'automation_actions_month', 10_000, 1, { ...over, transactional: true }).ok,
    ).toBe(true);
  });
  it('inside the grace period work still runs', () => {
    expect(checkAllowance(p1, 'ai_requests_month', 2_500, 1, { graceOver: false }).ok).toBe(true);
  });
});

describe('registry', () => {
  it('every plan defines every limit with a positive number', () => {
    for (const plan of Object.values(PLANS)) {
      for (const name of Object.keys(LIMITS)) expect(plan[name as keyof typeof LIMITS]).toBeGreaterThan(0);
    }
  });
  it('rate values come from the plan', () =>
    expect(rateValues(PLANS.plan2)).toEqual({ partnerPerMinute: 300, uiPerMinute: 600 }));
});
