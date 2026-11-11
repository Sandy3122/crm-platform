// Synthetic stage moves and lost reasons for the Lead specs (M1-18b). Invented ids only. The shared id helper has
// no kind for these, so they get their own prefixes here (valid UUIDs, readable in a failing test).
import type { components } from '../../src/api/schema.gen';

type S = components['schemas'];

const uid = (prefix: string, n: number): string =>
  `01900000-0000-7000-8000-${prefix}${String(n).padStart(10, '0')}`;

export const lostReasonId = (n = 1): string => uid('a1', n);
export const stageChangeId = (n = 1): string => uid('a2', n);

/** One row of GET /v1/inquiries/{id}/stage-history: ids, an outcome and a time only. */
export function stageChange(n: number, over: Partial<S['InquiryStageChange']> = {}): S['InquiryStageChange'] {
  return {
    id: stageChangeId(n),
    from_stage_id: null,
    to_stage_id: uid('b0', 1),
    outcome: 'open',
    outcome_reason: null,
    lost_reason_id: null,
    origin: 'api',
    changed_at: '2030-03-01T08:00:00.000Z',
    ...over,
  };
}

export function lostReason(n = 1, label = `Test reason ${n}`): S['InquiryLostReason'] {
  return { id: lostReasonId(n), key: `reason_${n}`, label, retired_at: null, version: 1 };
}
