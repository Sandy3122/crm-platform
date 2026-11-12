// The bodies of the status actions that need a rule (M1-18c2), without React so they run in plain node
// (status-rules.test.ts). Relative imports only.
import type { StageInfo } from './stage-lookup';

export type StageMove =
  | { ok: true; body: { stage_id: string; lost_reason_id?: string; expected_version?: number } }
  | { ok: false; field: 'stage_id' | 'lost_reason_id'; problem: 'stage' | 'reason' };

/**
 * POST /v1/inquiries/{id}/stage. A lost stage needs a lost reason (422 `lost_reason_required` otherwise) and any
 * other stage refuses one (422 `lost_reason_not_allowed`), so the reason is sent for a lost stage only. The fence is
 * `expected_version` in the body (no If-Match); with no version known it is left out, never sent as 0.
 */
export function stageMoveBody(
  stage: Pick<StageInfo, 'id' | 'category'> | undefined,
  lostReasonId: string | null,
  version: number | undefined,
): StageMove {
  if (!stage) return { ok: false, field: 'stage_id', problem: 'stage' };
  if (stage.category === 'lost' && !lostReasonId)
    return { ok: false, field: 'lost_reason_id', problem: 'reason' };
  return {
    ok: true,
    body: {
      stage_id: stage.id,
      ...(stage.category === 'lost' && lostReasonId ? { lost_reason_id: lostReasonId } : {}),
      ...(version !== undefined ? { expected_version: version } : {}),
    },
  };
}

export type CloseDeal =
  | { ok: true; body: { outcome: 'won' | 'lost'; lost_reason?: string } }
  | { ok: false; problem: 'outcome' | 'reason' };

/** POST /v1/deals/{id}/close: lost needs the reason's code, won refuses one. */
export function closeDealBody(outcome: 'won' | 'lost' | null, reasonCode: string | null): CloseDeal {
  if (!outcome) return { ok: false, problem: 'outcome' };
  if (outcome === 'won') return { ok: true, body: { outcome: 'won' } };
  if (!reasonCode) return { ok: false, problem: 'reason' };
  return { ok: true, body: { outcome: 'lost', lost_reason: reasonCode } };
}

/**
 * The Deal's `lost_reason` must be a code (`^[a-z][a-z0-9_.:-]{0,63}$`, deal/commands.ts CODE). A lead lost reason's
 * key is `^[a-z][a-z0-9_]{0,63}$` (inquiry/settings.ts KEY), which always fits; this is the check that keeps a key
 * that somehow did not from being offered, since the server would refuse it.
 */
export const isDealReasonCode = (key: string): boolean => /^[a-z][a-z0-9_.:-]{0,63}$/.test(key);
