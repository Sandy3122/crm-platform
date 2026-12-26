// The Contact's "sharing with ad platforms" answer, read from GET /v1/contacts/{id}/ad-sharing (M16-11a part 2). Pure
// functions of that one answer: what the panel says and which choices it offers. Nothing here calls the server.
//
// The server decides the answer (`state`, `reason`); the history only explains it. A person's own newest record decides
// (`own_choice`), unless an opt-out from marketing messages stands (`marketing_opt_out`: of the person, of a phone or e-mail
// of theirs, or of somebody who shares it) or a retention hold does (`held`; only people who may see holds ever read it, for
// everybody else the person is not found).
// A "yes" that a form, a Meta lead or a webhook sent while the person's answer was "no" is kept unconfirmed
// (`confirmed: false`): it never decides, and staff confirm it by recording a "yes".
import type { components } from '@/api/schema.gen';

/** the answer, and whether the caller may record a choice (from the `Allow` header of the GET, ad-sharing-data.ts) */
export type AdSharing = components['schemas']['ContactAdSharing'] & { can_record?: boolean };
export type Entry = AdSharing['history'][number];
export type Choice = Entry['choice'];

/** The newest record that counts (unconfirmed ones never do), whatever it says. The history is newest first. */
export const newestCounted = (data: AdSharing): Entry | null => data.history.find((e) => e.confirmed) ?? null;

/**
 * When the answer began, for the person's own choice only: the newest counted record that says what the answer says.
 * An opt-out or a hold has no "since" of its own here, so it says none (null).
 */
export function sinceEntry(data: AdSharing): Entry | null {
  if (data.reason !== 'own_choice' || data.state === 'none') return null;
  return data.history.find((e) => e.confirmed && e.choice === data.state) ?? null;
}

/**
 * A "yes" that is waiting: sent by a form, a lead or a webhook while the answer was "no", newer than any "yes" staff
 * recorded since. It is told once, with its source and date. Null when there is none, or the answer is not "no" any more.
 */
export function waitingYes(data: AdSharing): Entry | null {
  if (data.state !== 'no') return null;
  const waiting = data.history.find((e) => !e.confirmed && e.choice === 'yes');
  if (!waiting) return null;
  const confirmedYes = data.history.find((e) => e.confirmed && e.choice === 'yes');
  return confirmedYes && confirmedYes.recorded_at >= waiting.recorded_at ? null : waiting;
}

/**
 * A "yes" is on record but does not count, because an opt-out from marketing messages or a hold comes first.
 * The server keeps it; the panel says it so nobody wonders why the answer is still "no".
 */
export function yesKeptBehindOptOut(data: AdSharing): Entry | null {
  if (data.state !== 'no' || data.reason === 'own_choice') return null;
  const counted = newestCounted(data);
  return counted?.choice === 'yes' ? counted : null;
}

/**
 * Which records staff can add. Recording what the person's own newest record already says would only add a line to the
 * history, so it is not offered. A "no" stays offered while the "no" comes from an exclusion: it is then the person's own
 * word, and it stays when the exclusion is lifted. Nothing is offered unless the server says the caller may record.
 */
export function offered(data: AdSharing): { no: boolean; yes: boolean } {
  if (!mayRecord(data)) return { no: false, yes: false };
  const own = data.reason === 'own_choice';
  return {
    no: !(data.state === 'no' && own),
    yes: !(data.state === 'yes' && own),
  };
}

/** The server says whether the caller may record (the `Allow` header of the GET). Without it, no button is drawn. */
export const mayRecord = (data: AdSharing): boolean => data.can_record === true;

/** The server said the caller may not record: the section says so once, in a sentence. */
export const readOnly = (data: AdSharing): boolean => data.can_record === false;

export type YesKind = 'plain' | 'confirming' | 'held' | 'opt_out' | 'removed_point';

/**
 * What recording a "yes" does now, for the sentence under its button. A yes never lifts a hold or an opt-out of a phone or
 * e-mail that is still the person's; it counts once they end. The exception is the "no" kept when a phone or e-mail with an
 * opt-out left the person (source `point_removed`): a later yes lifts that one, unless another opt-out stands. When the
 * newest record that counts is that kept "no" the answer says it, otherwise the opt-out is told in words true for both.
 */
export function yesKind(data: AdSharing, waiting: boolean): YesKind {
  if (data.state === 'no' && data.reason === 'held') return 'held';
  if (data.state === 'no' && data.reason === 'marketing_opt_out') {
    const counted = newestCounted(data);
    return counted?.choice === 'no' && counted.source === 'point_removed' ? 'removed_point' : 'opt_out';
  }
  return waiting ? 'confirming' : 'plain';
}

/**
 * What the screen showed, as one string. Two answers with the same key are the same answer: a record added by somebody
 * else, or an opt-out that began or ended, changes it.
 */
export const answerKey = (data: AdSharing): string =>
  `${data.state}|${data.reason ?? ''}|${data.history[0]?.id ?? ''}`;

/** True when the answer read just now is not the one the person was looking at. */
export const changedMeanwhile = (shown: AdSharing, fresh: AdSharing): boolean =>
  answerKey(shown) !== answerKey(fresh);

/** The source codes the server writes into the history (`ad-sharing.ts`, the form processing). Anything else is "other". */
export const SOURCES = [
  'staff',
  'api',
  'merge',
  'point_removed',
  'meta_lead_form',
  'website_form',
  'webhook',
] as const;
export type Source = (typeof SOURCES)[number] | 'other';

export const sourceOf = (code: string): Source => SOURCES.find((s) => s === code) ?? 'other';
