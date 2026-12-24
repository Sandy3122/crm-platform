// Work-kind registry (PADR-049): every kind declares pool, priority, ordering key, expiry, pause
// behaviour, retry policy, lease, timeout and dead-letter owner. TypeScript makes each field required;
// validateKind() checks values, and test/runtime.test.ts checks every kind the production registry registers (CI).
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';

export type Pool = 'a' | 'b' | 'c' | 'd' | 'e';
export type Priority = 0 | 1 | 2 | 3;
export type DeadLetterOwner = 'clinic_needs_attention' | 'tenant_admin' | 'platform_operations';
export type PauseBehaviour = 'hold' | 'run';

export interface ClaimedItem {
  id: string;
  tenantId: string;
  kind: string;
  attempt: number;
  orderingKey: string | null;
  dropAfter: Date | null;
  /** when the item became due; claim latency is claimed-at minus this */
  notBefore: Date;
  /** taken over from a claim whose lease ended: how the attempt before this one ended was never saved */
  reclaimed?: boolean;
}

export interface WorkItemDetails {
  refType: string | null;
  refId: string | null;
  membershipId: string | null;
  correlationId: string;
}

export interface WorkContext {
  readonly item: ClaimedItem;
  readonly clock: Clock;
  readonly signal: AbortSignal; // aborted when the kind's timeout passes
  /**
   * Aborted when the worker is asked to stop. The pool still waits for the handler and records its outcome: a handler that
   * waits for somebody else (a webhook receiver) uses this to end early (M12-13).
   */
  readonly stopping: AbortSignal;
  /** Item details read under the item's tenant (RLS). */
  details(): Promise<WorkItemDetails>;
  /** A transaction in the item's tenant. */
  inTenant<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T>;
  /**
   * Record success inside the caller's transaction, fenced by attempt: if this worker's claim was
   * lost (lease expired and another worker took the item) it throws FencedOut and the effects of
   * the same transaction roll back.
   *
   * A kind whose work hands a result to the person who started it (a file, a download link, a
   * notification, an in-app message) must not call this directly for that step: call `deliverIn`
   * instead, which re-checks the Membership (and so stays correct even for a handler that was
   * already running when the Membership was removed — PADR-074). Plain `completeIn` is for internal
   * effects nobody is handed (Tasks, field changes, platform housekeeping) and for system work.
   *
   * A kind that declares `deliverPermission` has told the platform its result needs the fence, so this throws
   * `FenceRequired` for such a kind rather than completing it: the choice of path stops being the handler's to
   * make. See `deliverPermission`.
   */
  completeIn(tx: TenantTx): Promise<void>;
  /**
   * The completion and delivery fence (PADR-074, PADR-082 point 5; both halves: the Membership AND, when the kind
   * declares `deliverPermission`, that permission re-checked through the one enforcement point). Call this, inside the
   * item's tenant transaction, immediately before the side effect that hands a result to the person
   * who started the item — never after. The fence (a row lock on this attempt, then the Membership
   * check) is taken BEFORE `deliver()` runs, so a claim already lost never calls it:
   *   - the claim is lost: throws `FencedOut` before `deliver()` ever runs, same as `completeIn`;
   *   - claim held, Membership still active: runs `deliver()`, then completes the item as `done`;
   *   - claim held, Membership gone: skips `deliver()` entirely (nothing is handed over) and
   *     completes the item as `withheld`, audited with `last_error_code: 'membership_removed'`;
   *   - claim held, Membership active, but the kind declares `deliverPermission` and the person no longer holds it:
   *     skips `deliver()` too and completes the item as `withheld`, with `last_error_code: 'permission_removed'`
   *     (or `permission_check_missing` when the deployment wired no check at all — the fence fails closed).
   * `deliver()` runs inside this database transaction, so only its database effects roll back with
   * a lost claim. `deliver()` must therefore write to the database or enqueue further work — never
   * call an outside provider (e-mail, push, a vendor API) inline, since that call cannot be undone
   * if the surrounding transaction later fails to commit.
   */
  deliverIn(tx: TenantTx, deliver: () => Promise<void> | void): Promise<void>;
  /**
   * Inside the caller's transaction, lock this worker's claim (same attempt, still claimed) until it commits, so a
   * last-attempt effect cannot race the pool recording another outcome; false if the claim was lost.
   */
  stillClaimedIn(tx: TenantTx): Promise<boolean>;
  /**
   * The same question without the lock, so for a role that may read a claim but not lock it (`crm_connector`, M12-06d). A true
   * answer can be old a moment later: ask `stillClaimedIn` again before anything that cannot be undone.
   */
  claimSeenIn(tx: TenantTx): Promise<boolean>;
  /** Extend the lease for long work; false if the claim was lost. */
  heartbeat(): Promise<boolean>;
}

export type Outcome =
  | { status: 'done' } // completeIn() already ran, or nothing to record
  | { status: 'retry'; errorCode: string; retryAfterMs?: number }
  | { status: 'dead'; errorCode: string } // non-retryable: straight to its owner
  | { status: 'dropped'; reason: string }
  | { status: 'reschedule'; notBefore: Date }
  | { status: 'outcome_unknown'; errorCode: string } // external effect may have happened; needs investigation
  | { status: 'withheld' }; // deliverIn() already ran and held the result back (PADR-074)

export interface WorkKind {
  name: string;
  pool: Pool;
  priority: Priority;
  /** whether items of this kind carry an ordering key (one at a time, FIFO per key) */
  orderingKey: 'required' | 'none';
  /** how items expire: the caller must give drop_after, a default age, or never (justify it) */
  expiry: { kind: 'caller' } | { kind: 'after'; ms: number } | { kind: 'never'; reason: string };
  /**
   * `suspended` is the kind's answer while its tenant is suspended. A kind that also sets `suspendedByItem` (PADR-098
   * point 2: messaging.send) lets each item decide instead: `enqueue` then requires `runsWhenSuspended`, stored on the
   * item, and `suspended` is only the declared default. The claim rule reads the item's stored answer either way.
   * `offboarding` (M11-14, PADR-031 Stage 08): whether the kind runs while its tenant is offboarding. Left out = hold
   * (normal activity stops at the freeze); only the export and its cleanup say `run`.
   * `movedOutByItem` (M12-07): an item may be enqueued with `runsWhenMovedOut`, and then runs in maintenance and while
   * offboarding. Only for clean-up a clinic that was moved to another tenant still owes: it never leaves that state, so
   * "wait until maintenance ends" would mean never. The handler must check the mark again itself.
   * `maintenanceByItem` (M12-02d, PADR-100): an item may be enqueued with `runsInMaintenance`; every other item of the kind is held as
   * `maintenance` says. Only `tenant.export`, and only for the export the operator's move command asks for.
   * `besideExport` (PADR-100 point 3): required for every kind that can run in maintenance. `harmless`: it writes nothing an export
   * holds, so it may run while the export of a move is written. `counts`: such an export is made again. What runs in
   * maintenance is a closed list: a kind is added to it only with a recorded decision. A kind that runs only while offboarding may say
   * `harmless` too (M12-28); left out, it counts for the export of an offboarding.
   */
  pause: {
    maintenance: PauseBehaviour;
    suspended: PauseBehaviour;
    suspendedByItem?: true;
    offboarding?: PauseBehaviour;
    movedOutByItem?: true;
    maintenanceByItem?: true;
    besideExport?: 'harmless' | 'counts';
  };
  retry: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number };
  leaseMs: number;
  timeoutMs: number;
  deadLetterOwner: DeadLetterOwner;
  /**
   * PADR-074 Decision 3, the permission half: the permission the person who STARTED the item must still hold at the
   * moment its result is handed over. Declare it on a kind whose work hands something to that person (a file, a
   * download link, an export, an in-app answer) and whose route checked a permission to start it; the fence then
   * asks the one enforcement point again, so a right taken away while the handler ran holds the result back exactly
   * as a removed Membership does. Leave it unset for system work and for internal effects nobody is handed.
   *
   * It is checked ONLY in `deliverIn`, never at claim time: the point is the hand-over, and the work itself (a
   * report built, a file written) is still recorded. A kind that declares one and runs in a deployment that wired no
   * permission check withholds rather than delivers (`permission_check_missing`): the fence fails closed.
   *
   * A Location-scoped permission works too (closed 2026-12-05). Pass `deliverLocationId` to `enqueue` with the
   * Location the ROUTE checked, and the fence re-asks the enforcement point about that same Location. Leave it
   * out and the question stays tenant-wide, which is what items written before that column existed mean.
   *
   * Declaring it also makes the fence MANDATORY for the kind: `completeIn` throws `FenceRequired`, and a handler
   * that returns `{status:'done'}` without having gone through `deliverIn` ends `dead` with `fence_bypassed`
   * rather than `done`. A kind cannot ask for the check and then take a path around it.
   *
   * Two rules a declaring kind must follow (isolation-auditor, 2026-12-05, lows L2 and L3):
   * - **One Location, or none.** `deliverLocationId` must be the Location the route actually CHECKED, not one
   *   taken from the request body. A result that spans several Locations must enqueue no Location at all: null is
   *   tenant-wide, which fails closed for Location-scoped staff, where a single Location would wrongly pass for
   *   the whole result.
   * - **Dedupe by the person too.** A `dedupeKey` must include the Membership and the Location, or a second
   *   person's request merges into the first item and the fence then answers for the FIRST person's scope.
   */
  /**
   * A list means ALL of them must still be held (M11-11: the whole-tenant export also needs every field-read right).
   * An empty list is refused by validateKind.
   */
  deliverPermission?: string | readonly string[];
  /**
   * PADR-074 Decision 3, last part: "a result holding patient data is deleted". Declare it on a kind that stores
   * its result anywhere a person could later reach (a file row, an export table, a cached answer); leave it unset
   * for a kind whose result exists only in the delivery the fence just skipped.
   *
   * WHEN IT RUNS: on every terminal state that is not a delivery. The fence calls it when it WITHHOLDS, inside the
   * same transaction and behind the same locks, so the result cannot outlive the refusal to hand it over; and the
   * recorder calls it when the item ends `withheld`, `dropped` (a removed Membership before the handler ran, an
   * expired `drop_after`) or `dead` (the last retry failed or timed out, `fence_required`, `fence_bypassed`, `key_clash`), because a
   * result an earlier attempt built would otherwise survive all of those.
   *
   * Never for a retry that will run again, and never by a worker that lost its claim: both ask after the item's own row is
   * locked. `outcome_unknown` is not an end: a person still decides.
   *
   * Paths that end or remove an item WITHOUT calling it: `dropWaiting` and the updates of a move (do not use them for a
   * kind that declares one); the merge of two waiting items, which refuses such a kind (`key_clash`); and the deletion of
   * a clinic (offboarding step 5), which deletes its work items and then its whole files folder and rows.
   *
   * A throw rolls that transaction back, so the item stays claimed, its lease expires and it is tried again: a
   * result that cannot be deleted must not be written off as finished. A deleter that always throws therefore
   * keeps its item out of a terminal state, where its dead-letter owner can see it.
   *
   * WHAT IT MAY DO: delete or tombstone database rows through the transaction it is given, and nothing else. It
   * runs while the fence holds the work item `FOR UPDATE` and the Membership row `FOR SHARE`, so a long deleter
   * queues every other change to that person's Membership behind it; and an outside call (a file or object store)
   * can neither be rolled back with the transaction nor be undone if it later aborts. Queue a file removal through
   * the file helper instead (isolation-auditor, 2026-12-05, low L1).
   */
  deleteWithheldResult?: (tx: TenantTx, item: ClaimedItem) => Promise<void>;
  /**
   * Optional: called once an item of this kind is committed as dead (the handler said so, or its retries ran out),
   * never for a lost claim. For an alert to the dead-letter owner; ids and codes only. A throw is ignored.
   */
  onDeadLetter?: (item: ClaimedItem, errorCode: string) => void;
  handler: (ctx: WorkContext) => Promise<Outcome>;
}

export class FencedOut extends Error {
  constructor(itemId: string, attempt: number) {
    super(`work item ${itemId} attempt ${attempt} lost its claim; its effects were rolled back`);
  }
}

/**
 * A kind that declares `deliverPermission` called `completeIn` instead of `deliverIn` (PADR-074 Decision 3). A
 * code defect, not a transient fault: the item ends `dead` so the dead-letter owner sees it, because retrying
 * would only run the same wrong path again.
 */
export class FenceRequired extends Error {
  readonly code = 'fence_required';
  constructor(kindName: string) {
    super(
      `work kind ${kindName} declares deliverPermission, so its result must be handed over with deliverIn`,
    );
  }
}

export function validateKind(k: WorkKind): string[] {
  const p: string[] = [];
  if (!/^[a-z][a-z0-9_.]{2,63}$/.test(k.name)) p.push(`${k.name}: name must be lower_snake (dots allowed)`);
  if (k.retry.maxAttempts < 1 || k.retry.maxAttempts > 50) p.push(`${k.name}: maxAttempts 1..50`);
  if (k.retry.baseDelayMs <= 0 || k.retry.maxDelayMs < k.retry.baseDelayMs) p.push(`${k.name}: retry delays`);
  if (k.timeoutMs <= 0 || k.leaseMs <= k.timeoutMs) p.push(`${k.name}: lease must exceed the timeout`);
  if (k.expiry.kind === 'never' && k.expiry.reason.trim().length < 10)
    p.push(`${k.name}: say why it never expires`);
  const inMaintenance =
    k.pause.maintenance === 'run' || k.pause.maintenanceByItem === true || k.pause.movedOutByItem === true;
  if (k.pool === 'e' && inMaintenance) p.push(`${k.name}: AI work never runs in maintenance`);
  if (inMaintenance && k.pause.besideExport !== 'harmless' && k.pause.besideExport !== 'counts')
    p.push(`${k.name}: it can run in maintenance: say what it does beside an export (besideExport)`);
  if (Array.isArray(k.deliverPermission) && k.deliverPermission.length === 0)
    p.push(`${k.name}: deliverPermission lists no permission`);
  return p;
}

export class WorkRegistry {
  readonly #kinds = new Map<string, WorkKind>();
  register(kind: WorkKind): void {
    const problems = validateKind(kind);
    if (problems.length) throw new Error(problems.join('; '));
    if (this.#kinds.has(kind.name)) throw new Error(`work kind ${kind.name} registered twice`);
    this.#kinds.set(kind.name, kind);
  }
  get(name: string): WorkKind {
    const k = this.#kinds.get(name);
    if (!k) throw new Error(`unknown work kind ${name}`);
    return k;
  }
  all(): WorkKind[] {
    return [...this.#kinds.values()];
  }
}
