// Reminders set up without an event (M12-02c; PADR-051, 058 D 4, 062): what a reminder is in a workflow, whether one was sent, and
// the run that is started for it. Used by the reminders step before a restored or moved clinic opens (src/platform/restore/reminders.ts),
// by the opening itself (src/platform/tenancy/reminders-gate.ts), and by the backfill of a notification type.
//
// A run started here writes no event. Its trigger id takes the place of the event's: the booking's own id, or, once a load, a move or
// the step ended runs of this booking and workflow, an id made from them. So the same situation always gives the same id, and the
// unique key (workflow, version, trigger id) refuses a second start; a run ended by a load no longer blocks the new one.
import { createHash } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';
import {
  type HandOn,
  REMINDER_PASSED_AT_OPENING,
  REMINDER_TIME_PASSED,
  type Step,
  WORKFLOW_TIMER_KIND,
} from './engine.ts';
import { RUN_RESTORED } from './export-sources.ts';
import { TENANT_MOVED } from './moved-out.ts';
import { END_ROUNDS } from './records.ts';
import { armHistoryPrune, STEP_RETENTION_DAYS } from './retention.ts';
import { needsSetups, OLD_FORM_SETUP_ID, setupOfRun, setupsOf } from './setups.ts';

/** The end reason of a run whose visit is on the call list instead: a person tells the patient. */
export const REMINDER_BY_HAND = 'reminder_by_hand';
/** Step line and end reason: the reminder's time passed while the clinic was closed, so it is not sent late; and the
 * same, found at the opening (after the call list was made). Defined in engine.ts, which reads them as marks. */
export { REMINDER_PASSED_AT_OPENING, REMINDER_TIME_PASSED } from './engine.ts';
/** Audit row per workflow: visits whose message the old clinic of a move handed over after its export; only that clinic has the proof. */
export const SENT_IN_OLD_CLINIC = 'workflow.sent_in_old_clinic';

/** A run ended for one of these was not finished: the reminder may be set up again. */
const NOT_FINISHED: readonly string[] = [RUN_RESTORED, TENANT_MOVED, REMINDER_BY_HAND];
const DAY = 24 * 3_600_000;

// ---- what a reminder is ------------------------------------------------------------------------------------------------------

export interface ReminderStep {
  waitIndex: number;
  /** the send step */
  stepId: string;
  offsetMs: number;
  params: Readonly<Record<string, string>>;
}
export interface ReminderShape {
  /** in the order of their times */
  steps: ReminderStep[];
  /** it also sends something before the visit in a way that cannot be started half way (a condition or another wait between) */
  other: boolean;
}

/** A wait before the visit's start directly followed by a transactional message. A confirmation or a review request is none. */
export function reminderShape(steps: readonly Step[]): ReminderShape {
  const found: ReminderStep[] = [];
  let other = false;
  let at: 'booking' | 'before' | 'after' | 'unclear' = 'booking';
  steps.forEach((s, i) => {
    if (s.type === 'wait_anchor') {
      if (s.anchor === 'booking.starts_at') at = s.offsetMs < 0 ? 'before' : 'after';
      else if (s.anchor === 'booking_attendee.attended_at') at = 'after';
      else at = s.anchor === 'booking.ends_at' && s.offsetMs >= 0 ? 'after' : 'unclear';
      return;
    }
    if (s.type === 'wait' || s.type === 'wait_event') {
      if (at !== 'after') at = 'unclear';
      return;
    }
    if (s.type !== 'action' || s.action !== 'send_message' || s.params?.category !== 'transactional') return;
    if (at === 'booking' || at === 'after') return;
    const wait = steps[i - 1];
    const before = found.at(-1);
    if (
      at === 'before' &&
      wait?.type === 'wait_anchor' &&
      s.params.recipients !== 'cancelled' &&
      (!before || wait.offsetMs > before.offsetMs)
    )
      found.push({ waitIndex: i - 1, stepId: s.id, offsetMs: wait.offsetMs, params: s.params });
    else other = true;
  });
  return { steps: found, other };
}

/** Whether a run may start at this wait: nothing before it decides whether the run goes on. */
export const canStartAt = (steps: readonly Step[], waitIndex: number): boolean =>
  steps.slice(0, waitIndex).every((s) => s.type === 'action' || s.type === 'wait_anchor');

export const dueOf = (startsAt: Date, offsetMs: number): Date => new Date(startsAt.getTime() + offsetMs);

// ---- the runs of these bookings ----------------------------------------------------------------------------------------------

export interface BookingRun {
  id: string;
  workflowId: string;
  version: number;
  bookingId: string;
  state: string;
  reason: string | null;
  stepIndex: number;
  /** the time its present wait counts from; null: it has not reached that wait yet */
  anchor: Date | null;
  triggerId: string;
  /** a waiting run only: the steps of its own Setup in its own version; null when nothing says any more what they were */
  steps: Step[] | null;
  /** M16-08a2: its Setup (null: the first one, a run made before Setups) and the Setup it must still start (null: none) */
  setupId: string | null;
  nextSetupId: string | null;
  /** a waiting run only: the Setups it still owes, from `nextSetupId` to the last one, with their steps (none started yet) */
  owed: { setupId: string; steps: Step[] }[];
}

/** Every run about these bookings. `lock`: the waiting ones are held to the end of the transaction. */
export async function runsOfBookings(
  tx: TenantTx,
  bookingIds: readonly string[],
  lock = false,
): Promise<BookingRun[]> {
  if (bookingIds.length === 0) return [];
  if (lock)
    await sql`
      select 1 from platform.workflow_run
       where state = 'waiting' and entity_type = 'booking' and entity_id = any(${[...bookingIds]}::uuid[])
       order by id for update`.execute(tx.db);
  const r = await sql<Omit<BookingRun, 'steps' | 'owed'> & { definition: unknown }>`
    select r.id, r.workflow_id as "workflowId", r.workflow_version as version, r.entity_id as "bookingId", r.state, r.reason,
           r.step_index as "stepIndex", r.anchor_value as anchor, r.trigger_event_id as "triggerId",
           r.setup_id as "setupId", r.next_setup_id as "nextSetupId",
           case when r.state = 'waiting' then
             coalesce(v.definition, case when w.version = r.workflow_version then w.definition end) end as definition
      from platform.workflow_run r
      join platform.workflow w on w.id = r.workflow_id
      left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
     where r.entity_type = 'booking' and r.entity_id = any(${[...bookingIds]}::uuid[])
     order by r.id`.execute(tx.db);
  // the steps of its own Setup in its own version (M16-08a2): null when nothing says what they were
  return r.rows.map(({ definition, ...x }) => ({
    ...x,
    anchor: x.anchor && new Date(x.anchor),
    steps: definition === null ? null : stepsOfSetup(definition, x.setupId),
    owed: definition === null ? [] : owedSetups(definition, x.nextSetupId),
  }));
}

/** The Setups from `nextSetupId` to the last one; none when the run owes nothing or that Setup is not in the version. */
function owedSetups(definition: unknown, nextSetupId: string | null): BookingRun['owed'] {
  if (nextSetupId === null) return [];
  const setups = setupsOf<Step>(definition);
  const at = setups.findIndex((x) => x.id === nextSetupId);
  return at < 0 ? [] : setups.slice(at).map((x) => ({ setupId: x.id, steps: x.steps }));
}

/**
 * The steps of a run's own Setup. Null when the definition has no such Setup, or when the run has no Setup id and the
 * definition needs Setups: such a run was never started by a version that knew them, and the engine does not run it either.
 */
function stepsOfSetup(definition: unknown, setupId: string | null): Step[] | null {
  if (setupId === null && needsSetups(definition)) return null;
  return setupOfRun<Step>(definition, setupId)?.steps ?? null;
}

/** It sleeps until a time counted from another start than the visit has now: it would wake at the wrong time. */
export function waitsForOldTime(r: BookingRun, startsAt: Date): boolean {
  const step = r.steps?.[r.stepIndex];
  return (
    step?.type === 'wait_anchor' &&
    step.anchor === 'booking.starts_at' &&
    r.anchor !== null &&
    r.anchor.getTime() !== startsAt.getTime()
  );
}

/** The trigger id of a run started without an event (see the top of this file). `runs`: those of this booking and workflow. */
export function reminderTriggerId(
  tenantId: string,
  workflowId: string,
  bookingId: string,
  runs: readonly Pick<BookingRun, 'id' | 'state' | 'reason'>[],
): string {
  const ended = runs
    .filter((r) => r.state === 'exited' && NOT_FINISHED.includes(r.reason ?? ''))
    .map((r) => r.id)
    .sort();
  if (ended.length === 0) return bookingId;
  const h = createHash('sha256')
    .update(['reminder', tenantId, workflowId, bookingId, ...ended].join('|'))
    .digest();
  h[6] = ((h[6] as number) & 0x0f) | 0x80; // a uuid of version 8: made from a hash
  h[8] = ((h[8] as number) & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export interface NewReminderRun {
  workflowId: string;
  version: number;
  /** M16-08a2: the Setup the reminder is in. The run owes no later Setup: a reminder set up without an event starts no pass */
  setupId: string;
  bookingId: string;
  triggerId: string;
  waitIndex: number;
  startsAt: Date;
  due: Date;
}

/** One waiting run that stands on a reminder's wait, with its timer. Null: a run with this key, or a waiting one, is there. */
export async function startReminderRun(
  tx: TenantTx,
  deps: { registry: WorkRegistry; clock: Clock; correlationId: string },
  r: NewReminderRun,
): Promise<string | null> {
  const now = deps.clock.now();
  // the anchor is set as if the run had slept here, so a visit that is moved takes the run with it
  const ins = await sql<{ id: string }>`
    insert into platform.workflow_run
      (workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin,
       chain_depth, step_index, anchor_value, deadline, correlation_id, created_at, updated_at, setup_id)
    values (${r.workflowId}, ${r.version}, 'booking', ${r.bookingId}, ${r.triggerId}, 0, 'system',
            0, ${r.waitIndex}, ${r.startsAt}, ${r.startsAt}, ${deps.correlationId}, ${now}, ${now}, ${r.setupId})
    on conflict do nothing
    returning id`.execute(tx.db);
  const id = ins.rows[0]?.id;
  if (!id) return null;
  await enqueue(tx, deps.registry, deps.clock, {
    kind: WORKFLOW_TIMER_KIND,
    correlationId: deps.correlationId,
    refType: 'workflow_run',
    refId: id,
    notBefore: r.due,
    dedupeKey: `run:${id}`,
  });
  return id;
}

/** Once after the runs were started: their history is cleared like any other. */
export const armReminderPrune = (
  tx: TenantTx,
  deps: { registry: WorkRegistry; clock: Clock; correlationId: string },
): Promise<void> =>
  armHistoryPrune(
    tx,
    deps.registry,
    deps.clock,
    deps.correlationId,
    new Date(deps.clock.now().getTime() + STEP_RETENTION_DAYS * DAY),
  );

/** Whether a run's own Setup reminds of the visit, by `reminderShape`. A Setup that cannot be found is not one. */
function remindsOfVisit(definition: unknown, setupId: string | null): boolean {
  const steps = stepsOfSetup(definition, setupId);
  return steps !== null && reminderShape(steps).steps.length > 0;
}
/** The place of a Setup in the definition; an empty id is the first Setup's. */
const setupAt = (definition: unknown, setupId: string | null): number =>
  setupsOf(definition).findIndex((x) => x.id === (setupId ?? OLD_FORM_SETUP_ID));

/**
 * Ends waiting runs and drops their timers. Returns the runs that were still waiting, and those ended with them.
 *
 * M16-08a2: the visit no longer needs its reminders from these runs, but the pass of an automation may have more to do
 * ("make a task the day after the visit"). So:
 *   - a given run that still owes a Setup hands on, in this transaction, through the engine (`handOn`), as after a tick;
 *   - a run of a LATER Setup of the same pass (same automation, visit and trigger event) is ended too only when its own Setup
 *     is itself a reminder of the visit (`reminderShape`); then it hands on in its turn. Any other Setup simply runs;
 *   - a run that is no longer waiting is never touched, not even its `next_setup_id`.
 * Rounds, as `endWaitingRuns` (records.ts): a run handed on while this end waited for a lock is seen by the next look; still
 * some after the last round: it throws, and the caller's transaction rolls back. An automation with one Setup: exactly
 * the given runs that still wait, as before. `handOn` may be left out only by a caller whose runs owe no Setup (one Setup).
 * `laterReminders` false: only the given runs end (a reminder whose time passed, `passOverdueReminders`); a later Setup's
 * reminder keeps its own run and its own time. A set: the later reminders end only when they are not in it, that is when a
 * hand-on started them in this transaction (the restore's judgement, whose snapshot judged the others on their own).
 */
export async function endReminderRuns(
  tx: TenantTx,
  now: Date,
  runIds: readonly string[],
  reason: string,
  handOn?: HandOn,
  laterReminders: boolean | ReadonlySet<string> = true,
): Promise<string[]> {
  if (runIds.length === 0) return [];
  const given = [...runIds];
  // the passes of the given runs, whatever their state now, and the Setups they stand on
  const passOf = (r: {
    workflow_id: string;
    entity_type: string;
    entity_id: string;
    trigger_event_id: string;
  }) => `${r.workflow_id}|${r.entity_type}|${r.entity_id}|${r.trigger_event_id}`;
  const givenRows = (
    await sql<{
      id: string;
      workflow_id: string;
      entity_type: string;
      entity_id: string;
      trigger_event_id: string;
      setup_id: string | null;
    }>`select id, workflow_id, entity_type, entity_id, trigger_event_id, setup_id from platform.workflow_run
        where id = any(${given}::uuid[])`.execute(tx.db)
  ).rows;
  const givenSetups = new Map<string, (string | null)[]>();
  for (const g of givenRows) givenSetups.set(passOf(g), [...(givenSetups.get(passOf(g)) ?? []), g.setup_id]);
  const isGiven = new Set(given);
  const ended: string[] = [];
  for (let round = 0; round < END_ROUNDS; round++) {
    const waiting = (
      await sql<{
        id: string;
        workflow_id: string;
        entity_type: string;
        entity_id: string;
        trigger_event_id: string;
        setup_id: string | null;
        next_setup_id: string | null;
        definition: unknown;
      }>`
        select r.id, r.workflow_id, r.entity_type, r.entity_id, r.trigger_event_id, r.setup_id, r.next_setup_id,
               coalesce(v.definition, case when w.version = r.workflow_version then w.definition end) as definition
          from platform.workflow_run r
          join platform.workflow w on w.id = r.workflow_id
          left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
         where r.state = 'waiting' and (r.id = any(${given}::uuid[]) or exists (
                 select 1 from platform.workflow_run g
                  where g.id = any(${given}::uuid[]) and g.workflow_id = r.workflow_id and g.entity_type = r.entity_type
                    and g.entity_id = r.entity_id and g.trigger_event_id = r.trigger_event_id))
         order by r.id
           for update of r`.execute(tx.db)
    ).rows;
    const toEnd = waiting.filter((r) => {
      if (isGiven.has(r.id)) return true;
      if (laterReminders === false || !remindsOfVisit(r.definition, r.setup_id)) return false;
      if (laterReminders !== true && laterReminders.has(r.id)) return false;
      // later than a given run of its pass
      const at = setupAt(r.definition, r.setup_id);
      return (givenSetups.get(passOf(r)) ?? []).some((g) => setupAt(r.definition, g) < at);
    });
    if (toEnd.length === 0) return ended;
    const ids = toEnd.map((r) => r.id);
    await sql`
      update platform.workflow_run set state = 'exited', reason = ${reason}, updated_at = ${now}
       where id = any(${ids}::uuid[])`.execute(tx.db);
    await sql`
      update platform.work_item
         set state = 'dropped', finished_at = ${now}, lease_until = null, last_error_code = ${reason}
       where kind = ${WORKFLOW_TIMER_KIND} and state = 'ready' and ref_id = any(${ids}::uuid[])`.execute(
      tx.db,
    );
    ended.push(...ids);
    for (const r of toEnd) {
      if (r.next_setup_id === null) continue;
      // never emptied: the pass goes on with the Setup after it (the next round ends it when it is a reminder too)
      if (!handOn) throw new Error('reminders: a run owes a Setup and nothing can start it');
      await handOn(tx, r.id, now);
    }
  }
  throw new Error('waiting_runs_left');
}

/** A run of a later Setup that still waits in the pass of a run that was ended (M16-08a2). Ids only. */
export interface SetupGoingOn {
  bookingId: string;
  workflowId: string;
  setupId: string;
}

/**
 * The runs still waiting in the passes (automation, visit and trigger) of these ended runs: the later Setups that go on after
 * the reminders ended, for the operator's list. Empty for an automation with one Setup.
 */
export async function setupsGoingOn(tx: TenantTx, endedIds: readonly string[]): Promise<SetupGoingOn[]> {
  if (endedIds.length === 0) return [];
  const r = await sql<SetupGoingOn & { definition: unknown; raw: string | null }>`
    select r.entity_id as "bookingId", r.workflow_id as "workflowId", coalesce(r.setup_id, ${OLD_FORM_SETUP_ID}) as "setupId",
           r.setup_id as raw,
           coalesce(v.definition, case when w.version = r.workflow_version then w.definition end) as definition
      from platform.workflow_run r
      join platform.workflow w on w.id = r.workflow_id
      left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
     where r.state = 'waiting' and r.entity_type = 'booking' and not (r.id = any(${[...endedIds]}::uuid[]))
       and exists (select 1 from platform.workflow_run g
                    where g.id = any(${[...endedIds]}::uuid[]) and g.workflow_id = r.workflow_id
                      and g.entity_type = r.entity_type and g.entity_id = r.entity_id
                      and g.trigger_event_id = r.trigger_event_id)
     order by r.entity_id, r.workflow_id, r.id`.execute(tx.db);
  // a reminder that still waits is on the reminder lines already (judged, or set up): only the other Setups are named here
  return r.rows
    .filter((x) => !remindsOfVisit(x.definition, x.raw))
    .map(({ bookingId, workflowId, setupId }) => ({ bookingId, workflowId, setupId }));
}

// ---- was it sent? ------------------------------------------------------------------------------------------------------------

/** What is known about one send step for one booking. */
interface SendEvidence {
  /** attendee id -> visit time in the key -> `sent` when any attempt went out, else `unknown` */
  attempts: Map<string, Map<string, 'sent' | 'unknown'>>;
  /** handed over, by the action log or by what the old clinic of a move said */
  handedOver: boolean;
  /** it came after a wait: no confirmation */
  waited: boolean;
}
/** Workflow and booking -> send step -> what is known. */
export type EvidenceOf = Map<string, Map<string, SendEvidence>>;
const pair = (workflowId: string, bookingId: string): string => `${workflowId}|${bookingId}`;

const SENT: readonly string[] = ['accepted', 'sent', 'delivered', 'read'];
const KEY =
  /^[0-9a-f-]{36}\|([a-z][a-z0-9_.]{0,63})\|([^|]*)\|([0-9a-f-]{36})@(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/;

/** The proof in the transaction's tenant that automations sent, or handed over, something about these bookings. Adds to `into`. */
export async function sendEvidence(
  tx: TenantTx,
  bookingIds: readonly string[],
  into: EvidenceOf = new Map(),
): Promise<EvidenceOf> {
  if (bookingIds.length === 0) return into;
  const ids = [...bookingIds];
  const of = (workflowId: string, bookingId: string, stepId: string): SendEvidence => {
    const k = pair(workflowId, bookingId);
    const steps = into.get(k) ?? new Map<string, SendEvidence>();
    into.set(k, steps);
    const e = steps.get(stepId) ?? { attempts: new Map(), handedOver: false, waited: false };
    steps.set(stepId, e);
    return e;
  };
  const attempts = await sql<{ booking_id: string; workflow_id: string; key: string; status: string }>`
    select booking_id, workflow_id, idempotency_key as key, status from inbound.message_attempt
     where booking_id = any(${ids}::uuid[]) and workflow_id is not null and idempotency_key is not null`.execute(
    tx.db,
  );
  for (const a of attempts.rows) {
    const [, step, anchor, attendee, start] = KEY.exec(a.key) ?? [];
    // the key is made in src/app/workflow-messaging.ts; one that cannot be read is never taken for "not sent"
    if (!step || !attendee || !start) {
      Object.assign(of(a.workflow_id, a.booking_id, '?'), { handedOver: true, waited: true });
      continue;
    }
    const e = of(a.workflow_id, a.booking_id, step);
    if (anchor !== '-') e.waited = true;
    const times = e.attempts.get(attendee) ?? new Map<string, 'sent' | 'unknown'>();
    e.attempts.set(attendee, times);
    if (SENT.includes(a.status)) times.set(start, 'sent');
    else if (!times.has(start)) times.set(start, 'unknown');
  }
  const log = await sql<{ workflow_id: string; booking_id: string; step_id: string; waited: boolean }>`
    select l.workflow_id, r.entity_id as booking_id, l.step_id, bool_or(l.execution_key not like '%|-') as waited
      from platform.workflow_action_log l join platform.workflow_run r on r.id = l.run_id
     where l.action = 'send_message' and r.entity_type = 'booking' and r.entity_id = any(${ids}::uuid[])
     group by 1, 2, 3`.execute(tx.db);
  const noted = await sql<{ workflow_id: string; booking_id: string; step_id: string; waited: boolean }>`
    select distinct a.entity_id as workflow_id, b.id as booking_id, a.data ->> 'step' as step_id, true as waited
      from platform.audit_log a cross join lateral jsonb_array_elements_text(a.data -> 'bookings') as b(id)
     where a.entity_type = 'workflow' and a.action = ${SENT_IN_OLD_CLINIC} and a.data ->> 'tenant' = ${tx.tenantId}
       and b.id = any(${ids}::text[])`.execute(tx.db);
  for (const l of [...log.rows, ...noted.rows]) {
    const e = of(l.workflow_id, l.booking_id, l.step_id);
    e.handedOver = true;
    if (l.waited) e.waited = true;
  }
  return into;
}

export type SentVerdict =
  | 'already_sent'
  /** a group visit: some of the attendees have it */
  | 'partly_sent'
  /** the patient holds a message with another time */
  | 'sent_for_old_time'
  /** handed over; nobody knows whether it arrived */
  | 'outcome_not_known'
  /** by a reminder of this workflow that has another name now */
  | 'sent_by_earlier_version';

function judge(
  e: SendEvidence | undefined,
  startsAt: Date,
  attendeeIds: readonly string[],
): SentVerdict | null {
  if (!e) return null;
  const start = startsAt.toISOString();
  const times = attendeeIds.map((a) => e.attempts.get(a));
  const reached = times.filter((t) => t?.get(start) === 'sent').length;
  if (reached > 0) return reached === attendeeIds.length ? 'already_sent' : 'partly_sent';
  if (times.some((t) => [...(t?.values() ?? [])].includes('sent'))) return 'sent_for_old_time';
  if (times.some((t) => t !== undefined)) return 'outcome_not_known';
  // handed over with no attempt at all: also unknown. Attempts for people who no longer come say nothing about the others
  return e.handedOver && e.attempts.size === 0 ? 'outcome_not_known' : null;
}

/** What the proof says about one reminder for the visit at `startsAt` and the attendees who are still coming; null: not sent. */
export function judgeSent(
  evidence: EvidenceOf,
  s: {
    workflowId: string;
    bookingId: string;
    stepId: string;
    startsAt: Date;
    attendeeIds: readonly string[];
  },
  /** every step the workflow has now */
  known: readonly string[],
): SentVerdict | null {
  const steps = evidence.get(pair(s.workflowId, s.bookingId));
  if (!steps) return null;
  const own = judge(steps.get(s.stepId), s.startsAt, s.attendeeIds);
  if (own) return own;
  for (const [stepId, e] of steps)
    if (!known.includes(stepId) && e.waited && judge(e, s.startsAt, s.attendeeIds))
      return 'sent_by_earlier_version';
  return null;
}

// ---- a reminder whose time passed while the clinic was closed ------------------------------------------------------------------

export interface PassedReminder {
  bookingId: string;
  workflowId: string;
  stepId: string;
  startsAt: Date;
  /**
   * A reminder of a later Setup that had not started for the visit: that Setup's conditions were never judged for it, so
   * the call may not apply (the operator checks them first). Left out for a reminder of the run's own Setup.
   */
  laterSetup?: true;
}

/**
 * Waiting runs whose reminder fell due while the tenant was in maintenance: the engine would send it late, until the visit starts.
 * The run goes on behind the reminder, or ends when nothing is left. Whatever the workflow's status: a paused one is resumed one day.
 *
 * M16-08a2: each run is judged by its own Setup's steps and times. Only the reminders that are due are passed: a later Setup's
 * reminder that is not due yet keeps its run. A run that ends here and still owes a Setup hands it on (`handOn`), and the run
 * so started is judged the same way in the next round, so its own overdue reminder is not sent late either. `handOn` may be left
 * out only where no run owes a Setup; one that does then stops the caller loudly, it is never lost.
 */
export async function passOverdueReminders(
  tx: TenantTx,
  now: Date,
  code: typeof REMINDER_TIME_PASSED | typeof REMINDER_PASSED_AT_OPENING,
  handOn?: HandOn,
): Promise<PassedReminder[]> {
  const coming = await sql<{ id: string; startsAt: Date }>`
    select distinct b.id, b.starts_at as "startsAt"
      from platform.workflow_run r join platform.booking b on b.id = r.entity_id
     where r.state = 'waiting' and r.entity_type = 'booking' and b.status = 'booked' and b.starts_at > ${now}`.execute(
    tx.db,
  );
  const startOf = new Map(coming.rows.map((b) => [b.id, new Date(b.startsAt)]));
  const passed: PassedReminder[] = [];
  const judged = new Set<string>();
  for (let round = 0; round < END_ROUNDS; round++) {
    const runs = (await runsOfBookings(tx, [...startOf.keys()], true)).filter(
      (r) => r.state === 'waiting' && !judged.has(r.id),
    );
    if (runs.length === 0) return passed;
    for (const r of runs) judged.add(r.id);
    const ended = await passOverdueOf(tx, now, code, runs, startOf, passed);
    // only these end; the Setup each one owes starts now, and is judged in the next round
    await endReminderRuns(tx, now, ended, code, handOn, false);
  }
  throw new Error('waiting_runs_left');
}

/** One round of `passOverdueReminders`: adds what it passes to `passed`, answers the runs that have nothing left. */
async function passOverdueOf(
  tx: TenantTx,
  now: Date,
  code: string,
  runs: readonly BookingRun[],
  startOf: ReadonlyMap<string, Date>,
  passed: PassedReminder[],
): Promise<string[]> {
  const ended: string[] = [];
  // a run can stand on a wait whose message went out: a later step of it is held
  const done = await sql<{ k: string }>`
    select run_id || '|' || step_id as k from platform.workflow_action_log
     where run_id = any(${runs.map((r) => r.id)}::uuid[])`.execute(tx.db);
  const sent = new Set(done.rows.map((x) => x.k));
  // reminders an earlier run of the same pass marked as passed for this run's Setup (below): named then, not again
  const marks = await sql<{ k: string }>`
    select distinct p.workflow_id || '|' || p.entity_id || '|' || p.trigger_event_id || '|' || x.step_id || '|' || p.id as k
      from platform.workflow_run_step x join platform.workflow_run p on p.id = x.run_id
     where p.entity_type = 'booking' and p.entity_id = any(${[...new Set(runs.map((r) => r.bookingId))]}::uuid[])
       and x.outcome_code in (${REMINDER_TIME_PASSED}, ${REMINDER_PASSED_AT_OPENING})`.execute(tx.db);
  const markedElsewhere = (run: BookingRun, stepId: string): boolean => {
    const pass = `${run.workflowId}|${run.bookingId}|${run.triggerId}|${stepId}|`;
    return marks.rows.some((m) => m.k.startsWith(pass) && m.k !== pass + run.id);
  };
  for (const run of runs) {
    if (!run.steps) continue;
    const steps = run.steps;
    const startsAt = startOf.get(run.bookingId) as Date;
    // the later Setups this run still owes have no run yet: their overdue reminders are named now and marked on this run,
    // so the run each of them gets later passes that step (engine.ts `passedInPass`), however it starts
    for (const later of run.owed)
      for (const s of reminderShape(later.steps).steps.filter((x) => dueOf(startsAt, x.offsetMs) <= now)) {
        const marked = await sql`
          insert into platform.workflow_run_step (run_id, step_id, outcome_code, created_at)
          select ${run.id}, ${s.stepId}, ${code}, ${now}
           where not exists (
             select 1 from platform.workflow_run_step x join platform.workflow_run p on p.id = x.run_id
              where p.workflow_id = ${run.workflowId} and p.entity_type = 'booking' and p.entity_id = ${run.bookingId}
                and p.trigger_event_id = ${run.triggerId} and x.step_id = ${s.stepId}
                and x.outcome_code in (${REMINDER_TIME_PASSED}, ${REMINDER_PASSED_AT_OPENING}))`.execute(
          tx.db,
        );
        if (Number(marked.numAffectedRows ?? 0) > 0)
          passed.push({
            bookingId: run.bookingId,
            workflowId: run.workflowId,
            stepId: s.stepId,
            startsAt,
            laterSetup: true,
          });
      }
    const over = reminderShape(steps).steps.filter(
      (s) =>
        s.waitIndex + 1 >= run.stepIndex &&
        dueOf(startsAt, s.offsetMs) <= now &&
        !sent.has(`${run.id}|${s.stepId}`),
    );
    const last = over.at(-1);
    if (!last) continue;
    for (const s of over) {
      if (!markedElsewhere(run, s.stepId))
        passed.push({ bookingId: run.bookingId, workflowId: run.workflowId, stepId: s.stepId, startsAt });
      await sql`
        insert into platform.workflow_run_step (run_id, step_id, outcome_code, created_at)
        select ${run.id}, ${s.stepId}, ${code}, ${now}
         where not exists (select 1 from platform.workflow_run_step
                            where run_id = ${run.id} and step_id = ${s.stepId} and outcome_code = ${code})`.execute(
        tx.db,
      );
    }
    const next = last.waitIndex + 2;
    const step = steps[next];
    if (!step) {
      ended.push(run.id);
      continue;
    }
    // asleep on the next reminder; anything else is looked at when the clinic opens
    const reminder = step.type === 'wait_anchor' && step.anchor === 'booking.starts_at' && step.offsetMs < 0;
    await sql`
      update platform.workflow_run
         set step_index = ${next}, anchor_value = ${reminder ? startsAt : null}, updated_at = ${now}
       where id = ${run.id}`.execute(tx.db);
    await sql`
      update platform.work_item set not_before = ${reminder ? dueOf(startsAt, step.offsetMs) : now}
       where kind = ${WORKFLOW_TIMER_KIND} and ref_id = ${run.id} and state = 'ready'`.execute(tx.db);
  }
  return ended;
}

/** What openings of this tenant found since `since` (`passOverdueReminders`), so that a second try prints it again. */
export async function passedAtOpening(tx: TenantTx, since: Date): Promise<PassedReminder[]> {
  const r = await sql<Omit<PassedReminder, 'laterSetup'> & { setupId: string | null; definition: unknown }>`
    select distinct r.entity_id as "bookingId", r.workflow_id as "workflowId", s.step_id as "stepId", b.starts_at as "startsAt",
           r.setup_id as "setupId",
           coalesce(v.definition, case when w.version = r.workflow_version then w.definition end) as definition
      from platform.workflow_run_step s
      join platform.workflow_run r on r.id = s.run_id
      join platform.workflow w on w.id = r.workflow_id
      left join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
      join platform.booking b on b.id = r.entity_id
     where s.outcome_code = ${REMINDER_PASSED_AT_OPENING} and s.created_at >= ${since}
     order by "startsAt", "bookingId", "stepId"`.execute(tx.db);
  // the mark of a later Setup's reminder is on a run of an earlier Setup (`passOverdueOf`): the step is not among its own
  const out = new Map<string, PassedReminder>();
  for (const { setupId, definition, ...x } of r.rows) {
    const k = `${x.bookingId}|${x.workflowId}|${x.stepId}`;
    const own = stepsOfSetup(definition, setupId)?.some((st) => st.id === x.stepId) ?? false;
    const was = out.get(k);
    if (was && !was.laterSetup) continue;
    out.set(k, { ...x, startsAt: new Date(x.startsAt), ...(own ? {} : { laterSetup: true as const }) });
  }
  return [...out.values()];
}

// ---- visits no automatic reminder may be set up for ----------------------------------------------------------------------------

/** Audit row of the finished reminders step (src/platform/tenancy/reminders-gate.ts says when it counts). */
export const REMINDERS_SET_UP = 'tenant.reminders_set_up';
/** Mark on the slot of a restored visit whose time another patient has by now (written by the load, M12-06a). */
export const RESTORED_SLOT_TAKEN = 'restored_slot_taken';

/** Of these visits: the ones whose time belongs to somebody else. Such a visit cannot be moved, only cancelled and booked again. */
export async function slotTakenAmong(tx: TenantTx, bookingIds: readonly string[]): Promise<Set<string>> {
  const r = await sql<{ id: string }>`
    select distinct b.booking_id as id
      from platform.resource_occupancy o
      join platform.booking_resource b on b.id = o.booking_resource_id
     where o.active and o.overbook_reason = ${RESTORED_SLOT_TAKEN}
       and b.booking_id = any(${[...bookingIds]}::uuid[])`.execute(tx.db);
  return new Set(r.rows.map((x) => x.id));
}

/** Visits a reminders step of this tenant gave to a person: `left_out` by the operator, or all of them (`by_hand`). */
export async function givenToAPerson(tx: TenantTx, which: 'by_hand' | 'left_out'): Promise<Set<string>> {
  const r = await sql<{ id: string }>`
    select distinct b.id
      from platform.audit_log a cross join lateral jsonb_array_elements_text(a.data -> ${which}::text) as b(id)
     where a.entity_type = 'tenant' and a.entity_id = ${tx.tenantId} and a.action = ${REMINDERS_SET_UP}`.execute(
    tx.db,
  );
  return new Set(r.rows.map((x) => x.id));
}

/** The attendees who are still coming, per booking. */
export async function comingAttendees(
  tx: TenantTx,
  bookingIds: readonly string[],
): Promise<Map<string, { id: string; contactId: string }[]>> {
  const r = await sql<{ id: string; booking_id: string; contact_id: string }>`
    select id, booking_id, contact_id from platform.booking_attendee
     where booking_id = any(${[...bookingIds]}::uuid[]) and status in ('booked', 'confirmed')
     order by id`.execute(tx.db);
  const out = new Map<string, { id: string; contactId: string }[]>();
  for (const a of r.rows)
    out.set(a.booking_id, [...(out.get(a.booking_id) ?? []), { id: a.id, contactId: a.contact_id }]);
  return out;
}
