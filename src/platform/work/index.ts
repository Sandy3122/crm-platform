// Work queue (PADR-049): enqueue in the business transaction; claims by crm_dispatcher; processing,
// completion and retries under crm_app inside the item's tenant transaction, fenced by attempt.
import { randomInt } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx, type Updateable } from '../db/index.ts';
import type { WorkItemTable } from '../db/schema.ts';
import { isMembershipActive } from '../identity/index.ts';
import { LEASE_MARGIN_MS } from './beside-export.ts';
import { CLAIM, type ClaimOptions, letsRun } from './claim-query.ts';
import {
  type ClaimedItem,
  FencedOut,
  FenceRequired,
  type Outcome,
  type Pool,
  type WorkContext,
  type WorkItemDetails,
  type WorkKind,
  type WorkRegistry,
} from './registry.ts';

export { type FirstLook, firstLook, heldWorkInHands, LEASE_MARGIN_MS, sameSince } from './beside-export.ts';
export type { ClaimOptions } from './claim-query.ts';
export * from './registry.ts';
export {
  listOutcomeUnknown,
  OUTCOME_UNKNOWN_ALERT_MS,
  type OutcomeUnknownSummary,
  outcomeUnknownSummary,
  type WorkTrouble,
  workMetrics,
  workTroubleByTenant,
} from './telemetry.ts';

export interface EnqueueInput {
  kind: string;
  correlationId: string;
  refType?: string;
  refId?: string;
  orderingKey?: string;
  dedupeKey?: string;
  notBefore?: Date;
  dropAfter?: Date;
  membershipId?: string;
  /**
   * The Location whose scope the ROUTE checked when the person started this work (PADR-074 Decision 3). Give it
   * whenever the route's own permission check was Location-scoped, so the delivery fence can re-ask the same
   * question it answered. Left out means tenant-wide, which is what every item written before this column
   * existed means too.
   */
  deliverLocationId?: string;
  /**
   * With a dedupe key: when a ready item with the key already exists, keep the EARLIER of the two `notBefore` times
   * instead of ignoring the new one. For self-arming maintenance work whose next due time can only get sooner.
   */
  keepEarliest?: boolean;
  /**
   * PADR-098 point 2: whether this item runs while its tenant is suspended. Required for a kind that declares
   * `pause.suspendedByItem`, refused for every other kind (their kind-wide answer stands).
   */
  runsWhenSuspended?: boolean;
  /**
   * M12-07: the item's tenant was moved out, so it runs in maintenance and while offboarding. Refused for a kind that does
   * not declare `pause.movedOutByItem`.
   */
  runsWhenMovedOut?: boolean;
  /**
   * M12-02d (PADR-100): this one item runs in maintenance. Refused for a kind that does not declare `pause.maintenanceByItem`.
   */
  runsInMaintenance?: boolean;
}

/** Insert a work item in the caller's (business) transaction. Returns null when coalesced. */
export async function enqueue(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  input: EnqueueInput,
): Promise<string | null> {
  const k = registry.get(input.kind);
  if (k.orderingKey === 'required' && !input.orderingKey) throw new Error(`${k.name} needs an ordering key`);
  if (k.orderingKey === 'none' && input.orderingKey) throw new Error(`${k.name} takes no ordering key`);
  if (k.pause.suspendedByItem && input.runsWhenSuspended === undefined)
    throw new Error(`${k.name} needs runsWhenSuspended`);
  if (!k.pause.suspendedByItem && input.runsWhenSuspended !== undefined)
    throw new Error(`${k.name} decides suspension per kind`);
  if (input.runsWhenMovedOut && !k.pause.movedOutByItem)
    throw new Error(`${k.name} does not run in a tenant that was moved out`);
  if (input.runsInMaintenance && !k.pause.maintenanceByItem)
    throw new Error(`${k.name} has no items that run in maintenance`);
  const movedOut = input.runsWhenMovedOut === true;
  const runsWhenSuspended = input.runsWhenSuspended ?? k.pause.suspended === 'run';
  const notBefore = input.notBefore ?? clock.now();
  let dropAfter = input.dropAfter ?? null;
  if (k.expiry.kind === 'caller' && !dropAfter) throw new Error(`${k.name} needs drop_after`);
  if (k.expiry.kind === 'after' && !dropAfter) dropAfter = new Date(notBefore.getTime() + k.expiry.ms);
  const r = await sql<{ id: string }>`
    insert into platform.work_item
      (kind, pool, priority, ordering_key, dedupe_key, runs_in_maintenance, runs_when_suspended,
       runs_when_offboarding, not_before, drop_after, ref_type, ref_id, membership_id, deliver_location_id,
       correlation_id)
    values (${k.name}, ${k.pool}, ${k.priority}, ${input.orderingKey ?? null}, ${input.dedupeKey ?? null},
            ${k.pause.maintenance === 'run' || movedOut || input.runsInMaintenance === true}, ${runsWhenSuspended},
            ${k.pause.offboarding === 'run' || movedOut},
            ${notBefore}, ${dropAfter},
            ${input.refType ?? null}, ${input.refId ?? null}, ${input.membershipId ?? null},
            ${input.deliverLocationId ?? null}, ${input.correlationId})
    on conflict (tenant_id, kind, dedupe_key) where state = 'ready' and dedupe_key is not null
    ${
      input.keepEarliest
        ? sql`do update set not_before = least(platform.work_item.not_before, excluded.not_before)`
        : sql`do nothing`
    }
    returning id`.execute(tx.db);
  return r.rows[0]?.id ?? null;
}

/**
 * The items of a kind that were enqueued before their tenant was moved out, and are held since: from now on they run as if
 * enqueued with `runsWhenMovedOut` (M12-07). The caller has checked the mark in the same transaction.
 */
export async function releaseForMovedOut(tx: TenantTx, registry: WorkRegistry, kind: string): Promise<void> {
  if (!registry.get(kind).pause.movedOutByItem)
    throw new Error(`${kind} does not run in a tenant that was moved out`);
  await tx.db
    .updateTable('platform.work_item')
    .set({ runs_in_maintenance: true, runs_when_offboarding: true })
    .where('kind', '=', kind)
    .where('state', 'in', ['ready', 'claimed'])
    .where((eb) => eb.or([eb('runs_in_maintenance', '=', false), eb('runs_when_offboarding', '=', false)]))
    .execute();
}

/**
 * For work the worker arms every hour but that needs one run a day: is a run of this kind waiting or running, did one end
 * well in the last day, or did one die in the last day? Without the last part a run that always fails would be armed, die
 * and raise its alert again every hour. A dead item has no `finished_at`; `claimed_at` is the start of its last attempt.
 */
export const ranWithinADay = (kind: string, now: Date) => {
  const dayAgo = new Date(now.getTime() - 86_400_000);
  return sql<boolean>`exists (
    select 1 from platform.work_item
     where kind = ${kind}
       and (state in ('ready', 'claimed')
            or (state = 'done' and finished_at > ${dayAgo})
            or (state = 'dead' and claimed_at > ${dayAgo})))`;
};

/**
 * Drop the waiting (ready, not claimed) item of a kind with this dedupe key, in the caller's (business) transaction:
 * the work it stood for has ended (a removed Page's sweep). A claimed item is left to its handler, which sees the
 * same change. Answers how many items were dropped; `reason` is a fixed code, recorded as the item's last error code.
 */
export async function dropWaiting(
  tx: TenantTx,
  clock: Clock,
  input: { kind: string; dedupeKey: string; reason: string },
): Promise<number> {
  const r = await tx.db
    .updateTable('platform.work_item')
    .set({ state: 'dropped', finished_at: clock.now(), lease_until: null, last_error_code: input.reason })
    .where('kind', '=', input.kind)
    .where('dedupe_key', '=', input.dedupeKey)
    .where('state', '=', 'ready')
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/**
 * Whether a worker may hold an item of this tenant that maintenance pauses (M12-02a). Entering maintenance stops new claims
 * only: work claimed just before goes on until it ends or its lease does. A dead worker's item is waited for until its
 * lease ended LEASE_MARGIN_MS ago; a clock that is more than that ahead is not covered.
 */
export async function pausedWorkInProgress(tx: TenantTx, now: Date): Promise<boolean> {
  const r = await tx.db
    .selectFrom('platform.work_item')
    .select('id')
    .where('state', '=', 'claimed')
    .where('runs_in_maintenance', '=', false)
    .where('lease_until', '>', new Date(now.getTime() - LEASE_MARGIN_MS))
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * Whether a worker may hold an item of `kind` of this tenant (M12-02d), with the same lease and margin: a dead worker's item is
 * waited for that long and no longer, whatever the row it works on says.
 */
export async function workInProgress(tx: TenantTx, kind: string, now: Date): Promise<boolean> {
  const r = await tx.db
    .selectFrom('platform.work_item')
    .select('id')
    .where('state', '=', 'claimed')
    .where('kind', '=', kind)
    .where('lease_until', '>', new Date(now.getTime() - LEASE_MARGIN_MS))
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * Whether the claim would hold this item back now (M12-28). A claim is not taken back when the tenant is frozen, put in maintenance or
 * suspended, and a worker can stand still for longer than its lease. A handler that is about to do something nobody can undo asks here,
 * in the transaction before it, after the shared lifecycle lock (the answer then holds until that transaction ends). When held it answers
 * `reschedule` for now: the item waits like one that was never taken, and no failure is counted.
 */
export async function heldNow(tx: TenantTx, itemId: string): Promise<boolean> {
  const r = await sql<{ held: boolean }>`
    select not ${letsRun('w', 'tn.state', 'tn.mode')} as held
      from platform.work_item w join platform.tenant tn on tn.id = w.tenant_id where w.id = ${itemId}`.execute(
    tx.db,
  );
  return r.rows[0]?.held !== false; // no row: held, never free
}

export async function claim(db: Database, o: ClaimOptions): Promise<ClaimedItem[]> {
  for (let tries = 0; tries < 5; tries++) {
    try {
      const r = await db.withDispatcher(({ db: d }) => CLAIM(o).execute(d));
      return r.rows.map((x) => ({
        id: x.id,
        tenantId: x.tenant_id,
        kind: x.kind,
        attempt: x.attempt,
        orderingKey: x.ordering_key,
        dropAfter: x.drop_after,
        notBefore: x.not_before,
        reclaimed: x.reclaimed,
      }));
    } catch (e) {
      // two dispatchers raced on one ordering key; the unique index refused the second: retry the round
      if ((e as { code?: string }).code === '23505') continue;
      throw e;
    }
  }
  return [];
}

/**
 * PADR-074 Decision 3: the delivery fence asks this whether the person who started the item still holds the
 * permission its kind declares. The composition root builds it from the ONE enforcement point
 * (`createAccess(...).can`) bound to that deployment's permission catalogue, so the work queue never reads roles or
 * grants itself. Not wired, a kind that declares `deliverPermission` withholds its result rather than delivering it.
 */
export type PermissionAtFence = (
  tx: TenantTx,
  membershipId: string,
  permission: string,
  /** the Location the route checked, or null for a tenant-wide check (PADR-074 Decision 3) */
  locationId: string | null,
) => Promise<boolean>;

export interface WorkerPoolOptions {
  pool: Pool;
  workerId: string;
  concurrency: number;
  perTenantPerRound?: number;
  inflightCapPerTenant?: number;
  pollMs?: number;
  /** injectable for tests: returns an integer in [0, max) */
  random?: (max: number) => number;
  /** called after every outcome is recorded (metrics hook; telemetry helpers attach here) */
  onOutcome?: (item: ClaimedItem, outcome: Outcome | { status: 'fenced' }) => void;
  /** called for every claimed item (claim-latency metric) */
  onClaim?: (item: ClaimedItem) => void;
  /**
   * Called when an item's outcome could not be saved, or its own row not read (a database error). Nothing is recorded: the
   * item stays claimed until its lease ends and is then tried again. `errorCode` is a short code, never the error's text.
   */
  onLeftToLease?: (item: ClaimedItem, errorCode: string) => void;
  /**
   * Called when a claim round of the loop failed: nothing was claimed, and the loop asks again after `pollMs`. `errorCode` is a
   * short code, never the error's text.
   */
  onPollFailed?: (pool: Pool, errorCode: string) => void;
  /** called when `item` went back to waiting and the newer waiting item with its dedupe key was merged into it */
  onMerged?: (item: ClaimedItem) => void;
  /** M15-B1: called when a stop gave `item` back because it ran longer than the stop's grace time (see WorkerPool.stop) */
  onGivenBack?: (item: ClaimedItem) => void;
  /** PADR-074 Decision 3: re-checks a kind's declared permission at the delivery fence (see PermissionAtFence) */
  holdsPermission?: PermissionAtFence;
  /**
   * M16-12a: a group of this pool's kinds that may hold at most `cap` places of this process at once (the ad-result sender takes at
   * most half of pool c, so partner webhooks always have room). The claim statement is unchanged: a round claims the other kinds
   * and the group in two calls, each with only its own kinds; the group goes first every other round, so it never starves either.
   */
  kindGroup?: KindGroupCap;
}

/** M16-12a: see WorkerPoolOptions.kindGroup */
export interface KindGroupCap {
  /** whether a kind belongs to the group */
  has: (kind: string) => boolean;
  /** places of this process the group may hold at once (at least 1) */
  cap: number;
}

type OptionalHooks =
  | 'kindGroup'
  | 'onOutcome'
  | 'onClaim'
  | 'onLeftToLease'
  | 'onPollFailed'
  | 'onMerged'
  | 'onGivenBack'
  | 'holdsPermission';

/** An item went back to `ready` while another one with its dedupe key waits (at most one may). */
const isKeyClash = (e: unknown): boolean => {
  const { code, constraint } = (e ?? {}) as { code?: unknown; constraint?: unknown };
  return code === '23505' && constraint === 'work_item_one_ready_per_dedupe';
};

/** The waiting item with the same dedupe key stands for other work, so the two cannot become one (see #mergeWaiting). */
class CannotMerge extends Error {}

const errorCodeOf = (e: unknown): string => {
  const c = (e as { code?: unknown } | null | undefined)?.code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
};

/** what two items must have in common to stand for the same work */
const SAME_WORK = ['ref_type', 'ref_id', 'membership_id', 'deliver_location_id'] as const;
const MERGE_COLUMNS = [
  ...SAME_WORK,
  'runs_when_suspended',
  'drop_after',
  'runs_in_maintenance',
  'runs_when_offboarding',
] as const;

export class WorkerPool {
  readonly #db: Database;
  readonly #registry: WorkRegistry;
  readonly #clock: Clock;
  readonly #o: Required<Omit<WorkerPoolOptions, OptionalHooks>> & Pick<WorkerPoolOptions, OptionalHooks>;
  readonly #inFlight = new Set<Promise<void>>();
  /** items of `kindGroup` this process holds now */
  #groupInFlight = 0;
  /** flips every claim round: the group of kinds claims first every other round */
  #groupFirst = false;
  #running = false;
  #abandoned = false;
  readonly #stopping = new AbortController();
  /** the items this process is working on now, each with the signal its handler gets (aborted when it is given back) */
  readonly #handling = new Map<string, { item: ClaimedItem; ac: AbortController }>();
  /** items given back by a stop (M15-B1), as `id:attempt`: their attempt may not touch the database any more */
  readonly #givenBack = new Set<string>();
  /** the one stop of this pool: a second call shares it */
  #stopped: Promise<number> | undefined;
  #loop: Promise<void> | undefined;

  constructor(db: Database, registry: WorkRegistry, clock: Clock, o: WorkerPoolOptions) {
    this.#db = db;
    this.#registry = registry;
    this.#clock = clock;
    this.#o = {
      perTenantPerRound: 2,
      inflightCapPerTenant: Math.max(1, Math.ceil(o.concurrency / 2)),
      pollMs: 1000,
      random: (max) => (max <= 0 ? 0 : randomInt(max)),
      ...o,
    };
  }

  async #claimRound(): Promise<ClaimedItem[]> {
    const free = this.#o.concurrency - this.#inFlight.size;
    if (free <= 0) return [];
    const kinds = this.#registry.all().filter((k) => k.pool === this.#o.pool);
    const group = this.#o.kindGroup;
    const inGroup = group ? kinds.filter((k) => group.has(k.name)) : [];
    let claimed: ClaimedItem[];
    if (!group || inGroup.length === 0) claimed = await this.#claimOf(kinds, free);
    else {
      const others = kinds.filter((k) => !group.has(k.name));
      const room = (left: number) => Math.min(left, Math.max(1, group.cap) - this.#groupInFlight);
      this.#groupFirst = !this.#groupFirst;
      // `perTenantPerRound` holds per claim call here (with a group, a round has two calls); the bound per business across the
      // whole round is `inflightCapPerTenant`, which the claim statement counts from the items already claimed, the first
      // call's included. A business with many items costs only itself, never the second call of every other business.
      // the first call's items are claimed (committed): a failing second call must not leave them unworked until their lease ends
      const then = async (first: ClaimedItem[], second: () => Promise<ClaimedItem[]>) => {
        try {
          return [...first, ...(await second())];
        } catch (e) {
          if (first.length === 0) throw e;
          this.#tell(() => this.#o.onPollFailed?.(this.#o.pool, errorCodeOf(e)));
          return first;
        }
      };
      if (this.#groupFirst) {
        const g = await this.#claimOf(inGroup, room(free));
        claimed = await then(g, () => this.#claimOf(others, free - g.length));
      } else {
        const o = await this.#claimOf(others, free);
        claimed = await then(o, () => this.#claimOf(inGroup, room(free - o.length)));
      }
      for (const item of claimed) if (group.has(item.kind)) this.#groupInFlight++;
    }
    for (const item of claimed) this.#tell(() => this.#o.onClaim?.(item));
    return claimed;
  }

  /** One call of the claim statement for these kinds only (none, or no room: nothing). */
  async #claimOf(kinds: readonly WorkKind[], batch: number): Promise<ClaimedItem[]> {
    if (kinds.length === 0 || batch <= 0) return [];
    return claim(this.#db, {
      pool: this.#o.pool,
      workerId: this.#o.workerId,
      batch,
      perTenantPerRound: this.#o.perTenantPerRound,
      inflightCapPerTenant: this.#o.inflightCapPerTenant,
      leaseMsByKind: new Map(kinds.map((k) => [k.name, k.leaseMs])),
      defaultLeaseMs: 60_000,
      now: this.#clock.now(),
    });
  }

  /**
   * One claim round; processes what it claimed and waits for it (tests drive the queue with this). Unlike the loop it
   * rejects when an outcome cannot be saved, so a test sees the error itself.
   */
  async runOnce(): Promise<ClaimedItem[]> {
    const items = await this.#claimRound();
    await Promise.all(items.map((i) => this.#track(this.process(i), i)));
    return items;
  }

  /**
   * Claim without waiting for completion (used by the loop and by crash tests). Nobody waits for these items, so one that
   * fails is told here: a rejection nobody catches would end the whole process, with every pool in it.
   */
  async dispatchOnce(): Promise<ClaimedItem[]> {
    const items = await this.#claimRound();
    for (const i of items)
      void this.#track(
        this.process(i).catch((e) => this.#tell(() => this.#o.onLeftToLease?.(i, errorCodeOf(e)))),
        i,
      );
    return items;
  }

  /** A hook that throws changes nothing: a metric must never fail the queue, nor look like an outcome that was not saved. */
  #tell(hook: () => void): void {
    try {
      hook();
    } catch {
      // nothing to do: the work itself is recorded
    }
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = (async () => {
      while (this.#running) {
        const got = await this.dispatchOnce().catch((e): ClaimedItem[] => {
          this.#tell(() => this.#o.onPollFailed?.(this.#o.pool, errorCodeOf(e)));
          return [];
        });
        if (got.length === 0) await new Promise((r) => setTimeout(r, this.#o.pollMs));
      }
    })();
  }

  /**
   * Graceful stop: no new claims; in-flight items finish and record their outcome. Without `graceMs` it waits for them as
   * long as they take. With it (M15-B1; the platform stops a process hard after its own limit), an item still running after
   * `graceMs` is given back: its handler's signal is aborted, this process records nothing more for it, and its lease ends
   * now, so another worker takes it at once (attempt + 1, `reclaimed`) instead of after the lease. That is the same path as
   * a worker that died, so every kind's rule for it holds unchanged: a kind that was speaking to an outside system finds
   * its own record of that on the next attempt and answers `outcome_unknown` or reconciles, never sends twice; and the old
   * attempt is fenced out of every write the moment the new one is claimed. Resolves with the number of items given back.
   */
  stop(o: { graceMs?: number } = {}): Promise<number> {
    this.#stopped ??= this.#stopOnce(o.graceMs);
    return this.#stopped;
  }

  async #stopOnce(graceMs: number | undefined): Promise<number> {
    // the grace time counts from the stop's first moment, the end of the current claim round included
    let timer: NodeJS.Timeout | undefined;
    const graceOver =
      graceMs === undefined
        ? undefined
        : new Promise<false>((r) => {
            timer = setTimeout(() => r(false), Math.max(0, graceMs));
          });
    try {
      this.#running = false;
      this.#stopping.abort();
      const loopDone = this.#loop ?? Promise.resolve();
      if (graceOver === undefined) {
        await loopDone;
        await Promise.allSettled([...this.#inFlight]);
        return 0;
      }
      const inTime = await Promise.race([
        loopDone.then(() => Promise.allSettled([...this.#inFlight])).then(() => true),
        graceOver,
      ]);
      if (inTime) return 0;
      const given = await this.#giveBack();
      await Promise.allSettled([...this.#inFlight]);
      return given;
    } finally {
      clearTimeout(timer);
    }
  }

  /** M15-B1: see stop. Nothing more is recorded by this process; a database error leaves that item to its lease, as before. */
  async #giveBack(): Promise<number> {
    this.#running = false; // a claim round still running when the grace ended starts nothing new
    this.#abandoned = true;
    const items = [...this.#handling.values()];
    // first fenced in this process, then told, then the lease ended: the old attempt writes nothing from here on, also if
    // the database refuses the give-back below (then the item waits for its lease, as after a crash)
    for (const { item } of items) this.#givenBack.add(`${item.id}:${item.attempt}`);
    for (const { ac } of items) ac.abort(new Error('stopping'));
    let given = 0;
    for (const { item } of items) {
      try {
        const r = await this.#db.withTenant(item.tenantId, (tx) =>
          tx.db
            .updateTable('platform.work_item')
            .set({ lease_until: new Date(this.#clock.now().getTime() - 1) })
            .where('id', '=', item.id)
            .where('attempt', '=', item.attempt)
            .where('state', '=', 'claimed')
            .executeTakeFirst(),
        );
        if (r.numUpdatedRows === 1n) {
          given++;
          this.#tell(() => this.#o.onGivenBack?.(item));
        }
      } catch (e) {
        this.#tell(() => this.#o.onLeftToLease?.(item, errorCodeOf(e)));
      }
    }
    return given;
  }

  /** Hard stop, as if the process were killed: in-flight items record nothing; their leases expire. */
  abandon(): void {
    this.#running = false;
    this.#abandoned = true;
  }

  #track(p: Promise<void>, item?: ClaimedItem): Promise<void> {
    const grouped = item !== undefined && this.#o.kindGroup?.has(item.kind) === true;
    const t = p.finally(() => {
      this.#inFlight.delete(t);
      if (grouped) this.#groupInFlight--;
    });
    this.#inFlight.add(t);
    return t;
  }

  async process(item: ClaimedItem): Promise<void> {
    const ac = new AbortController();
    this.#handling.set(item.id, { item, ac });
    try {
      await this.#processWith(item, ac);
    } finally {
      this.#handling.delete(item.id);
    }
  }

  async #processWith(item: ClaimedItem, ac: AbortController): Promise<void> {
    const kind = this.#registry.get(item.kind);
    const now = this.#clock.now();
    if (item.dropAfter && item.dropAfter.getTime() <= now.getTime()) {
      return this.#record(item, kind, { status: 'dropped', reason: 'expired' });
    }
    // Revocation at use (PADR-039): work a person started is re-checked against their Membership by the
    // platform, not by each handler, so no kind can forget it. A removed person's queued work never starts
    // (dropped below). A handler already running when the Membership is removed still finishes (PADR-074);
    // its result is withheld at the completion and delivery fence instead — see deliverIn below.
    const stillMember = await this.#db.withTenant(item.tenantId, async (tx) => {
      const r = await tx.db
        .selectFrom('platform.work_item')
        .select('membership_id')
        .where('id', '=', item.id)
        .executeTakeFirstOrThrow();
      return r.membership_id === null || isMembershipActive(tx, r.membership_id, now);
    });
    if (!stillMember) return this.#record(item, kind, { status: 'dropped', reason: 'membership_removed' });
    if (ac.signal.aborted) return; // given back by a stop before its handler began (M15-B1): another worker takes it
    const timer = setTimeout(() => ac.abort(new Error('timeout')), kind.timeoutMs);
    let completed = false;
    // What completeIn/deliverIn actually recorded, so the outcome reported to metrics matches the
    // database state even though the handler's own return value is always {status: 'done'}.
    let completedAs: 'done' | 'withheld' | undefined;
    // M15-B1: an attempt given back at a stop is fenced here, in the process, before any SQL: the same FencedOut as a lost
    // claim, so a handler that wakes up late records nothing, also before another worker took the item
    const givenBack = () => this.#givenBack.has(`${item.id}:${item.attempt}`);
    const fence = () => {
      if (givenBack()) throw new FencedOut(item.id, item.attempt);
    };
    const ctx: WorkContext = {
      item,
      clock: this.#clock,
      signal: ac.signal,
      stopping: this.#stopping.signal,
      details: () => this.#details(item),
      inTenant: async (fn) => {
        fence();
        return this.#db.withTenant(item.tenantId, (tx) => {
          fence();
          return fn(tx);
        });
      },
      completeIn: async (tx) => {
        fence();
        // A kind that declares deliverPermission asked for the fence; it does not get to go around it
        // (PADR-074 Decision 3). Thrown before anything is written, so the handler's transaction rolls back.
        if (kind.deliverPermission !== undefined) throw new FenceRequired(kind.name);
        const r = await tx.db
          .updateTable('platform.work_item')
          .set({ state: 'done', finished_at: this.#clock.now(), lease_until: null, last_error_code: null })
          .where('id', '=', item.id)
          .where('attempt', '=', item.attempt)
          .where('state', '=', 'claimed')
          .executeTakeFirst();
        if (r.numUpdatedRows !== 1n) throw new FencedOut(item.id, item.attempt);
        completed = true;
        completedAs = 'done';
      },
      deliverIn: async (tx, deliver) => {
        fence();
        const now2 = this.#clock.now();
        // Lock the fence FIRST, before deliver() runs: a lease already lost (another worker took the
        // item, or it is no longer 'claimed') throws here, so a stale worker never hands anything over.
        const locked = await tx.db
          .selectFrom('platform.work_item')
          .select(['membership_id', 'deliver_location_id'])
          .where('id', '=', item.id)
          .where('attempt', '=', item.attempt)
          .where('state', '=', 'claimed')
          .forUpdate()
          .executeTakeFirst();
        if (locked === undefined) throw new FencedOut(item.id, item.attempt);
        // Lock the Membership row too (if any), so a removal racing this delivery either already
        // committed (seen below) or is serialized to wait for this transaction (PADR-074).
        const membershipOk =
          locked.membership_id === null ||
          (await isMembershipActive(tx, locked.membership_id, now2, { lock: true }));
        // PADR-074 Decision 3, the permission half: the right that let this person start the work must still be
        // held when its result is handed over. A kind that hands nothing to a person declares no permission, and a
        // system item (no Membership) has nobody to check. Asked through the one enforcement point, which the
        // composition root wires in: unwired, a kind that declares one fails closed rather than delivering.
        // A kind may declare several permissions (M11-11: the whole-tenant export needs every field-read right too);
        // the person must still hold EVERY one of them.
        const declared = kind.deliverPermission;
        const permissions =
          declared === undefined ? [] : typeof declared === 'string' ? [declared] : declared;
        let withheldBecause: 'membership_removed' | 'permission_removed' | 'permission_check_missing' =
          'membership_removed';
        let permissionOk = true;
        if (membershipOk && permissions.length > 0 && locked.membership_id !== null) {
          const holds = this.#o.holdsPermission;
          if (holds === undefined) {
            permissionOk = false;
            withheldBecause = 'permission_check_missing';
          } else {
            for (const permission of permissions) {
              if (!(await holds(tx, locked.membership_id, permission, locked.deliver_location_id))) {
                permissionOk = false;
                withheldBecause = 'permission_removed';
                break;
              }
            }
          }
        }
        const stillOk = membershipOk && permissionOk;
        if (stillOk) {
          await deliver();
          const u = await tx.db
            .updateTable('platform.work_item')
            .set({ state: 'done', finished_at: now2, lease_until: null, last_error_code: null })
            .where('id', '=', item.id)
            .where('attempt', '=', item.attempt)
            .where('state', '=', 'claimed')
            .executeTakeFirst();
          if (u.numUpdatedRows !== 1n) throw new FencedOut(item.id, item.attempt);
          completedAs = 'done';
        } else {
          // Nothing is handed over: `deliver()` is never called. The item still ends with its work
          // recorded (PADR-074 Decision 3): terminal state `withheld`, audited `membership_removed`.
          // Before that, the result itself goes (Decision 3, last part): a report or file the handler
          // built must not outlive the fence that refused to hand it over. Same transaction, same locks,
          // so it is deleted exactly when the withholding is recorded, or not at all.
          if (kind.deleteWithheldResult !== undefined) await kind.deleteWithheldResult(tx, item);
          const u = await tx.db
            .updateTable('platform.work_item')
            .set({
              state: 'withheld',
              finished_at: now2,
              lease_until: null,
              last_error_code: withheldBecause,
            })
            .where('id', '=', item.id)
            .where('attempt', '=', item.attempt)
            .where('state', '=', 'claimed')
            .executeTakeFirst();
          if (u.numUpdatedRows !== 1n) throw new FencedOut(item.id, item.attempt);
          completedAs = 'withheld';
        }
        completed = true;
      },
      stillClaimedIn: async (tx) => {
        fence();
        const r = await tx.db
          .selectFrom('platform.work_item')
          .select('id')
          .where('id', '=', item.id)
          .where('attempt', '=', item.attempt)
          .where('state', '=', 'claimed')
          .forUpdate()
          .executeTakeFirst();
        return r !== undefined;
      },
      claimSeenIn: async (tx) => {
        if (givenBack()) return false;
        const r = await tx.db
          .selectFrom('platform.work_item')
          .select('id')
          .where('id', '=', item.id)
          .where('attempt', '=', item.attempt)
          .where('state', '=', 'claimed')
          .executeTakeFirst();
        return r !== undefined;
      },
      // a heartbeat after the give-back would take the item back from the worker that has it now
      heartbeat: async () =>
        !givenBack() &&
        this.#db.withTenant(item.tenantId, async (tx) => {
          const r = await tx.db
            .updateTable('platform.work_item')
            .set({ lease_until: new Date(this.#clock.now().getTime() + kind.leaseMs) })
            .where('id', '=', item.id)
            .where('attempt', '=', item.attempt)
            .where('state', '=', 'claimed')
            .executeTakeFirst();
          return r.numUpdatedRows === 1n;
        }),
    };
    let outcome: Outcome;
    try {
      outcome = await Promise.race([
        kind.handler(ctx),
        new Promise<never>((_, reject) =>
          ac.signal.addEventListener('abort', () => reject(ac.signal.reason)),
        ),
      ]);
    } catch (e) {
      if (e instanceof FencedOut) {
        this.#tell(() => this.#o.onOutcome?.(item, { status: 'fenced' }));
        return;
      }
      if (e instanceof FenceRequired) {
        // A code defect: retrying runs the same wrong path again, so it goes straight to the
        // dead-letter owner instead of looping (PADR-074 Decision 3).
        outcome = { status: 'dead', errorCode: e.code };
      } else {
        const code = ac.signal.aborted ? 'timeout' : ((e as { code?: string }).code ?? 'handler_error');
        outcome = { status: 'retry', errorCode: code };
      }
    } finally {
      clearTimeout(timer);
    }
    if (this.#abandoned) return; // the process "died": nothing is recorded
    if (outcome.status === 'done' && !completed && kind.deliverPermission !== undefined) {
      // The handler of a declaring kind returned done without going through the fence at all (it called
      // neither completeIn, which now refuses, nor deliverIn). The permission was never re-checked, so this
      // is not a delivery we can record as done: dead, for the dead-letter owner (PADR-074 Decision 3).
      outcome = { status: 'dead', errorCode: 'fence_bypassed' };
    }
    if (outcome.status === 'done' && completed) {
      // The handler's own return value is always {status: 'done'}; completedAs carries what
      // completeIn/deliverIn actually recorded, so a withheld result is not reported as delivered.
      this.#tell(() =>
        this.#o.onOutcome?.(item, completedAs === 'withheld' ? { status: 'withheld' } : { status: 'done' }),
      );
      return;
    }
    await this.#record(item, kind, outcome);
  }

  async #details(item: ClaimedItem): Promise<WorkItemDetails> {
    return this.#db.withTenant(item.tenantId, async (tx) => {
      const r = await tx.db
        .selectFrom('platform.work_item')
        .select(['ref_type', 'ref_id', 'membership_id', 'correlation_id'])
        .where('id', '=', item.id)
        .executeTakeFirstOrThrow();
      return {
        refType: r.ref_type,
        refId: r.ref_id,
        membershipId: r.membership_id,
        correlationId: r.correlation_id,
      };
    });
  }

  async #record(item: ClaimedItem, kind: WorkKind, outcome: Outcome): Promise<void> {
    let saved: { fenced: boolean; merged: boolean; deadCode?: string };
    for (let tries = 1, merge = false; ; tries++) {
      try {
        saved = await this.#save(item, kind, outcome, merge);
        break;
      } catch (e) {
        // the refused statement ended that transaction: save again in a new one, merging with the item that waits. More
        // than once only when yet another one was asked for in between.
        if (e instanceof CannotMerge) outcome = { status: 'dead', errorCode: 'key_clash' };
        else if (tries < 5 && isKeyClash(e)) merge = true;
        else throw e;
      }
    }
    const { fenced, merged, deadCode } = saved;
    if (merged) this.#tell(() => this.#o.onMerged?.(item));
    this.#tell(() => this.#o.onOutcome?.(item, fenced ? { status: 'fenced' } : outcome));
    // the kind's own dead-letter hook: after the dead state is committed (never for a lost claim), whether the handler
    // returned dead or the retries ran out (a throw or a timeout). A hook that throws changes nothing here.
    if (!fenced && deadCode !== undefined && kind.onDeadLetter) {
      try {
        kind.onDeadLetter(item, deadCode);
      } catch {
        // an alert must never fail the queue
      }
    }
  }

  /**
   * One item per dedupe key waits for its work. When `item` goes back to waiting and a newer one with its key already
   * waits, the two become one, as if the newer had been asked for a moment later: this item stays (its key, its failures,
   * its place in the ordering key), the newer ends `dropped` with `merged`. The later of the two expiries holds. After a
   * reschedule the earlier of the two times holds, so the newer request is not made to wait; after a failure this item's own
   * time holds, so a new request never cuts a backoff or a vendor's Retry-After short. So work cancelled by its key
   * (`dropWaiting`) has no copy without a key, and a chain that arms its own successor never becomes two.
   *
   * Only items that stand for the same work are merged: the same reference, person and Location, for a kind with
   * `suspendedByItem` the same answer to suspension, and a kind without `deleteWithheldResult` (its deleter cannot tell
   * the result of the one from that of the other). Otherwise the kind's dedupe key is wrong, a code defect: `item` ends
   * `dead` with `key_clash`, for its dead-letter owner, and the waiting item is not touched. Never dropped in silence,
   * and nobody is handed work another person asked for. The rights to run in maintenance and while offboarding add up:
   * only a clinic that was moved out gives them to an item that can be merged (the export of a move has them too, and is
   * never merged: its kind has a deleter), and without them the merged item would be held for ever. Where the kind answers for suspension, its answer of today holds: two items differ there only because a
   * release changed that answer in between, which is no defect of the key.
   */
  async #mergeWaiting(
    tx: TenantTx,
    item: ClaimedItem,
    kind: WorkKind,
    now: Date,
    rescheduledTo: Date | undefined,
  ): Promise<Updateable<WorkItemTable> | undefined> {
    // our claim first, locked until the commit: a worker that lost it must not end the waiting item
    const own = await tx.db
      .selectFrom('platform.work_item')
      .select(['dedupe_key', ...MERGE_COLUMNS])
      .where('id', '=', item.id)
      .where('attempt', '=', item.attempt)
      .where('state', '=', 'claimed')
      .forUpdate()
      .executeTakeFirst();
    if (!own) return undefined;
    const waiting = await tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'not_before', ...MERGE_COLUMNS])
      .where('kind', '=', item.kind)
      .where('dedupe_key', '=', own.dedupe_key)
      .where('state', '=', 'ready')
      .forUpdate()
      .executeTakeFirst();
    if (!waiting) return undefined; // claimed or cancelled in between
    const byItem = kind.pause.suspendedByItem === true;
    if (
      kind.deleteWithheldResult !== undefined ||
      SAME_WORK.some((c) => own[c] !== waiting[c]) ||
      (byItem && own.runs_when_suspended !== waiting.runs_when_suspended)
    )
      throw new CannotMerge();
    await tx.db
      .updateTable('platform.work_item')
      .set({ state: 'dropped', finished_at: now, last_error_code: 'merged' })
      .where('id', '=', waiting.id)
      .execute();
    return {
      runs_when_suspended: byItem ? own.runs_when_suspended : kind.pause.suspended === 'run',
      runs_in_maintenance: own.runs_in_maintenance || waiting.runs_in_maintenance,
      runs_when_offboarding: own.runs_when_offboarding || waiting.runs_when_offboarding,
      ...(rescheduledTo && waiting.not_before < rescheduledTo ? { not_before: waiting.not_before } : {}),
      drop_after:
        own.drop_after === null || waiting.drop_after === null
          ? null // never expires
          : waiting.drop_after > own.drop_after
            ? waiting.drop_after
            : own.drop_after,
    };
  }

  async #save(
    item: ClaimedItem,
    kind: WorkKind,
    outcome: Outcome,
    merge: boolean,
  ): Promise<{ fenced: boolean; merged: boolean; deadCode?: string }> {
    const now = this.#clock.now();
    return this.#db.withTenant(item.tenantId, async (tx) => {
      // our claim first, locked until the commit: a worker that lost it records nothing and deletes nothing, because the
      // result may be the one of the attempt that took over (M12-22)
      const own = await tx.db
        .selectFrom('platform.work_item')
        .select('failures')
        .where('id', '=', item.id)
        .where('attempt', '=', item.attempt)
        .where('state', '=', 'claimed')
        .forUpdate()
        .executeTakeFirst();
      if (!own) return { fenced: true, merged: false };
      let set: Updateable<WorkItemTable>;
      switch (outcome.status) {
        case 'done':
          set = { state: 'done', finished_at: now, lease_until: null, last_error_code: null };
          break;
        case 'withheld':
          // Only reached if a kind returns {status:'withheld'} without having called deliverIn (not
          // the normal path: deliverIn records this state itself, inside the handler's transaction).
          set = {
            state: 'withheld',
            finished_at: now,
            lease_until: null,
            last_error_code: 'membership_removed',
          };
          break;
        case 'dropped':
          set = { state: 'dropped', finished_at: now, lease_until: null, last_error_code: outcome.reason };
          break;
        case 'dead':
          set = {
            state: 'dead',
            lease_until: null,
            last_error_code: outcome.errorCode,
            failures: own.failures + 1,
          };
          break;
        case 'reschedule':
          set = { state: 'ready', not_before: outcome.notBefore, lease_until: null, claimed_by: null };
          break;
        case 'outcome_unknown':
          set = {
            state: 'outcome_unknown',
            lease_until: null,
            last_error_code: outcome.errorCode,
            failures: own.failures + 1,
          };
          break;
        case 'retry': {
          const failures = own.failures + 1;
          if (failures >= kind.retry.maxAttempts) {
            set = { state: 'dead', lease_until: null, last_error_code: outcome.errorCode, failures };
          } else {
            // exponential backoff with full jitter, honouring a vendor's Retry-After
            const cap = Math.min(kind.retry.maxDelayMs, kind.retry.baseDelayMs * 2 ** (failures - 1));
            const delay = Math.max(this.#o.random(cap + 1), outcome.retryAfterMs ?? 0);
            set = {
              state: 'ready',
              not_before: new Date(now.getTime() + delay),
              lease_until: null,
              claimed_by: null,
              last_error_code: outcome.errorCode,
              failures,
            };
          }
          break;
        }
      }
      // PADR-074 Decision 3: a result that is not handed over is deleted. `deliverIn` does that for the result it refuses to
      // hand over, but an item can end WITHOUT ever reaching the fence - dropped before its handler ran (a removed
      // Membership, an expired drop_after), dead by its handler, by a fence-bypass code or because its retries ran out -
      // and the result an earlier attempt built would then outlive it. So the state the item really ENDS in decides, not
      // the outcome: a retry that will run again deletes nothing, the last one does (isolation-auditor, 2026-12-05, M1;
      // M12-22).
      //
      // A throw here rolls this recording back with it: the item stays claimed, its lease expires and it is tried
      // again. That is deliberate and it is the same direction the fence takes - a result that cannot be deleted
      // must not be written off as finished - but it means a deleter that ALWAYS throws keeps the item out of a
      // terminal state. Its dead-letter owner sees the item sitting there, which is the right place for it.
      if (set.state === 'withheld' || set.state === 'dropped' || set.state === 'dead')
        await kind.deleteWithheldResult?.(tx, item);
      const taken =
        merge && set.state === 'ready'
          ? await this.#mergeWaiting(
              tx,
              item,
              kind,
              now,
              outcome.status === 'reschedule' ? outcome.notBefore : undefined,
            )
          : undefined;
      if (taken) set = { ...set, ...taken };
      const merged = taken !== undefined;
      const r = await tx.db
        .updateTable('platform.work_item')
        .set(set)
        .where('id', '=', item.id)
        .where('attempt', '=', item.attempt)
        .where('state', '=', 'claimed')
        .executeTakeFirst();
      const fenced = r.numUpdatedRows !== 1n;
      if (set.state !== 'dead') return { fenced, merged };
      return { fenced, merged, deadCode: (set.last_error_code as string | null | undefined) ?? 'dead' };
    });
  }
}
