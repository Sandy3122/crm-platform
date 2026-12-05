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
  pause: { maintenance: PauseBehaviour; suspended: PauseBehaviour };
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
   * NOT YET USABLE BY A KIND WHOSE PERMISSION IS LIMITED TO A LOCATION. The fence asks the enforcement point
   * without a Location, and `Grants.has(permission)` then counts tenant-wide grants only. So a person who holds
   * this right for one Location and not the whole tenant is read as no longer holding it: the result is withheld
   * with `permission_removed`, silently, although nothing was taken away. Until the work item carries the scope
   * its route checked (see TASKS-M6.md M6-02, open), declare this ONLY for a permission your routes grant
   * tenant-wide. No kind declares one yet.
   *
   * Declaring it also makes the fence MANDATORY for the kind: `completeIn` throws `FenceRequired`, and a handler
   * that returns `{status:'done'}` without having gone through `deliverIn` ends `dead` with `fence_bypassed`
   * rather than `done`. A kind cannot ask for the check and then take a path around it.
   */
  deliverPermission?: string;
  /**
   * PADR-074 Decision 3, last part: "a result holding patient data is deleted". Called by the fence, inside the
   * same transaction and behind the same locks, when a result is WITHHELD (Membership or permission gone) — so the
   * result the handler built never outlives the fence that refused to hand it over. Declare it on a kind that
   * stores its result anywhere a person could later reach (a file row, an export table, a cached answer); leave it
   * unset for a kind whose result exists only in the delivery the fence just skipped. A throw rolls the whole
   * fence transaction back: the item stays claimed and is retried, which is right — a result that cannot be
   * deleted must not be quietly abandoned.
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
  if (k.pool === 'e' && k.pause.maintenance === 'run') p.push(`${k.name}: AI work never runs in maintenance`);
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
