// M16-11b: the words of the ad-result module (PADR-101), one list each, shared by the commands, the export and the tests.
import type { AuditInput } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';

export const AD_PLATFORMS = ['meta', 'google'] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];
/** `whatsapp`: a lead from a WhatsApp ad (Meta only); `main`: every other lead */
export const AD_CHANNELS = ['main', 'whatsapp'] as const;
export type AdChannel = (typeof AD_CHANNELS)[number];
export const AD_MODES = ['off', 'test', 'live'] as const;
export type AdMode = (typeof AD_MODES)[number];
/** No code knows a stage name: "contacted" or "qualified" are `stage_entered` with the business's own stage. */
export const AD_RULE_EVENTS = [
  'lead_received',
  'stage_entered',
  'visit_booked',
  'visit_attended',
  'won',
] as const;
export type AdRuleEvent = (typeof AD_RULE_EVENTS)[number];
export const AD_VALUE_MODES = ['none', 'fixed', 'field'] as const;
export type AdValueMode = (typeof AD_VALUE_MODES)[number];

export const AD_RESULT_FINAL_STATES = ['accepted', 'tested', 'refused', 'not_sent', 'unknown'] as const;
export const AD_RESULT_STATES = ['waiting', 'sending', 'checking', ...AD_RESULT_FINAL_STATES] as const;
export type AdResultState = (typeof AD_RESULT_STATES)[number];
/** the states that still may send (or still wait for the platform's answer) */
export const AD_RESULT_OPEN_STATES = ['waiting', 'sending', 'checking'] as const;

/**
 * Why a result was not sent (`not_sent`), was refused (`refused`: `platform_refused`, with the platform's code) or is not known
 * (`unknown`). Every row that is not sent has one. The list of TASKS-M16 plus `platform_refused`, `no_answer` (a request with no
 * answer that may not be repeated) and `no_result_key` (a lead from before result seeds: nothing is made up).
 */
export const AD_RESULT_REASONS = [
  'no_click_id',
  'opted_out',
  'switched_off',
  'too_old',
  'before_live',
  'erased',
  'restored',
  'imported',
  'platform_blocked',
  'platform_refused',
  'corrected',
  'automation_stage',
  'no_answer',
  'no_result_key',
] as const;
export type AdResultReason = (typeof AD_RESULT_REASONS)[number];

/** A row that was never tried and ended with one of these may open again when the event happens again (plan 4.4). */
export const AD_RESULT_REOPENABLE = ['corrected', 'automation_stage', 'no_click_id'] as const;

/** What a command of this module needs: the business's transaction, the platform clock and who acts (for the audit). */
export interface AdResultCtx {
  tx: TenantTx;
  clock: Clock;
  actor: Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;
  /** M16-12a: wakes the sender of a platform in this transaction (a connection made or healthy again); absent: nobody is woken */
  wake?: AdResultWake | undefined;
}

/** M16-12a: queues the sender of a platform for `at` in the caller's transaction (sender.ts, `adResultWakeOf`). */
export type AdResultWake = (tx: TenantTx, platform: AdPlatform, at: Date) => Promise<void>;

export const isAdPlatform = (v: unknown): v is AdPlatform => AD_PLATFORMS.includes(v as AdPlatform);
export const isAdChannel = (v: unknown): v is AdChannel => AD_CHANNELS.includes(v as AdChannel);
