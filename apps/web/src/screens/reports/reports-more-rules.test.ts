import { describe, expect, it } from 'vitest';
import { addressParams, isFinishedMonth, lastFinishedMonth, referralMonthFromParams } from './range';
import {
  ageOf,
  groupWorkflows,
  isKnownQueue,
  orderAdjustments,
  orderQueues,
  orderReferralRows,
  pickAdjustment,
  pickOutcomeRow,
  pickQueue,
  pickReferralRow,
  pickWorkflowRow,
  QUEUE_KEYS,
  queueLink,
  referrerNumbers,
  versionList,
} from './rows-more';

const params = (q: Record<string, string | undefined>) => ({
  get: (k: string): string | null => q[k] ?? null,
});

describe('the referral month', () => {
  const now = new Date('2030-03-15T12:00:00Z');
  it('defaults to the last finished month, in UTC', () => {
    expect(lastFinishedMonth(now)).toBe('2030-02-01');
    expect(lastFinishedMonth(new Date('2030-01-01T00:30:00Z'))).toBe('2029-12-01');
    expect(referralMonthFromParams(params({}), now)).toBe('2030-02-01');
  });
  it('knows a finished month from the running one and a future one', () => {
    expect(isFinishedMonth('2030-02-01', now)).toBe(true);
    expect(isFinishedMonth('2030-03-01', now)).toBe(false);
    expect(isFinishedMonth('2030-04-01', now)).toBe(false);
    expect(isFinishedMonth('soon', now)).toBe(false);
  });
  it('takes the month from the address only when it is a first-of-month date up to this month', () => {
    expect(referralMonthFromParams(params({ month: '2029-11-01' }), now)).toBe('2029-11-01');
    expect(referralMonthFromParams(params({ month: '2030-03-01' }), now)).toBe('2030-03-01'); // the running month may be read
    expect(referralMonthFromParams(params({ month: '2030-04-01' }), now)).toBe('2030-02-01'); // the future may not
    expect(referralMonthFromParams(params({ month: '2030-02-15' }), now)).toBe('2030-02-01');
    expect(referralMonthFromParams(params({ month: '<b>x</b>' }), now)).toBe('2030-02-01');
    expect(referralMonthFromParams(params({ month: '1999-01-01' }), now)).toBe('2030-02-01');
  });
});

describe('outcome rows', () => {
  it('copies the known fields only: no revenue, ids or other keys are carried', () => {
    const row = pickOutcomeRow({
      period: '2030-03-01',
      location_id: 'loc',
      total: 10,
      open: 4,
      won: 3,
      lost: 3,
      lost_by: { explicit: 1, inactivity: 1, automation: 1, extra: 9 },
      rule_versions: [2, 1, 2, 'x', -1, 1.5],
      pending: true,
      revenue: { AED: 987654 },
    });
    expect(row).toEqual({
      period: '2030-03-01',
      locationId: 'loc',
      total: 10,
      open: 4,
      won: 3,
      lost: 3,
      lostBy: { explicit: 1, inactivity: 1, automation: 1 },
      ruleVersions: [1, 2],
      pending: true,
    });
    expect(JSON.stringify(row)).not.toContain('987654');
  });
  it('reads a missing or odd number as zero and lists rule versions once, lowest first', () => {
    expect(pickOutcomeRow({}).total).toBe(0);
    expect(pickOutcomeRow({ total: -3, won: 'x' })).toMatchObject({ total: 0, won: 0, pending: false });
    expect(versionList([3, 1, 3])).toEqual([1, 3]);
    expect(versionList('1')).toEqual([]);
  });
});

describe('referral rows and adjustments', () => {
  const row = (id: string | null) =>
    pickReferralRow({
      referrer_id: id,
      enquiries: { new: 3, existing: 1 },
      booked: { new: 2, existing: 0 },
      attended: { new: 1 },
      revenue: 5,
    });
  it('copies the counts by step and kind and drops anything else', () => {
    expect(row('a')).toEqual({
      referrerId: 'a',
      enquiries: { new: 3, existing: 1 },
      booked: { new: 2, existing: 0 },
      attended: { new: 1, existing: 0 },
    });
    expect(row(null).referrerId).toBeNull();
  });
  it('lists "no referrer" last and numbers each referrer once, table first, then adjustment-only ones', () => {
    const rows = orderReferralRows([row(null), row('b'), row('a')]);
    expect(rows.map((r) => r.referrerId)).toEqual(['b', 'a', null]);
    const adj = [
      { referrerId: 'c' as string | null },
      { referrerId: 'a' as string | null },
      { referrerId: null as string | null },
    ];
    const numbers = referrerNumbers(rows, adj);
    expect([...numbers]).toEqual([
      ['b', 1],
      ['a', 2],
      ['c', 3],
    ]);
    expect(numbers.has('')).toBe(false);
  });
  it('keeps a line it can read and drops one it cannot', () => {
    const ok = pickAdjustment({
      source_month: '2030-01-01',
      referrer_id: 'a',
      step: 'booked',
      patient_kind: 'existing',
      delta: -1,
    });
    expect(ok).toEqual({
      sourceMonth: '2030-01-01',
      referrerId: 'a',
      step: 'booked',
      kind: 'existing',
      delta: -1,
    });
    for (const bad of [
      { step: 'paid', patient_kind: 'new', delta: 1 },
      { step: 'booked', patient_kind: 'child', delta: 1 },
      { step: 'booked', patient_kind: 'new', delta: 0 },
      { step: 'booked', patient_kind: 'new', delta: 1.5 },
      { step: 'booked', patient_kind: 'new', delta: '1' },
    ]) {
      expect(pickAdjustment({ source_month: '2030-01-01', referrer_id: null, ...bad })).toBeNull();
    }
  });
  it('orders adjustment lines by source month, then referrer number, no referrer last', () => {
    const numbers = new Map([
      ['a', 1],
      ['b', 2],
    ]);
    const line = (sourceMonth: string, referrerId: string | null) =>
      ({ sourceMonth, referrerId, step: 'booked', kind: 'new', delta: 1 }) as const;
    const out = orderAdjustments(
      [line('2030-02-01', null), line('2030-01-01', 'b'), line('2030-02-01', 'a'), line('2030-01-01', 'a')],
      numbers,
    );
    expect(out.map((l) => `${l.sourceMonth}/${l.referrerId}`)).toEqual([
      '2030-01-01/a',
      '2030-01-01/b',
      '2030-02-01/a',
      '2030-02-01/null',
    ]);
  });
});

describe('queues', () => {
  it('a queue that is not available has no count, however the answer says', () => {
    expect(
      pickQueue({ key: 'import_review', status: 'not_available', count: 0, capped: true, oldest_at: 'x' }),
    ).toEqual({
      key: 'import_review',
      status: 'not_available',
      count: null,
      capped: false,
      oldestAt: null,
    });
  });
  it('a real zero stays a zero; a missing count is not turned into one', () => {
    expect(pickQueue({ key: 'missing', status: 'ok', count: 0, capped: false, oldest_at: null }).count).toBe(
      0,
    );
    expect(pickQueue({ key: 'missing', status: 'ok', count: null }).count).toBeNull();
    expect(pickQueue({ key: 'missing', status: 'ok', count: 50, capped: true }).capped).toBe(true);
  });
  it('an unknown key is kept under no key, after the known ones in the fixed order', () => {
    const q = (key: string) => pickQueue({ key, status: 'ok', count: 1, capped: false, oldest_at: null });
    const out = orderQueues([
      q('brand_new'),
      q('import_review'),
      q('needs_attention'),
      q('dead_tenant_admin'),
    ]);
    expect(out.map((x) => x.key)).toEqual(['needs_attention', 'dead_tenant_admin', 'import_review', null]);
    expect(QUEUE_KEYS).toHaveLength(10);
  });
  it('says how old in the largest whole unit; a time under 45 seconds is now', () => {
    const now = Date.parse('2030-03-10T12:00:00Z');
    expect(ageOf('2030-03-10T11:59:40Z', now)).toEqual({ unit: 'second', value: 0 });
    expect(ageOf('2030-03-10T11:30:00Z', now)).toEqual({ unit: 'minute', value: -30 });
    expect(ageOf('2030-03-10T09:00:00Z', now)).toEqual({ unit: 'hour', value: -3 });
    expect(ageOf('2030-03-07T12:00:00Z', now)).toEqual({ unit: 'day', value: -3 });
    expect(ageOf('not a date', now)).toBeNull();
  });
});

describe('workflow rows', () => {
  const r = (over: Record<string, unknown>) =>
    pickWorkflowRow({
      period: '2030-03-01',
      workflow_id: 'w1',
      workflow_name: 'Reminder',
      workflow_version: 1,
      state: 'completed',
      reason: null,
      origin: 'automation',
      chain_depth: 0,
      runs: 5,
      ...over,
    });
  it('adds up rows that differ only by chain depth', () => {
    const groups = groupWorkflows([r({ chain_depth: 0, runs: 5 }), r({ chain_depth: 1, runs: 2 })]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.rows).toHaveLength(1);
    expect(groups[0]?.rows[0]?.runs).toBe(7);
  });
  it('lists named workflows first by name, then the unnamed ones numbered in id order, and never shows an id', () => {
    const groups = groupWorkflows([
      r({ workflow_id: 'zz', workflow_name: null }),
      r({ workflow_id: 'b', workflow_name: 'Recall' }),
      r({ workflow_id: 'aa', workflow_name: null }),
      r({ workflow_id: 'a', workflow_name: 'Follow-up' }),
    ]);
    expect(groups.map((g) => [g.name, g.number])).toEqual([
      ['Follow-up', 0],
      ['Recall', 0],
      [null, 1],
      [null, 2],
    ]);
    expect(groups[2]?.workflowId).toBe('aa');
  });
  it('orders rows inside a workflow by month, then version', () => {
    const [g] = groupWorkflows([
      r({ period: '2030-03-01', workflow_version: 1 }),
      r({ period: '2030-01-01', workflow_version: 2, state: 'exited' }),
      r({ period: '2030-01-01', workflow_version: 1, state: 'exited' }),
    ]);
    expect(g?.rows.map((x) => `${x.period}/${x.version}`)).toEqual([
      '2030-01-01/1',
      '2030-01-01/2',
      '2030-03-01/1',
    ]);
  });
  it('a blank name is no name and a reason is kept only when there is one', () => {
    expect(r({ workflow_name: '  ' }).name).toBeNull();
    expect(r({ reason: '' }).reason).toBeNull();
    expect(r({ reason: 'late_event' }).reason).toBe('late_event');
  });
});

describe('the address', () => {
  it('is rebuilt with from, to and month only: any other key is dropped', () => {
    const prev = params({
      from: '2030-01-01',
      to: '2030-03-01',
      month: '2029-11-01',
      x: '1',
      name: 'Test Person',
    });
    expect(addressParams(prev, { month: '2029-10-01' })).toEqual({
      from: '2030-01-01',
      to: '2030-03-01',
      month: '2029-10-01',
    });
    expect(addressParams(prev, { from: '2029-12-01', to: '2030-02-01' })).toEqual({
      from: '2029-12-01',
      to: '2030-02-01',
      month: '2029-11-01',
    });
    expect(Object.keys(addressParams(prev, {})).sort()).toEqual(['from', 'month', 'to']);
  });
  it('keeps nothing that is not a valid range or month', () => {
    expect(addressParams(params({ from: 'x', to: '2030-03-01', month: '<b>', q: 'a' }), {})).toEqual({});
    expect(addressParams(params({ from: '2030-03-01', to: '2030-01-01' }), {})).toEqual({});
    expect(addressParams(params({ q: 'a' }), { month: '2029-11-01' })).toEqual({ month: '2029-11-01' });
  });
});

describe('queue links', () => {
  it('the four sync queues open the Needs attention screen on their own tab, stuck leads open both lists; the others have no link', () => {
    expect(queueLink('needs_attention')).toBe('/integrations/attention?tab=decision');
    expect(queueLink('missing')).toBe('/integrations/attention?tab=missing');
    expect(queueLink('possible_rebooking')).toBe('/integrations/attention?tab=rebooking');
    expect(queueLink('sync_other')).toBe('/integrations/attention');
    expect(queueLink('lead_attention')).toBe('/integrations/incoming?tab=attention');
    for (const key of [
      'unmapped_answers',
      'unresolved_identity',
      'dead_clinic_needs_attention',
      'dead_tenant_admin',
      'import_review',
    ] as const) {
      expect(queueLink(key)).toBeNull();
    }
    expect(queueLink(null)).toBeNull();
  });
  it('a queue with no known key is not drawn', () => {
    expect(isKnownQueue(pickQueue({ key: 'brand_new', status: 'ok', count: 1 }))).toBe(false);
    expect(isKnownQueue(pickQueue({ key: 'missing', status: 'ok', count: 1 }))).toBe(true);
  });
});
