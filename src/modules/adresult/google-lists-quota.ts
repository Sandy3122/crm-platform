// M16-14c (outline m16-14c section 5): Google's daily limit for the Google Ads API is per Cloud project, so every business shares
// it (Explorer level: 2,880 operations a day for real accounts; facts section 2 and 4). Counted in memory per API copy, before the
// call: the copy's share of a day budget kept below Google's figure, and a guard so one business cannot use up the day of all. Near
// the end the answer warns (`google_lists_limit_near`); over it, 429 with Retry-After at the next day.
// Not proven: which midnight Google's day starts at (not on the pages read). UTC is taken until it is known. A restart forgets the
// counts (a few extra calls at most); Google's own RESOURCE_EXHAUSTED closes the day for this copy too.
import type { Clock } from '../../platform/clock/index.ts';

/** below Google's 2,880, so a mistake in our counting still leaves room */
export const GOOGLE_LISTS_DAY_BUDGET = 2_500;
/** one business at most this share of the day (several picks); a guard, not a plan */
export const GOOGLE_LISTS_BUSINESS_SHARE = 0.2;
/** from this part of a budget on, the answer warns */
export const GOOGLE_LISTS_NEAR = 0.8;

export type GoogleListsTake =
  | { readonly ok: true; readonly near: boolean }
  | { readonly ok: false; readonly retryAt: Date };

export class GoogleListsQuota {
  readonly #clock: Clock;
  readonly #total: number;
  readonly #perBusiness: number;
  #day = '';
  #used = 0;
  #byBusiness = new Map<string, number>();
  #closedUntil: Date | null = null;

  /** `copies`: how many API copies share the project (config `http.rateLimit.copies`). */
  constructor(o: { clock: Clock; copies?: number; dayBudget?: number }) {
    const copies = Math.max(1, o.copies ?? 1);
    this.#clock = o.clock;
    this.#total = Math.max(1, Math.floor((o.dayBudget ?? GOOGLE_LISTS_DAY_BUDGET) / copies));
    this.#perBusiness = Math.max(1, Math.floor(this.#total * GOOGLE_LISTS_BUSINESS_SHARE));
  }

  #roll(now: Date): void {
    const day = now.toISOString().slice(0, 10);
    if (day === this.#day) return;
    this.#day = day;
    this.#used = 0;
    this.#byBusiness = new Map();
  }

  /** the next day boundary (UTC, not proven to be Google's) */
  nextDay(): Date {
    const now = this.#clock.now();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  }

  /** Takes `n` operations for this business, or says when to come back; nothing is taken then. */
  take(tenantId: string, n: number): GoogleListsTake {
    const now = this.#clock.now();
    this.#roll(now);
    if (this.#closedUntil && now < this.#closedUntil) return { ok: false, retryAt: this.#closedUntil };
    const mine = this.#byBusiness.get(tenantId) ?? 0;
    if (this.#used + n > this.#total || mine + n > this.#perBusiness)
      return { ok: false, retryAt: this.nextDay() };
    this.#used += n;
    this.#byBusiness.set(tenantId, mine + n);
    const near =
      this.#used >= this.#total * GOOGLE_LISTS_NEAR || mine + n >= this.#perBusiness * GOOGLE_LISTS_NEAR;
    return { ok: true, near };
  }

  /** Google said the day is used up: closed for this copy until its Retry-After, or the next day. */
  usedUp(retryAt: Date | null): Date {
    const until = retryAt && retryAt > this.#clock.now() ? retryAt : this.nextDay();
    this.#closedUntil = until;
    return until;
  }
}
