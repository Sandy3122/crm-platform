// How many requests of one kind use the database at the same moment, per API copy (M16-05 part 05b, review H1). A public
// route that anyone can call must not take a small shared pool (the router role's two connections serve WhatsApp, Meta and
// the forms too) from everyone else when it is flooded. The token buckets (rate-limit.ts) limit how OFTEN; this limits how
// MANY AT ONCE: at most `limit` run, at most `queue` wait in arrival order, each for at most `waitMs`. A request that finds
// the queue full or waits too long is refused with `GateBusy`; the route answers it 503 with Retry-After (never 429: a
// proven sender must never be told it sent too much because of strangers).
// The wait is a real timer of this process (how long a request may hold its caller), not a time that is stored or compared,
// so it does not go through the platform clock. Nothing here logs.

export class GateBusy extends Error {
  constructor() {
    super('concurrency gate busy');
    this.name = 'GateBusy';
  }
}

interface Waiter {
  readonly go: () => void;
  readonly timer: NodeJS.Timeout;
}

export class ConcurrencyGate {
  readonly #limit: number;
  readonly #queueMax: number;
  readonly #waitMs: number;
  #running = 0;
  readonly #waiting: Waiter[] = [];

  constructor(opts: { limit: number; queue: number; waitMs: number }) {
    if (!(opts.limit >= 1 && opts.queue >= 0 && opts.waitMs >= 0))
      throw new Error('concurrency gate: bad limits');
    this.#limit = opts.limit;
    this.#queueMax = opts.queue;
    this.#waitMs = opts.waitMs;
  }

  /** Runs `work` when a place is free; throws GateBusy when the queue is full or the wait ran out. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.#enter();
    try {
      return await work();
    } finally {
      this.#leave();
    }
  }

  /** Whether a request would run at once (nobody waits and a place is free). */
  get free(): boolean {
    return this.#running < this.#limit && this.#waiting.length === 0;
  }

  /** How many run and how many wait now (tests and the operations view). */
  get load(): { running: number; waiting: number } {
    return { running: this.#running, waiting: this.#waiting.length };
  }

  #enter(): Promise<void> {
    if (this.#running < this.#limit) {
      this.#running++;
      return Promise.resolve();
    }
    if (this.#waiting.length >= this.#queueMax) return Promise.reject(new GateBusy());
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        go: () => {
          clearTimeout(waiter.timer);
          resolve();
        },
        timer: setTimeout(() => {
          const i = this.#waiting.indexOf(waiter);
          if (i >= 0) this.#waiting.splice(i, 1);
          reject(new GateBusy());
        }, this.#waitMs),
      };
      this.#waiting.push(waiter);
    });
  }

  #leave(): void {
    const next = this.#waiting.shift();
    // the place goes straight to the next in line: the count stays the same
    if (next) next.go();
    else this.#running--;
  }
}
