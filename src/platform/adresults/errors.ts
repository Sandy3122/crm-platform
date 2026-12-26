// Typed errors of the ad results port (M16-12a). An AdResultsError is only for OUR faults: a message that breaks the
// closed type, an id kind the sender cannot carry, a sender that cannot be used, a simulator asked for in production.
// What the platform answers (accepted, refused, busy, ...) is never an error: it is an AdResultAnswer (types.ts).
//
// The error text is built from the code alone. It never holds a key name, a value, an id, a hash, a target or anything
// else of the message, and never text that came from the platform, so it can go to a log or a dead letter as it is.

export type AdResultsErrorCode =
  | 'invalid_message' // the message breaks the closed type (unknown key, not exactly one platform id, a bad value)
  | 'not_supported' // the sender has no limits for this platform id kind, or no such operation
  | 'unusable' // no sender or no secret for this business and platform: our own fault (alert `ad_results_unusable`)
  | 'refused_in_production' // the simulator and the adapters' test seams are development and test only
  | 'refused_outside_production'; // an adapter's real host is production only (M16-13a part 2)

export class AdResultsError extends Error {
  readonly code: AdResultsErrorCode;

  constructor(code: AdResultsErrorCode) {
    super(`adresults: ${code}`);
    this.name = 'AdResultsError';
    this.code = code;
  }
}

export function isAdResultsError(e: unknown): e is AdResultsError {
  return e instanceof AdResultsError;
}

/** A platform's refusal code as it may be stored and shown: short, plain characters, nothing else. */
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The code of a refusal, made safe to store in the send record: a number or a short token is kept as it is; anything
 * else (free text, a message from the platform that could echo a value we sent) becomes `unreadable`.
 */
export function safeRefusalCode(raw: unknown): string {
  const s = typeof raw === 'number' && Number.isInteger(raw) ? String(raw) : raw;
  return typeof s === 'string' && SAFE_CODE.test(s) ? s : 'unreadable';
}
