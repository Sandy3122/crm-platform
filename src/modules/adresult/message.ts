// M16-12a part 2 (plan 5.1, 5.7): the message of one result, built from the facts `checkBeforeSending` read, in memory only. It
// goes through the port's closed type (`checkAdResultMessage`): the event id, the target, the time, the one platform id, the value
// when the rule has one, and "granted" only when the person said yes to sharing. Never a name, a phone, an e-mail, a note, a stage
// name or one of our own ids. M16-12a part 2b: the hashed phone and e-mail (made by `hashedKeysOf` right before the request) are
// added when given: with a click id, or alone (hash-only, `match_keys`).
import {
  type AdResultMessage,
  adResultMessageProblem,
  checkAdResultMessage,
  type PlatformIdKind,
} from '../../platform/adresults/index.ts';
import type { AdClickIdKind, SendFacts } from './checks.ts';
import type { HashedKeys } from './match-keys.ts';

/**
 * T1 checks the closed type before the hashes exist: a hash-only message is checked with this stand-in hash (not personal data),
 * and built again with the real hashes in T2.
 */
export const STAND_IN_HASHES: HashedKeys = { phoneSha256: '0'.repeat(64) };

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
  if (facts.sent !== undefined)
    return facts.sent && { value: facts.sent.value, currency: facts.sent.currency };
  const { rule } = facts;
  if (rule.valueMode === 'none' || !rule.currency) return null;
  const n = rule.valueMode === 'fixed' ? Number(rule.valueAmount) : fieldNumber;
  if (n === null || !Number.isFinite(n) || n < 0) return null;
  return { value: Math.round(n * 100) / 100, currency: rule.currency };
}

/** The message of one result; throws AdResultsError('invalid_message') when something does not fit the closed type. */
export function buildAdResultMessage(
  facts: SendFacts,
  fieldNumber: number | null = null,
  hashes: HashedKeys = {},
): AdResultMessage {
  return checkAdResultMessage(messageInput(facts, fieldNumber, hashes));
}

function messageInput(
  facts: SendFacts,
  fieldNumber: number | null,
  hashes: HashedKeys = {},
): Record<string, unknown> {
  const value = adResultValue(facts, fieldNumber);
  const key = facts.clickId;
  return {
    eventId: facts.eventId,
    target: facts.result.target,
    eventTime: facts.result.occurredAt,
    ...(key.kind === 'match_keys' ? {} : { [PLATFORM_ID_KIND_OF[key.kind]]: key.value }),
    ...(hashes.phoneSha256 ? { phoneSha256: hashes.phoneSha256 } : {}),
    ...(hashes.emailSha256 ? { emailSha256: hashes.emailSha256 } : {}),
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
  const p = adResultMessageProblem(
    messageInput(facts, fieldNumber, facts.clickId.kind === 'match_keys' ? STAND_IN_HASHES : {}),
  );
  return p === 'platform_id' ? 'no_click_id' : p === 'event_id' ? 'no_result_key' : null;
}
