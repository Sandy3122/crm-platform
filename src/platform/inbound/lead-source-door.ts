// The front door of the incoming webhook in one API copy (M16-05 part 05b, review H1): what the public route reads BEFORE a
// sender has proved itself, kept small, so a flood of strangers cannot take the small shared pools from everyone else.
//
//   * Router reads (the router role's pool has two connections, shared with WhatsApp, Meta and the forms) go through their own
//     gate: one at a time, a short queue, a short wait. Full or too long: `GateBusy`, which the route answers 503 with
//     Retry-After (never 429: B1, a proven delivery is never told it sent too much because of others).
//   * Look-ups of the same id at the same moment share one router read (a tool sending a burst costs one).
//   * The tenant calls before the proof (the source's status, its working keys, the business's standing, and the marks) go
//     through a second gate of a few places: a real id with wrong secrets cannot take the main pool either. A mark that finds
//     that gate full is skipped (it is a hint for staff; the next refusal writes it).
//   * Reads of the same source at the same moment share one tenant read, and the door's tenant calls of one business run one
//     after another (N1): a flood on one real id holds one connection at a time, and the gate keeps its other places for the
//     other businesses.
//   * A public id that was found, in a business that takes entries, is remembered 10 minutes, renewed on every request (at
//     most 10,000), so a source in use needs no router read: a flood of random ids that fills the router gate cannot keep its
//     proven deliveries out (N1). After 60 s the mapping is looked up again, but only when the router gate is free; while it
//     is busy the mapping is used as it is. What a remembered id points to is checked on every request in its tenant (status,
//     keys, standing): a source that was removed, or a business that is being moved or was moved away, forgets it and the id
//     is looked up again. The transaction that stores a delivery checks move and status once more; "gone" or "moving" there
//     forgets it too.
//   * An id with no row at all is remembered 60 s (at most 10,000), so the same unknown id costs one router read a minute (and
//     answers 401 for nothing). Never an id that was found but refused, and never after an error.
//   * Look-ups of ids that are not remembered cost the asking address one token of its own bucket when they found no row
//     (rate-limit.ts, R1: 30, then one every 2 s). While it is empty, that address's look-ups of ids not remembered get
//     `LookupsUsedUp` (503 with Retry-After) without asking the router: a flood of random ids slows only its own address, and
//     a source that is not remembered (after a restart) is still found for everyone else.
//   * A call of one business waits at most 1 s for the one before it (R3); a re-check of a remembered id that fails, busy or
//     with a database error, keeps the remembered mapping (R4).
//   * The mark of a refusal for staff (lead-source-proof.ts) is written at most once a minute per source and code by this copy:
//     a flood of wrong secrets runs no UPDATE per request.
// Nothing here logs; the ids live in this process's memory only.
import type { Database } from '../db/index.ts';
import { ConcurrencyGate, GateBusy } from '../http/concurrency-gate.ts';
import type { RateLimiter } from '../http/rate-limit.ts';
import {
  findLeadSource,
  type LeadSourceGate,
  type LeadSourceLookup,
  type LeadSourceRefusalCode,
  leadSourceGate,
  markLeadSourceRefused,
} from './lead-source-proof.ts';

/** Router reads of this route at the same moment, and how many wait for how long. */
export const ROUTER_READS = { limit: 1, queue: 32, waitMs: 1_000 } as const;
/**
 * Tenant calls before the proof at the same moment (reads and the staff marks), and how many wait for how long. Three, plus
 * the standing reads a router look-up makes only for an id held by several businesses (a move): one at a time, in the router
 * gate.
 */
export const UNPROVEN_TENANT_READS = { limit: 3, queue: 64, waitMs: 1_000 } as const;
/** how long a found id is remembered after its last use, and after how long it is looked up again when the router is free */
export const FOUND_KEPT_MS = 10 * 60_000;
export const FOUND_RECHECK_MS = 60_000;
export const UNKNOWN_KEPT_MS = 60_000;
export const MARK_KEPT_MS = 60_000;
export const DOOR_MEMORY_MAX = 10_000;

/** A bounded memory with a time per entry, by the platform clock; the oldest goes first when full. */
class Remembered<V> {
  readonly #entries = new Map<string, { value: V; until: number }>();
  readonly #max: number;
  constructor(max: number) {
    this.#max = max;
  }
  get(key: string, now: number): V | undefined {
    const e = this.#entries.get(key);
    if (!e) return undefined;
    if (e.until <= now) {
      this.#entries.delete(key);
      return undefined;
    }
    return e.value;
  }
  set(key: string, value: V, until: number): void {
    this.#entries.delete(key);
    if (this.#entries.size >= this.#max) {
      const oldest = this.#entries.keys().next();
      if (!oldest.done) this.#entries.delete(oldest.value);
    }
    this.#entries.set(key, { value, until });
  }
  delete(key: string): void {
    this.#entries.delete(key);
  }
}

/** how long a call of one business waits for the call before it (R3) */
export const BUSINESS_CHAIN_WAIT_MS = 1_000;

/** This address used up its look-ups of ids with no row (R1): 503 with Retry-After, the router is not asked. */
export class LookupsUsedUp extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super('lead source look-ups used up');
    this.name = 'LookupsUsedUp';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export type DoorAnswer =
  | { readonly kind: 'found'; readonly tenantId: string; readonly gate: LeadSourceGate }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'moving' };

export class LeadSourceDoor {
  readonly #db: Database;
  readonly #router = new ConcurrencyGate(ROUTER_READS);
  readonly #tenant = new ConcurrencyGate(UNPROVEN_TENANT_READS);
  readonly #found = new Remembered<{ tenantId: string; sourceId: string; checkedAt: number }>(
    DOOR_MEMORY_MAX,
  );
  readonly #unknown = new Remembered<true>(DOOR_MEMORY_MAX);
  readonly #marked = new Remembered<true>(DOOR_MEMORY_MAX);
  readonly #looking = new Map<string, Promise<LeadSourceLookup>>();
  readonly #reading = new Map<string, Promise<LeadSourceGate | undefined>>();
  /** the last tenant call of each business, so the next one waits for it */
  readonly #tenantTail = new Map<string, Promise<void>>();

  readonly #limiter: RateLimiter;

  constructor(db: Database, limiter: RateLimiter) {
    this.#db = db;
    this.#limiter = limiter;
  }

  /**
   * The source a public id names, with its status and working keys, for a request from `address`. Throws `GateBusy` when the
   * reads are full and `LookupsUsedUp` when this address used up its look-ups that ended without a source.
   */
  async resolve(publicId: string, now: Date, address: string): Promise<DoorAnswer> {
    const at = now.getTime();
    if (this.#unknown.get(publicId, at)) return { kind: 'unknown' };
    let known = this.#found.get(publicId, at);
    if (known && at - known.checkedAt > FOUND_RECHECK_MS && this.#router.free) {
      // looked up again only while the router gate is free: a flood elsewhere never makes a source in use wait
      let fresh: LeadSourceLookup | undefined;
      try {
        fresh = await this.#lookUp(publicId);
      } catch {
        // busy, or a database error: the remembered mapping is used; every later check still runs (R4)
      }
      if (fresh?.kind === 'found') {
        known = { tenantId: fresh.tenantId, sourceId: fresh.sourceId, checkedAt: at };
      } else if (fresh !== undefined) {
        this.#found.delete(publicId);
        if (fresh.kind === 'moving') return { kind: 'moving' };
        if (fresh.lasting) this.#unknown.set(publicId, true, at + UNKNOWN_KEPT_MS);
        return { kind: 'unknown' };
      }
    }
    if (known) {
      const gate = await this.#gateOf(known.tenantId, known.sourceId, now);
      if (gate && gate.status !== 'removed' && gate.takesEntries) {
        // renewed on every use: a source in use stays remembered
        this.#found.set(publicId, known, at + FOUND_KEPT_MS);
        return { kind: 'found', tenantId: known.tenantId, gate };
      }
      // removed, moved or being moved since it was remembered: look it up again
      this.#found.delete(publicId);
    }
    // an id not remembered: only while this address has look-ups left (R1), so a flooding address slows only itself
    const wait = this.#limiter.leadSourceLookupWait(address);
    if (wait > 0) throw new LookupsUsedUp(wait);
    const found = await this.#lookUp(publicId);
    // every look-up that ends without a source costs this address a token, a removed or moving one too: else someone with many
    // ids of removed sources could keep the router gate full for free
    if (found.kind !== 'found') {
      this.#limiter.leadSourceNoRow(address);
      if (found.kind === 'unknown' && found.lasting) this.#unknown.set(publicId, true, at + UNKNOWN_KEPT_MS);
      return { kind: found.kind };
    }
    const gate = await this.#gateOf(found.tenantId, found.sourceId, now);
    if (!gate?.takesEntries || gate.status === 'removed') {
      this.#limiter.leadSourceNoRow(address);
      // removed is final, so it is remembered like an id with no row
      if (gate?.status === 'removed') this.#unknown.set(publicId, true, at + UNKNOWN_KEPT_MS);
      return { kind: !gate || gate.status === 'removed' ? 'unknown' : 'moving' };
    }
    this.#found.set(
      publicId,
      { tenantId: found.tenantId, sourceId: found.sourceId, checkedAt: at },
      at + FOUND_KEPT_MS,
    );
    return { kind: 'found', tenantId: found.tenantId, gate };
  }

  /** Forgets a remembered id (the storing transaction found the source gone or its business moving). */
  forget(publicId: string): void {
    this.#found.delete(publicId);
  }

  /** Keeps a refusal on the source for staff, at most once a minute per source and code from this copy. */
  async mark(tenantId: string, sourceId: string, code: LeadSourceRefusalCode, now: Date): Promise<void> {
    const key = `${sourceId}:${code}`;
    const at = now.getTime();
    if (this.#marked.get(key, at)) return;
    this.#marked.set(key, true, at + MARK_KEPT_MS);
    try {
      await this.#oneAtATime(tenantId, () => markLeadSourceRefused(this.#db, tenantId, sourceId, code, now));
    } catch (e) {
      this.#marked.delete(key);
      if (!(e instanceof GateBusy)) throw e;
    }
  }

  /** One router read per id at a time: look-ups that come while one runs share it. */
  #lookUp(publicId: string): Promise<LeadSourceLookup> {
    const running = this.#looking.get(publicId);
    if (running) return running;
    const look = this.#router
      .run(() => findLeadSource(this.#db, publicId))
      .finally(() => this.#looking.delete(publicId));
    this.#looking.set(publicId, look);
    return look;
  }

  /**
   * The tenant calls of this door for one business run one after another, each inside the small gate: a flood on one business
   * holds at most one connection, and the gate's other places stay for the other businesses (N1).
   */
  #oneAtATime<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    const before = this.#tenantTail.get(tenantId) ?? Promise.resolve();
    // the wait for the call before has the same limit as the gate's own queue (R3): then GateBusy, 503
    const waited = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new GateBusy()), BUSINESS_CHAIN_WAIT_MS);
      void before.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    const run = waited.then(() => this.#tenant.run(work));
    // the next call waits for the one before AND this one, so a call that gave up never lets two overlap
    const tail = Promise.allSettled([before, run]).then(() => undefined);
    this.#tenantTail.set(tenantId, tail);
    void tail.then(() => {
      if (this.#tenantTail.get(tenantId) === tail) this.#tenantTail.delete(tenantId);
    });
    return run;
  }

  /** The source's status, keys and standing; reads of one source at the same moment share one (N1). */
  #gateOf(tenantId: string, sourceId: string, now: Date): Promise<LeadSourceGate | undefined> {
    const key = `${tenantId}:${sourceId}`;
    const running = this.#reading.get(key);
    if (running) return running;
    const read = this.#oneAtATime(tenantId, () =>
      this.#db.withTenant(tenantId, (tx) => leadSourceGate(tx, sourceId, now)),
    ).finally(() => this.#reading.delete(key));
    this.#reading.set(key, read);
    return read;
  }
}
