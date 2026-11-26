// Rate limits (PADR-013, 044, 055 F): token buckets per tenant and per client, with a separate reserved
// bucket for the staff UI so partner traffic can never starve it. Buckets live in memory in each API
// copy and every limit is divided by the number of copies (a shared store only on the PADR-055 E trigger).
// Time comes from the platform clock. A 429 carries Retry-After. Per-IP limits proper sit at the WAF.
import { isIP } from 'node:net';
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
/**
 * Per-form buckets live in their own map, so a flood of new source addresses (attacker-chosen keys) cannot evict
 * them (M5-07 review). Their keys are form ids read from the database, so the map is bounded by the number of forms;
 * the cap is a safety net that drops only buckets idle for over a minute (a bucket refills fully within a minute, so
 * dropping one loses nothing).
 */
export const MAX_PINNED_BUCKETS = 50_000;
const PINNED_IDLE_MS = 60_000;

/**
 * The bucket key of a source address: an IPv6 address by its /64 (one subscriber's whole network), an IPv4 address
 * (also written as an IPv4-mapped IPv6 address) whole. Anything that is not an address is kept as it is.
 */
export function sourceKey(source: string): string {
  const bare = source.split('%')[0] ?? source;
  if (isIP(bare) !== 6) return source;
  const lower = bare.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped?.[1] && isIP(mapped[1]) === 4) return mapped[1];
  const [head = '', tail = ''] = lower.split('::', 2) as [string, string?];
  const left = head === '' ? [] : head.split(':');
  const right = !lower.includes('::') || tail === '' ? [] : tail.split(':');
  // an embedded IPv4 tail counts as two groups; only the first four groups matter here
  const width = (g: string[]) => g.reduce((n, x) => n + (x.includes('.') ? 2 : 1), 0);
  const groups = lower.includes('::')
    ? [...left, ...Array.from({ length: 8 - width(left) - width(right) }, () => '0'), ...right]
    : left;
  return `${groups
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}

export class RateLimiter {
  readonly #buckets = new Map<string, Bucket>();
  readonly #pinned = new Map<string, Bucket>();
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

  /**
   * Spend one token from every bucket, or spend none and throw 429 with the longest wait. A pinned bucket lives in the
   * separate map that evictions of the main map never touch.
   */
  #take(limits: [key: string, perMinute: number, pinned?: boolean][]): void {
    const now = this.#clock.now().getTime();
    const state = limits.map(([key, perMinute, pinned = false]) => {
      const perCopy = Math.max(1, Math.ceil(perMinute / this.#cfg.copies));
      const ratePerMs = perCopy / 60_000;
      const b = (pinned ? this.#pinned : this.#buckets).get(key) ?? { tokens: perCopy, at: now };
      b.tokens = Math.min(perCopy, b.tokens + (now - b.at) * ratePerMs);
      b.at = now;
      return { key, b, ratePerMs, pinned };
    });
    const empty = state.filter((s) => s.b.tokens < 1);
    if (empty.length === 0) for (const s of state) s.b.tokens -= 1;
    for (const s of state) {
      if (s.pinned) this.#storePinned(s.key, s.b, now);
      else this.#store(s.key, s.b, now);
    }
    if (empty.length > 0) {
      const wait = Math.max(...empty.map((s) => (1 - s.b.tokens) / s.ratePerMs / 1000));
      throw new ProblemError('rate_limited', undefined, Math.max(1, Math.ceil(wait)));
    }
  }

  #store(key: string, b: Bucket, now: number): void {
    if (!this.#buckets.has(key) && this.#buckets.size >= MAX_BUCKETS) this.#makeRoom(now);
    this.#buckets.set(key, b);
  }

  #storePinned(key: string, b: Bucket, now: number): void {
    if (!this.#pinned.has(key) && this.#pinned.size >= MAX_PINNED_BUCKETS)
      for (const [k, old] of this.#pinned) if (now - old.at > PINNED_IDLE_MS) this.#pinned.delete(k);
    // still full of buckets in use: the new one is not kept (it is spent this once and starts full next time)
    if (!this.#pinned.has(key) && this.#pinned.size >= MAX_PINNED_BUCKETS) return;
    this.#pinned.set(key, b);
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
   * that form, both from the form's settings. Checked after the key and origin, before anything is stored. The form's
   * bucket is pinned (a flood of new sources cannot evict it); the source is keyed by `sourceKey` (IPv6 by /64).
   */
  hostedForm(formId: string, perFormPerMinute: number, source: string, perSourcePerMinute: number): void {
    // a limit that was never read (undefined, NaN, 0) must not mean "no limit": a wiring fault fails closed and loud
    for (const n of [perFormPerMinute, perSourcePerMinute])
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 1)
        throw new Error('hosted form rate limit is missing or not a positive number');
    this.#take([
      [`form:${formId}`, perFormPerMinute, true],
      [`form:${formId}:${sourceKey(source)}`, perSourcePerMinute],
    ]);
  }

  /** A signed-in staff user: the tenant's reserved UI bucket. */
  ui(tenantId: string): void {
    this.#take([[`ui:${tenantId}`, this.#cfg.uiPerMinute]]);
  }
}
