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
  /** "try it" checks of the automation builder per minute per person (M16-08e; default 20) */
  workflowTriesPerUserPerMinute?: number;
  /** fetches of the public media links per minute per source address (M15-IX group B; default 1200) */
  mediaLinkPerMinute?: number;
  /** staff invites one admin may send per hour (M10-20; default 30) */
  invitesPerInviterPerHour?: number;
  /** staff invites one tenant may send per hour, all admins together (M10-20; default 100) */
  invitesPerTenantPerHour?: number;
}

interface Bucket {
  tokens: number;
  at: number;
  /** the refill period of an hourly bucket; absent = one minute */
  periodMs?: number;
}

/**
 * "Try it" in the automation builder (M16-08e): a yes or no per condition about one lead, so many tries in a row could be
 * used to guess a value. Twenty a minute per person is far above what a person clicks.
 */
export const WORKFLOW_TRIES_PER_USER_PER_MINUTE = 20;

/**
 * The pattern test box of the WhatsApp tracking page (M15-S7): each try compiles a pattern and runs it over a sample, so a
 * person gets thirty a minute, far above what anyone types.
 */
export const PATTERN_CHECKS_PER_USER_PER_MINUTE = 30;

/** M15-IX group C: AI calls staff ask for, per person and per business per minute (see `aiCall`). */
export const AI_CALLS_PER_USER_PER_MINUTE = 20;
export const AI_CALLS_PER_TENANT_PER_MINUTE = 60;
/** Default invite limits (M10-20): enough to bring a clinic's whole team on in an afternoon, not to spam. */
export const DEFAULT_INVITES_PER_INVITER_PER_HOUR = 30;
export const DEFAULT_INVITES_PER_TENANT_PER_HOUR = 100;
const HOUR_MS = 3_600_000;
/** M16-04: database reads of one website's tracking settings, and page views from one source address, per minute. */
export const WEBSITE_PER_MINUTE = 6000;
export const WEBSITE_PER_SOURCE_PER_MINUTE = 120;
/** M16-06: taps on a website's WhatsApp button from one source, and taps of one website stored, per minute. */
export const WHATSAPP_TAPS_PER_SOURCE_PER_MINUTE = 20;
export const WHATSAPP_TAPS_STORED_PER_MINUTE = 600;
/** M16-05: refused deliveries to incoming webhooks per minute: from one address, and from one address to one source. */
export const LEAD_SOURCE_UNPROVEN_PER_ADDRESS = 120;
export const LEAD_SOURCE_UNPROVEN_PER_SOURCE_ADDRESS = 30;
/**
 * M16-05 R1: look-ups of ids that have no row, per address: a burst of 30, then one every 2 s (30 a minute). Only such a
 * look-up spends it; while it is empty the address's look-ups of ids not remembered get 503, the router is not asked.
 */
export const LEAD_SOURCE_NO_ROW_PER_ADDRESS = 30;
/** What a person or a partner may ask an endpoint to be sent, per minute (M12-14, PADR-050): for one endpoint and for one tenant. */
export const WEBHOOK_ASKED_PER_MINUTE = {
  ping: { endpoint: 6, tenant: 20 },
  replay: { endpoint: 60, tenant: 120 },
} as const;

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
 * How many searches of ONE tenant one API copy runs at the same time (M8-12 review, medium M1). Four, because a
 * search may hold a connection for up to 4 s and this copy's pool serves every other tenant too; it is a guard
 * against one clinic's burst, not a product limit, and no plan raises it.
 */
export const MAX_CONCURRENT_SEARCHES_PER_TENANT = 4;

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

/** M15-IX group B: public media link fetches per source address per minute (the provider's servers share one address). */
const DEFAULT_MEDIA_LINK_PER_MINUTE = 1200;

/** M17-21: exact-address delivery lookups per operator per minute (the console's E-mail page). */
const OPS_MAIL_LOOKUPS_PER_MINUTE = 10;

export class RateLimiter {
  readonly #buckets = new Map<string, Bucket>();
  readonly #pinned = new Map<string, Bucket>();
  readonly #clock: Clock;
  readonly #cfg: RateLimitConfig;
  #lastSweep = 0;
  /** searches in flight per tenant, this copy only; an entry exists only while a search is running */
  readonly #running = new Map<string, number>();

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
  #take(limits: [key: string, perPeriod: number, pinned?: boolean, periodMs?: number][]): void {
    const now = this.#clock.now().getTime();
    const state = limits.map(([key, perPeriod, pinned = false, periodMs = 60_000]) => {
      const perCopy = Math.max(1, Math.ceil(perPeriod / this.#cfg.copies));
      const ratePerMs = perCopy / periodMs;
      const b = (pinned ? this.#pinned : this.#buckets).get(key) ?? {
        tokens: perCopy,
        at: now,
        ...(periodMs !== 60_000 ? { periodMs } : {}),
      };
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
      // a bucket is dropped only once it would be full again anyway (a minute, or its own longer period)
      for (const [k, old] of this.#pinned)
        if (now - old.at > Math.max(PINNED_IDLE_MS, old.periodMs ?? 0)) this.#pinned.delete(k);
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
   * One fetch of a short-lived media link (PADR-111), before any database work: its own bucket per source address (IPv6 by its
   * /64), lower than the pre-auth one. A provider fetches a link once or a few times, so the default sits well above a busy
   * platform's file sends; a forged token is refused by its tag before any database work anyway.
   */
  mediaLink(source: string): void {
    this.#take([
      [`media_link:${sourceKey(source)}`, this.#cfg.mediaLinkPerMinute ?? DEFAULT_MEDIA_LINK_PER_MINUTE],
    ]);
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
   * One exact-address e-mail delivery lookup by one operator (M17-21): ten a minute, keyed by the operator's own id, so the
   * lookup cannot be used to test many addresses quickly.
   */
  opsMailLookup(operatorId: string): void {
    this.#take([[`ops_mail_lookup:${operatorId}`, OPS_MAIL_LOOKUPS_PER_MINUTE]]);
  }

  /** One "try it" by one person (M16-08e): keyed by the tenant and the person's own id. */
  workflowTry(tenantId: string, principalId: string): void {
    this.#take([
      [
        `try:${tenantId}:${principalId}`,
        this.#cfg.workflowTriesPerUserPerMinute ?? WORKFLOW_TRIES_PER_USER_PER_MINUTE,
      ],
    ]);
  }

  /**
   * One AI call a person asks for (M15-IX group C, PADR-110 point 10): a summary, a reply draft, an assist, a key check or a model
   * list. Each one costs the business money at its vendor, so a person gets 20 a minute and the whole business 60 (the
   * per-business per-minute AI rate; per API copy, divided by the copies like every bucket here).
   */
  aiCall(tenantId: string, principalId: string): void {
    this.#take([
      [`ai:${tenantId}:${principalId}`, AI_CALLS_PER_USER_PER_MINUTE],
      [`ai:${tenantId}`, AI_CALLS_PER_TENANT_PER_MINUTE],
    ]);
  }

  /** One try of the pattern test box by one person (M15-S7): keyed by the tenant and the person's own id. */
  patternCheck(tenantId: string, principalId: string): void {
    this.#take([[`pattern:${tenantId}:${principalId}`, PATTERN_CHECKS_PER_USER_PER_MINUTE]]);
  }

  /**
   * One of the tenant's concurrent-search slots (M8-12 milestone review, medium M1). The per-minute bucket above
   * limits how OFTEN a user searches; it does nothing about how many searches of one tenant are in the database at
   * the same moment. A search reads candidate batches in a loop, each with its own 5 s statement timeout and up to
   * 4 s for the whole page, so a handful of slow searches from one busy clinic could hold a large share of this
   * copy's database pool while every other tenant waited for a connection.
   *
   * Counted PER API COPY and deliberately not divided by `copies`: the pool it protects is this copy's own, so each
   * copy allows the same small number. Returns the release, which the caller must run in a `finally` — a search
   * that throws has to give its slot back, or the tenant would lose slots one request at a time until nobody could
   * search at all. Releasing twice is harmless and never frees somebody else's slot.
   *
   * Refusal is the ordinary 429 `rate_limited` with `Retry-After: 1`: the slots free themselves in well under a
   * second, so there is nothing to apologise for and nothing for a client to back off from for long.
   */
  searchSlot(tenantId: string): () => void {
    const running = this.#running.get(tenantId) ?? 0;
    if (running >= MAX_CONCURRENT_SEARCHES_PER_TENANT) throw new ProblemError('rate_limited', undefined, 1);
    this.#running.set(tenantId, running + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#running.get(tenantId) ?? 1) - 1;
      if (left > 0) this.#running.set(tenantId, left);
      else this.#running.delete(tenantId); // an idle tenant keeps no entry, so the map cannot grow without bound
    };
  }

  /** How many searches of this tenant this copy is running right now (tests and the operations view). */
  runningSearches(tenantId: string): number {
    return this.#running.get(tenantId) ?? 0;
  }

  /**
   * How many tenants are searching right now. Unlike the token buckets, this map has no cap and no eviction, and
   * it does not need them BECAUSE a finished search removes its tenant's entry: the map's size is the number of
   * searches in flight, never the number of tenants that have ever searched. This read is what holds that promise
   * to a test, and it is also the number an operations view would show.
   */
  get searchingTenants(): number {
    return this.#running.size;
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

  /**
   * One request for a website's tracking settings from one source (M16-04; PADR-045, 101), IPv6 by /64. Checked after the key
   * and the origin. A 429 only means no tracking on that page: forms and sign-in have buckets of their own.
   */
  websiteSource(websiteId: string, source: string): void {
    this.#take([[`website:${websiteId}:${sourceKey(source)}`, WEBSITE_PER_SOURCE_PER_MINUTE]]);
  }

  /**
   * One tap on a website's WhatsApp button from one source (M16-06; PADR-101), IPv6 by /64. Checked after the key and the
   * origin; buckets of their own, so a flood of taps never touches the settings route, the forms or sign-in.
   */
  whatsappTapSource(websiteId: string, source: string): void {
    this.#take([[`wa_tap:${websiteId}:${sourceKey(source)}`, WHATSAPP_TAPS_PER_SOURCE_PER_MINUTE]]);
  }

  /**
   * Whether one more tap of this website may be stored now (M16-06): 600 a minute per website, whatever the source. Never a
   * refusal of the visitor (the route answers the same 204 and stores nothing). Pinned: new sources cannot evict it.
   */
  whatsappTapStore(websiteId: string): boolean {
    try {
      this.#take([[`wa_tap:${websiteId}`, WHATSAPP_TAPS_STORED_PER_MINUTE, true]]);
      return true;
    } catch (e) {
      if (e instanceof ProblemError) return false;
      throw e;
    }
  }

  /**
   * Whether a website's settings may be read from the database now (M16-04): a guard for the database, never a refusal of a
   * visitor (the route answers from what it holds). The bucket is pinned, so a flood of new sources cannot evict it.
   */
  websiteRead(websiteId: string): boolean {
    try {
      this.#take([[`website:${websiteId}`, WEBSITE_PER_MINUTE, true]]);
      return true;
    } catch (e) {
      if (e instanceof ProblemError) return false;
      throw e;
    }
  }

  /**
   * One request to the token endpoint (M10-05, PADR-022), before any database or signature work. The source's bucket is
   * spent FIRST and on its own, so every attempt from one source counts, even one a client bucket then refuses: a source
   * trying many client ids is held by the source limit. Then the client's own bucket (a client id of the sc1 shape only,
   * so attacker-chosen junk cannot add keys beyond the source's own). Source: the pre-auth limit, keyed by `sourceKey`;
   * client: its partner share.
   */
  tokenEndpoint(source: string, clientId: string | null): void {
    this.#take([[`token-src:${sourceKey(source)}`, this.#cfg.preAuthPerMinute]]);
    if (clientId !== null)
      this.#take([[`token-client:${clientId}`, this.#cfg.partnerPerMinute * this.#cfg.clientShare]]);
  }

  /**
   * One staff invite (M10-20, review 3 L1): each invite sends a mail through the tenant's own SMTP account, so one admin
   * must not be able to send without bound and harm its sender reputation. Hourly buckets for the inviter and for the
   * tenant, both pinned (a flood of attacker-chosen keys elsewhere cannot evict them and reset the count). Spent after
   * the permission check, so a caller who may not invite spends nothing.
   */
  invite(tenantId: string, inviterId: string): void {
    this.#take([
      [
        `invite:${tenantId}:${inviterId}`,
        this.#cfg.invitesPerInviterPerHour ?? DEFAULT_INVITES_PER_INVITER_PER_HOUR,
        true,
        HOUR_MS,
      ],
      [
        `invite:${tenantId}`,
        this.#cfg.invitesPerTenantPerHour ?? DEFAULT_INVITES_PER_TENANT_PER_HOUR,
        true,
        HOUR_MS,
      ],
    ]);
  }

  /**
   * One test ping or one replay (M12-14). Spent after the endpoint was found, so the keys are ids from the database; pinned as the
   * invites are. It bounds what is asked for; how fast an endpoint is sent to is its own rate, in the worker.
   */
  webhookAsked(what: keyof typeof WEBHOOK_ASKED_PER_MINUTE, tenantId: string, endpointId: string): void {
    const per = WEBHOOK_ASKED_PER_MINUTE[what];
    this.#take([
      [`webhook-${what}:${tenantId}:${endpointId}`, per.endpoint, true],
      [`webhook-${what}:${tenantId}`, per.tenant, true],
    ]);
  }

  /**
   * A delivery to an incoming webhook that PROVED itself (M16-05 part 05b): the source's own bucket, from its settings. Only
   * proven traffic spends it, so a stranger cannot use up a business's limit. Pinned: a flood of new keys cannot evict it.
   */
  leadSource(sourceId: string, perMinute: number): void {
    if (typeof perMinute !== 'number' || !Number.isFinite(perMinute) || perMinute < 1)
      throw new Error('lead source rate limit is missing or not a positive number');
    this.#take([[`lead-source:${sourceId}`, perMinute, true]]);
  }

  /**
   * A delivery to an incoming webhook that did NOT prove itself (M16-05 part 05b, B1): no proof, a wrong secret, an unknown or
   * removed source. Spent only after the proof failed, per source address and per address and id TEXT of the path (`idKey`, a
   * digest the caller makes): the same two buckets for an unknown id as for a real one, so the answers and their count say
   * nothing about which ids exist. Unproven traffic can never cost a proven delivery its 429. Over the limit the refusal
   * becomes a 429.
   */
  leadSourceUnproven(source: string, idKey: string): void {
    const address = sourceKey(source);
    this.#take([
      [`lead-source-unproven:${address}`, LEAD_SOURCE_UNPROVEN_PER_ADDRESS],
      [`lead-source-unproven:${idKey}:${address}`, LEAD_SOURCE_UNPROVEN_PER_SOURCE_ADDRESS],
    ]);
  }

  /**
   * Whether this address may look up an id the incoming webhook does not remember (M16-05 R1). Spends nothing: only a look-up
   * that found no row spends (`leadSourceNoRow`). Answers the seconds to wait when the bucket is empty, else 0.
   */
  leadSourceLookupWait(source: string): number {
    const b = this.#bucketNow(`lead-source-no-row:${sourceKey(source)}`, LEAD_SOURCE_NO_ROW_PER_ADDRESS);
    if (b.bucket.tokens >= 1) return 0;
    return Math.max(1, Math.ceil((1 - b.bucket.tokens) / b.ratePerMs / 1000));
  }

  /** A look-up of this address ended without a source (M16-05 R1): one token of its bucket goes; never below zero, never a throw. */
  leadSourceNoRow(source: string): void {
    const key = `lead-source-no-row:${sourceKey(source)}`;
    const { bucket } = this.#bucketNow(key, LEAD_SOURCE_NO_ROW_PER_ADDRESS);
    bucket.tokens = Math.max(0, bucket.tokens - 1);
    this.#store(key, bucket, this.#clock.now().getTime());
  }

  /** The per-minute bucket of a key, refilled up to now (not stored). */
  #bucketNow(key: string, perMinute: number): { bucket: Bucket; ratePerMs: number } {
    const now = this.#clock.now().getTime();
    const perCopy = Math.max(1, Math.ceil(perMinute / this.#cfg.copies));
    const ratePerMs = perCopy / 60_000;
    const old = this.#buckets.get(key);
    const bucket: Bucket = old ?? { tokens: perCopy, at: now };
    bucket.tokens = Math.min(perCopy, bucket.tokens + (now - bucket.at) * ratePerMs);
    bucket.at = now;
    return { bucket, ratePerMs };
  }

  /** A signed-in staff user: the tenant's reserved UI bucket. */
  ui(tenantId: string): void {
    this.#take([[`ui:${tenantId}`, this.#cfg.uiPerMinute]]);
  }

  /** M17-16/17: a read-only operator view session (support view or founder look): its own bucket, never the business's. */
  view(handoffId: string): void {
    this.#take([[`view:${handoffId}`, this.#cfg.uiPerMinute]]);
  }
}
