// The pure rules of a form submit (M1-18c1), without React so they run in plain node (write-rules.test.ts).
// write.ts is these rules inside a hook. Relative imports only.
//
// Idempotency-Key (PADR-013): the server runs a write once per key for 24 hours. Same key and same body replays
// the stored answer; the same key with a different body is 422 idempotency_key_reused. So:
// - every submit gets its own key;
// - the key is kept only after an UNKNOWN outcome (no answer at all, a gateway or server failure, or "still
//   running"), and only an identical body is sent under it again (the person pressed Save once more);
// - after any definite answer (saved, or refused) the key is dropped; and a changed body always gets a new key.
import { ApiError, type FieldProblem, fieldMessage } from '../api/errors';

/** JSON with the keys of every object sorted, so two bodies with the same content compare equal. */
export function canonicalBody(body: unknown): string {
  return JSON.stringify(body, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return value;
  });
}

/**
 * True when the write may or may not have happened: no HTTP answer (the network failed after the client's own
 * retries), a server or gateway failure, or "a request with this key is still running". Sending the identical
 * body again under the same key is always safe: the server runs it once and replays the answer.
 */
export function isUnknownOutcome(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  if (error.status >= 500) return true;
  return error.status === 409 && error.code === 'request_in_progress';
}

/**
 * A 400 that says the record is not in the state the action needs (a task that is not open, a deal that is already
 * open): the screen was out of date, so it reads the record again, like after a 409.
 */
export function isWrongState(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 400 &&
    error.fieldErrors.some((f) => f.code === 'invalid_transition' || f.code === 'already_open')
  );
}

export type Outcome = 'known' | 'unknown';

export interface KeyKeeper {
  /** the key for this submit: the last one again only for an identical body after an unknown outcome */
  begin(body: unknown): string;
  /** tell it how the submit ended */
  settle(outcome: Outcome): void;
}

/**
 * A short fingerprint of the canonical body (cyrb53, 53 bits), so the keeper compares bodies without keeping one. A body
 * can hold a secret (a connection key): only this number stays in memory after a submit with an unknown outcome, never
 * the text. It is not a security hash; a collision would only reuse a key, and the server refuses the same key with a
 * different body (422 idempotency_key_reused), so it is safe.
 */
export function fingerprint(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

export function createKeyKeeper(newKey: () => string = () => crypto.randomUUID()): KeyKeeper {
  let last: { key: string; body: string; unknown: boolean } | null = null;
  return {
    begin(body) {
      const canonical = fingerprint(canonicalBody(body));
      if (last?.unknown && last.body === canonical) {
        last.unknown = false; // in flight again: it counts as unknown only if this attempt also ends unknown
        return last.key;
      }
      last = { key: newKey(), body: canonical, unknown: false };
      return last.key;
    },
    settle(outcome) {
      if (!last) return;
      if (outcome === 'unknown') last.unknown = true;
      else last = null;
    },
  };
}

/** A server field name as the form names it: the validator's `contact_points/0/value` becomes `contact_points.0.value`. */
export const dotted = (field: string): string => field.replaceAll('/', '.');

/**
 * Sorts the server's field errors into messages under the field and messages for the form as a whole. `place`
 * answers which rendered field a server field belongs to (or null when the form shows no such field). An error is
 * never dropped: one with no field to sit under (the server's `value` for a phone, with no row number) goes to the
 * form message, in words.
 */
export function placeFieldErrors(
  fieldErrors: readonly FieldProblem[],
  place: (serverField: string) => string | null,
  /** a screen's own words for a code (the shared words say "person" for `duplicate`); null for the shared ones */
  words?: (serverField: string, code: string) => string | null,
): { placed: Record<string, string[]>; unplaced: string[] } {
  const placed: Record<string, string[]> = {};
  const unplaced: string[] = [];
  for (const { field, code } of fieldErrors) {
    const message = words?.(field, code) ?? fieldMessage(code);
    const target = place(field);
    if (target) {
      const list = placed[target] ?? [];
      if (!list.includes(message)) list.push(message);
      placed[target] = list;
    } else if (!unplaced.includes(message)) {
      unplaced.push(message);
    }
  }
  return { placed, unplaced };
}
