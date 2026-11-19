// Typed errors of the messaging channel (PADR-081 items 1, 6 and 11).
//
// A MessagingError carries a code and nothing else that came from the provider: no response body (Gallabox
// documents none for errors), no phone number, no message text, no id, no URL. The message is built from the code.
// What a caller needs to decide is in `sent` and `retryAt`:
//
//   * `sent: 'no'`      the provider refused or never received the request: nothing reached a patient.
//   * `sent: 'unknown'` a timeout, a lost connection or an unreadable answer on a send: the message may have gone.
//                       The platform never sends it again by itself (PADR-081 item 6); staff or a status read decide.
//
// A read (status, templates, webhooks, health) is harmless to repeat, so adapters never throw `outcome_unknown` for a
// read: an unreadable answer to a read is `unavailable`.

export type MessagingErrorCode =
  | 'auth_failed' // the key pair was refused (401 or 403)
  | 'rate_limited' // 429; `retryAt` comes from the X-RateLimit-Reset header when present
  | 'invalid_request' // 400 or 422: the provider says the request is wrong; nothing was sent
  | 'template_unknown' // no such template name and language on this channel
  | 'template_not_approved' // the template exists but the provider will not send it now
  | 'not_found' // a read for a message or webhook the provider does not know
  | 'unavailable' // 5xx or no connection on a read, or a connection refused before a send left
  | 'outcome_unknown' // a send whose result is not known (timeout, 5xx after the request left, unreadable answer)
  | 'unsupported'; // the adapter does not offer this operation

export type SentCertainty = 'no' | 'unknown';

export class MessagingError extends Error {
  readonly code: MessagingErrorCode;
  readonly sent: SentCertainty;
  readonly retryAt: Date | undefined;

  constructor(code: MessagingErrorCode, opts: { retryAt?: Date } = {}) {
    super(`messaging: ${code}`);
    this.name = 'MessagingError';
    this.code = code;
    this.sent = code === 'outcome_unknown' ? 'unknown' : 'no';
    this.retryAt = opts.retryAt;
  }
}

export function isMessagingError(e: unknown): e is MessagingError {
  return e instanceof MessagingError;
}
