// A fair share of Google's pace per business (M16-14b part 2, decision 11; plan m16-14b2 outline point 4).
//
// Google's limits are our whole project's (facts 6): 300 requests a minute and 100,000 events a day for every business together.
// One business that sends a flood must not use them up for the others. The rule, in memory per worker process:
//   * a business ALONE may use everything (the owner's rule: do not restrict); the shares bite only while another business is
//     waiting, i.e. asked for a place in the last minute;
//   * while another business waits, a business may use at most half of what the others left: of this process's minute (the inner
//     rate, `ProcessRate`, 240) and of the day (100,000, the Pacific day of Google's quota). Over its share it waits like a full
//     minute does: the engine gives the attempt back and comes back at `freeAt`, with no back-off and no request.
// The day count holds sends and questions together (the engine does not say which); that only makes the share a little smaller.
// Several worker processes each keep their own counts: see docs/runbooks/ad-results.md (Google) for what that means.
// Times come from the caller (the platform clock). No value of a result is kept: business ids and counts only.
import { type AdSendRate, nextPacificMidnight, ProcessRate } from './pace.ts';
import type { AdPlatform } from './types.ts';

const MINUTE = 60_000;
/** Google's events a day for the whole project (facts 6). */
export const GOOGLE_EVENTS_PER_DAY = 100_000;

export class GoogleShareRate implements AdSendRate {
  readonly #inner: AdSendRate;
  readonly #perMinute: number;
  readonly #perDay: number;
  /** the request times of the last minute, per business */
  readonly #minute = new Map<string, number[]>();
  /** the counts of the current Pacific day, per business */
  #day = { until: 0, counts: new Map<string, number>() };
  /** when each business last asked for a place */
  readonly #asked = new Map<string, number>();

  constructor(o: { inner?: AdSendRate; perMinute?: number; perDay?: number } = {}) {
    this.#perMinute = Math.max(1, Math.floor(o.perMinute ?? 240));
    this.#inner = o.inner ?? new ProcessRate(this.#perMinute);
    this.#perDay = Math.max(1, Math.floor(o.perDay ?? GOOGLE_EVENTS_PER_DAY));
  }

  take(platform: AdPlatform, now: Date, tenantId?: string): boolean {
    if (platform !== 'google' || tenantId === undefined) return this.#inner.take(platform, now, tenantId);
    this.#tidy(now);
    this.#asked.set(tenantId, now.getTime());
    if (this.#over(tenantId) !== null) return false;
    if (!this.#inner.take(platform, now, tenantId)) return false;
    const list = this.#minute.get(tenantId) ?? [];
    list.push(now.getTime());
    this.#minute.set(tenantId, list);
    this.#day.counts.set(tenantId, (this.#day.counts.get(tenantId) ?? 0) + 1);
    return true;
  }

  freeAt(platform: AdPlatform, now: Date, tenantId?: string): Date {
    const inner = this.#inner.freeAt(platform, now, tenantId);
    if (platform !== 'google' || tenantId === undefined) return inner;
    this.#tidy(now);
    const over = this.#over(tenantId);
    if (over === null) return inner;
    // the minute share frees when this business's oldest request of the minute is a minute old; the day share is looked at again
    // in a minute (the others may have stopped waiting by then)
    const oldest = this.#minute.get(tenantId)?.[0];
    const at = over === 'minute' && oldest !== undefined ? oldest + MINUTE + 1 : now.getTime() + MINUTE;
    return new Date(Math.max(at, inner.getTime()));
  }

  giveBack(platform: AdPlatform, tenantId?: string): void {
    this.#inner.giveBack(platform, tenantId);
    if (platform !== 'google' || tenantId === undefined) return;
    if (this.#minute.get(tenantId)?.pop() === undefined) return;
    const n = this.#day.counts.get(tenantId) ?? 0;
    if (n > 1) this.#day.counts.set(tenantId, n - 1);
    else this.#day.counts.delete(tenantId);
  }

  /** null: this business may take one more; otherwise the share it is over. */
  #over(tenantId: string): 'minute' | 'day' | null {
    const others = [...this.#asked.keys()].filter((t) => t !== tenantId);
    if (others.length === 0) return null; // alone: everything
    const used = (count: (t: string) => number) => others.reduce((s, t) => s + count(t), 0);
    const inMinute = (t: string) => this.#minute.get(t)?.length ?? 0;
    const inDay = (t: string) => this.#day.counts.get(t) ?? 0;
    if (inMinute(tenantId) + 1 > (this.#perMinute - used(inMinute)) / 2) return 'minute';
    if (inDay(tenantId) + 1 > (this.#perDay - used(inDay)) / 2) return 'day';
    return null;
  }

  #tidy(now: Date): void {
    const t = now.getTime();
    for (const [k, at] of this.#asked) if (at <= t - MINUTE) this.#asked.delete(k);
    for (const [k, list] of this.#minute) {
      const kept = list.filter((x) => x > t - MINUTE);
      if (kept.length === 0) this.#minute.delete(k);
      else this.#minute.set(k, kept);
    }
    if (t >= this.#day.until) this.#day = { until: nextPacificMidnight(now).getTime(), counts: new Map() };
  }
}
