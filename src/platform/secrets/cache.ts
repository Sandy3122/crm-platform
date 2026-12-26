// A short memory of secrets for the checks of incoming webhooks (M16-05 part 05b, B7, Q7). The incoming webhook checks a
// sender's secret on every delivery; asking the store each time would make the store the limit of a busy tool. This wrapper
// keeps values for a few minutes and offers two CHECKS only, never a value: whether a given secret equals the secret of one
// of the references, and whether a Standard Webhooks signature fits one of them. So no plain secret leaves this folder.
//
// Rules:
//   * A reference never changes its value for the keys this serves (a new secret is a new key row with a new reference), so a
//     value may be kept for a while. Whether a key still WORKS is never read from here: the caller reads `retire_at` from the
//     database on every request and passes only the references that work, so a secret that was stopped stops at once.
//   * Nothing stays longer than its time after it was read: expired entries are dropped on every call and never used, and a
//     timer that does not keep the process alive drops them also when no request comes (N4). At most MAX entries; when full,
//     the oldest goes.
//   * Several requests that miss the same reference at once make ONE store call.
//   * `not_found` (a secret that was deleted) is remembered NOT_FOUND_TTL; a store that did not answer is never remembered.
//   * Every comparison takes the same time (SHA-256 digests, timingSafeEqual) and every reference is compared, also after a
//     match.
// Nothing here logs.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { type ReceivedWebhookHeaders, verifyWebhook } from '../egress/signature.ts';

/** The one method of the store this needs (the store itself; declared here so this file does not import index.ts). */
interface Revealing<R extends string> {
  reveal(ref: R, tenantId?: string): Promise<string>;
}

export const SECRET_CACHE_TTL_MS = 5 * 60_000;
export const SECRET_CACHE_MAX = 1_000;
/** how long "this secret is gone" is remembered */
export const SECRET_NOT_FOUND_TTL_MS = 30_000;
/** how often the timer drops expired entries */
export const SECRET_CACHE_SWEEP_MS = 30_000;

/** What a check says: it fits one reference, none, or the store did not answer for one that might have fitted. */
export type SecretCheck = 'match' | 'no_match' | 'store_down';

type Kept = { readonly value: string | null; readonly until: number };

const digest = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

const isNotFound = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'not_found';

export class SecretCheckCache<R extends string = string> {
  readonly #store: Revealing<R>;
  readonly #clock: Clock;
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #values = new Map<string, Kept>();
  readonly #pending = new Map<string, Promise<string | null>>();
  readonly #timer: NodeJS.Timeout;

  constructor(store: Revealing<R>, clock: Clock, opts: { ttlMs?: number; max?: number } = {}) {
    this.#store = store;
    this.#clock = clock;
    this.#ttlMs = opts.ttlMs ?? SECRET_CACHE_TTL_MS;
    this.#max = opts.max ?? SECRET_CACHE_MAX;
    // unref'd: the cache never keeps a process (or a test run) alive
    this.#timer = setInterval(() => this.#sweep(this.#clock.now().getTime()), SECRET_CACHE_SWEEP_MS);
    this.#timer.unref();
  }

  /** Stops the timer and forgets every value (the server closes, R5). Checks after this ask the store again. */
  close(): void {
    clearInterval(this.#timer);
    this.#values.clear();
    this.#pending.clear();
  }

  /** Whether `given` equals the secret of one of the references. */
  async secretMatches(refs: readonly R[], given: string, tenantId?: string): Promise<SecretCheck> {
    const { values, down } = await this.#read(refs, tenantId);
    const want = digest(given);
    let match = false;
    for (const v of values) {
      // every reference is compared, also after a match: the time says nothing about which one matched
      const ok = v !== null && timingSafeEqual(want, digest(v));
      match = match || ok;
    }
    return match ? 'match' : down ? 'store_down' : 'no_match';
  }

  /** Whether a Standard Webhooks v1 signature over these exact bytes fits the secret of one of the references. */
  async signatureFits(
    refs: readonly R[],
    headers: ReceivedWebhookHeaders,
    body: Uint8Array,
    now: Date,
    tenantId?: string,
  ): Promise<SecretCheck> {
    const { values, down } = await this.#read(refs, tenantId);
    const ok = verifyWebhook(
      headers,
      body,
      values.map((v) => v ?? ''),
      now,
    ).ok;
    return ok ? 'match' : down ? 'store_down' : 'no_match';
  }

  /** How many entries are kept (tests and the operations view; never a value). */
  get size(): number {
    this.#sweep(this.#clock.now().getTime());
    return this.#values.size;
  }

  async #read(
    refs: readonly R[],
    tenantId: string | undefined,
  ): Promise<{ values: (string | null)[]; down: boolean }> {
    const read = await Promise.allSettled(refs.map((r) => this.#value(r, tenantId)));
    return {
      values: read.map((r) => (r.status === 'fulfilled' ? r.value : null)),
      down: read.some((r) => r.status === 'rejected'),
    };
  }

  /** The value, or null when the store says the secret is gone; throws when the store did not answer. */
  #value(ref: R, tenantId: string | undefined): Promise<string | null> {
    this.#sweep(this.#clock.now().getTime());
    // kept per business and reference: a value read for one business is never handed to another (M15)
    const key = `${tenantId ?? ''}\u0000${ref}`;
    const kept = this.#values.get(key);
    if (kept) return Promise.resolve(kept.value);
    const running = this.#pending.get(key);
    if (running) return running;
    const load = this.#store
      .reveal(ref, tenantId)
      .then(
        (value) => {
          this.#keep(key, value, this.#ttlMs);
          return value;
        },
        (e: unknown) => {
          if (!isNotFound(e)) throw e; // a store that did not answer is asked again next time
          this.#keep(key, null, SECRET_NOT_FOUND_TTL_MS);
          return null;
        },
      )
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, load);
    return load;
  }

  #keep(ref: string, value: string | null, ttl: number): void {
    const now = this.#clock.now().getTime();
    this.#values.delete(ref);
    this.#sweep(now);
    if (this.#values.size >= this.#max) {
      const oldest = this.#values.keys().next();
      if (!oldest.done) this.#values.delete(oldest.value);
    }
    this.#values.set(ref, { value, until: now + ttl });
  }

  /** Drops every expired entry (two lifetimes are mixed, so the whole map is looked at; at most MAX entries). */
  #sweep(now: number): void {
    for (const [ref, kept] of this.#values) if (kept.until <= now) this.#values.delete(ref);
  }
}
