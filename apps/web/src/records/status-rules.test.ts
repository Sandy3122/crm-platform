// M1-18c2: the rules of the status actions that have a body to build. Plain node: relative imports only.
// - Stage change (POST /v1/inquiries/{id}/stage): a lost stage needs a lost reason, any other stage must not send
//   one; the version fence is `expected_version` in the body, never If-Match.
// - Deal close (POST /v1/deals/{id}/close): won sends no reason, lost sends the reason's code.
import { describe, expect, it } from 'vitest';
import { closeDealBody, isDealReasonCode, stageMoveBody } from './status-rules';

const open = { id: 's-open', label: 'Open', category: 'open' as const };
const won = { id: 's-won', label: 'Won', category: 'won' as const };
const lost = { id: 's-lost', label: 'Lost', category: 'lost' as const };

describe('stageMoveBody', () => {
  it('an open or won stage sends the stage and the version, and no reason (even if one was picked earlier)', () => {
    expect(stageMoveBody(open, 'r-1', 4)).toEqual({
      ok: true,
      body: { stage_id: 's-open', expected_version: 4 },
    });
    expect(stageMoveBody(won, null, 4)).toEqual({
      ok: true,
      body: { stage_id: 's-won', expected_version: 4 },
    });
  });
  it('a lost stage sends the reason', () => {
    expect(stageMoveBody(lost, 'r-1', 4)).toEqual({
      ok: true,
      body: { stage_id: 's-lost', lost_reason_id: 'r-1', expected_version: 4 },
    });
  });
  it('a lost stage without a reason is refused in the form, nothing is sent', () => {
    expect(stageMoveBody(lost, null, 4)).toEqual({ ok: false, field: 'lost_reason_id', problem: 'reason' });
  });
  it('no stage chosen is refused', () => {
    expect(stageMoveBody(undefined, null, 4)).toEqual({ ok: false, field: 'stage_id', problem: 'stage' });
  });
  it('without a version nothing can be fenced: the field is left out, never sent as 0 or null', () => {
    expect(stageMoveBody(open, null, undefined)).toEqual({ ok: true, body: { stage_id: 's-open' } });
  });
});

describe('closeDealBody', () => {
  it('won sends the outcome only', () => {
    expect(closeDealBody('won', 'price')).toEqual({ ok: true, body: { outcome: 'won' } });
  });
  it('lost sends the outcome and the reason code', () => {
    expect(closeDealBody('lost', 'price')).toEqual({
      ok: true,
      body: { outcome: 'lost', lost_reason: 'price' },
    });
  });
  it('lost without a reason is refused in the dialog, nothing is sent', () => {
    expect(closeDealBody('lost', null)).toEqual({ ok: false, problem: 'reason' });
  });
  it('no outcome chosen is refused', () => {
    expect(closeDealBody(null, null)).toEqual({ ok: false, problem: 'outcome' });
  });
});

describe('isDealReasonCode: a lead lost-reason key always fits the deal reason code', () => {
  it('accepts every key the lead settings allow (lowercase start, letters, digits, underscore, up to 64)', () => {
    for (const key of ['price', 'no_answer', 'a', `a${'b'.repeat(63)}`, 'chose_2nd_clinic'])
      expect(isDealReasonCode(key)).toBe(true);
  });
  it('refuses what the server would: an upper-case or digit start, a space, more than 64', () => {
    for (const key of ['Price', '1st', 'no answer', `a${'b'.repeat(64)}`, ''])
      expect(isDealReasonCode(key)).toBe(false);
  });
});
