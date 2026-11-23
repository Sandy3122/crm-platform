// Typed errors of the lead ads channel (M5-02). A LeadAdsError carries a code and nothing that came from the provider:
// no error text, no token, no lead id, no answer, no URL. The message is built from the code alone.
//
// Every operation is a read or an idempotent subscription, so repeating any of them is harmless: there is no
// "outcome unknown" here (unlike a message send). An unreadable answer is `unavailable`.

export type LeadAdsErrorCode =
  | 'auth_failed' // the token is invalid or expired (Graph code 190): the connection needs a reconnect
  | 'permission_missing' // the token lacks a permission or Page access (Graph codes 10, 200 to 299)
  | 'rate_limited' // throttled (Graph codes 4, 17, 32, 341, 613, 80000 to 80099, or HTTP 429)
  | 'not_found' // no such lead, form or Page for this token
  | 'invalid_request' // the provider says the request is wrong
  | 'unavailable'; // 5xx, no connection, a timeout or an answer that cannot be read

export class LeadAdsError extends Error {
  readonly code: LeadAdsErrorCode;
  readonly retryAt: Date | undefined;

  constructor(code: LeadAdsErrorCode, opts: { retryAt?: Date } = {}) {
    super(`leadads: ${code}`);
    this.name = 'LeadAdsError';
    this.code = code;
    this.retryAt = opts.retryAt;
  }
}

export function isLeadAdsError(e: unknown): e is LeadAdsError {
  return e instanceof LeadAdsError;
}
