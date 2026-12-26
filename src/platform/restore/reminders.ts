// The reminders of a restored or moved clinic are set up again before it opens (M12-02c; PADR-058 D 4). A load ends every waiting
// reminder: the visit may have changed since the export, and in a move the old clinic may have sent it. So each reminder of each coming
// visit is judged anew, and lands in exactly one group: SET UP again, on the CALL list with its reason, or nothing to do.
//
// The rule in doubt: a second message, or one about a visit that is off, is worse than a phone call. Whatever is not certain is on
// the call list; a message that was handed over is never sent again, also when it very likely failed.
//
//  * Judged per booking, workflow and reminder, never per booking alone: a workflow can remind a day and three hours before.
//  * A run starts AT its first reminder whose time is still ahead, with no event: a confirmation is not repeated.
//  * In a move the old clinic is read too, in its own transaction, only while its own mark names this tenant: what it sent, which
//    visits changed, who opted out and who wrote after the export. Opt-outs are taken over here, so the new clinic cannot open without them.
//  * One transaction decides and writes, under the exclusive lifecycle lock; stopped before its end it wrote nothing. A dry run is
//    the same transaction, rolled back. A second run finds the runs waiting and starts none.
//  * Its audit row is what lets the clinic open (src/platform/tenancy/reminders-gate.ts).
// Lock order: lifecycle, runs, timers: that of the timer and of moved-source.ts. Ids, codes, counts and times only leave this file.
import { audit } from '../audit/index.ts';
import {
  ATTENTION_HOLD_KINDS,
  DAY_KEY,
  type HandOn,
  SETUP_NOT_MATCHED,
  type Step,
} from '../automation/engine.ts';
import {
  armReminderPrune,
  type BookingRun,
  canStartAt,
  comingAttendees,
  dueOf,
  type EvidenceOf,
  endReminderRuns,
  givenToAPerson,
  judgeSent,
  type NewReminderRun,
  passOverdueReminders,
  REMINDER_BY_HAND,
  REMINDER_TIME_PASSED,
  type ReminderShape,
  type ReminderStep,
  reminderShape,
  reminderTriggerId,
  runsOfBookings,
  SENT_IN_OLD_CLINIC,
  type SentVerdict,
  type SetupGoingOn,
  sendEvidence,
  setupsGoingOn,
  slotTakenAmong,
  startReminderRun,
  waitsForOldTime,
} from '../automation/reminders.ts';
import { allStepsOf, OLD_FORM_SETUP_ID, setupsOf } from '../automation/setups.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  type StoppedThread,
  stoppedThreads,
  takeOverStops,
  type WaitingMessage,
  waitingMessages,
} from '../inbound/old-clinic.ts';
import { notificationCoverage } from '../notifications/index.ts';
import { openingBegun } from '../tenancy/connection-gap.ts';
import { withSecondTry } from '../tenancy/lifecycle-lock.ts';
import { moveBeingOpened } from '../tenancy/moved-out.ts';
import {
  recordRemindersSetUp,
  reminderBasis,
  remindersConcerned,
  remindersEverSetUp,
  remindersSetUpAt,
} from '../tenancy/reminders-gate.ts';
import { lastRestoreStay } from '../tenancy/restore-marker.ts';
import { boundToUnite, lostFromUnite, notOnUnite } from '../tenancy/unite-locations.ts';
import type { WorkRegistry } from '../work/index.ts';
import { refuseOtherSource } from './carry-erasures.ts';
import { RestoreRefused } from './core.ts';
import { refuseWorkInFlight } from './moved-source.ts';
import { holdStay, uniteReadState } from './unite-read.ts';
import { namingWaits } from './waited.ts';

/** A person, as the send action would take them now. */
interface Person {
  usable: boolean;
  phones: readonly string[];
  /** the one a message goes to */
  number: string | null;
  status: 'active' | 'merged' | 'erased';
  held: boolean;
}

/** What the step needs from modules the platform cannot import; the composition root wires it (src/app/restore-reminders.ts). */
export interface ReminderPorts<OptOut extends { id: string; recordedAt: Date } = never> {
  contacts(tx: TenantTx, contactIds: readonly string[]): Promise<ReadonlyMap<string, Person>>;
  /** the opt-outs in force in the transaction's tenant */
  optOuts(tx: TenantTx): Promise<OptOut[]>;
  takeOverOptOuts(
    c: { tx: TenantTx; registry: WorkRegistry; clock: Clock; correlationId: string },
    rows: readonly OptOut[],
  ): Promise<{ copied: number; unmatched: string[] }>;
  /** why this step's message cannot go out from this Location, as a code; null: it can */
  templateProblem(
    tx: TenantTx,
    locationId: string,
    params: Readonly<Record<string, string>>,
  ): Promise<string | null>;
}

export interface SetUpRemindersDeps {
  db: Database;
  clock: Clock;
  registry: WorkRegistry;
  /**
   * M16-08a2: the workflow engine's hand-on (`Engine.handOn`). A run this step ends may owe a later Setup of its automation;
   * that Setup is started, not lost (reminders.ts `endReminderRuns`). Wired by the app and the restore tool; left out only
   * where no automation has more than one Setup: a run that owes one then stops the step loudly, it is never emptied.
   */
  handOn?: HandOn;
  // biome-ignore lint/suspicious/noExplicitAny: the row type is the Contact module's own; it only passes through here
  ports: ReminderPorts<any>;
}

/** The Task to the tenant's administrators the composition root wires (the Task module's `adminAlertTasks`). */
export type NotifyAdmins = (
  tx: TenantTx,
  alert: { code: string; key: string; correlationId?: string; workflowId?: string },
) => Promise<void>;

/**
 * The fixed code (the Task's title) of that Task: visits a quiet poll made after the opening, whose Setups that are not
 * reminders did not start. Its own code, not the engine's `automation.setups_not_started`: no run and no history line
 * stands for these visits, so the staff words must not send anyone to the run history.
 */
export const NEW_VISITS_NOT_STARTED = 'automation.new_visits_not_started';
/** The reason in that Task's key (`wf_setups_not_started:<automation>:<reason>:<day>`, the engine's key shape). */
export const NEW_VISITS_AFTER_OPENING = 'new_visits_after_opening';

/**
 * Audit row per automation (M16-08a2): visits a quiet poll made after the opening, whose Setups that are not reminders will not
 * start (no event tells the engine of these visits). The Setup ids and how many visits; never a visit's details.
 */
export const SETUPS_NOT_STARTED_FOR_NEW_VISITS = 'workflow.setups_not_started_for_new_visits';

/** Why a reminder is on the call list. The first one that holds, in this order (`no_reminder_workflow` last but the message itself). */
export type CallReason =
  /** these three come first: they say whom not to call, or not at the number that is here */
  | 'person_erased_in_old_clinic'
  | 'number_changed_in_old_clinic'
  | 'person_changed_in_old_clinic'
  | 'left_out'
  | 'changed_in_old_clinic'
  /** its Location has another name or time zone there: the message would name the wrong place or hour */
  | 'location_changed_in_old_clinic'
  /** another patient has the time by now: cancel the visit and book it again, it cannot be moved */
  | 'slot_taken'
  | Exclude<SentVerdict, 'already_sent'>
  | 'unite_item_open'
  | 'unite_not_read'
  | 'contact_not_usable'
  | 'message_waiting'
  /** a message of ours about the visit failed when the old clinic was in maintenance: no Task was made of it */
  | 'message_failed_in_old_clinic'
  /** the old clinic paused the automation, or switched the message type off, after the export */
  | 'switched_off_in_old_clinic'
  | 'time_passed'
  | 'run_ended_before'
  | 'cannot_be_set_up'
  | 'no_reminder_workflow'
  | 'no_connection'
  | 'template'
  /** its Location has no settings row (language, holidays, business hours), and the send action stops without one */
  | 'no_location_settings'
  /** a group visit: the others are reminded */
  | 'some_contacts_not_usable'
  /** made in the old clinic after the export, and not here at all */
  | 'only_in_old_clinic';

export interface ReminderLine {
  bookingId: string;
  startsAt: Date;
  /** null: the line is about the whole visit */
  workflowId: string | null;
  stepId: string | null;
  group: 'set_up' | 'call' | 'nothing';
  /** `setup_not_matched` (M16-08a2): the Setup's conditions were not true for this visit, so it reminds nobody */
  reason: 'set_up' | 'already_sent' | 'already_waiting' | 'rebooked' | typeof SETUP_NOT_MATCHED | CallReason;
}

export interface SetUpRemindersReport {
  dryRun: boolean;
  lines: ReminderLine[];
  started: number;
  /** waiting reminders that were ended, because their visit is on the call list */
  ended: number;
  /** M16-08a2: later Setups of those automations that are not reminders and go on (a task after the visit, for example) */
  goesOn: SetupGoingOn[];
  /** M16-08a2: Setups of those automations that are not reminders, had not started for the visit, and will not start */
  notStarted: SetupGoingOn[];
  /**
   * M16-08f (05f §47 addition E): waiting runs about a lead, or a contact (F5), that still had a message ahead, ended (reason
   * `restored`, no Task), counted per automation: the person may have been written to in the old place, and a late "thanks"
   * is worse than none
   */
  leadRunsEnded: { workflowId: string; count: number }[];
  /** ids of messages waiting in the old clinic, and of failed messages of ours, that no line of the list stands for */
  untied: string[];
  /** those of `untied` that are a failed message of ours, with the visit it was about */
  untiedFailed: { id: string; bookingId: string | null }[];
  optOuts: { copied: number; unmatched: string[] };
  /** Locations with Unite visits that nobody compared, or that are not connected */
  uniteNotWorking: string[];
  /** a clinic restored from its own export: when that was asked for. What the clinic changed itself since then is not known here */
  exportRequestedAt: Date | null;
}

export interface SetUpRemindersInput {
  tenantId: string;
  confirm: boolean;
  operator: string;
  ticket: string;
  leaveOut?: readonly string[];
  /** how many waiting messages of the old clinic the operator looked at */
  acceptUnprocessedMessages?: number;
}

interface Visit {
  id: string;
  locationId: string;
  startsAt: Date;
  rebooked: boolean;
  fromUnite: boolean;
  itemOpen: boolean;
}
interface OldVisit {
  id: string;
  live: boolean;
  locationId: string;
  startsAt: Date;
  fromUnite: boolean;
  /** an open item that holds a reminder, or a change on its way to Unite */
  itemOpen: boolean;
  contactIds: string[];
}
interface OldClinicFacts {
  visits: Map<string, OldVisit>;
  /** everybody on those visits, there or here */
  people: ReadonlyMap<string, Person>;
  places: ReadonlyMap<string, string>;
  /** the workflows by id, and what each message type covers */
  active: ReadonlyMap<string, boolean>;
  covers: Covers;
  evidence: EvidenceOf;
  optOuts: { id: string; recordedAt: Date }[];
  stops: StoppedThread[];
  waiting: WaitingMessage[];
  exportRequestedAt: Date | null;
}

type Covers = Awaited<ReturnType<typeof notificationCoverage>>;

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Reading and judging a big clinic is a few large statements; the default limit is for a request of the API. */
const STEP_TIMEOUT = { statementTimeoutMs: 60_000 };
/** Nothing else may remind these later either, for example a type that is switched on with a backfill. */
const GIVEN_TO_A_PERSON: readonly string[] = [
  'person_erased_in_old_clinic',
  'number_changed_in_old_clinic',
  'person_changed_in_old_clinic',
  'left_out',
  'changed_in_old_clinic',
  'location_changed_in_old_clinic',
  'slot_taken',
  'unite_not_read',
  'message_waiting',
];

const groupBy = <T>(rows: readonly T[], key: (r: T) => string): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const x of rows) {
    const k = key(x);
    const list = out.get(k);
    if (list) list.push(x);
    else out.set(k, [x]);
  }
  return out;
};

/** Rolls the dry run back and carries its answer out. */
class DryRun extends Error {
  readonly report: SetUpRemindersReport;
  constructor(report: SetUpRemindersReport) {
    super('dry run');
    this.report = report;
  }
}

const comingVisits = async (
  tx: TenantTx,
  now: Date,
  only: readonly string[] | null = null,
): Promise<Visit[]> =>
  (
    await sql<Visit>`
      select b.id, b.location_id as "locationId", b.starts_at as "startsAt", b.rebooked_booking_id is not null as rebooked,
             exists (select 1 from platform.booking_external_link x where x.booking_id = b.id) as "fromUnite",
             exists (select 1 from platform.sync_attention_item i
                      where i.booking_id = b.id and i.state = 'open'
                        and i.kind = any(${[...ATTENTION_HOLD_KINDS]}::text[])) as "itemOpen"
        from platform.booking b
       where b.status = 'booked' and b.starts_at > ${now}
         and (${only === null} or b.id = any(${[...(only ?? [])]}::uuid[]))
       order by b.starts_at, b.id`.execute(tx.db)
  ).rows.map((v) => ({ ...v, startsAt: new Date(v.startsAt) }));

/** What a message says about each Location: its name, and the hour through its time zone. */
const placesOf = async (tx: TenantTx): Promise<Map<string, string>> =>
  new Map(
    (await tx.db.selectFrom('platform.location').select(['id', 'name', 'time_zone']).execute()).map((l) => [
      l.id,
      JSON.stringify([l.name, l.time_zone]),
    ]),
  );

async function comingIds(tx: TenantTx, now: Date): Promise<{ visits: string[]; people: string[] }> {
  const visits = (await comingVisits(tx, now)).map((v) => v.id);
  const attendees = await comingAttendees(tx, visits);
  return { visits, people: [...attendees.values()].flatMap((a) => a.map((x) => x.contactId)) };
}

/** Everything the step wants to know from the old clinic. It is closed for good, so this cannot go stale. */
async function readOldClinic(
  deps: SetUpRemindersDeps,
  source: string,
  target: string,
  known: { visits: readonly string[]; people: readonly string[] },
  exportId: string | null,
): Promise<OldClinicFacts> {
  return deps.db.withTenant(
    source,
    async (tx) => {
      await refuseOtherSource(tx, target);
      const now = deps.clock.now();
      const visits = await sql<Omit<OldVisit, 'contactIds'>>`
      select b.id, b.location_id as "locationId", b.starts_at as "startsAt",
             b.status = 'booked' and b.rebooked_booking_id is null as live,
             exists (select 1 from platform.booking_external_link x where x.booking_id = b.id) as "fromUnite",
             exists (select 1 from platform.sync_attention_item i
                      where i.booking_id = b.id and i.state = 'open'
                        and i.kind = any(${[...ATTENTION_HOLD_KINDS]}::text[]))
             or exists (select 1 from platform.external_operation o
                         where o.booking_id = b.id
                           and o.state in ('pending', 'submitting', 'outcome_unknown')) as "itemOpen"
        from platform.booking b
       where b.id = any(${[...known.visits]}::uuid[]) or (b.status = 'booked' and b.starts_at > ${now})`.execute(
        tx.db,
      );
      const ids = visits.rows.map((v) => v.id);
      const attendees = await comingAttendees(tx, ids);
      const there = [...attendees.values()].flatMap((a) => a.map((x) => x.contactId));
      const workflows = await tx.db.selectFrom('platform.workflow').select(['id', 'status']).execute();
      return {
        visits: new Map(
          visits.rows.map((v) => [
            v.id,
            { ...v, startsAt: new Date(v.startsAt), contactIds: contactsOf(attendees.get(v.id)) },
          ]),
        ),
        people: await deps.ports.contacts(tx, [...there, ...known.people]),
        places: await placesOf(tx),
        active: new Map(workflows.map((w) => [w.id, w.status === 'active'])),
        covers: await notificationCoverage(tx),
        evidence: await sendEvidence(tx, ids),
        optOuts: await deps.ports.optOuts(tx),
        stops: await stoppedThreads(tx),
        waiting: await waitingMessages(tx),
        exportRequestedAt: exportId ? await exportAskedAt(tx, exportId) : null,
      };
    },
    STEP_TIMEOUT,
  );
}

/** a workflow's own steps that are due before the visit: a run that may still send one */
const sendsBeforeVisit = (r: BookingRun): boolean => {
  if (!r.steps) return true; // nobody knows what it would do
  const shape = reminderShape(r.steps);
  return shape.other || shape.steps.length > 0;
};

/** One Setup of a workflow (M16-08a2): an automation with one Setup is one entry, as before. */
interface ReminderWorkflow {
  id: string;
  version: number;
  active: boolean;
  systemType: string | null;
  setupId: string;
  /** the Setup has conditions: they are judged by the engine at an event, so a reminder is never set up without one */
  conditional: boolean;
  steps: Step[];
  shape: ReminderShape;
  /** the ids of every step of every Setup: a message of another Setup is not taken for one of an earlier version */
  allStepIds: string[];
  /** the Setups of the same automation that are not reminders (none with one Setup): never set up here, so named when not started */
  otherSetupIds: string[];
}

/** The Setups of the workflows that start on a new booking and send something before the visit, whatever their status. */
async function reminderWorkflows(tx: TenantTx): Promise<ReminderWorkflow[]> {
  const r = await tx.db
    .selectFrom('platform.workflow')
    .select(['id', 'version', 'status', 'system_type', 'definition'])
    .where('trigger_event', '=', 'booking.created')
    .where('status', '<>', 'draft')
    .orderBy('id')
    .execute();
  return r
    .flatMap((w): ReminderWorkflow[] => {
      const setups = setupsOf<Step>(w.definition);
      const isOther = (steps: Step[]) => {
        const shape = reminderShape(steps);
        return !shape.other && shape.steps.length === 0;
      };
      const base = {
        id: w.id,
        version: w.version,
        active: w.status === 'active',
        systemType: w.system_type,
        allStepIds: allStepsOf<Step>(w.definition).map((s) => s.id),
        otherSetupIds: setups.length > 1 ? setups.filter((x) => isOther(x.steps)).map((x) => x.id) : [],
      };
      // a definition that cannot be read: nobody knows what it would send, so it is listed, never re-armed
      if (setups.length === 0)
        return [
          {
            ...base,
            setupId: OLD_FORM_SETUP_ID,
            conditional: false,
            steps: [],
            shape: { steps: [], other: true },
          },
        ];
      return setups.map((x) => ({
        ...base,
        setupId: x.id,
        conditional: x.conditions.length > 0,
        steps: x.steps,
        shape: reminderShape(x.steps),
      }));
    })
    .filter((w) => w.shape.other || w.shape.steps.length > 0);
}

/** Of these ids: the bookings of the transaction's tenant, whatever their status. */
const bookingsAmong = async (tx: TenantTx, ids: readonly string[]): Promise<Set<string>> =>
  new Set(
    ids.length === 0
      ? []
      : (
          await sql<{ id: string }>`
            select id from platform.booking where id = any(${[...ids]}::uuid[])`.execute(tx.db)
        ).rows.map((b) => b.id),
  );

const exportAskedAt = async (tx: TenantTx, exportId: string): Promise<Date | null> => {
  const e = await tx.db
    .selectFrom('platform.tenant_export')
    .select('requested_at')
    .where('id', '=', exportId)
    .executeTakeFirst();
  return e ? new Date(e.requested_at) : null;
};

/** The opt-outs and STOPs of the old clinic. `unmatched`: newer than the export, and the number or the thread is not here. */
async function takeOver(
  tx: TenantTx,
  deps: SetUpRemindersDeps,
  old: OldClinicFacts | null,
  correlationId: string,
): Promise<{ copied: number; unmatched: string[] }> {
  if (!old) return { copied: 0, unmatched: [] };
  const { clock, registry, ports } = deps;
  const said = await ports.takeOverOptOuts({ tx, registry, clock, correlationId }, old.optOuts);
  const stops = await takeOverStops(tx, clock.now(), old.stops);
  const at = new Map([
    ...old.optOuts.map((o) => [o.id, o.recordedAt] as const),
    ...old.stops.map((t) => [t.id, t.at] as const),
  ]);
  const since = old.exportRequestedAt;
  return {
    copied: said.copied + stops.copied,
    unmatched: [...said.unmatched, ...stops.unmatched].filter(
      (id) => since === null || (at.get(id) as Date) >= since,
    ),
  };
}

/**
 * What only the old clinic can prove is written down here, one row per workflow and step: that clinic is deleted one day, and a
 * type switched on later must still not remind these patients again.
 */
async function noteSentThere(
  tx: TenantTx,
  coming: ReadonlySet<string>,
  own: EvidenceOf,
  there: EvidenceOf,
  correlationId: string,
): Promise<void> {
  const rows = new Map<string, { workflowId: string; step: string; bookings: string[] }>();
  for (const [pair, steps] of there) {
    const [workflowId, bookingId] = pair.split('|') as [string, string];
    if (!coming.has(bookingId)) continue;
    for (const [stepId, e] of steps) {
      if (!e.waited || own.get(pair)?.has(stepId)) continue;
      const step = stepId === '?' ? 'unreadable' : stepId;
      const row = rows.get(`${workflowId}|${step}`) ?? { workflowId, step, bookings: [] };
      rows.set(`${workflowId}|${step}`, row);
      row.bookings.push(bookingId);
    }
  }
  for (const { workflowId, step, bookings } of rows.values())
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: SENT_IN_OLD_CLINIC,
      entityType: 'workflow',
      entityId: workflowId,
      correlationId,
      data: { tenant: tx.tenantId, step, bookings },
    });
}

const contactsOf = (attendees: readonly { contactId: string }[] = []): string[] =>
  attendees.map((a) => a.contactId).sort();

/**
 * What happened to the people of a visit in the old clinic after the export. The erased one goes first: nobody may be contacted.
 * A number that is another one there may belong to somebody else by now. Opt-outs are not asked: they were taken over.
 */
function changedPerson(
  old: OldClinicFacts,
  was: OldVisit | undefined,
  hereIds: readonly string[],
  here: ReadonlyMap<string, Person>,
): CallReason | null {
  const there = [...new Set([...hereIds, ...(was?.contactIds ?? [])])].map((id) => old.people.get(id));
  if (there.some((p) => p?.status === 'erased')) return 'person_erased_in_old_clinic';
  const both = hereIds.flatMap((id) => {
    const [a, b] = [old.people.get(id), here.get(id)];
    return a && b ? [[a, b] as const] : [];
  });
  if (both.some(([a, b]) => a.status !== b.status || a.held !== b.held))
    return 'person_changed_in_old_clinic';
  return both.some(([a, b]) => a.number !== b.number) ? 'number_changed_in_old_clinic' : null;
}

export function setUpReminders(
  deps: SetUpRemindersDeps,
  i: SetUpRemindersInput,
): Promise<SetUpRemindersReport> {
  return namingWaits(async () => {
    const { db, clock } = deps;
    if (!isUuid(i.tenantId)) throw new RestoreRefused('unknown_tenant');
    if (!CODE.test(i.operator) || !CODE.test(i.ticket))
      throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
    const first = await db.withTenant(i.tenantId, async (tx) => {
      const stay = await holdStay(tx, 'shared', undefined, false, 'opening_too');
      const t = await tx.db
        .selectFrom('platform.tenant')
        .select('last_restore_export')
        .executeTakeFirstOrThrow(); // the export: of this clinic, or of the old one of a move
      return {
        stay,
        exportId: t.last_restore_export,
        ...(await comingIds(tx, clock.now())),
      };
    });
    // a tenant that was moved into keeps the name of its source for good: only one that was never opened since is still that target
    const source = (await moveBeingOpened(db, i.tenantId))?.source ?? null;
    const old = source ? await readOldClinic(deps, source, i.tenantId, first, first.exportId) : null;
    try {
      const step = async (tx: TenantTx) => {
        await holdStay(tx, 'exclusive', first.stay, false, 'opening_too');
        const report = await decide(tx, deps, i, old, first.exportId);
        if (!i.confirm) throw new DryRun(report);
        return report;
      };
      return await withSecondTry(() => db.withTenant(i.tenantId, step, STEP_TIMEOUT));
    } catch (e) {
      if (e instanceof DryRun) return e.report;
      throw e;
    }
  });
}

/** What `judgeVisits` goes by, all read in the same transaction. */
interface JudgedBy {
  now: Date;
  run: { registry: WorkRegistry; clock: Clock; correlationId: string; handOn: HandOn | undefined };
  /** the old clinic of a move, and what the read of Unite says per Location; null: neither has anything to say */
  old: OldClinicFacts | null;
  read: Awaited<ReturnType<typeof uniteReadState>>;
  leftOut: ReadonlySet<string>;
  places: ReadonlyMap<string, string>;
  contacts: ReadonlyMap<string, Person>;
  attendees: Awaited<ReturnType<typeof comingAttendees>>;
  taken: ReadonlySet<string>;
  evidence: EvidenceOf;
  runs: ReadonlyMap<string, BookingRun[]>;
  /** the active ones, and all of them */
  workflows: readonly ReminderWorkflow[];
  all: readonly ReminderWorkflow[];
  covers: Covers;
  waitingOf: ReadonlyMap<string, WaitingMessage[]>;
  /** on Unite now, or lost their connection to it: only Unite knows how their visits stand */
  onUnite: ReadonlySet<string>;
}

/** A line of its own, whatever is said about the reminders of the visit: the patient waits for something that never arrived. */
function sayFailed(
  old: OldClinicFacts | null,
  { lines, tied }: { lines: ReminderLine[]; tied: Set<string> },
  bookingId: string,
  startsAt: Date,
  erased: boolean,
): void {
  const failed = (old?.waiting ?? []).filter((m) => m.failed?.bookingId === bookingId);
  for (const m of failed) tied.add(m.id);
  // the line of an erased person says not to contact them
  if (failed.length > 0 && !erased)
    lines.push({
      bookingId,
      startsAt,
      workflowId: null,
      stepId: null,
      group: 'call',
      reason: 'message_failed_in_old_clinic',
    });
}

/** Judges each reminder of each of these visits, starts the runs that are set up and ends those a person takes over. */
async function judgeVisits(
  tx: TenantTx,
  ports: Pick<SetUpRemindersDeps['ports'], 'templateProblem'>,
  visits: readonly Visit[],
  by: JudgedBy,
): Promise<{
  lines: ReminderLine[];
  toEnd: Set<string>;
  tied: Set<string>;
  started: number;
  /** how many waiting runs this judgement really ended */
  ended: number;
  goesOn: SetupGoingOn[];
  notStarted: SetupGoingOn[];
}> {
  const { now, run, old, read, leftOut, places, contacts, attendees } = by;
  const { taken, evidence, runs, workflows, all, covers, waitingOf, onUnite } = by;

  const templates = new Map<string, string | null>();
  const templateProblem = async (locationId: string, params: Readonly<Record<string, string>>) => {
    const k = [locationId, params.template, params.language, params.category].join('|');
    let p = templates.get(k);
    if (p === undefined) {
      p = await ports.templateProblem(tx, locationId, params);
      templates.set(k, p);
    }
    return p;
  };

  const lines: ReminderLine[] = [];
  const toEnd = new Set<string>();
  const tied = new Set<string>();
  const ended: string[] = [];
  /** ended because the visit is given to a person: with every later reminder of their passes */
  const byPerson = new Set<string>();
  /** the runs this judgement saw: a later reminder among them was judged on its own and is not ended with an earlier one */
  const known = new Set([...runs.values()].flat().map((r) => r.id));
  const notStarted: SetupGoingOn[] = [];
  let started = 0;

  for (const v of visits) {
    const say = (
      group: ReminderLine['group'],
      reason: ReminderLine['reason'],
      workflowId: string | null = null,
      stepId: string | null = null,
    ) => lines.push({ bookingId: v.id, startsAt: v.startsAt, workflowId, stepId, group, reason });
    const myRuns = runs.get(v.id) ?? [];
    /** ends every waiting run that would still send before the visit, also of a paused workflow: that one is resumed one day */
    const endAll = () => {
      for (const r of myRuns)
        if (r.state === 'waiting' && sendsBeforeVisit(r)) {
          toEnd.add(r.id);
          byPerson.add(r.id);
        }
    };
    const people = attendees.get(v.id) ?? [];

    if (v.rebooked) {
      say('nothing', 'rebooked');
      endAll();
      continue;
    }
    // a Setup that is not a reminder, has no run for this visit and is owed by no waiting run: nothing here starts it
    const ran = new Set(myRuns.map((r) => `${r.workflowId}|${r.setupId ?? OLD_FORM_SETUP_ID}`));
    for (const r of myRuns)
      if (r.state === 'waiting') for (const o of r.owed) ran.add(`${r.workflowId}|${o.setupId}`);
    for (const w of new Map(workflows.map((x) => [x.id, x])).values())
      for (const setupId of w.otherSetupIds)
        if (!ran.has(`${w.id}|${setupId}`)) notStarted.push({ bookingId: v.id, workflowId: w.id, setupId });
    const was = old?.visits.get(v.id);
    const changed =
      old !== null &&
      !(v.fromUnite && read?.get(v.locationId)?.outcome === 'complete') &&
      (!was?.live ||
        was.startsAt.getTime() !== v.startsAt.getTime() ||
        was.locationId !== v.locationId ||
        was.contactIds.join() !== contactsOf(people).join());
    const placeThere = old?.places.get(v.locationId);
    const placeChanged = placeThere !== undefined && placeThere !== places.get(v.locationId);
    // also for a visit Unite was read for: Unite does not know who was erased or changed in the CRM
    const person = old && changedPerson(old, was, contactsOf(people), contacts);
    if (person) say('call', person);
    sayFailed(old, { lines, tied }, v.id, v.startsAt, person === 'person_erased_in_old_clinic');
    const whole = leftOut.has(v.id)
      ? 'left_out'
      : changed
        ? 'changed_in_old_clinic'
        : placeChanged
          ? 'location_changed_in_old_clinic'
          : taken.has(v.id)
            ? 'slot_taken'
            : null;
    if (whole && person !== 'person_erased_in_old_clinic') say('call', whole);
    if (whole || person) {
      endAll();
      continue;
    }

    const usable = people.filter((a) => contacts.get(a.contactId)?.usable);
    const wrote = people.flatMap(({ contactId: id }) =>
      [...new Set([...(contacts.get(id)?.phones ?? []), ...(old?.people.get(id)?.phones ?? [])])].flatMap(
        (p) => waitingOf.get(p) ?? [],
      ),
    );
    // the item can be in the old clinic only: it is not loaded without a Unite connection. Unite itself knows better
    const itemOpen =
      v.itemOpen ||
      (was?.itemOpen === true && !(v.fromUnite && read?.get(v.locationId)?.outcome === 'complete'));
    /** what keeps every reminder of the visit back, once it is known that it was not sent */
    const kept: CallReason | null = itemOpen
      ? 'unite_item_open'
      : read?.get(v.locationId)?.outcome === 'not_done' && (v.fromUnite || onUnite.has(v.locationId))
        ? 'unite_not_read'
        : usable.length === 0
          ? 'contact_not_usable'
          : wrote.length > 0
            ? 'message_waiting'
            : null;
    const told = (workflowId: string, step: ReminderStep, known: readonly string[]) =>
      judgeSent(
        evidence,
        {
          workflowId,
          bookingId: v.id,
          stepId: step.stepId,
          startsAt: v.startsAt,
          attendeeIds: people.map((a) => a.id),
        },
        known,
      );

    const mine: ReminderLine[] = [];
    const add = (
      group: ReminderLine['group'],
      reason: ReminderLine['reason'],
      workflowId: string | null,
      stepId: string | null,
    ) => mine.push({ bookingId: v.id, startsAt: v.startsAt, workflowId, stepId, group, reason });

    for (const w of workflows) {
      const coveredBy = (by: Covers, s: ReminderStep) => {
        const c = w.systemType === null ? null : (by.get(w.systemType) ?? 'off');
        if (c === null) return true;
        return (
          c !== 'off' &&
          dueOf(v.startsAt, s.offsetMs) >= c.startAt &&
          (c.locationIds.length === 0 || c.locationIds.includes(v.locationId))
        );
      };
      const covered = (s: ReminderStep) => coveredBy(covers, s);
      /** why this reminder is kept back; a workflow the old clinic does not have was made here */
      const keptBack = (s: ReminderStep | null): CallReason | null =>
        kept ??
        (old?.active.get(w.id) === false || (s && old?.active.has(w.id) && !coveredBy(old.covers, s))
          ? 'switched_off_in_old_clinic'
          : null);
      // the runs of this workflow and Setup; a run without a Setup id is of the first one, as the engine counts it
      const own = myRuns.filter(
        (r) => r.workflowId === w.id && (r.setupId ?? OLD_FORM_SETUP_ID) === w.setupId,
      );
      const waiting = own.find((r) => r.state === 'waiting' && !toEnd.has(r.id));
      if (!waiting && own.some((r) => r.state === 'exited' && r.reason === SETUP_NOT_MATCHED)) {
        // the engine judged this Setup at the visit's event and it did not run: it reminds nobody, as it would not have
        const steps = w.shape.steps.filter(covered);
        if (steps.length === 0) add('nothing', SETUP_NOT_MATCHED, w.id, null);
        for (const s of steps) add('nothing', SETUP_NOT_MATCHED, w.id, s.stepId);
        continue;
      }
      const starts: NewReminderRun[] = [];
      // a waiting run goes by the version it was started with
      const judgeWith = async (r: BookingRun | undefined): Promise<ReminderLine[] | 'end_run'> => {
        const steps = r?.steps ?? w.steps;
        const shape = r?.steps ? reminderShape(r.steps) : w.shape;
        const out: ReminderLine[] = [];
        const line = (group: ReminderLine['group'], reason: ReminderLine['reason'], stepId: string | null) =>
          out.push({ bookingId: v.id, startsAt: v.startsAt, workflowId: w.id, stepId, group, reason });
        const setUp: ReminderStep[] = [];
        for (const s of shape.steps.filter(covered)) {
          const ahead = r !== undefined && r.stepIndex <= s.waitIndex + 1;
          const sent = told(w.id, s, w.allStepIds);
          const back = keptBack(s);
          if (sent || back) {
            // a run waiting for something that went out already, or that a person takes over: the patient is not told twice
            if (ahead) return 'end_run';
            if (sent === 'already_sent') line('nothing', sent, s.stepId);
            else line('call', (sent ?? back) as CallReason, s.stepId);
            continue;
          }
          if (dueOf(v.startsAt, s.offsetMs) <= now) line('call', 'time_passed', s.stepId);
          else if (ahead) line('nothing', 'already_waiting', s.stepId);
          else if (r) line('call', 'cannot_be_set_up', s.stepId);
          else {
            const problem = await templateProblem(v.locationId, s.params);
            if (problem === 'no_connection') line('call', 'no_connection', s.stepId);
            else if (problem === 'no_location_locale') line('call', 'no_location_settings', s.stepId);
            else if (problem) line('call', 'template', s.stepId);
            else setUp.push(s);
          }
        }
        // it sends before the visit in a shape of its own: only a run that is still waiting can go on
        if (shape.steps.length === 0) {
          const back = keptBack(null);
          if (back && r) return 'end_run';
          if (back) line('call', back, null);
          else if (r && shape.other) line('nothing', 'already_waiting', null);
          else line('call', 'cannot_be_set_up', null);
        }
        const start = setUp[0];
        if (!start) return out;
        const last = shape.steps.slice(shape.steps.indexOf(start));
        const triggerId = reminderTriggerId(
          tx.tenantId,
          w.id,
          v.id,
          own.map((x) => (toEnd.has(x.id) ? { ...x, state: 'exited', reason: REMINDER_BY_HAND } : x)),
        );
        let reason: ReminderLine['reason'] = 'set_up';
        // a Setup with conditions is judged by the engine at an event only: in doubt, a phone call
        if (
          shape.other ||
          w.conditional ||
          !canStartAt(steps, start.waitIndex) ||
          last.length !== setUp.length
        )
          reason = 'cannot_be_set_up';
        else if (own.some((x) => x.triggerId === triggerId)) reason = 'run_ended_before';
        for (const s of setUp) line(reason === 'set_up' ? 'set_up' : 'call', reason, s.stepId);
        if (reason === 'set_up')
          starts.push({
            workflowId: w.id,
            version: w.version,
            setupId: w.setupId,
            bookingId: v.id,
            triggerId,
            waitIndex: start.waitIndex,
            startsAt: v.startsAt,
            due: dueOf(v.startsAt, start.offsetMs),
          });
        return out;
      };
      let judged = waiting && waitsForOldTime(waiting, v.startsAt) ? 'end_run' : await judgeWith(waiting);
      if (judged === 'end_run') {
        toEnd.add((waiting as BookingRun).id);
        judged = await judgeWith(undefined);
      }
      mine.push(...(judged as ReminderLine[]));
      if (starts.length > 0) {
        // the waiting run of this workflow ends first: only one may wait
        if (waiting && toEnd.has(waiting.id))
          ended.push(...(await endReminderRuns(tx, now, [waiting.id], REMINDER_BY_HAND, run.handOn, known)));
        for (const s of starts) {
          // nothing else can start a run now; a key that is taken all the same must not pass in silence
          if (!(await startReminderRun(tx, run, s)))
            throw new Error('reminders: a run with this key is there');
          started++;
        }
      }
    }

    if (mine.length === 0) {
      // no active workflow reminds this visit; one that did before it was paused or archived counts
      const gone = all.filter((w) => !workflows.includes(w));
      if (gone.some((w) => w.shape.steps.some((s) => told(w.id, s, w.allStepIds) === 'already_sent')))
        add('nothing', 'already_sent', null, null);
      else {
        add('call', kept ?? 'no_reminder_workflow', null, null);
        endAll();
      }
    }
    if (kept) endAll();
    if (mine.some((l) => l.reason === 'message_waiting')) for (const m of wrote) tied.add(m.id);
    if (usable.length < people.length && mine.some((l) => ['set_up', 'already_waiting'].includes(l.reason)))
      add('call', 'some_contacts_not_usable', null, null);
    lines.push(...mine);
  }
  // given to a person: every reminder of the pass ends. Judged anew (a stale wait, a reminder sent already): only this run, and
  // a later reminder a hand-on starts now; one the snapshot judged on its own keeps its run and its line
  ended.push(...(await endReminderRuns(tx, now, [...byPerson], REMINDER_BY_HAND, run.handOn)));
  const judged = [...toEnd].filter((id) => !byPerson.has(id));
  ended.push(...(await endReminderRuns(tx, now, judged, REMINDER_BY_HAND, run.handOn, known)));
  if (started > 0) await armReminderPrune(tx, run);
  return {
    lines,
    toEnd,
    tied,
    started,
    ended: new Set(ended).size,
    goesOn: await setupsGoingOn(tx, ended),
    notStarted,
  };
}

async function decide(
  tx: TenantTx,
  deps: SetUpRemindersDeps,
  i: SetUpRemindersInput,
  old: OldClinicFacts | null,
  exportId: string | null,
): Promise<SetUpRemindersReport> {
  const { clock, registry, ports, handOn } = deps;
  const now = clock.now();
  const correlationId = uuidv7();
  const run = { registry, clock, correlationId, handOn };
  const basis = await reminderBasis(tx);
  if (!old && !(await remindersConcerned(tx, basis)) && !(await remindersEverSetUp(tx)))
    throw new RestoreRefused('nothing_to_set_up');
  if ((await openingBegun(tx)) && (await remindersSetUpAt(tx, basis)))
    throw new RestoreRefused('opening_begun');
  await refuseWorkInFlight(tx, clock);
  const read = await uniteReadState(tx, now);
  // a cancelled move loaded nothing here: the ordinary polls go on where they stopped
  const loaded = old !== null || (await lastRestoreStay(tx)) === basis.mode_changes;
  if (read === null && loaded) throw new RestoreRefused('unite_not_read');

  const leaveOut = [...new Set(i.leaveOut ?? [])];
  const known = await bookingsAmong(tx, leaveOut);
  const unknown = leaveOut.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new RestoreRefused('unknown_booking', unknown.join(' '));

  // the opt-outs first: who can be reminded is asked after them
  const optOuts = await takeOver(tx, deps, old, correlationId);

  // a reminder that fell due in the maintenance is not sent late
  await passOverdueReminders(tx, now, REMINDER_TIME_PASSED, handOn);

  const visits = await comingVisits(tx, now);
  const ids = visits.map((v) => v.id);
  const leftOut = new Set([...leaveOut, ...(await givenToAPerson(tx, 'left_out'))]);
  const places = await placesOf(tx);
  const taken = await slotTakenAmong(tx, ids);
  const attendees = await comingAttendees(tx, ids);
  const contacts = await ports.contacts(
    tx,
    [...attendees.values()].flatMap((a) => a.map((x) => x.contactId)),
  );
  const ownEvidence = await sendEvidence(tx, ids);
  const evidence = await sendEvidence(tx, ids, structuredClone(old?.evidence));
  const runs = groupBy(await runsOfBookings(tx, ids, true), (r) => r.bookingId);
  const all = await reminderWorkflows(tx);
  const workflows = all.filter((w) => w.active);
  const covers = await notificationCoverage(tx);
  const waitingOf = groupBy(old?.waiting.filter((m) => m.phone !== null) ?? [], (m) => m.phone as string);

  const bound = new Set(await boundToUnite(tx));

  const { lines, tied, started, ended, goesOn, notStarted } = await judgeVisits(tx, ports, visits, {
    now,
    run,
    old,
    read,
    leftOut,
    places,
    contacts,
    attendees,
    taken,
    evidence,
    runs,
    workflows,
    all,
    covers,
    waitingOf,
    onUnite: new Set([...bound, ...(await lostFromUnite(tx))]),
  });

  if (old) {
    const here = new Set(ids);
    const missing = [...old.visits.values()].filter(
      (o) => o.live && !o.fromUnite && o.startsAt > now && !here.has(o.id),
    );
    const anywhere = await bookingsAmong(
      tx,
      missing.map((o) => o.id),
    );
    for (const o of missing)
      if (!anywhere.has(o.id)) {
        const reason = changedPerson(old, o, [], contacts) ?? 'only_in_old_clinic';
        lines.push({
          bookingId: o.id,
          startsAt: o.startsAt,
          workflowId: null,
          stepId: null,
          group: 'call',
          reason,
        });
        sayFailed(old, { lines, tied }, o.id, o.startsAt, reason === 'person_erased_in_old_clinic');
      }
    lines.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || (a.bookingId < b.bookingId ? -1 : 1));
  }

  const notOnList = (old?.waiting ?? []).filter((m) => !tied.has(m.id));
  const untied = notOnList.map((m) => m.id);
  const accepted = i.acceptUnprocessedMessages;
  if ((i.confirm || accepted !== undefined) && untied.length !== (accepted ?? 0))
    throw new RestoreRefused('messages_not_accepted', String(untied.length));

  if (old) await noteSentThere(tx, new Set(ids), ownEvidence, old.evidence, correlationId);
  const leadRunsEnded = await endRunsWithMessage(tx, now);
  const count = (g: ReminderLine['group']) => lines.filter((l) => l.group === g).length;
  const byHand = new Set(
    lines.filter((l) => l.group === 'call' && GIVEN_TO_A_PERSON.includes(l.reason)).map((l) => l.bookingId),
  );
  await recordRemindersSetUp(
    tx,
    { at: now, operator: i.operator, ticket: i.ticket, correlationId },
    basis,
    {
      left_out: [...leftOut].filter((id) => ids.includes(id)),
      by_hand: [...byHand],
      messages_on_list: [...tied].sort(),
      messages_accepted: untied,
    },
    {
      n_set_up: count('set_up'),
      n_call: count('call'),
      n_nothing: count('nothing'),
      n_started: started,
      n_ended: ended,
      n_opt_outs: optOuts.copied,
      n_opt_outs_unmatched: optOuts.unmatched.length,
      n_messages_accepted: untied.length,
    },
  );

  const own = !old && loaded && exportId ? await exportAskedAt(tx, exportId) : null;
  const loose = await notOnUnite(tx, now, []);
  const notRead = [...(read ?? [])].flatMap(([id, r]) =>
    r.outcome === 'complete' || !bound.has(id) ? [] : [id],
  );
  return {
    dryRun: !i.confirm,
    lines,
    started,
    ended,
    goesOn,
    notStarted,
    leadRunsEnded,
    untied,
    untiedFailed: notOnList.flatMap((m) => (m.failed ? [{ id: m.id, bookingId: m.failed.bookingId }] : [])),
    optOuts,
    uniteNotWorking: [...new Set([...loose, ...notRead])].sort(),
    exportRequestedAt: own,
  };
}

/** A message step at or after `stepIndex` of the run's Setup, or in a later Setup (which the run would hand on to). */
function messageAhead(definition: unknown, setupId: string | null, stepIndex: number): boolean {
  const setups = setupsOf<{ type?: string; action?: string }>(definition);
  // a definition that cannot be read: end the run, never risk a message
  if (setups.length === 0) return true;
  const at = setups.findIndex((x) => x.id === (setupId ?? OLD_FORM_SETUP_ID));
  if (at < 0) return true;
  return setups.some((setup, k) =>
    k < at
      ? false
      : setup.steps.some(
          (step, j) => (k > at || j >= stepIndex) && step.type === 'action' && step.action === 'send_message',
        ),
  );
}

/**
 * M16-08f (05f §47 addition E): a restore or a move ends every WAITING run about a lead, or a contact (F5), that still has a
 * message ahead,
 * reason `restored`, no Task: the lead may have been answered in the old place (a move) or long ago (a restore), and the
 * outbox is not carried over, so a message from this run would be a second or a late one. Runs without a message ahead go
 * on. In the reminders' own transaction, so a dry run ends nothing.
 */
async function endRunsWithMessage(tx: TenantTx, now: Date): Promise<{ workflowId: string; count: number }[]> {
  const rows = (
    await sql<{
      id: string;
      workflow_id: string;
      setup_id: string | null;
      step_index: number;
      definition: unknown;
    }>`
      select r.id, r.workflow_id, r.setup_id, r.step_index,
             coalesce(v.definition, case when w.version = r.workflow_version then w.definition end) as definition
        from platform.workflow_run r
        join platform.workflow w on w.id = r.workflow_id
        left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
       where r.state = 'waiting' and r.entity_type in ('inquiry', 'contact')
       order by r.id
         for update of r`.execute(tx.db)
  ).rows;
  const toEnd = rows.filter((r) => messageAhead(r.definition, r.setup_id, r.step_index));
  if (toEnd.length === 0) return [];
  await sql`
    update platform.workflow_run set state = 'exited', reason = 'restored', updated_at = ${now}, next_setup_id = null
     where id = any(${toEnd.map((r) => r.id)}::uuid[]) and state = 'waiting'`.execute(tx.db);
  const per = new Map<string, number>();
  for (const r of toEnd) per.set(r.workflow_id, (per.get(r.workflow_id) ?? 0) + 1);
  return [...per].sort(([a], [b]) => (a < b ? -1 : 1)).map(([workflowId, count]) => ({ workflowId, count }));
}

/**
 * After the opening: visits that a quiet poll (src/platform/unite/after-restore.ts) has just made. No event tells the workflows
 * of them, so their reminders are set up by the same judgement, in the poll's own transaction. They are new here: no load and no
 * old clinic knew them. Answers the visits that need nobody: each of their reminders now waits, for each of their people.
 */
export async function remindNewVisits(
  tx: TenantTx,
  deps: Omit<SetUpRemindersDeps, 'db'> & { notifyAdmins?: NotifyAdmins },
  bookingIds: readonly string[],
  correlationId: string,
): Promise<Set<string>> {
  const { clock, registry, ports, handOn } = deps;
  const now = clock.now();
  const visits = await comingVisits(tx, now, bookingIds);
  if (visits.length === 0) return new Set();
  const ids = visits.map((v) => v.id);
  const attendees = await comingAttendees(tx, ids);
  const all = await reminderWorkflows(tx);
  const { lines, notStarted } = await judgeVisits(tx, ports, visits, {
    now,
    run: { registry, clock, correlationId, handOn },
    old: null,
    read: null,
    leftOut: new Set(),
    places: new Map(),
    contacts: await ports.contacts(
      tx,
      [...attendees.values()].flatMap((a) => a.map((x) => x.contactId)),
    ),
    attendees,
    // right only for visits this poll has just made: no message of the CRM can be about an older visit in their place
    taken: new Set(),
    evidence: await sendEvidence(tx, ids),
    runs: groupBy(await runsOfBookings(tx, ids, true), (r) => r.bookingId),
    workflows: all.filter((w) => w.active),
    all,
    covers: await notificationCoverage(tx),
    waitingOf: new Map(),
    onUnite: new Set(),
  });
  // a Setup that is not a reminder and will not start (no event here): said once per automation, ids and a count only. The
  // visit's reminders are set up all the same, so it stays in the answer, and staff get no item per visit for it
  const lost = new Map<string, { setups: Set<string>; visits: Set<string> }>();
  for (const x of notStarted) {
    const l = lost.get(x.workflowId) ?? { setups: new Set(), visits: new Set() };
    lost.set(x.workflowId, l);
    l.setups.add(x.setupId);
    l.visits.add(x.bookingId);
  }
  for (const [workflowId, l] of lost) {
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: SETUPS_NOT_STARTED_FOR_NEW_VISITS,
      entityType: 'workflow',
      entityId: workflowId,
      correlationId,
      data: { setups: [...l.setups].sort(), visits: l.visits.size },
    });
    // and the administrators get one Task per automation and day (`NEW_VISITS_NOT_STARTED`), so the audit row is not the
    // only trace. Its title is the fixed code; the key keeps a second poll that day from adding one
    await deps.notifyAdmins?.(tx, {
      code: NEW_VISITS_NOT_STARTED,
      key: `wf_setups_not_started:${workflowId}:${NEW_VISITS_AFTER_OPENING}:${DAY_KEY(now)}`,
      correlationId,
      // M16-08d B6: the Task names its automation (it has no run to reach it through)
      workflowId,
    });
  }
  const forAPerson = new Set(lines.filter((l) => l.group === 'call').map((l) => l.bookingId));
  return new Set(
    lines.filter((l) => l.group === 'set_up' && !forAPerson.has(l.bookingId)).map((l) => l.bookingId),
  );
}
