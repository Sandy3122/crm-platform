// A public hosted-form submission, read and checked before anything is stored (PADR-045 `05c` 299, CR-081; M5-07 pure
// part). The route (M5-07, after the key lookup policy) checks the form key, the Origin and the rate limits first, then
// calls this.
//
// The body is our own small contract, written by the embed snippet:
//   { "submission_id": "…", "elapsed_ms": 8200, "website": "", "fields": { "full_name": "…", "treatment": ["…"] },
//     "consents": { "marketing_optin": true } }
// `website` is a honeypot (hidden from people, filled by naive bots); `elapsed_ms` is the time from showing the form to
// sending it. Both come from the browser, so they stop NAIVE bots only (a script can send any `elapsed_ms`): the
// enforced rate limits are the real guard, and a server-signed render token or a captcha is the owner's decision if
// spam is seen (TASKS-M5 owner item 4; independent review M2). The embed snippet marks the honeypot
// `autocomplete="off"`, `tabindex="-1"` and `aria-hidden="true"` so people and autofill leave it empty.
// A submission caught by either check is DROPPED with the same answer as an accepted one, so a bot learns nothing;
// the route counts drops per form and reason (identifiers only) so a broken page is seen, not silent.
// `submission_id` and `elapsed_ms` are REQUIRED: without them the body is not our contract (400, visible), never a
// silent drop and never a resubmission that creates a second Inquiry (CR-081).
// M16-04: an optional `visit` (the tracking script's record, visit-envelope.ts) is read apart: nothing in it may change
// the answer to the form. A `\u0000` or half a surrogate pair is repaired (well-formed.ts), never a 500 that loses the
// lead: in a value it becomes U+FFFD; in a name it becomes `_` (answers whose repaired names meet are joined, up to 20
// values), and a name that still breaks the pattern only because of such a character is left out. Any other name outside
// the pattern stays a 400, as before.
// The answers are personal data: nothing here logs, and an error never carries a value.
import type { FormAnswer, FormCheckbox } from './form-mapping.ts';
import { readVisitEnvelope, type StoredVisit, type VisitEnvelope } from './visit-envelope.ts';
import { isWellFormed, wellFormed } from './well-formed.ts';

export const HONEYPOT_FIELD = 'website';
export const MIN_FILL_MS = 3_000;
const MAX_FIELDS = 50;
const MAX_VALUES = 20;
const MAX_VALUE_CHARS = 2_000;
const MAX_CONSENTS = 20;
const KEY = /^[a-z][a-z0-9_]{0,99}$/;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{8,100}$/;

export type HostedSubmission =
  | {
      readonly kind: 'accept';
      /** the page's own id for this submission: a resubmission with the same id creates nothing (CR-081) */
      readonly submissionId: string; // stored per form by the route: `<hosted_form_id>:<submission_id>`
      readonly answers: readonly FormAnswer[];
      readonly checkboxes: readonly FormCheckbox[];
      /** M16-04: the visit that came with it, read apart (undefined: none, or left out and counted in `visitRead`) */
      readonly visit: StoredVisit | undefined;
      readonly visitRead: VisitEnvelope;
    }
  | { readonly kind: 'drop'; readonly reason: 'honeypot' | 'too_fast' }
  /** the body is not our contract: 400, nothing stored */
  | { readonly kind: 'invalid' };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

export function readHostedSubmission(body: unknown): HostedSubmission {
  if (!isObj(body) || !isObj(body.fields)) return { kind: 'invalid' };

  // the bot checks come first: a bot's malformed extras must not tell it which check caught it
  const honeypot = body[HONEYPOT_FIELD];
  if (honeypot !== undefined && honeypot !== '' && honeypot !== null)
    return { kind: 'drop', reason: 'honeypot' };
  const elapsed = body.elapsed_ms;
  // missing or not a number: our snippet always sends it, so this is a broken page, said out loud (400)
  if (typeof elapsed !== 'number' || !Number.isFinite(elapsed)) return { kind: 'invalid' };
  if (elapsed < MIN_FILL_MS) return { kind: 'drop', reason: 'too_fast' };

  if (typeof body.submission_id !== 'string' || !SUBMISSION_ID.test(body.submission_id))
    return { kind: 'invalid' };
  const submissionId = body.submission_id;

  const read = readFormAnswers(body.fields, body.consents);
  if (!read) return { kind: 'invalid' };
  // after the answers are known to be our contract: a visit never turns a good form into a 400
  const visitRead = readVisitEnvelope(body.visit);
  return { kind: 'accept', submissionId, ...read, visit: visitRead.visit, visitRead };
}

/**
 * A name as the form sent it: undefined for a name outside our contract (400), null for a name that breaks it only because of
 * a character the database cannot hold (left out, never a 400 and never a 500).
 */
function readName(raw: string): string | null | undefined {
  if (isWellFormed(raw)) return KEY.test(raw) && raw !== HONEYPOT_FIELD ? raw : undefined;
  const repaired = wellFormed(raw, '_');
  return KEY.test(repaired) && repaired !== HONEYPOT_FIELD ? repaired : null;
}

/**
 * The answers and ticked boxes of a form body, with the same keys and caps for every way a form arrives (the hosted
 * form route and the server-side `POST /v1/form-submissions`, M5-08). Undefined when the body is not our contract.
 */
export function readFormAnswers(
  fields: unknown,
  consents: unknown,
): { answers: FormAnswer[]; checkboxes: FormCheckbox[] } | undefined {
  if (!isObj(fields)) return undefined;
  const entries = Object.entries(fields);
  if (entries.length === 0 || entries.length > MAX_FIELDS) return undefined;
  const byKey = new Map<string, string[]>();
  for (const [rawKey, raw] of entries) {
    const key = readName(rawKey);
    if (key === undefined) return undefined;
    const list = Array.isArray(raw) ? raw : [raw];
    if (list.length > MAX_VALUES) return undefined;
    const values: string[] = [];
    for (const v of list) {
      if (typeof v !== 'string' || v.length > MAX_VALUE_CHARS) return undefined;
      // repaired, never refused: the database cannot hold `\u0000` or half a surrogate pair (same length)
      values.push(wellFormed(v));
    }
    if (key === null) continue;
    // two names that meet after the repair are one answer (at most 20 values, as any answer)
    const had = byKey.get(key);
    if (had) had.push(...values.slice(0, MAX_VALUES - had.length));
    else byKey.set(key, values);
  }
  const answers: FormAnswer[] = [...byKey].map(([key, values]) => ({ key, values }));
  if (answers.length === 0) return undefined;

  const checkboxes: FormCheckbox[] = [];
  if (consents !== undefined) {
    if (!isObj(consents)) return undefined;
    const boxes = Object.entries(consents);
    if (boxes.length > MAX_CONSENTS) return undefined;
    const seen = new Set<string>();
    for (const [rawKey, checked] of boxes) {
      const key = readName(rawKey);
      if (key === undefined || typeof checked !== 'boolean') return undefined;
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      checkboxes.push({ key, checked });
    }
  }
  return { answers, checkboxes };
}
