// M16-12a part 2 (plan 5.1, 5.7): the message of one result, built from the facts `checkBeforeSending` read, in memory only. It
// goes through the port's closed type (`checkAdResultMessage`): the event id, the target, the time, the one platform id, the value
// when the rule has one, and "granted" only when the person said yes to sharing. Never a name, a phone, an e-mail, a note, a stage
// name or one of our own ids. The hashed phone and e-mail come with M16-12a part 2b.
import {
  type AdResultMessage,
  adResultMessageProblem,
  checkAdResultMessage,
  type PlatformIdKind,
} from '../../platform/adresults/index.ts';
import type { AdClickIdKind, SendFacts } from './checks.ts';

/** The port's name of each kind of id the record knows. */
export const PLATFORM_ID_KIND_OF: Readonly<Record<AdClickIdKind, PlatformIdKind>> = {
  meta_lead_id: 'metaLeadId',
  fbc: 'fbc',
  gclid: 'gclid',
  gbraid: 'gbraid',
  wbraid: 'wbraid',
  ctwa_clid: 'ctwaClid',
};

/**
 * The value of the result: the rule's fixed amount, or the number the lead holds in the rule's field (read at sending; empty means
 * no value), always with the rule's currency. None when the rule has none.
 */
export function adResultValue(
  facts: SendFacts,
  fieldNumber: number | null,
): { value: number; currency: string } | null {
  const { rule } = facts;
  if (rule.valueMode === 'none' || !rule.currency) return null;
  const n = rule.valueMode === 'fixed' ? Number(rule.valueAmount) : fieldNumber;
  if (n === null || !Number.isFinite(n) || n < 0) return null;
  return { value: Math.round(n * 100) / 100, currency: rule.currency };
}

/** The message of one result; throws AdResultsError('invalid_message') when something does not fit the closed type. */
export function buildAdResultMessage(facts: SendFacts, fieldNumber: number | null = null): AdResultMessage {
  return checkAdResultMessage(messageInput(facts, fieldNumber));
}

function messageInput(facts: SendFacts, fieldNumber: number | null): Record<string, unknown> {
  const value = adResultValue(facts, fieldNumber);
  return {
    eventId: facts.eventId,
    target: facts.result.target,
    eventTime: facts.result.occurredAt,
    [PLATFORM_ID_KIND_OF[facts.clickId.kind]]: facts.clickId.value,
    ...(value ? { value: value.value, currency: value.currency } : {}),
    ...(facts.sharing === 'yes' ? { consent: 'granted' as const } : {}),
  };
}

/**
 * The truthful reason for a message that does not fit: `no_click_id` when the id is missing or not in its form, `no_result_key`
 * when the event id is; null when it is another part (the target, the time or the value: no reason of 000092 says that), and
 * then the row is not ended but waits (it ends `too_old` at the latest) while operations are told.
 */
export function misfitReason(
  facts: SendFacts,
  fieldNumber: number | null,
): 'no_click_id' | 'no_result_key' | null {
  const p = adResultMessageProblem(messageInput(facts, fieldNumber));
  return p === 'platform_id' ? 'no_click_id' : p === 'event_id' ? 'no_result_key' : null;
}
