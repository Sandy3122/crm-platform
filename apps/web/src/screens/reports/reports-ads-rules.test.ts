import { describe, expect, it } from 'vitest';
import {
  isUntagged,
  mergeLostRows,
  mergeOriginRows,
  ORIGINS,
  pickAttributionRow,
  pickLostRow,
  pickOriginRow,
} from './rows-ads';

describe('attribution rows', () => {
  it('copies the known fields only: no revenue or click id is carried', () => {
    const row = pickAttributionRow({
      period: '2030-03-01',
      location_id: 'loc',
      campaign_id: '111',
      adset_id: '222',
      ad_id: '333',
      activity: { inquiries: 6, booked: 4, attended: 3, revenue: 5 },
      cohort: { inquiries: 7, booked: 5, attended: 2 },
      pending: true,
      revenue: { AED: 987654 },
      click_id: 'abc',
    });
    expect(row).toEqual({
      period: '2030-03-01',
      locationId: 'loc',
      campaignId: '111',
      adsetId: '222',
      adId: '333',
      adName: null,
      activity: { inquiries: 6, booked: 4, attended: 3 },
      cohort: { inquiries: 7, booked: 5, attended: 2 },
      pending: true,
    });
    expect(JSON.stringify(row)).not.toContain('987654');
    expect(JSON.stringify(row)).not.toContain('abc');
  });
  it('reads a missing, empty or odd id as not known, and a missing or odd number as zero', () => {
    const row = pickAttributionRow({
      campaign_id: '',
      adset_id: 5,
      ad_id: null,
      activity: { inquiries: -1 },
    });
    expect(row).toMatchObject({
      campaignId: null,
      adsetId: null,
      adId: null,
      activity: { inquiries: 0, booked: 0, attended: 0 },
      pending: false,
    });
    expect(isUntagged(row)).toBe(true);
  });
  it('is untagged only when every level is missing', () => {
    expect(isUntagged({ campaignId: '1', adsetId: null, adId: null })).toBe(false);
    expect(isUntagged({ campaignId: null, adsetId: null, adId: '3' })).toBe(false);
  });
});

describe('lost rows', () => {
  const base = { period: '2030-03-01', location_id: 'loc', lost: 4, pending: false };
  it("takes the clinic's code as it is, or a workflow with its version", () => {
    expect(pickLostRow({ ...base, reason_key: 'too_expensive', workflow: null }).why).toEqual({
      kind: 'reason',
      key: 'too_expensive',
    });
    expect(pickLostRow({ ...base, reason_key: null, workflow: { id: 'wf-1', version: 3 } }).why).toEqual({
      kind: 'workflow',
      id: 'wf-1',
      version: 3,
    });
  });
  it('does not guess when neither or both are set', () => {
    expect(pickLostRow({ ...base, reason_key: null, workflow: null }).why).toEqual({ kind: 'unknown' });
    expect(pickLostRow({ ...base, reason_key: 'x', workflow: { id: 'wf', version: 1 } }).why).toEqual({
      kind: 'unknown',
    });
    expect(pickLostRow({ ...base, reason_key: '  ', workflow: [] }).why).toEqual({ kind: 'unknown' });
  });
  it('copies the known fields only', () => {
    const row = pickLostRow({
      ...base,
      reason_key: 'a',
      workflow: null,
      revenue: { AED: 987654 },
      label: 'Name',
    });
    expect(row).toEqual({
      period: '2030-03-01',
      locationId: 'loc',
      why: { kind: 'reason', key: 'a' },
      lost: 4,
      pending: false,
    });
  });
  it('adds up rows that read the same and orders a month: codes, workflows, then "not recorded"', () => {
    const row = (
      period: string,
      why: Parameters<typeof mergeLostRows>[0][number]['why'],
      lost: number,
      pending = false,
    ) => ({
      period,
      locationId: 'loc',
      why,
      lost,
      pending,
    });
    const out = mergeLostRows([
      row('2030-03-01', { kind: 'unknown' }, 1),
      row('2030-03-01', { kind: 'workflow', id: 'b', version: 1 }, 5),
      row('2030-03-01', { kind: 'reason', key: 'b_code' }, 2),
      row('2030-02-01', { kind: 'reason', key: 'z' }, 9),
      row('2030-03-01', { kind: 'reason', key: 'a_code' }, 3),
      row('2030-03-01', { kind: 'reason', key: 'b_code' }, 4, true),
      row('2030-03-01', { kind: 'workflow', id: 'b', version: 1 }, 1),
      row('2030-03-01', { kind: 'workflow', id: 'a', version: 2 }, 1),
      row('2030-03-01', { kind: 'unknown' }, 2),
    ]);
    expect(
      out.map((r) => [r.period, r.why.kind === 'reason' ? r.why.key : r.why.kind, r.lost, r.pending]),
    ).toEqual([
      ['2030-02-01', 'z', 9, false],
      ['2030-03-01', 'a_code', 3, false],
      ['2030-03-01', 'b_code', 6, true],
      ['2030-03-01', 'workflow', 1, false],
      ['2030-03-01', 'workflow', 6, false],
      ['2030-03-01', 'unknown', 3, false],
    ]);
    // the same code in two Locations stays two rows
    expect(
      mergeLostRows([
        {
          period: '2030-03-01',
          locationId: 'l1',
          why: { kind: 'reason', key: 'a' },
          lost: 1,
          pending: false,
        },
        {
          period: '2030-03-01',
          locationId: 'l2',
          why: { kind: 'reason', key: 'a' },
          lost: 1,
          pending: false,
        },
      ]),
    ).toHaveLength(2);
  });
});

describe('activity by origin rows', () => {
  const base = {
    period: '2030-03-01',
    location_id: 'loc',
    stage_changes: 3,
    referrer_changes: 2,
    tasks_created: 1,
  };
  it('copies the known fields only and names the origins it knows', () => {
    const row = pickOriginRow({ ...base, origin: 'restore', pending: true, revenue: 987654 });
    expect(row).toEqual({
      period: '2030-03-01',
      locationId: 'loc',
      origin: 'restore',
      stageChanges: 3,
      referrerChanges: 2,
      tasksCreated: 1,
      pending: true,
    });
    for (const o of ORIGINS) expect(pickOriginRow({ ...base, origin: o }).origin).toBe(o);
  });
  it('reads an origin it does not know, or a missing one, as "other"', () => {
    expect(pickOriginRow({ ...base, origin: 'zz' }).origin).toBe('other');
    expect(pickOriginRow({ ...base }).origin).toBe('other');
    expect(pickOriginRow({ origin: 'user' })).toMatchObject({
      stageChanges: 0,
      tasksCreated: 0,
      pending: false,
    });
  });
  it('adds the unknown origins into one "other" row per Location and month, staff first and "other" last', () => {
    const r = (o: string, loc: string, stage: number, pending = false) =>
      pickOriginRow({ ...base, location_id: loc, origin: o, stage_changes: stage, pending });
    const out = mergeOriginRows([
      r('zz_a', 'loc', 1),
      r('import', 'loc', 7),
      r('zz_b', 'loc', 2, true),
      r('user', 'loc', 5),
      r('zz_a', 'other-loc', 4),
    ]);
    expect(
      out.map((x) => [x.locationId, x.origin, x.stageChanges, x.referrerChanges, x.tasksCreated, x.pending]),
    ).toEqual([
      ['loc', 'user', 5, 2, 1, false],
      ['loc', 'import', 7, 2, 1, false],
      ['loc', 'other', 3, 4, 2, true],
      ['other-loc', 'other', 4, 2, 1, false],
    ]);
  });
});
