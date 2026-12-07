// Ad names at report time (M7-15; PADR-052 05d 222-226): the attribution report stores and counts ad IDS only; the
// names are asked of Meta when a report is read, through the tenant's own lead ads connection, and never stored in a
// rollup, a log or the database. A short per-process cache (keys from the one cache-key helper, so every key carries the
// tenant) saves Meta a call per page view. Meta failing, slow or not connected never fails the report: the answer then
// has ids without names. Ad names are not personal data, but nothing here logs them, or the ids.
import { cacheKey, tenantPrefix } from '../cache/index.ts';
import type { Clock } from '../clock/index.ts';

/** What reads names (the lead ads channel satisfies it): at most 50 ids per call; an unknown id is absent. */
export interface AdNameSource {
  adNames(adIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

export interface AdNamesAnswer {
  /** ad id -> name, for the ids Meta named */
  readonly names: ReadonlyMap<string, string>;
  /** true when Meta was asked and did not answer in time (or failed): the report shows ids only */
  readonly unavailable: boolean;
}

export interface AdNameLookup {
  (tenantId: string, adIds: readonly string[]): Promise<AdNamesAnswer>;
  /** drops every cached name of one tenant (tenant offboarding, a Page removed) */
  forgetTenant(tenantId: string): void;
}

export const AD_NAMES_TTL_MS = 10 * 60_000;
export const AD_NAMES_DEADLINE_MS = 3_000;
/** a report asks Meta for at most this many distinct ads at once (4 calls); the rest show their ids */
export const AD_NAMES_MAX_IDS = 200;
const BATCH = 50;
const MAX_ENTRIES = 20_000;
const AD_ID = /^[0-9A-Za-z_]{1,64}$/;

/** A lookup that never has names: a process that cannot reach Meta (no Meta app configured). */
export const noAdNames: AdNameLookup = Object.assign(
  async (): Promise<AdNamesAnswer> => ({ names: new Map(), unavailable: false }),
  { forgetTenant: () => undefined },
);

export function createAdNameLookup(opts: {
  /** the tenant's own source; null when the tenant has no active connection (not a failure) */
  sourceFor: (tenantId: string) => Promise<AdNameSource | null>;
  clock: Clock;
  ttlMs?: number;
  deadlineMs?: number;
  maxEntries?: number;
}): AdNameLookup {
  const ttl = opts.ttlMs ?? AD_NAMES_TTL_MS;
  const deadlineMs = opts.deadlineMs ?? AD_NAMES_DEADLINE_MS;
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  // key -> the name (null: Meta did not name it) and when the entry ends; insertion order is age, for eviction
  const cache = new Map<string, { name: string | null; until: number }>();
  const keyOf = (tenantId: string, adId: string) =>
    cacheKey({ tenantId, namespace: 'reporting.ad_names', scope: 'tenant_shared', parts: { ad: adId } });
  const put = (key: string, name: string | null, now: number) => {
    cache.delete(key);
    cache.set(key, { name, until: now + ttl });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };

  const lookup = async (tenantId: string, adIds: readonly string[]): Promise<AdNamesAnswer> => {
    const now = opts.clock.now().getTime();
    const names = new Map<string, string>();
    const wanted = [...new Set(adIds)].filter((id) => AD_ID.test(id)).slice(0, AD_NAMES_MAX_IDS);
    const missing: string[] = [];
    for (const id of wanted) {
      const hit = cache.get(keyOf(tenantId, id));
      if (hit && hit.until > now) {
        if (hit.name !== null) names.set(id, hit.name);
      } else missing.push(id);
    }
    if (missing.length === 0) return { names, unavailable: false };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), deadlineMs);
    });
    try {
      const work = (async () => {
        const source = await opts.sourceFor(tenantId);
        if (!source) return 'none' as const;
        const fetched = new Map<string, string>();
        for (let i = 0; i < missing.length; i += BATCH) {
          const part = missing.slice(i, i + BATCH);
          const got = await source.adNames(part);
          for (const id of part) {
            const name = got.get(id);
            if (typeof name === 'string' && name.length > 0) fetched.set(id, name);
          }
        }
        return fetched;
      })();
      // a late answer is dropped (its failure too); the report is not held for Meta
      work.catch(() => undefined);
      const out = await Promise.race([work, late]);
      if (out === 'late') return { names, unavailable: true };
      if (out === 'none') return { names, unavailable: false };
      const at = opts.clock.now().getTime();
      for (const id of missing) {
        const name = out.get(id) ?? null;
        put(keyOf(tenantId, id), name, at);
        if (name !== null) names.set(id, name);
      }
      return { names, unavailable: false };
    } catch {
      // Meta refused or failed, or the connection could not be read: ids without names, never an error, nothing cached
      return { names, unavailable: true };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return Object.assign(lookup, {
    forgetTenant(tenantId: string) {
      const prefix = tenantPrefix(tenantId);
      for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
    },
  });
}
