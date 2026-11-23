// Rate limits (PADR-013, 044, 055 F): token buckets per tenant and per client, with a separate reserved
// bucket for the staff UI so partner traffic can never starve it. Buckets live in memory in each API
// copy and every limit is divided by the number of copies (a shared store only on the PADR-055 E trigger).
// Time comes from the platform clock. A 429 carries Retry-After. Per-IP limits proper sit at the WAF.
import type { Clock } from '../clock/index.ts';
import { DEFAULT_SEARCH_PER_USER_PER_MINUTE } from '../limits/index.ts';
import { ProblemError } from './problems.ts';

export interface RateLimitConfig {
  /** API copies sharing the load; each copy enforces limit / copies */
  copies: number;
  /** partner API requests per minute per tenant (plan value; plan data replaces this when plans exist) */
  partnerPerMinute: number;
  /** a single client's share of the partner limit */
  clientShare: number;
  /** staff UI requests per minute per tenant (reserved share) */
  uiPerMinute: number;
  /** requests per minute per source address and tenant selector before any database work */
  preAuthPerMinute: number;
  /** signed vendor webhook requests per minute per source address (default 6000: far above normal traffic) */
  webhookPerMinute?: number;
  /** searches per minute per user (Membership or service client), across every search route (default: the plan's 60) */
  searchPerUserPerMinute?: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

export const MAX_BUCKETS = 50_000;
const EVICT_COUNT = 5_000;
const SWEEP_EVERY_MS = 10_000;

export class RateLimiter {
  readonly #buckets = new Map<string, Bucket>();
  readonly #clock: Clock;
  readonly #cfg: RateLimitConfig;
  #lastSweep = 0;

  constructor(clock: Clock, cfg: RateLimitConfig) {
    this.#clock = clock;
    this.#cfg = cfg;
  }

  get size(): number {
    return this.#buckets.size;
  }

  /** Spend one token from every bucket, or spend none and throw 429 with the longest wait. */
  #take(limits: [key: string, perMinute: number][]): void {
    const now = this.#clock.now().getTime();
    const state = limits.map(([key, perMinute]) => {
      const perCopy = Math.max(1, Math.ceil(perMinute / this.#cfg.copies));
      const ratePerMs = perCopy / 60_000;
      const b = this.#buckets.get(key) ?? { tokens: perCopy, at: now };
      b.tokens = Math.min(perCopy, b.tokens + (now - b.at) * ratePerMs);
      b.at = now;
      return { key, b, ratePerMs };
    });
    const empty = state.filter((s) => s.b.tokens < 1);
    if (empty.length === 0) for (const s of state) s.b.tokens -= 1;
    for (const s of state) this.#store(s.key, s.b, now);
    if (empty.length > 0) {
      const wait = Math.max(...empty.map((s) => (1 - s.b.tokens) / s.ratePerMs / 1000));
      throw new ProblemError('rate_limited', undefined, Math.max(1, Math.ceil(wait)));
    }
  }

  #store(key: string, b: Bucket, now: number): void {
    if (!this.#buckets.has(key) && this.#buckets.size >= MAX_BUCKETS) this.#makeRoom(now);
    this.#buckets.set(key, b);
  }

  /** A hard cap: attacker-chosen keys cannot grow the map, and the scan runs at most every few seconds. */
  #makeRoom(now: number): void {
    if (now - this.#lastSweep >= SWEEP_EVERY_MS) {
      this.#lastSweep = now;
      for (const [k, b] of this.#buckets) if (now - b.at > 120_000) this.#buckets.delete(k);
    }
    if (this.#buckets.size < MAX_BUCKETS) return;
    // still full: drop the oldest entries (a Map iterates in insertion order)
    let n = 0;
    for (const k of this.#buckets.keys()) {
      this.#buckets.delete(k);
      if (++n >= EVICT_COUNT) break;
    }
  }

  /** Before any database work, for a session cookie whose tenant part is only a selector. */
  preAuth(source: string, selector: string): void {
    this.#take([[`pre:${source}:${selector}`, this.#cfg.preAuthPerMinute]]);
  }

  /**
   * A vendor webhook whose signature already verified, so only the vendor's own traffic spends tokens. Keyed by the
   * source address; the limit sits far above normal traffic because nothing recovers a WhatsApp message we refuse
   * (the lead sweep only recovers leads), so a trip is logged by the route as an alert.
   */
  webhook(source: string): void {
    this.#take([[`webhook:${source}`, this.#cfg.webhookPerMinute ?? 6000]]);
  }

  /** A verified service client: its own bucket (a share of the tenant's) and the tenant's. */
  partner(tenantId: string, clientId: string): void {
    this.#take([
      [`client:${tenantId}:${clientId}`, this.#cfg.partnerPerMinute * this.#cfg.clientShare],
      [`tenant:${tenantId}`, this.#cfg.partnerPerMinute],
    ]);
  }

  /**
   * One search by one user (M8-08): POST /v1/search, /v1/search/suggest and the held-records search share the bucket.
   * Keyed by the tenant and the caller's own id, so one user's burst never slows another's searches.
   */
  search(tenantId: string, principalId: string): void {
    this.#take([
      [
        `search:${tenantId}:${principalId}`,
        this.#cfg.searchPerUserPerMinute ?? DEFAULT_SEARCH_PER_USER_PER_MINUTE,
      ],
    ]);
  }

  /**
   * One public hosted-form submission (M5-07; PADR-045 `05c` 299): the form's own bucket and the sender's bucket for
   * that form, both from the form's settings. Checked after the key and origin, before anything is stored.
   */
  hostedForm(formId: string, perFormPerMinute: number, source: string, perSourcePerMinute: number): void {
    // a limit that was never read (undefined, NaN, 0) must not mean "no limit": a wiring fault fails closed and loud
    for (const n of [perFormPerMinute, perSourcePerMinute])
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 1)
        throw new Error('hosted form rate limit is missing or not a positive number');
    this.#take([
      [`form:${formId}`, perFormPerMinute],
      [`form:${formId}:${source}`, perSourcePerMinute],
    ]);
  }

  /** A signed-in staff user: the tenant's reserved UI bucket. */
  ui(tenantId: string): void {
    this.#take([[`ui:${tenantId}`, this.#cfg.uiPerMinute]]);
  }
}
