// One hard deadline for one call to an outside store (the AWS secret store and files store, M15 C1/C2). The SDK's own
// `requestTimeout` only warns unless told otherwise, and its retries can sleep between tries, so the deadline is ours:
// the signal is aborted AND the answer is given when the time is up, whatever the SDK is still doing. Covers every retry.
// A timeout is its own error (DeadlineExceeded), never "not found". It names nothing but the fact.

export class DeadlineExceeded extends Error {
  constructor() {
    super('deadline exceeded');
    this.name = 'DeadlineExceeded';
  }
}

/**
 * Runs `call` with a signal that is aborted after `ms`. Answers the call's result, or rejects with DeadlineExceeded at the
 * deadline even when the call does not stop by itself. A late answer or error of the call is dropped, never unhandled.
 */
export async function withDeadline<T>(ms: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DeadlineExceeded());
      controller.abort(new DeadlineExceeded());
    }, ms);
  });
  const running = call(controller.signal);
  running.catch(() => undefined); // the loser of the race below
  expired.catch(() => undefined);
  try {
    return await Promise.race([running, expired]);
  } finally {
    clearTimeout(timer);
  }
}
