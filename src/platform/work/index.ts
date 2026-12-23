// Work queue (PADR-049): enqueue in the business transaction; claims by crm_dispatcher; processing,
// completion and retries under crm_app inside the item's tenant transaction, fenced by attempt.
import { randomInt } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx, type Updateable } from '../db/index.ts';
import type { WorkItemTable } from '../db/schema.ts';
import { isMembershipActive } from '../identity/index.ts';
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

export * from './registry.ts';
export {
  listOutcomeUnknown,
  OUTCOME_UNKNOWN_ALERT_MS,
  type OutcomeUnknownSummary,
  outcomeUnknownSummary,
  workMetrics,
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
            ${k.pause.maintenance === 'run' || movedOut}, ${runsWhenSuspended},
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

/** How long after its lease ended an item still counts as held: a move runs on an operator's host, whose clock may be wrong. */
export const LEASE_MARGIN_MS = 15 * 60_000;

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

export interface ClaimOptions {
  pool: Pool;
  workerId: string;
  batch: number;
  perTenantPerRound: number;
  inflightCapPerTenant: number;
  leaseMsByKind: Map<string, number>;
  defaultLeaseMs: number;
  now: Date;
}

// Claim rules (PADR-049 as built, PADR-069 spike findings):
// - tenants with ready work found by a loose index scan; per tenant at most perTenantPerRound items
//   and never above its in-flight cap in this pool;
// - within the round: priority class, then the tenant served least recently, then age;
// - ordering key: only the oldest ready item of a key, and only while none of that key is claimed;
// - only kinds registered in this deployment's pool (an old worker never takes a new kind);
// - tenant state: provisioning and deleted tenants are not served; an offboarding tenant only its items that run
//   when offboarding (M11-14: the export and its cleanup); maintenance holds every kind that does not run in
//   maintenance; suspension holds every kind that does not run when suspended;
// - expired leases are reclaimed (attempt + 1 fences the previous worker);
// - the lock step repeats the whole eligibility rule (READ COMMITTED re-check on the newest row).
// Exported for its test, which asks PostgreSQL for the plan of this very statement; everything else calls `claim`.
export const CLAIM = (o: ClaimOptions) => {
  const kinds = [...o.leaseMsByKind.keys()];
  const leases = [...o.leaseMsByKind.values()].map((ms) => ms / 1000);
  return sql<{
    id: string;
    tenant_id: string;
    kind: string;
    attempt: number;
    ordering_key: string | null;
    drop_after: Date | null;
    not_before: Date;
    reclaimed: boolean;
  }>`
with recursive tenants as (
  (select w.tenant_id from platform.work_item w
     where w.pool = ${o.pool} and w.state = 'ready' order by w.tenant_id limit 1)
  union all
  select (select w.tenant_id from platform.work_item w
            where w.pool = ${o.pool} and w.state = 'ready' and w.tenant_id > t.tenant_id
            order by w.tenant_id limit 1)
    from tenants t where t.tenant_id is not null
),
eligible as (
  select t.tenant_id, tn.state as tstate, tn.mode as tmode,
         greatest(${o.inflightCapPerTenant}::int - (select count(*) from platform.work_item c
                   where c.pool = ${o.pool} and c.tenant_id = t.tenant_id
                     and c.state = 'claimed' and c.lease_until > ${o.now}), 0) as room,
         (select max(c.claimed_at) from platform.work_item c
           where c.pool = ${o.pool} and c.tenant_id = t.tenant_id) as last_served
    from tenants t join platform.tenant tn on tn.id = t.tenant_id
   where t.tenant_id is not null and tn.state in ('active', 'suspended', 'offboarding')
),
picked as (
  select c.id, c.priority, e.last_served, c.not_before
    from eligible e
   cross join lateral (
     select w.id, w.priority, w.not_before
       from platform.work_item w
      where w.pool = ${o.pool} and w.tenant_id = e.tenant_id and w.state = 'ready'
        and w.kind = any(${kinds}::text[]) -- only kinds this deployment knows (rolling deploys)
        and w.not_before <= ${o.now}
        and (e.tmode <> 'maintenance' or w.runs_in_maintenance)
        and (e.tstate <> 'suspended' or w.runs_when_suspended)
        and (e.tstate <> 'offboarding' or w.runs_when_offboarding)
        and (w.ordering_key is null or (
               not exists (select 1 from platform.work_item k
                            where k.tenant_id = w.tenant_id and k.ordering_key = w.ordering_key
                              and k.state = 'claimed')
           and not exists (select 1 from platform.work_item k
                            where k.tenant_id = w.tenant_id and k.ordering_key = w.ordering_key
                              and k.state = 'ready' and k.id < w.id)))
      order by w.priority, w.not_before, w.id
      limit least(${o.perTenantPerRound}::int, e.room)
   ) c
  union all
  select x.id, x.priority, null::timestamptz, x.not_before
    from platform.work_item x join platform.tenant tn on tn.id = x.tenant_id
   where x.pool = ${o.pool} and x.state = 'claimed' and x.lease_until < ${o.now}
     and x.kind = any(${kinds}::text[])
     and tn.state in ('active', 'suspended', 'offboarding')
     and (tn.mode <> 'maintenance' or x.runs_in_maintenance)
     and (tn.state <> 'suspended' or x.runs_when_suspended)
     and (tn.state <> 'offboarding' or x.runs_when_offboarding)
),
chosen as (
  select id from picked order by priority, last_served nulls first, not_before, id limit ${o.batch}
),
locked as (
  select w.id, w.state as was from platform.work_item w join chosen using (id)
   where (w.state = 'ready' and w.not_before <= ${o.now})
      or (w.state = 'claimed' and w.lease_until < ${o.now})
     for update of w skip locked
)
update platform.work_item w
   set state = 'claimed', attempt = w.attempt + 1, claimed_by = ${o.workerId}, claimed_at = ${o.now},
       lease_until = ${o.now}::timestamptz + make_interval(secs => coalesce(
         (select l.secs from unnest(${kinds}::text[], ${leases}::float8[]) as l(kind, secs) where l.kind = w.kind),
         ${o.defaultLeaseMs / 1000}::float8))
  from locked
 where w.id = locked.id
returning w.id, w.tenant_id, w.kind, w.attempt, w.ordering_key, w.drop_after, w.not_before,
          locked.was = 'claimed' as reclaimed`;
};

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
  /** PADR-074 Decision 3: re-checks a kind's declared permission at the delivery fence (see PermissionAtFence) */
  holdsPermission?: PermissionAtFence;
}

type OptionalHooks =
  | 'onOutcome'
  | 'onClaim'
  | 'onLeftToLease'
  | 'onPollFailed'
  | 'onMerged'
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
  #running = false;
  #abandoned = false;
  readonly #stopping = new AbortController();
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
    const claimed = await claim(this.#db, {
      pool: this.#o.pool,
      workerId: this.#o.workerId,
      batch: free,
      perTenantPerRound: this.#o.perTenantPerRound,
      inflightCapPerTenant: this.#o.inflightCapPerTenant,
      leaseMsByKind: new Map(kinds.map((k) => [k.name, k.leaseMs])),
      defaultLeaseMs: 60_000,
      now: this.#clock.now(),
    });
    for (const item of claimed) this.#tell(() => this.#o.onClaim?.(item));
    return claimed;
  }

  /**
   * One claim round; processes what it claimed and waits for it (tests drive the queue with this). Unlike the loop it
   * rejects when an outcome cannot be saved, so a test sees the error itself.
   */
  async runOnce(): Promise<ClaimedItem[]> {
    const items = await this.#claimRound();
    await Promise.all(items.map((i) => this.#track(this.process(i))));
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

  /** Graceful stop: no new claims; in-flight items finish and record their outcome. */
  async stop(): Promise<void> {
    this.#running = false;
    this.#stopping.abort();
    await this.#loop;
    await Promise.all(this.#inFlight);
  }

  /** Hard stop, as if the process were killed: in-flight items record nothing; their leases expire. */
  abandon(): void {
    this.#running = false;
    this.#abandoned = true;
  }

  #track(p: Promise<void>): Promise<void> {
    const t = p.finally(() => this.#inFlight.delete(t));
    this.#inFlight.add(t);
    return t;
  }

  async process(item: ClaimedItem): Promise<void> {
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
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timeout')), kind.timeoutMs);
    let completed = false;
    // What completeIn/deliverIn actually recorded, so the outcome reported to metrics matches the
    // database state even though the handler's own return value is always {status: 'done'}.
    let completedAs: 'done' | 'withheld' | undefined;
    const ctx: WorkContext = {
      item,
      clock: this.#clock,
      signal: ac.signal,
      stopping: this.#stopping.signal,
      details: () => this.#details(item),
      inTenant: (fn) => this.#db.withTenant(item.tenantId, fn),
      completeIn: async (tx) => {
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
      heartbeat: () =>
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
   * only a clinic that was moved out gives them to a single item, and without them the merged item would be held for
   * ever. Where the kind answers for suspension, its answer of today holds: two items differ there only because a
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
