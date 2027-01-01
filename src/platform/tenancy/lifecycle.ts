// The tenant lifecycle commands (PADR-031, PADR-021, PADR-098; M11-08): suspend, reactivate, extend a suspension, start
// and end maintenance. A person's decision, never automatic: only a platform operator runs them, through
// tools/ops/tenant-lifecycle.ts, with an operator handle, a ticket and a reason code (short codes, never free text).
//
// Three layers say the same matrix (one row per command below):
//   1. here, before anything is written (`TransitionRefused` `illegal_transition`), on a dry run too;
//   2. the write itself, as the provisioning role, names the state and mode it expects (a race changes 0 rows: refused);
//   3. the database: the restrictive `provisioner_lifecycle` policy and the `tenant_lifecycle_guard` trigger refuse any
//      other pair the provisioning role tries (migration 000067).
// Maintenance is the `mode` column (PADR-031: a flag orthogonal to the state); it is entered and left only while the
// tenant is active, and a suspended tenant is never put into maintenance (nor a tenant in maintenance suspended).
//
// Each command writes the tenant row and ONE audit row in one provisioning transaction (codes, ids and a date only).
// The provisioning role cannot write the work queue, so the administrators' notice (an admin_alert Task and one e-mail
// per administrator, `TENANT_LIFECYCLE_NOTICE_KIND`) is queued right after, as the tenant; a failure there is logged and
// answered `notified: false`, never undoing the operator's decision. Nothing here ever runs by itself: day 30 of a
// suspension only puts the tenant on the decision-due list (src/platform/billing/renewal.ts).
import { type AuditValue, audit } from '../audit/index.ts';
import { type HandOn, WORKFLOW_TIMER_KIND } from '../automation/engine.ts';
import type { PassedReminder } from '../automation/reminders.ts';
import { type Clock, systemClock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { type IdentityKeys, staffSignInEmailsIn } from '../identity/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { waitingMessages } from '../inbound/old-clinic.ts';
import { createLogger } from '../log/index.ts';
import type { LifecycleNoticeKind, Mailer } from '../mail/index.ts';
import { SEND_KIND, SEND_MEDIA_KIND } from '../messaging/send.ts';
import { platformPermissions, tenantWideHolders } from '../policy/index.ts';
import { type ErasureCopy, erasuresMissing, erasuresOf } from '../retention/copied.ts';
import { enqueue, type WorkKind, type WorkRegistry } from '../work/index.ts';
import {
  liveConnectionsIn,
  type OldClinic,
  type OpeningRefusal,
  openingRefusal,
  startOpening,
  startReopening,
  stayingBehind,
} from './connection-gap.ts';
import { entriesLeftAtOpening, type LeadFates } from './entries-left.ts';
import { LifecycleLockBusy, lifecycleLock, withSecondTry } from './lifecycle-lock.ts';
import { moveBeingOpened } from './moved-out.ts';
import {
  messagesSince,
  type OpeningReminders,
  openingWithoutUnite,
  passAtOpening,
  type RemindersRefusal,
  reminderBasis,
  remindersRefusal,
} from './reminders-gate.ts';
import { boundToUnite } from './unite-locations.ts';

export { lifecycleLock } from './lifecycle-lock.ts';

export const TENANT_LIFECYCLE_NOTICE_KIND = 'tenant.lifecycle_notice';
/** PADR-031: a person decides about a suspended tenant this many days after the suspension began */
export const SUSPENSION_DECISION_DAYS = 30;
/** the longest single extension an operator may give (a longer one is several decisions, each audited) */
export const MAX_EXTENSION_DAYS = 365;
/** who is told: the tenant's administrators (roles.manage tenant-wide is the Tenant admin role's own permission) */
const ADMIN_PERMISSION = 'roles.manage';
const DAY_MS = 24 * 3_600_000;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const E164 = /^\+[1-9][0-9]{6,14}$/;
/** the guard trigger's name for "suspended without a clinic phone" (migration 000067), re-checked in the write */
const CLINIC_PHONE_REQUIRED = 'tenant_clinic_phone_required';
/** the guard trigger's name for a change of a tenant that was moved out (migration of M12-02a) */
const MOVED_OUT = 'tenant_moved_out';
/** its name for opening the target of a move whose load has not finished (the same migration) */
const MOVE_UNFINISHED = 'tenant_move_unfinished';
const NOTICE_KEY = /^(tenant_suspended|tenant_reactivated|maintenance_ended):([0-9a-f-]{36})$/;

export type LifecycleCommand = 'suspend' | 'reactivate' | 'extend' | 'start_maintenance' | 'end_maintenance';
type State = 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';
type Mode = 'normal' | 'maintenance';
/** what an operator sees: the state, or `maintenance` for an active tenant in maintenance */
export type Phase = State | 'maintenance';

interface Row {
  from: { state: State; mode: Mode };
  to: { state: State; mode: Mode };
  action: string;
  notice: LifecycleNoticeKind | null;
}
/**
 * The allowed-transition matrix: each command from exactly one (state, mode), to exactly one. None of them runs on a tenant
 * that was moved out (M12-02a): it leaves maintenance only through its offboarding (offboarding.ts).
 */
export const LIFECYCLE_MATRIX: Readonly<Record<LifecycleCommand, Row>> = {
  suspend: {
    from: { state: 'active', mode: 'normal' },
    to: { state: 'suspended', mode: 'normal' },
    action: 'tenant.suspended',
    notice: 'tenant_suspended',
  },
  reactivate: {
    from: { state: 'suspended', mode: 'normal' },
    to: { state: 'active', mode: 'normal' },
    action: 'tenant.reactivated',
    notice: 'tenant_reactivated',
  },
  extend: {
    from: { state: 'suspended', mode: 'normal' },
    to: { state: 'suspended', mode: 'normal' },
    action: 'tenant.suspension_extended',
    notice: null,
  },
  start_maintenance: {
    from: { state: 'active', mode: 'normal' },
    to: { state: 'active', mode: 'maintenance' },
    action: 'tenant.maintenance_started',
    // no notice: its admin_alert Task would be a write into a tenant that may be being restored or moved while in
    // maintenance; the maintenance banner (M11-16) tells administrators instead. Ending maintenance is told.
    notice: null,
  },
  end_maintenance: {
    from: { state: 'active', mode: 'maintenance' },
    to: { state: 'active', mode: 'normal' },
    action: 'tenant.maintenance_ended',
    notice: 'maintenance_ended',
  },
};

/**
 * M12-02a. `moved_out`: the clinic's records were moved to another tenant; this one can only be offboarded.
 * `move_unfinished`: the target of a move that holds only a part of the clinic yet; it cannot be opened.
 * M12-02e, only for the target of a move: `connection_gap_open`, the old clinic's number or Page was released for this one and
 * nobody confirmed the gap yet; `connections_not_released`, nobody ran the release; `given_up_still_connected`, one that was
 * given up is still connected in the old clinic and the operator has not named it (`acceptLeftBehind`). Only the first opening.
 * M12-05 `entries_left_behind`, also only the first opening: the old clinic received website entries or Meta leads that nothing brings
 * here, and nobody accepted that (`acceptEntriesLeft`).
 * M12-02c, after a restore, a move or a cancelled move (reminders-gate.ts): `reminders_not_set_up`, the reminders of the coming visits
 * are held until the reminders step ran; `messages_since_reminders`, the old clinic received messages after it;
 * `location_not_on_unite`, Unite ran a Location that is not connected to it (`acceptNotOnUnite`).
 * M12-02f `erasures_not_copied`, only the first opening of the target of a move: the old clinic erased somebody this tenant does not know
 * (the ids are the erased records). Opened so, a Unite poll or a lead would make them a patient again. Nobody can accept it: the
 * move is run again.
 * M12-02d `waited_too_long`: other work of the clinic (a write request, a load) stayed open longer than two short waits.
 */
export type TransitionRefusal =
  | 'illegal_transition'
  | 'clinic_phone_missing'
  | 'unknown_tenant'
  | 'moved_out'
  | 'move_unfinished'
  | OpeningRefusal
  | RemindersRefusal
  | 'entries_left_behind'
  | 'erasures_not_copied'
  | 'waited_too_long';

export class TransitionRefused extends Error {
  readonly code: TransitionRefusal;
  /** what it is about, when it is about some: connections, visits or Locations */
  readonly ids: readonly string[];
  /** `waited_too_long` only: the first half of the opening is written, so the clinic can only go on with this opening */
  readonly openingBegun: boolean;
  constructor(code: TransitionRefusal, ids: readonly string[] = [], openingBegun = false) {
    super(`tenant lifecycle command refused: ${code}`);
    this.code = code;
    this.ids = ids;
    this.openingBegun = openingBegun;
    this.name = 'TransitionRefused';
  }
}

export interface LifecycleInput {
  tenantId: string;
  /** a reason code (e.g. non_payment, paid, upgrade): a short code, never free text */
  reason: string;
  /** the operator's handle, never a name or an e-mail address */
  operator: string;
  /** the support ticket that asked for this */
  ticket: string;
  clock?: Clock;
  /** the registry the notice kind is registered in (the notice is queued through it) */
  registry: WorkRegistry;
  /** end maintenance of the target of a move: given-up connections that may stay with the old clinic until its offboarding */
  acceptLeftBehind?: readonly string[];
  /** end maintenance: Locations Unite ran that may open without it, as calendars of our own (M12-02c) */
  acceptNotOnUnite?: readonly string[];
  /** the same moment: the operator saw the website entries and Meta leads of the old clinic that nothing brings here (M12-05) */
  acceptEntriesLeft?: boolean;
  /** which of those leads the first sweep brings (src/platform/restore/leads-left.ts); absent: every one counts as not brought */
  leadFates?: LeadFates;
  /**
   * end maintenance: the workflow engine's hand-on (`Engine.handOn`, M16-08a2). A reminder run whose time passed and that
   * ends at the opening starts the later Setup of its automation. Left out, such a run refuses the opening loudly.
   */
  handOn?: HandOn;
}

export interface LifecycleResult {
  command: LifecycleCommand;
  tenantId: string;
  from: Phase;
  to: Phase;
  /** the decision day after a suspend or an extension; null otherwise */
  decisionDueOn: string | null;
  /** whether the administrators' notice was queued (false: logged; the change itself stands) */
  notified: boolean;
  /** end maintenance after a restore or move: reminders whose time passed since they were set up; nobody was reminded */
  remindersPassed?: PassedReminder[];
  /** the same moment, only when an opening that had begun was finished: messages the old clinic received since the reminders step */
  messagesUnread?: string[];
}

const phaseOf = (state: State, mode: Mode): Phase =>
  state === 'active' && mode === 'maintenance' ? 'maintenance' : state;
const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

function checkActor(input: { tenantId: string; reason: string; operator: string; ticket: string }): void {
  if (!isUuid(input.tenantId)) throw new Error('tenant id must be a uuid');
  if (!CODE.test(input.reason) || !CODE.test(input.operator) || !CODE.test(input.ticket))
    throw new Error('reason, operator and ticket must be short codes (letters, digits, . _ : -)');
}

/** The tenant's state and mode, read as the dispatcher (ids, state and mode only); null when no such tenant exists. */
async function currentOf(db: Database, tenantId: string): Promise<{ state: State; mode: Mode } | null> {
  const row = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select(['state', 'mode']).where('id', '=', tenantId).executeTakeFirst(),
  );
  return row ? { state: row.state, mode: row.mode } : null;
}

/** M12-02a: why a move keeps this tenant as it is, or null (read as the tenant: the dispatcher sees id, state and mode only). */
async function heldByMove(tx: TenantTx): Promise<'moved_out' | 'move_unfinished' | null> {
  const r = await tx.db
    .selectFrom('platform.tenant')
    .select(['moved_out_at', 'move_source', 'move_loaded_at'])
    .executeTakeFirst();
  if (r?.moved_out_at != null) return 'moved_out';
  return r?.move_source != null && r.move_loaded_at === null ? 'move_unfinished' : null;
}

const waitingIds = async (tx: TenantTx): Promise<string[]> => (await waitingMessages(tx)).map((m) => m.id);

/** M12-02e: for the first opening of the target of a move, the move and what the old clinic still has; null for any other tenant. */
async function firstOpening(
  db: Database,
  tenantId: string,
  accepted: readonly string[],
): Promise<{
  move: { source: string; modeChanges: number };
  old: OldClinic;
  onUnite: string[];
  waiting: string[];
  erasures: ErasureCopy[];
} | null> {
  const move = await moveBeingOpened(db, tenantId);
  if (move === null) return null;
  const { live, onUnite, waiting, erasures } = await db.withTenant(move.source, async (tx) => ({
    live: await liveConnectionsIn(tx),
    onUnite: await boundToUnite(tx),
    waiting: await waitingIds(tx),
    erasures: await erasuresOf(tx),
  }));
  return { move, old: { live, accepted }, onUnite, waiting, erasures };
}
/** First of all: the way out is to run the move again, and the reminders step has to be done again after it. */
async function erasuresRefusal(
  tx: TenantTx,
  first: Awaited<ReturnType<typeof firstOpening>>,
): Promise<{ code: 'erasures_not_copied'; ids: string[] } | null> {
  const ids = first ? await erasuresMissing(tx, first.erasures) : [];
  return ids.length > 0 ? { code: 'erasures_not_copied', ids } : null;
}
const openingOf = (
  first: Awaited<ReturnType<typeof firstOpening>>,
  accepted: readonly string[] = [],
): OpeningReminders => ({
  moveTarget: first !== null,
  wasOnUnite: first?.onUnite ?? [],
  waiting: first?.waiting ?? [],
  accepted,
});

/** For the operator: which of the accepted ids stay with the old clinic when `tenantId` opens now. The others match nothing. */
export async function acceptedLeftBehind(
  db: Database,
  tenantId: string,
  accepted: readonly string[],
): Promise<string[]> {
  const first = await firstOpening(db, tenantId, accepted);
  return first ? db.withTenant(tenantId, (tx) => stayingBehind(tx, first.old)) : [];
}

/** For the operator: which of the named Locations open without Unite although it ran them. The others match nothing. */
export async function acceptedNotOnUnite(
  db: Database,
  tenantId: string,
  accepted: readonly string[],
  now: Date,
): Promise<string[]> {
  const opening = openingOf(await firstOpening(db, tenantId, []), accepted);
  return db.withTenant(tenantId, (tx) => openingWithoutUnite(tx, now, opening));
}

/**
 * Whether `command` may run now (the dry run's answer and every command's first step); writes nothing. Refused
 * `unknown_tenant` (no such tenant), `moved_out` or `move_unfinished` (M12-02a),
 * `illegal_transition` (not in the matrix) or, for suspend, `clinic_phone_missing`
 * (the holding reply needs the clinic's phone, PADR-031 recorded change).
 */
export async function checkTransition(
  db: Database,
  command: LifecycleCommand,
  tenantId: string,
  acceptLeftBehind: readonly string[] = [],
  reminders: { acceptNotOnUnite?: readonly string[] | undefined; now?: Date } = {},
): Promise<{ from: Phase; to: Phase }> {
  if (!isUuid(tenantId)) throw new TransitionRefused('unknown_tenant');
  const row = LIFECYCLE_MATRIX[command];
  const now = await currentOf(db, tenantId);
  if (!now) throw new TransitionRefused('unknown_tenant');
  const held = await db.withTenant(tenantId, heldByMove);
  if (held) throw new TransitionRefused(held);
  if (now.state !== row.from.state || now.mode !== row.from.mode)
    throw new TransitionRefused('illegal_transition');
  // the early answer, for the message; `run` asks again under the lock
  if (command === 'end_maintenance') {
    const first = await firstOpening(db, tenantId, acceptLeftBehind);
    const now = reminders.now ?? systemClock.now();
    const refused = await db.withTenant(
      tenantId,
      async (tx) =>
        (await erasuresRefusal(tx, first)) ??
        (first && (await openingRefusal(tx, first.old))) ??
        (await remindersRefusal(tx, now, openingOf(first, reminders.acceptNotOnUnite))),
    );
    if (refused) throw new TransitionRefused(refused.code, refused.ids);
  }
  if (command === 'suspend') {
    const phone = await db.withTenant(tenantId, async (tx) =>
      tx.db.selectFrom('platform.tenant').select('clinic_phone').executeTakeFirst(),
    );
    if (!phone?.clinic_phone) throw new TransitionRefused('clinic_phone_missing');
  }
  return { from: phaseOf(now.state, now.mode), to: phaseOf(row.to.state, row.to.mode) };
}

/**
 * One command, in this order. Only `end_maintenance` has the steps marked *, and they ask something only of the target of a move
 * that opens for the first time; the reminders (reminders-gate.ts) also of a clinic that was restored, or whose move was cancelled:
 *   1 the matrix, the move itself (`moved_out`, `move_unfinished`), * the old clinic's erasures, its number and Page (connection-gap.ts), and the
 *     reminders;
 *   2 * the entries of the old clinic that nothing brings here (`extra`): after 1, because a lead comes by itself only through a Page;
 *   3 * the erasures, the number, the Page and the reminders once more (the old clinic is read before, never under this lock), under the lock, with the row that keeps a release, a load and a read of
 *     Unite away. Reminders whose time passed since they were set up end here;
 *   4 the write and its audit row.
 */
async function run(
  db: Database,
  command: LifecycleCommand,
  input: LifecycleInput,
  write: (tx: TenantTx, now: Date) => Promise<{ updated: boolean; decisionDueOn: string | null }>,
  extra: () => Promise<Record<string, AuditValue>> = async () => ({}),
): Promise<LifecycleResult> {
  checkActor(input);
  const clock = input.clock ?? systemClock;
  const row = LIFECYCLE_MATRIX[command];
  const { from, to } = await checkTransition(db, command, input.tenantId, input.acceptLeftBehind, {
    acceptNotOnUnite: input.acceptNotOnUnite,
    now: clock.now(),
  });
  const extraData = await extra();
  const now = clock.now();
  const correlationId = uuidv7();
  let decisionDueOn: string | null = null;
  let remindersPassed: PassedReminder[] | null = null;
  let messagesUnread: string[] = [];
  if (command === 'end_maintenance') {
    const first = await firstOpening(db, input.tenantId, input.acceptLeftBehind ?? []);
    const opening = openingOf(first, input.acceptNotOnUnite);
    // under the exclusive lock; the row it leaves holds until the write below (connection-gap.ts)
    const look = async (tx: TenantTx) => {
      await lifecycleLock(tx, input.tenantId, 'exclusive');
      // everything the write below can refuse is asked here first: the row this leaves shuts a load, a read and the step out
      const t = await tx.db
        .selectFrom('platform.tenant')
        .select(['state', 'mode', 'offboarding_step'])
        .executeTakeFirst();
      if (t?.state !== 'active' || t.mode !== 'maintenance')
        throw new TransitionRefused('illegal_transition');
      const byMove = await heldByMove(tx);
      if (byMove) throw new TransitionRefused(byMove);
      if (t.offboarding_step !== null) throw new TransitionRefused('illegal_transition');
      const held =
        (await erasuresRefusal(tx, first)) ??
        (first && (await openingRefusal(tx, first.old))) ??
        (await remindersRefusal(tx, now, opening));
      if (held) return held;
      const actor = { operator: input.operator, ticket: input.ticket, at: now, correlationId };
      const data = { not_on_unite: await openingWithoutUnite(tx, now, opening) };
      remindersPassed = await passAtOpening(tx, now, opening, input.handOn);
      if (first) return startOpening(tx, actor, first.move, first.old, data);
      await startReopening(tx, actor, data); // any maintenance: a load may not begin between this look and the write below
      return null;
    };
    const refused = await withSecondTry(() => db.withTenant(input.tenantId, look)).catch(waited(false));
    if (refused) throw new TransitionRefused(refused.code, refused.ids);
    if (first) {
      // read again behind the mark, without a lock: a message that came after the first look, or after an opening that stopped, is named
      const waiting = await db.withTenant(first.move.source, waitingIds);
      messagesUnread = await db.withTenant(input.tenantId, async (tx) =>
        messagesSince(tx, await reminderBasis(tx), waiting),
      );
    }
  }
  // a refusal from here on leaves the first half of an opening written (M12-02d)
  const begun = command === 'end_maintenance';
  const refuse = (code: TransitionRefusal) => new TransitionRefused(code, [], begun);
  try {
    const change = async (tx: TenantTx) => {
      // first, so a restore batch running now finishes before the state or mode changes (M11-12)
      await lifecycleLock(tx, input.tenantId, 'exclusive');
      const w = await write(tx, now);
      // the expected state and mode were gone (another command won a race): nothing was written
      if (!w.updated) throw refuse('illegal_transition');
      decisionDueOn = w.decisionDueOn;
      // ONE audit row: codes, ids and a date only (PADR-053); never the clinic phone or a person
      await audit(tx, {
        actorType: 'operator',
        actorId: null,
        action: row.action,
        entityType: 'tenant',
        entityId: input.tenantId,
        correlationId,
        data: {
          operator: input.operator,
          ticket: input.ticket,
          reason: input.reason,
          from,
          to,
          ...(decisionDueOn !== null ? { decision_due_on: decisionDueOn } : {}),
          ...extraData,
        },
      });
    };
    await withSecondTry(() => db.withProvisioner(input.tenantId, change)).catch(waited(begun));
  } catch (e) {
    // the database's own refusal (the guard trigger or the policy's check) is the same answer as the matrix's
    if ((e as { code?: unknown }).code === '23514') {
      const constraint = (e as { constraint?: unknown }).constraint;
      if (constraint === CLINIC_PHONE_REQUIRED) throw refuse('clinic_phone_missing');
      if (constraint === MOVED_OUT) throw refuse('moved_out');
      if (constraint === MOVE_UNFINISHED) throw refuse('move_unfinished');
      throw refuse('illegal_transition');
    }
    throw e;
  }
  let notified = row.notice === null;
  if (row.notice !== null) {
    const notice = row.notice;
    try {
      await db.withTenant(input.tenantId, (tx) =>
        enqueue(tx, input.registry, clock, {
          kind: TENANT_LIFECYCLE_NOTICE_KIND,
          correlationId,
          dedupeKey: `${notice}:${uuidv7()}`,
        }),
      );
      notified = true;
    } catch (e) {
      createLogger({ clock })
        .with({ tenantId: input.tenantId, correlationId })
        .warn('tenant.lifecycle_notice_failed', { error_code: errorCode(e), reason_code: notice });
    }
  }
  return {
    command,
    tenantId: input.tenantId,
    from,
    to,
    decisionDueOn,
    notified,
    ...(remindersPassed ? { remindersPassed } : {}),
    ...(messagesUnread.length > 0 ? { messagesUnread } : {}),
  };
}

/** the second wait for the exclusive lock ran out too: the same command may simply be run again */
const waited =
  (openingBegun: boolean) =>
  (e: unknown): never => {
    if (e instanceof LifecycleLockBusy) throw new TransitionRefused('waited_too_long', [], openingBegun);
    throw e;
  };

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown }).code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
};

const updated = (r: { rows: unknown[] }) => r.rows.length === 1;

/** active -> suspended: suspended_at = now, decision_due_on = now + 30 days. Refused without a clinic phone. */
export function suspend(db: Database, input: LifecycleInput): Promise<LifecycleResult> {
  return run(db, 'suspend', input, async (tx, now) => {
    const due = dayOf(new Date(now.getTime() + SUSPENSION_DECISION_DAYS * DAY_MS));
    const r = await sql`
      update platform.tenant
         set state = 'suspended', state_changed_at = ${now}, suspended_at = ${now}, decision_due_on = ${due}::date
       where id = ${input.tenantId} and state = 'active' and mode = 'normal'
      returning id`.execute(tx.db);
    return { updated: updated(r), decisionDueOn: due };
  });
}

/** suspended -> active: suspended_at and decision_due_on cleared (a stale date would list an active tenant). */
export function reactivate(db: Database, input: LifecycleInput): Promise<LifecycleResult> {
  return run(db, 'reactivate', input, async (tx, now) => {
    const r = await sql`
      update platform.tenant
         set state = 'active', state_changed_at = ${now}, suspended_at = null, decision_due_on = null
       where id = ${input.tenantId} and state = 'suspended' and mode = 'normal'
      returning id`.execute(tx.db);
    return { updated: updated(r), decisionDueOn: null };
  });
}

/** suspended stays suspended; decision_due_on moves `days` later (from today when none was set). */
export function extendSuspension(
  db: Database,
  input: LifecycleInput & { days: number },
): Promise<LifecycleResult> {
  const { days } = input;
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_EXTENSION_DAYS)
    return Promise.reject(new Error(`days must be a whole number from 1 to ${MAX_EXTENSION_DAYS}`));
  return run(
    db,
    'extend',
    input,
    async (tx, now) => {
      const r = await sql<{ due: string }>`
        update platform.tenant
           set decision_due_on = coalesce(decision_due_on, ${dayOf(now)}::date) + ${days}::int
         where id = ${input.tenantId} and state = 'suspended' and mode = 'normal'
        returning decision_due_on::text as due`.execute(tx.db);
      return { updated: r.rows.length === 1, decisionDueOn: r.rows[0]?.due ?? null };
    },
    async () => ({ days }),
  );
}

/** active (normal) -> active (maintenance): maintenance_since = now. */
export function startMaintenance(db: Database, input: LifecycleInput): Promise<LifecycleResult> {
  return run(db, 'start_maintenance', input, async (tx, now) => {
    const r = await sql`
      update platform.tenant set mode = 'maintenance', maintenance_since = ${now}
       where id = ${input.tenantId} and state = 'active' and mode = 'normal'
      returning id`.execute(tx.db);
    return { updated: updated(r), decisionDueOn: null };
  });
}

/** active (maintenance) -> active (normal): maintenance_since cleared. */
export async function endMaintenance(db: Database, input: LifecycleInput): Promise<LifecycleResult> {
  // step 2 of `run`. What the first sweep brings is only told; what nothing brings must be accepted
  const entries = async (): Promise<Record<string, AuditValue>> => {
    const at = (input.clock ?? systemClock).now();
    const left = (await entriesLeftAtOpening(db, input.tenantId, at, input.leadFates)) ?? [];
    const byHand = left.filter((e) => e.next === 'by_hand').length;
    if (byHand > 0 && input.acceptEntriesLeft !== true) throw new TransitionRefused('entries_left_behind');
    return byHand > 0 ? { entries_left_accepted: byHand } : {};
  };
  const write: Parameters<typeof run>[3] = async (tx) => {
    const r = await sql`
      update platform.tenant set mode = 'normal', maintenance_since = null
       where id = ${input.tenantId} and state = 'active' and mode = 'maintenance'
      returning id`.execute(tx.db);
    return { updated: updated(r), decisionDueOn: null };
  };
  return run(db, 'end_maintenance', input, write, entries);
}

/**
 * Sets (or clears, with null) the clinic phone the holding reply names (M11-07), so a tenant can be suspended. Written
 * as the provisioning role with ONE audit row; the number itself is never in the audit row (a set/cleared flag only).
 * Refused `unknown_tenant` unless the tenant is active or suspended. `confirm: false` checks only.
 */
export async function setClinicPhone(
  db: Database,
  input: {
    tenantId: string;
    phone: string | null;
    operator: string;
    ticket: string;
    confirm: boolean;
    clock?: Clock;
  },
): Promise<{ applied: boolean }> {
  checkActor({ ...input, reason: 'clinic_phone' });
  if (input.phone !== null && !E164.test(input.phone))
    throw new Error('the clinic phone must be in E.164 form, e.g. +97145550142');
  const now = await currentOf(db, input.tenantId);
  if (!now || (now.state !== 'active' && now.state !== 'suspended'))
    throw new TransitionRefused('unknown_tenant');
  if (!input.confirm) return { applied: false };
  const phone = input.phone;
  await db.withProvisioner(input.tenantId, async (tx) => {
    const r =
      await sql`update platform.tenant set clinic_phone = ${phone} where id = ${input.tenantId} returning id`.execute(
        tx.db,
      );
    if (r.rows.length !== 1) throw new TransitionRefused('unknown_tenant');
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'tenant.clinic_phone_set',
      entityType: 'tenant',
      entityId: input.tenantId,
      correlationId: uuidv7(),
      data: { operator: input.operator, ticket: input.ticket, cleared: phone === null },
    });
  });
  return { applied: true };
}

export interface ImpactPreview {
  /** patient messages that still go out while suspended (transactional sends) or automation steps, due in 7 days */
  remindersDueNext7Days: number;
  /** Conversations with status open */
  openConversations: number;
  /** every send waiting in the queue, any category */
  queuedSends: number;
}

/** What the preview needs from modules the platform cannot import; the composition root passes them in. */
export interface ImpactPorts {
  /** the Conversation module's count of the tenant's open Conversations (a number only) */
  openConversations: (tx: TenantTx) => Promise<number>;
}

/**
 * What a suspension would touch, counts only (PADR-031 recorded change: "the impact before confirming"): never a name,
 * a phone or a message. Read as the tenant; writes nothing. The work queue is the platform's own table; the open
 * Conversations come through the Conversation module's count (`ports`), never its tables.
 */
export async function previewImpact(
  db: Database,
  tenantId: string,
  clock: Clock,
  ports: ImpactPorts,
): Promise<ImpactPreview> {
  if (!isUuid(tenantId)) throw new TransitionRefused('unknown_tenant');
  const now = clock.now();
  const horizon = new Date(now.getTime() + 7 * DAY_MS);
  return db.withTenant(tenantId, async (tx) => {
    const r = await sql<{ reminders: string; sends: string }>`
      select
        (select count(*) from platform.work_item w
          where w.state in ('ready', 'claimed') and w.not_before <= ${horizon}
            and ((w.kind in (${SEND_KIND}, ${SEND_MEDIA_KIND}) and w.runs_when_suspended) or w.kind = ${WORKFLOW_TIMER_KIND}))::text
          as reminders,
        (select count(*) from platform.work_item w
          where w.state in ('ready', 'claimed') and w.kind in (${SEND_KIND}, ${SEND_MEDIA_KIND}))::text as sends`.execute(
      tx.db,
    );
    const row = r.rows[0];
    return {
      remindersDueNext7Days: Number(row?.reminders ?? 0),
      openConversations: await ports.openConversations(tx),
      queuedSends: Number(row?.sends ?? 0),
    };
  });
}

/** Makes the admin_alert Task (the composition root injects the Task module's sink; the platform cannot import it). */
export type NotifyAdmins = (
  tx: TenantTx,
  notice: { code: string; key: string; data?: Record<string, number | string> },
) => Promise<void>;

export interface LifecycleNoticeDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** absent (a process that only enqueues): an item that runs there ends dead `mail_not_configured` */
  mailer?: Mailer | undefined;
  /** the identity keys that open a recipient's stored address; absent: as for the mailer */
  keys?: IdentityKeys | undefined;
  /** the staff web app's origin; the notice links to it */
  appOrigin: string;
  notifyAdmins: NotifyAdmins;
}

/**
 * The lifecycle notice kind: ONE item per command, its dedupe key `<notice code>:<uuid>` (a code and an id). It mails
 * every administrator (addresses read at send time, never stored in the item), then, with its completion, makes ONE
 * admin_alert Task titled with the notice code (keyed by the item, so a retry never makes a second). The API, the
 * worker and the operator tool register it.
 */
export function lifecycleKinds(deps: LifecycleNoticeDeps): WorkKind[] {
  const catalogue = platformPermissions();
  return [
    {
      name: TENANT_LIFECYCLE_NOTICE_KIND,
      pool: 'a', // an external write (the mail provider); lowest priority so it never delays a patient's message
      priority: 3,
      orderingKey: 'none',
      // a notice older than three days says nothing the administrator has not seen on the screen by then
      expiry: { kind: 'after', ms: 3 * DAY_MS },
      // the suspension notice must reach a suspended tenant's administrators; in maintenance (no tenant writes) it
      // waits and goes on reopening
      pause: { maintenance: 'hold', suspended: 'run' },
      retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 3_600_000 },
      // the SMTP sender's own timeouts add up to 40 s per mail; a handful of administrators fits well inside
      leaseMs: 180_000,
      timeoutMs: 120_000,
      deadLetterOwner: 'platform_operations',
      handler: async (ctx) => {
        const { mailer, keys } = deps;
        if (!mailer || !keys) return { status: 'dead', errorCode: 'mail_not_configured' };
        // read first: details() opens its own transaction
        const { correlationId } = await ctx.details();
        const prepared = await ctx.inTenant(async (tx) => {
          const item = await tx.db
            .selectFrom('platform.work_item')
            .select('dedupe_key')
            .where('id', '=', ctx.item.id)
            .executeTakeFirst();
          const m = NOTICE_KEY.exec(item?.dedupe_key ?? '');
          if (!m || !isUuid(m[2] as string)) return null;
          const addresses = await staffSignInEmailsIn(
            tx,
            keys,
            await tenantWideHolders(tx, deps.clock, catalogue, ADMIN_PERMISSION),
          );
          return {
            kind: m[1] as LifecycleNoticeKind,
            noticeId: m[2] as string,
            to: [...addresses.values()].filter((a): a is string => a !== null),
          };
        });
        if (!prepared) return { status: 'dead', errorCode: 'bad_work_item' };
        // after the read transaction: a slow mail server never holds a database transaction. A failure rejects with an
        // event code only; the item is retried (an administrator already mailed may get it again: at least once)
        const facts = { link: `${new URL(deps.appOrigin).origin}/` };
        for (const to of prepared.to)
          await mailer.sendAdminNotice({ to, kind: prepared.kind, facts, businessId: ctx.item.tenantId });
        return ctx.inTenant(async (tx) => {
          await deps.notifyAdmins(tx, { code: prepared.kind, key: `tenant_lifecycle:${prepared.noticeId}` });
          await audit(tx, {
            actorType: 'system',
            actorId: null,
            action: 'tenant.lifecycle_notice_mailed',
            entityType: 'tenant',
            correlationId,
            data: { notice: prepared.kind, recipients: prepared.to.length },
          });
          await ctx.completeIn(tx);
          return { status: 'done' as const };
        });
      },
    },
  ];
}
