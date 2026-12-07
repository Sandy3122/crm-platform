// Ad names at report time (M7-15; PADR-052 05d 222-226): the attribution report stores and counts ad IDS only; the
// names are asked of Meta when a report is read, through the tenant's own lead ads connection, and never stored in a
// rollup, a log or the database. A short per-process cache (keys from the one cache-key helper, so every key carries the
// tenant) saves Meta a call per page view. Meta failing, slow or not connected never fails the report: the answer then
// has ids without names. Ad names are not personal data, but nothing here logs them, or the ids.
import { cacheKey, tenantPrefix } from '../cache/index.ts';
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';

/** What reads names (the lead ads channel satisfies it): at most 50 ids per call; an unknown id is absent. */
export interface AdNameSource {
  adNames(adIds: readonly string[], opts?: { deadline?: Date }): Promise<ReadonlyMap<string, string>>;
}

export interface AdNamesAnswer {
  /** ad id -> name, for the ids Meta named */
  readonly names: ReadonlyMap<string, string>;
  /** true when Meta failed, was too slow, or is paused after a failure: the report shows ids only */
  readonly unavailable: boolean;
}

export interface AdNameLookup {
  (tenantId: string, adIds: readonly string[]): Promise<AdNamesAnswer>;
  /** whether the transaction's tenant can have names at all (an active connection): part of the report's ETag */
  connected(tx: TenantTx): Promise<boolean>;
  /** drops every cached name and the pause of one tenant */
  forgetTenant(tenantId: string): void;
}

export const AD_NAMES_TTL_MS = 10 * 60_000;
export const AD_NAMES_DEADLINE_MS = 3_000;
/** after Meta fails, a tenant's reports do not ask again for this long (page views must not eat the lead-intake budget) */
export const AD_NAMES_PAUSE_MS = 90_000;
/** a report asks Meta for at most this many distinct ads at once (4 calls); the rest show their ids */
export const AD_NAMES_MAX_IDS = 200;
const BATCH = 50;
const MAX_ENTRIES = 20_000;
const AD_ID = /^[0-9A-Za-z_]{1,64}$/;

/** A lookup that never has names: a process that cannot reach Meta (no Meta app configured). */
export const noAdNames: AdNameLookup = Object.assign(
  async (): Promise<AdNamesAnswer> => ({ names: new Map(), unavailable: false }),
  { connected: async () => false, forgetTenant: () => undefined },
);

/**
 * The tenant's connection is read on EVERY call (one indexed query), so a removed Page stops its names at once in every
 * process without a cross-process cache flush: cached names are served only while a connection exists. A Page replaced
 * by another Page of the same tenant keeps the old Page's cached names for up to ten minutes (the TTL).
 */
export function createAdNameLookup(opts: {
  /** the tenant's own source; null when the tenant has no active connection (not a failure) */
  sourceFor: (tenantId: string) => Promise<AdNameSource | null>;
  /** whether the transaction's tenant has an active connection */
  connected: (tx: TenantTx) => Promise<boolean>;
  clock: Clock;
  ttlMs?: number;
  deadlineMs?: number;
  pauseMs?: number;
  maxEntries?: number;
}): AdNameLookup {
  const ttl = opts.ttlMs ?? AD_NAMES_TTL_MS;
  const deadlineMs = opts.deadlineMs ?? AD_NAMES_DEADLINE_MS;
  const pauseMs = opts.pauseMs ?? AD_NAMES_PAUSE_MS;
  const maxEntries = opts.maxEntries ?? MAX_ENTRIES;
  // key -> the name (null: Meta did not name it, or a pause) and when the entry ends; insertion order is age
  const cache = new Map<string, { name: string | null; until: number }>();
  const keyOf = (tenantId: string, adId: string) =>
    cacheKey({ tenantId, namespace: 'reporting.ad_names', scope: 'tenant_shared', parts: { ad: adId } });
  const pauseKeyOf = (tenantId: string) =>
    cacheKey({ tenantId, namespace: 'reporting.ad_names_pause', scope: 'tenant_shared' });
  const put = (key: string, name: string | null, until: number) => {
    cache.delete(key);
    cache.set(key, { name, until });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  const fresh = (key: string, now: number) => {
    const hit = cache.get(key);
    return hit && hit.until > now ? hit : undefined;
  };

  const lookup = async (tenantId: string, adIds: readonly string[]): Promise<AdNamesAnswer> => {
    const wanted = [...new Set(adIds)].filter((id) => AD_ID.test(id)).slice(0, AD_NAMES_MAX_IDS);
    if (wanted.length === 0) return { names: new Map(), unavailable: false };
    // one deadline for the whole read: passed to Meta so nothing runs past it, and raced here as a safety net
    const deadline = new Date(opts.clock.now().getTime() + deadlineMs);
    const pause = () => put(pauseKeyOf(tenantId), null, opts.clock.now().getTime() + pauseMs);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), deadlineMs);
    });
    try {
      const work = (async (): Promise<AdNamesAnswer> => {
        const names = new Map<string, string>();
        const source = await opts.sourceFor(tenantId);
        if (!source) return { names, unavailable: false }; // no connection: no names, cached ones included
        const now = opts.clock.now().getTime();
        const missing: string[] = [];
        for (const id of wanted) {
          const hit = fresh(keyOf(tenantId, id), now);
          if (!hit) missing.push(id);
          else if (hit.name !== null) names.set(id, hit.name);
        }
        if (missing.length === 0) return { names, unavailable: false };
        if (fresh(pauseKeyOf(tenantId), now)) return { names, unavailable: true }; // Meta failed a moment ago
        const fetched = new Map<string, string>();
        for (let i = 0; i < missing.length; i += BATCH) {
          const part = missing.slice(i, i + BATCH);
          const got = await source.adNames(part, { deadline });
          for (const id of part) {
            const name = got.get(id);
            if (typeof name === 'string' && name.length > 0) fetched.set(id, name);
          }
        }
        const until = opts.clock.now().getTime() + ttl;
        for (const id of missing) {
          const name = fetched.get(id) ?? null;
          put(keyOf(tenantId, id), name, until); // a miss is cached too, so an unnamed ad does not ask Meta again
          if (name !== null) names.set(id, name);
        }
        return { names, unavailable: false };
      })();
      // a late answer is dropped (its failure too); the report is not held for Meta
      work.catch(() => undefined);
      const out = await Promise.race([work, late]);
      if (out === 'late') {
        pause();
        return { names: new Map(), unavailable: true };
      }
      return out;
    } catch {
      // Meta refused or failed, or the connection could not be read: ids without names, never an error. Only the pause
      // is kept, so the reads within it do not ask Meta at all.
      pause();
      return { names: new Map(), unavailable: true };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return Object.assign(lookup, {
    connected: opts.connected,
    forgetTenant(tenantId: string) {
      const prefix = tenantPrefix(tenantId);
      for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
    },
  });
}
