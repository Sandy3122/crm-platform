// What the Contact's sharing panel says and offers, from the one answer the server gives (M16-11a part 2). Synthetic data only.
import { describe, expect, it } from 'vitest';
import {
  type AdSharing,
  answerKey,
  changedMeanwhile,
  type Entry,
  offered,
  readOnly,
  sinceEntry,
  sourceOf,
  waitingYes,
  yesKeptBehindOptOut,
  yesKind,
} from './ad-sharing-rules';

let n = 0;
const entry = (choice: Entry['choice'], at: string, over: Partial<Entry> = {}): Entry => ({
  id: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  choice,
  source: 'staff',
  recorded_at: at,
  confirmed: true,
  ...over,
});
const answer = (
  state: AdSharing['state'],
  reason: AdSharing['reason'],
  history: Entry[] = [],
): AdSharing => ({
  contact_id: '00000000-0000-4000-8000-0000000000ff',
  state,
  reason,
  history,
  can_record: true,
});

describe('since when, from where', () => {
  it('is the newest record that counts and says what the answer says', () => {
    const no = entry('no', '2026-12-02T10:00:00.000Z', { source: 'website_form' });
    const older = entry('yes', '2026-11-01T10:00:00.000Z');
    expect(sinceEntry(answer('no', 'own_choice', [no, older]))).toBe(no);
  });
  it('skips a yes that never counted', () => {
    const waiting = entry('yes', '2026-12-03T10:00:00.000Z', { confirmed: false, source: 'webhook' });
    const no = entry('no', '2026-12-02T10:00:00.000Z');
    expect(sinceEntry(answer('no', 'own_choice', [waiting, no]))).toBe(no);
  });
  it('is nothing for no record, an opt-out from messages or a hold', () => {
    expect(sinceEntry(answer('none', null))).toBeNull();
    expect(
      sinceEntry(answer('no', 'marketing_opt_out', [entry('no', '2026-12-02T10:00:00.000Z')])),
    ).toBeNull();
    expect(sinceEntry(answer('no', 'held', [entry('no', '2026-12-02T10:00:00.000Z')]))).toBeNull();
  });
});

describe('a yes that waits', () => {
  const no = entry('no', '2026-12-01T10:00:00.000Z');
  it('is told while the answer is no and nobody confirmed a yes since', () => {
    const waiting = entry('yes', '2026-12-03T10:00:00.000Z', { confirmed: false, source: 'meta_lead_form' });
    expect(waitingYes(answer('no', 'own_choice', [waiting, no]))).toBe(waiting);
  });
  it('is not told once staff recorded a yes after it', () => {
    const waiting = entry('yes', '2026-12-03T10:00:00.000Z', { confirmed: false });
    const staff = entry('yes', '2026-12-04T10:00:00.000Z');
    expect(waitingYes(answer('yes', 'own_choice', [staff, waiting, no]))).toBeNull();
    // even if the answer were still no for another reason, a later counted yes settles it
    expect(waitingYes(answer('no', 'marketing_opt_out', [staff, waiting, no]))).toBeNull();
  });
  it('is not told when there is none', () => {
    expect(waitingYes(answer('no', 'own_choice', [no]))).toBeNull();
  });
});

describe('a yes behind an opt-out from messages or a hold', () => {
  it('is told only while the answer is no for that reason and the newest counted record is a yes', () => {
    const yes = entry('yes', '2026-12-03T10:00:00.000Z');
    expect(yesKeptBehindOptOut(answer('no', 'marketing_opt_out', [yes]))).toBe(yes);
    expect(yesKeptBehindOptOut(answer('no', 'held', [yes]))).toBe(yes);
    expect(yesKeptBehindOptOut(answer('yes', 'own_choice', [yes]))).toBeNull();
    const no = entry('no', '2026-12-04T10:00:00.000Z');
    expect(yesKeptBehindOptOut(answer('no', 'marketing_opt_out', [no, yes]))).toBeNull();
  });
});

describe('which records staff can add', () => {
  it('offers both when there is no record', () => {
    expect(offered(answer('none', null))).toEqual({ no: true, yes: true });
  });
  it('does not repeat what the own newest record says', () => {
    expect(offered(answer('yes', 'own_choice'))).toEqual({ no: true, yes: false });
    expect(offered(answer('no', 'own_choice'))).toEqual({ no: false, yes: true });
  });
  it('still offers a no while the no comes from an opt-out or a hold, and a yes to record', () => {
    expect(offered(answer('no', 'marketing_opt_out'))).toEqual({ no: true, yes: true });
    expect(offered(answer('no', 'held'))).toEqual({ no: true, yes: true });
  });
  it('offers nothing unless the server says the caller may record', () => {
    const { can_record: _flag, ...silent } = answer('none', null);
    const no = { ...silent, can_record: false };
    expect(offered(silent)).toEqual({ no: false, yes: false });
    expect(offered(no)).toEqual({ no: false, yes: false });
    expect(readOnly(no)).toBe(true);
    expect(readOnly(silent)).toBe(false);
    expect(readOnly(answer('none', null))).toBe(false);
  });
});

describe('what recording a yes does', () => {
  it('counts once a hold or an opt-out ends, and lifts an opt-out kept from a removed phone or e-mail', () => {
    expect(yesKind(answer('no', 'held'), false)).toBe('held');
    expect(
      yesKind(answer('no', 'marketing_opt_out', [entry('yes', '2026-12-02T10:00:00.000Z')]), false),
    ).toBe('opt_out');
    const kept = entry('no', '2026-12-03T10:00:00.000Z', { source: 'point_removed' });
    expect(yesKind(answer('no', 'marketing_opt_out', [kept]), false)).toBe('removed_point');
  });
  it('confirms a waiting yes, and is plain otherwise', () => {
    expect(yesKind(answer('no', 'own_choice', [entry('no', '2026-12-02T10:00:00.000Z')]), true)).toBe(
      'confirming',
    );
    expect(yesKind(answer('none', null), false)).toBe('plain');
  });
});

describe('somebody changed it first', () => {
  const a = entry('no', '2026-12-01T10:00:00.000Z');
  it('sees a new record, a new state and a new reason', () => {
    const shown = answer('no', 'own_choice', [a]);
    expect(changedMeanwhile(shown, answer('no', 'own_choice', [a]))).toBe(false);
    expect(
      changedMeanwhile(shown, answer('yes', 'own_choice', [entry('yes', '2026-12-02T10:00:00.000Z'), a])),
    ).toBe(true);
    expect(changedMeanwhile(shown, answer('no', 'marketing_opt_out', [a]))).toBe(true);
    expect(answerKey(answer('none', null))).toBe('none||');
  });
});

describe('sources', () => {
  it('knows the codes the server writes and calls the rest other', () => {
    for (const s of ['staff', 'api', 'merge', 'point_removed', 'meta_lead_form', 'website_form', 'webhook'])
      expect(sourceOf(s)).toBe(s);
    expect(sourceOf('something_new')).toBe('other');
  });
});
