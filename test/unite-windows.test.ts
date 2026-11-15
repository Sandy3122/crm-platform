// M3-06 (pure part): the polling windows, jitter and splitting (PADR-046, PADR-022). No database.
import { describe, expect, it } from 'vitest';
import {
  FIRST_RUN_JITTER_CAP_MS,
  firstDueAt,
  jitterMs,
  localParts,
  nextDueAt,
  splitWindow,
  WINDOW_KINDS,
  WINDOWS,
  windowRange,
} from '../src/platform/unite/windows.ts';

const LOC_A = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const LOC_B = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';

describe('windows', () => {
  it('match the launch values of PADR-046 (confirmed in 08:410)', () => {
    expect(WINDOWS.near).toMatchObject({ fromDays: 0, toDays: 14, everyMs: 5 * 60_000 });
    expect(WINDOWS.recent).toMatchObject({ fromDays: -7, toDays: 0, everyMs: 30 * 60_000 });
    expect(WINDOWS.far).toMatchObject({ fromDays: 15, toDays: 180, everyMs: 60 * 60_000 });
    expect(WINDOWS.nightly).toMatchObject({ fromDays: -30, toDays: 365, everyMs: 86_400_000 });
    expect(WINDOWS.sweep).toMatchObject({ fromDays: -30, toDays: 365, firstAfterMs: 43_200_000 });
    expect(WINDOW_KINDS).toHaveLength(5);
  });

  it('are written in the Location calendar: Dubai is a day ahead of Los Angeles in the evening', () => {
    const now = new Date('2026-06-02T22:30:00Z'); // 02:30 on 3 June in Dubai (UTC+4), 15:30 on 2 June in Los Angeles
    expect(localParts(now, 'Asia/Dubai')).toEqual({ date: '2026-06-03', time: '02:30' });
    expect(localParts(now, 'America/Los_Angeles')).toEqual({ date: '2026-06-02', time: '15:30' });
    expect(windowRange('near', now, 'Asia/Dubai')).toEqual({
      from: '2026-06-03 00:00',
      to: '2026-06-17 23:59',
    });
    expect(windowRange('near', now, 'America/Los_Angeles')).toEqual({
      from: '2026-06-02 00:00',
      to: '2026-06-16 23:59',
    });
  });

  it('cover recent, far and the wide windows, across a month and a year end', () => {
    const now = new Date('2026-12-28T10:00:00Z');
    expect(windowRange('recent', now, 'Asia/Kolkata')).toEqual({
      from: '2026-12-21 00:00',
      to: '2026-12-28 23:59',
    });
    expect(windowRange('far', now, 'Asia/Kolkata')).toEqual({
      from: '2027-01-12 00:00',
      to: '2027-06-26 23:59',
    });
    expect(windowRange('nightly', now, 'Asia/Kolkata')).toEqual({
      from: '2026-11-28 00:00',
      to: '2027-12-28 23:59',
    });
  });

  it('near and far do not overlap and leave no gap with recent (day 0 to 14, 15 to 180): the gap is the 14 to 15 day edge', () => {
    // near ends on day 14 at 23:59; far starts on day 15 at 00:00: contiguous in whole days
    const now = new Date('2026-06-02T08:00:00Z');
    const near = windowRange('near', now, 'Asia/Dubai');
    const far = windowRange('far', now, 'Asia/Dubai');
    expect(near.to).toBe('2026-06-16 23:59');
    expect(far.from).toBe('2026-06-17 00:00');
  });
});

describe('jitter', () => {
  it('is stable for a Location and window, differs between Locations, and stays under 10% of the interval', () => {
    for (const kind of WINDOW_KINDS) {
      const a = jitterMs(LOC_A, kind);
      expect(jitterMs(LOC_A, kind)).toBe(a);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThan(WINDOWS[kind].everyMs * 0.1);
    }
    const offsets = new Set(
      [LOC_A, LOC_B, `${LOC_A.slice(0, -1)}d`, `${LOC_A.slice(0, -1)}e`].map((l) => jitterMs(l, 'near')),
    );
    expect(offsets.size).toBeGreaterThan(1); // Locations are spread, not all at the same second
  });

  it('the next poll is one interval plus the jitter after the last; the first poll of the sweep waits half a day', () => {
    const t = new Date('2026-06-02T08:00:00Z');
    expect(nextDueAt('near', t, LOC_A).getTime()).toBe(t.getTime() + 300_000 + jitterMs(LOC_A, 'near'));
    expect(firstDueAt('sweep', t, LOC_A).getTime()).toBe(
      t.getTime() + 43_200_000 + Math.min(jitterMs(LOC_A, 'sweep'), FIRST_RUN_JITTER_CAP_MS),
    );
    // a first run never waits hours: the jitter is capped, and the nightly window (the longest range) runs first
    for (const loc of [LOC_A, LOC_B]) {
      const nightly = firstDueAt('nightly', t, loc).getTime() - t.getTime();
      expect(nightly).toBeLessThanOrEqual(FIRST_RUN_JITTER_CAP_MS);
      for (const kind of ['near', 'recent', 'far'] as const)
        expect(firstDueAt(kind, t, loc).getTime() - t.getTime()).toBeGreaterThanOrEqual(60_000);
    }
  });
});

describe('splitting an oversized window (the vendor list takes whole days only)', () => {
  it('two halves of whole days that together cover the window exactly, with no day in both', () => {
    expect(splitWindow('2026-06-01 00:00', '2026-06-03 23:59')).toEqual([
      { from: '2026-06-01 00:00', to: '2026-06-01 23:59' },
      { from: '2026-06-02 00:00', to: '2026-06-03 23:59' },
    ]);
    expect(splitWindow('2026-06-01 00:00', '2026-06-02 23:59')).toEqual([
      { from: '2026-06-01 00:00', to: '2026-06-01 23:59' },
      { from: '2026-06-02 00:00', to: '2026-06-02 23:59' },
    ]);
  });

  it('splits again and again down to single days, then refuses', () => {
    let pieces: { from: string; to: string }[] = [{ from: '2026-06-01 00:00', to: '2026-06-09 23:59' }];
    for (let i = 0; i < 6; i++) pieces = pieces.flatMap((p) => splitWindow(p.from, p.to) ?? [p]);
    // every day from the 1st to the 9th is in exactly one piece, and each piece is one day
    expect(pieces.map((p) => p.from.slice(0, 10))).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
      '2026-06-04',
      '2026-06-05',
      '2026-06-06',
      '2026-06-07',
      '2026-06-08',
      '2026-06-09',
    ]);
    for (const p of pieces) expect(p.to.slice(0, 10)).toBe(p.from.slice(0, 10));
    expect(splitWindow('2026-06-01 00:00', '2026-06-01 23:59')).toBeNull();
  });
});
