// M6-20 exit demo: section 6 templates and a simulated clinic day, as ONE story on real PostgreSQL 18, on a controllable
// clock. Written from the task's criteria (docs/build/TASKS-M6.md M6-20) and the exit sentence of claude/14:144:
//   "A4 on product code; section 6 templates end to end on the simulator with a controllable clock; with the allowance
//    exhausted, reminders still go (incl. bookings made after exhaustion) and non-transactional steps are held under
//    drop_after."
//
// What is real: the production catalogue (registerWorkflowTriggers + task + contact guards + assign + tags + messaging, the
// same six calls the API and the worker make), the real workflow engine with the real notice port, the real send path with
// the REAL consent, Location-map, outbox, contact-time and staff-task ports (src/app/send-ports.ts), the real work pools, the
// real Scheduling commands (book, reschedule, attendance), the real Contact and Inquiry commands, the five notification
// types (src/platform/notifications), the starter automations as seeded drafts (src/platform/automation/starters.ts), and the
// real Unite sync (poll kinds, applier, cancel-and-recreate link) reading the Unite simulator through its HTTP fake.
// What is simulated: the WhatsApp provider (createSimulatedChannel) and Unite (UniteSimulator behind test/support/fake-unite.ts).
// Any request to a host other than the machine itself throws (a guard on fetch for the whole file).
//
// Steps (each asserted; the test name carries the number):
//   1   a clinic opens: a tenant, a Location with its locale, one WhatsApp connection with approved templates, staff members
//       with different permissions, the eight starters seeded as DRAFTS (nothing runs), the five types off;
//   2   the administrator sets up the types: wording, "the old sender is off", the impact, the backfill; a type with a
//       blocker refuses to switch on (no wording, no confirmation, a marketing template, an unknown template, a member
//       without the permission); then all five go on;
//   3   a visit is booked: the confirmation once, the reminder and the same-day reminder at their own times and not before,
//       once per attendee, through the one send path, each with the step's execution key; a booking made before the switch
//       is reminded once, through the backfill, and never confirmed;
//   4a  T1 and T2 (an Inquiry): three Tasks and two staff notices, no message;
//   4b  T6 (a seat given up) one Task for the visit; T5 (no-show) one Task, two hours after the start and not before; a
//       Scheduling reschedule sends ONE notice, to the person still booked;
//   4c  T9, T7 and T8 from an attended visit: asked of the send path at their own times for a patient with marketing consent,
//       never for one without (the guard ends T9 and T8 for him; the send path refuses T7); T8 six months on, then its call Task;
//   5a  the allowance is used up (a plan of two actions, three confirmations): the grace starts, administrators are told once,
//       and the reminders still go inside the grace;
//   5b  after the grace: a visit booked AFTER exhaustion is confirmed and reminded, a reminder armed before still goes; the
//       review request (given a drop_after of three days) is HELD on every look and then DROPPED, never sent late; a second
//       clinic on its own plan has the same step go at the same moment;
//   5c  the control: a bigger plan frees the step that had no drop_after of its own, does not resurrect the dropped one, and
//       the next review request goes;
//   6a  a Location is bound to Unite and loaded: data, not news (no event, nothing sent);
//   6b  a Unite reschedule: one notice, and the reminder follows the new time (one reminder, for the new start);
//   6c  a Unite cancel-and-recreate: the cancellation is held, the sync's linkRebooking marks it rebooked, the held run exits
//       `rebooked`, no cancellation is asked, the new booking has its own confirmation and ONE reminder; the control (no
//       recreation) does ask for the notice;
//   7a  a pause holds waiting runs and starts no new one; a resume wakes each exactly once;
//   7b  a run whose own drop_after passed during a pause is dropped on the resume, never sent late;
//   8   a restore-origin write emits nothing and starts no run; the bus refuses the origin;
//   9   the second clinic, with its own day in the same story, saw none of it and its own data is intact;
//   +   what the day wrote down (run history, action log, Tasks, logs) holds no name and no number.
// Synthetic data only (invented names, example.invalid addresses, phone range 97150000xxxx).
//
// Time: the TestClock only, in 2026 (earlier than the database's own clock). The allowance counts per calendar month (UTC),
// so the story is arranged around it: T8 waits six months (to 14 August), the clock is then set to the first of September,
// the allowance is used up on the first and the grace (seven days) ends on the eighth. Unite polls have a per-Location
// jitter, so the Unite steps walk the clock a minute at a time until the thing is seen (with a cap) instead of guessing.
//
// DEFECTS THIS DEMO FOUND, and fixed the same day (2026-12-04). The tests below are the regression tests for them:
//   D1  src/platform/automation/engine.ts, `stepStillValid` accepted only a booked or confirmed seat, so a send to an
//       ATTENDED attendee was dropped before the provider was called (`step_no_longer_valid`). T7, T8 and T9 send to
//       `recipients: 'attended'`, so none of the three could ever reach a patient. The seat is now judged against the
//       state the run's OWN trigger event is about, so an attendance corrected afterwards still stops the send.
//   D1b The same line stopped the cancellation notice (a CANCELLED attendee). Same fix.
//   D2  src/platform/booking/external.ts published `attendance.changed` and nothing else for an attendance Unite reports,
//       so the visit-scoped events T5 to T9 wait for (`attendance.attended`, `.no_show`, `.seat_cancelled`) never arrived
//       on a Unite Location - the first customer's setup. The sync now publishes them beside `attendance.changed`, with
//       the same map the CRM path uses. Tests: 6d (the events) and "an appointment Unite marks attended starts T9".
//   Observation (not claimed as a defect): the five notification types generate a send step with no `var_*` mapping, so the
//   template goes out with no body values (no name, no time, no place); a template whose body has variables cannot be filled.
//
// Not covered (honest list):
//   * delivery of T7, T8 and T9 and of the cancellation notice (D1/D1b above: asked of the send path and dropped there);
//   * the real Gallabox wire and live WhatsApp (the simulated channel only; test/support/gallabox-fake.ts is the HTTP fake of
//     M4 and is not used, because this file's subject is what the engine and the send path decide);
//   * the composition roots (composeApi and composeWorkerRuntime are not booted: this file wires the same calls by hand);
//   * the HTTP routes and the contract (api/openapi.yaml): no route is called, so this file adds no Problem code and the
//     oasdiff gate in GitHub CI is not involved;
//   * the Unite wire and live Unite (only the simulator); a Unite outage during a reminder; T5 to T9 on a Unite Location
//     (D2: they cannot start there today, so they are driven through Scheduling's own attendance command on the Scheduling
//     Location);
//   * the send sweep and the other recurring jobs of the production runtime (only the send kind is registered);
//   * the 14-day duplicate watch beyond one report, the rollback list and the confirm-by-reply buttons (their own tests);
//   * business hours and holidays: no assertion is made on the due date of a Task counted in working days;
//   * the old-sender confirmation is a statement about the world outside; this file proves it is required and recorded, not
//     that the old sender is really off.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerWorkflowAssign } from '../src/app/workflow-assign.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTags } from '../src/app/workflow-tags.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  recordConsent,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx, linkAttendee } from '../src/modules/inquiry/index.ts';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { registerUniteKinds } from '../src/modules/integration/index.ts';
import {
  ADMIN_ALERT_TASK_TYPE,
  engineNoticeTasks,
  registerTaskAutomation,
} from '../src/modules/task/index.ts';
import { createWorkflowEngine, SYNC_CANCEL_GRACE_MS } from '../src/platform/automation/engine.ts';
import {
  createDraft,
  editDraft,
  pauseWorkflow,
  publishDraft,
  resumeWorkflow,
} from '../src/platform/automation/lifecycle.ts';
import { AutomationRegistry } from '../src/platform/automation/registry.ts';
import { STARTER_WORKFLOWS, seedStarterWorkflows } from '../src/platform/automation/starters.ts';
import {
  cancelBooking,
  createBooking,
  recordAttendance,
  rescheduleBooking,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { PLANS } from '../src/platform/limits/index.ts';
import { findPack, insertSeededLocale } from '../src/platform/locale/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  createSimulatedChannel,
  type MessagingChannel,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, sendKind } from '../src/platform/messaging/send.ts';
import {
  armBackfill,
  backfillPreview,
  confirmOldSenderOff,
  getNotificationType,
  listNotificationTypes,
  NOTIFICATION_TYPES,
  type NotificationCtx,
  type NotificationTypeCode,
  notificationImpact,
  notificationSendReport,
  setNotificationConfig,
  switchNotificationOn,
} from '../src/platform/notifications/index.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import {
  type UniteAlerts,
  type UniteAppointment,
  UniteSimulator,
  type WatchAlerts,
} from '../src/platform/unite/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { fakeUnite } from './support/fake-unite.ts';
import { testKeys } from './support/identity.ts';
import { recordLog, recordMetrics } from './support/telemetry-capture.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** a moment of 2026 by month-day and UTC time (Dubai is four hours ahead) */
const D = (monthDay: string, hhmm = '06:00') => new Date(`2026-${monthDay}T${hhmm}:00Z`);
const clock = new TestClock(D('02-10'));

const catalogue = buildPermissionCatalogue();
const keys = testKeys();
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
registry.register(feedSequencerKind(clock, () => registry));
const secrets = new InMemorySecretStore();

// ---- the templates of the story, by what each is for -----------------------------------------------------------------
const TPL = {
  booking_confirmation: 'visit_confirmation',
  reminder: 'visit_reminder',
  same_day_reminder: 'visit_reminder_today',
  reschedule_notice: 'visit_moved',
  cancellation_notice: 'visit_cancelled',
} as const satisfies Record<NotificationTypeCode, string>;
const MARKETING = ['post_treatment_check_in', 'review_request', 'recall'] as const;

// ---- the production catalogue, built exactly as the API and the worker build it ---------------------------------------
let send: ReturnType<typeof createSendPath> | undefined;
const automation = new AutomationRegistry();
{
  const deps = { clock, registry };
  registerWorkflowTriggers(automation);
  registerTaskAutomation(automation, deps);
  registerContactGuards(automation);
  registerWorkflowAssign(automation, deps);
  registerWorkflowTags(automation, deps);
  registerWorkflowMessaging(automation, { ...deps, sendPath: () => send });
}

// ---- logs: kept so the privacy assertions can look at every line, and handed to the repository's own privacy scan -------
const logLines: string[] = [];
const captureDestination = {
  write: (line: string) => {
    logLines.push(line);
    recordLog(line);
    return true;
  },
} as never;
const logger = createLogger({ clock, destination: captureDestination });
const metrics = new MetricsRegistry();
const engineLog = createLogger({ clock, destination: captureDestination }).with({
  tenantId: 'platform',
  correlationId: 'm620-engine',
});

// ---- per-tenant plan allowance: a tenant's plan is the only thing a test changes to exhaust it ------------------------
const planMax = new Map<string, number>();
const PLENTY = 100_000;
/** `restore` is not in the type of an event origin (it never is one); a careless caller could still pass it, so the test does. */
const RESTORE = 'restore' as unknown as 'user';

let engine: ReturnType<typeof createWorkflowEngine>;
const sims = new Map<string, SimulatedChannel>();

// ---- Unite (the simulator and its HTTP fake) --------------------------------------------------------------------------
const uniteSim = new UniteSimulator();
const uniteFake = fakeUnite(uniteSim);
const uniteAlerts: { kind: string }[] = [];
const recordingAlerts: UniteAlerts & WatchAlerts = {
  massAbsence: () => uniteAlerts.push({ kind: 'mass_absence' }),
  windowFailed: (i) =>
    uniteAlerts.push({ kind: i.code === 'auth' ? 'connection_unhealthy' : 'window_failed' }),
  absenceOfSuccess: () => uniteAlerts.push({ kind: 'absence_of_success' }),
  absenceCleared: () => uniteAlerts.push({ kind: 'absence_cleared' }),
  contractCheck: (i) => uniteAlerts.push({ kind: i.ok ? 'contract_ok' : 'contract_failed' }),
  quietTooLong: (i) => uniteAlerts.push({ kind: 'quiet' }),
};

let t: TestDb;
let realFetch: typeof fetch;
let seq = 0;
let phone = 6000;
let resourceSeq = 0;

interface Clinic {
  label: string;
  tenantId: string;
  /** the Location Scheduling owns */
  locationId: string;
  locationName: string;
  /** the Location bound to Unite (tenant A only, from step 6) */
  uniteLocationId?: string;
  serviceId: string;
  admin: { kind: 'membership'; id: string };
  frontDesk: { kind: 'membership'; id: string };
  connection: string;
  sim: SimulatedChannel;
}
interface Patient {
  contactId: string;
  pointId: string;
  digits: string;
  name: string;
}

// ====================================================================================================================
// the world and its helpers
// ====================================================================================================================
const ADMIN_PERMISSIONS = [
  'workflows.view',
  'workflows.manage',
  'workflows.publish',
  'conversations.manage',
  'tasks.manage',
  'contacts.manage',
  'inquiries.manage',
];

type TemplateSpec = { name: string; meta: 'UTILITY' | 'MARKETING'; platform: 'transactional' | 'marketing' };
const TEMPLATES: TemplateSpec[] = [
  ...Object.values(TPL).map((name) => ({ name, meta: 'UTILITY', platform: 'transactional' }) as TemplateSpec),
  ...MARKETING.map((name) => ({ name, meta: 'MARKETING', platform: 'marketing' }) as TemplateSpec),
];

async function clinic(label: string, name: string): Promise<Clinic> {
  const tenant = await makeTenant(t.db, name);
  const admin = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m620-admin-${++seq}@example.invalid`,
  });
  const desk = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `m620-desk-${++seq}@example.invalid`,
  });
  const adminActor = { kind: 'membership' as const, id: admin.membershipId };
  const deskActor = { kind: 'membership' as const, id: desk.membershipId };
  await grantPermissions(t.db, tenant.tenantId, adminActor, ADMIN_PERMISSIONS);
  // the front desk can look and work Tasks, and nothing else: it may not switch a type on or publish an automation
  await grantPermissions(t.db, tenant.tenantId, deskActor, ['workflows.view', 'tasks.manage']);
  const sim = createSimulatedChannel({ clock });
  const connection = await t.db.withConnector(tenant.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-m620-${label}`);
    return createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_m620_${label}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_m620_${label}`.slice(0, 60),
    });
  });
  sims.set(connection, sim);
  const base = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select(['id', 'name']).executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    for (const sp of TEMPLATES) {
      sim.controls.setTemplate({
        providerTemplateId: `tp_${sp.name}`,
        name: sp.name,
        language: 'en',
        category: sp.meta,
        status: 'APPROVED',
      });
      await registerTemplate(
        tx,
        {
          connection_id: connection,
          meta_status: 'APPROVED',
          template_name: sp.name,
          language: 'en',
          meta_category: sp.meta,
          platform_category: sp.platform,
        },
        clock,
      );
    }
    return { locationId: l.id, locationName: l.name, serviceId: s.id };
  });
  return {
    label,
    tenantId: tenant.tenantId,
    admin: adminActor,
    frontDesk: deskActor,
    connection,
    sim,
    ...base,
  };
}

const tx$ = <R>(w: Clinic, fn: (tx: TenantTx) => Promise<R>): Promise<R> => t.db.withTenant(w.tenantId, fn);
const cctx = (tx: TenantTx, o: { events?: boolean; origin?: ContactCtx['origin'] } = {}): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: o.origin ?? 'user',
  ...(o.events ? { events: { bus } } : {}),
});
const ictx = (tx: TenantTx): InquiryCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
  bus,
});
const access = (w: Clinic, tx: TenantTx, actor = w.admin) => createAccess({ tx, catalogue, actor, clock });
const nctx = (w: Clinic, tx: TenantTx, actor = w.admin): NotificationCtx => ({
  tx,
  clock,
  access: access(w, tx, actor),
  actor,
  correlationId: uuidv7(),
});
const lifecycle = (w: Clinic, tx: TenantTx, actor = w.admin) => ({
  clock,
  access: access(w, tx, actor),
  automation,
  actor,
  correlationId: uuidv7(),
  registry,
});

/** A patient with a phone number; with `marketing` a recorded WhatsApp marketing opt-in on that number. */
async function patient(w: Clinic, name: string, marketing = false): Promise<Patient> {
  const digits = `97150000${phone++}`;
  return tx$(w, async (tx) => {
    const c = await createContact(cctx(tx), { name, locationId: w.locationId });
    const p = await addContactPoint(cctx(tx), c.id, { kind: 'phone', value: `+${digits}` });
    if (marketing)
      await recordConsent(cctx(tx), {
        contactPointId: p.id,
        contactId: c.id,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_in',
        source: 'form',
      });
    return { contactId: c.id, pointId: p.id, digits, name };
  });
}

async function book(
  w: Clinic,
  who: Patient[],
  startsAt: Date,
  o: { locationId?: string; origin?: 'user' | 'sync' } = {},
): Promise<string> {
  const locationId = o.locationId ?? w.locationId;
  const resource = await tx$(
    w,
    async ({ db }) =>
      (
        await db
          .insertInto('platform.bookable_resource')
          .values({ location_id: locationId, name: `Chair ${++resourceSeq}` })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  return tx$(
    w,
    async (tx) =>
      (
        await createBooking(
          tx,
          {
            clock,
            access: access(w, tx),
            events: { bus, origin: o.origin ?? 'user', correlationId: uuidv7() },
          },
          {
            locationId,
            serviceId: w.serviceId,
            startsAt,
            resourceIds: [resource],
            contactIds: who.map((p) => p.contactId),
          },
        )
      ).id,
  );
}
const attendeeOf = (w: Clinic, bookingId: string, p: Patient) =>
  tx$(
    w,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.booking_attendee')
          .select('id')
          .where('booking_id', '=', bookingId)
          .where('contact_id', '=', p.contactId)
          .executeTakeFirstOrThrow()
      ).id,
  );
async function attend(w: Clinic, bookingId: string, p: Patient, action: 'attended' | 'no_show' | 'cancel') {
  const attendeeId = await attendeeOf(w, bookingId, p);
  await tx$(w, (tx) =>
    recordAttendance(
      tx,
      {
        clock,
        sourceOf: () => ({ kind: 'scheduling' }),
        events: { bus, origin: 'user', correlationId: uuidv7() },
      },
      { bookingId, attendeeId, action },
    ),
  );
}

// ---- running the pools ------------------------------------------------------------------------------------------------
const pool = (p: 'a' | 'b') =>
  new WorkerPool(t.db, registry, clock, { pool: p, workerId: `m620-${p}`, concurrency: 4 });
/** Everything due at the clock's present moment, in both pools, until nothing is left (the clock does not move). */
async function settle(): Promise<void> {
  for (let round = 0; round < 60; round++) {
    let ran = 0;
    for (const p of ['b', 'a'] as const) ran += (await pool(p).runOnce()).length;
    if (ran === 0) return;
  }
  throw new Error('the queue did not settle');
}
/** Move the platform clock to a moment and let the engine, the send path and the syncs do what is due there. */
async function at(when: Date): Promise<void> {
  clock.set(when);
  await settle();
}
/**
 * Walk the clock a minute at a time until something is seen, or fail. A poll's moment depends on a per-Location
 * jitter (`src/platform/unite/windows.ts`), so a wait has to be longer than one window interval - five minutes for
 * the near window. The cap is well over that because a window that fails backs off `base * 2^failures`, which for
 * the near window is 10, 20, 40 then 60 minutes: the number is there so a single slow or failed poll cannot turn a
 * real pass into a red run. Simulated minutes cost nothing and the assertion still has to come true.
 *
 * It is NOT the reason this file used to flake at a 12-minute cap. That was the sweep window calling its own first
 * snapshot a first load and swallowing the business events the demo waits for (independent review 2026-12-04,
 * finding H1; fixed in `src/platform/unite/poll.ts`). Every wait that passed took six minutes or less.
 */
/** How many simulated minutes a wait on a Unite poll is given. See `until`. */
const POLL_WAIT = 45;
async function until(what: string, seen: () => Promise<boolean>, capMinutes: number): Promise<void> {
  for (let i = 0; i < capMinutes; i++) {
    if (await seen()) return;
    clock.advance(MIN);
    await settle();
  }
  if (!(await seen()))
    throw new Error(`not seen within ${capMinutes} minutes: ${what}. ${await syncState()}`);
}

/**
 * Why a wait on a Unite poll gave up, in codes and numbers only. A bare "not seen" says nothing about whether the
 * poll was due, had failed, or had run and found nothing - and this file is the one place where all three are possible.
 */
async function syncState(): Promise<string> {
  const windows = await tx$(
    A,
    async (tx) =>
      (
        await sql<{
          window_kind: string;
          next_due_at: Date;
          last_complete_at: Date | null;
          last_row_count: number | null;
          consecutive_failures: number;
        }>`select window_kind, next_due_at, last_complete_at, last_row_count, consecutive_failures
           from platform.unite_window_state order by window_kind`.execute(tx.db)
      ).rows,
  );
  const items = await tx$(
    A,
    async (tx) =>
      (
        await sql<{ kind: string; state: string; attempt: number; not_before: Date; n: string }>`
        select kind, state, attempt, not_before, count(*)::text n from platform.work_item
         where kind like 'unite%' group by kind, state, attempt, not_before
         order by kind, state`.execute(tx.db)
      ).rows,
  );
  return [
    `clock=${clock.now().toISOString()}`,
    `alerts=${uniteAlerts.map((a) => a.kind).join(',') || 'none'}`,
    `windows=${windows
      .map(
        (w) =>
          `${w.window_kind}[due ${w.next_due_at.toISOString()} done ${w.last_complete_at?.toISOString() ?? '-'} rows ${w.last_row_count ?? '-'} fails ${w.consecutive_failures}]`,
      )
      .join(' ')}`,
    `items=${items.map((i) => `${i.kind}/${i.state} n${i.n} try${i.attempt} at ${i.not_before.toISOString()}`).join(' ') || 'none'}`,
  ].join(' | ');
}

// ---- reading what happened --------------------------------------------------------------------------------------------
interface Sent {
  template: string;
  digits: string;
  values: Record<string, string>;
}
const sentOf = (w: Clinic): Sent[] =>
  w.sim.controls.messages.map((m) => ({
    template: m.request.content.kind === 'template' ? m.request.content.templateName : 'text',
    digits: m.request.to.kind === 'phone' ? m.request.to.digits : '',
    values: m.request.content.kind === 'template' ? { ...m.request.content.bodyValues } : {},
  }));
/** how many messages of this template went to this number (or to anyone) */
const count = (w: Clinic, template: string, to?: Patient): number =>
  sentOf(w).filter((s) => s.template === template && (to === undefined || s.digits === to.digits)).length;
const total = (w: Clinic): number => w.sim.controls.messages.length;

const runs = (w: Clinic, name?: string) =>
  tx$(
    w,
    async (tx) =>
      (
        await sql<{ id: string; name: string; entity_id: string; state: string; reason: string | null }>`
          select r.id, f.name, r.entity_id, r.state, r.reason
            from platform.workflow_run r join platform.workflow f on f.id = r.workflow_id
           ${name === undefined ? sql`` : sql`where f.name = ${name}`}
           order by r.created_at, r.id`.execute(tx.db)
      ).rows,
  );
const steps = (w: Clinic) =>
  tx$(
    w,
    async (tx) =>
      (
        await sql<{ run_id: string; step_id: string; outcome_code: string }>`
          select run_id, step_id, outcome_code from platform.workflow_run_step order by created_at, id`.execute(
          tx.db,
        )
      ).rows,
  );
const tasks = (w: Clinic, typeCode?: string) =>
  tx$(
    w,
    async (tx) =>
      (
        await sql<{
          type_code: string;
          title: string;
          booking_id: string | null;
          execution_key: string | null;
        }>`
          select type_code, title, booking_id, execution_key from task.task
           ${typeCode === undefined ? sql`` : sql`where type_code = ${typeCode}`}
           order by created_at, id`.execute(tx.db)
      ).rows,
  );
const attempts = (w: Clinic) =>
  tx$(
    w,
    async (tx) =>
      (
        await sql<{
          idempotency_key: string;
          status: string;
          category: string;
          workflow_id: string | null;
          booking_id: string | null;
        }>`select idempotency_key, status, category, workflow_id, booking_id
             from inbound.message_attempt order by created_at, id`.execute(tx.db)
      ).rows,
  );
/** How many sends of this template were ASKED of the send path (an attempt row), for one visit or for all of them. */
const asked = (w: Clinic, template: string, bookingId?: string) =>
  tx$(w, async (tx) =>
    Number(
      (
        await sql<{ n: string }>`
            select count(*)::text n
              from inbound.message_attempt a join inbound.whatsapp_template t on t.id = a.template_id
             where t.template_name = ${template}
               ${bookingId === undefined ? sql`` : sql`and a.booking_id = ${bookingId}`}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );
const actionLog = (w: Clinic) =>
  tx$(
    w,
    async (tx) =>
      (
        await sql<{ workflow_id: string; run_id: string; step_id: string; execution_key: string }>`
          select workflow_id, run_id, step_id, execution_key from platform.workflow_action_log
           order by created_at, id`.execute(tx.db)
      ).rows,
  );
const usage = (w: Clinic) =>
  tx$(w, async (tx) => {
    const r = await sql<{ used: string; over_since: Date | null }>`
      select used::text as used, over_since from platform.usage_counter
       where name = 'automation_actions_month' order by period desc limit 1`.execute(tx.db);
    return { used: Number(r.rows[0]?.used ?? 0), overSince: r.rows[0]?.over_since ?? null };
  });
const workflowId = (w: Clinic, name: string) =>
  tx$(
    w,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.workflow')
          .select('id')
          .where('name', '=', name)
          .executeTakeFirstOrThrow()
      ).id,
  );
const starterName = (template: string): string => {
  const s = STARTER_WORKFLOWS.find((x) => x.template === template);
  if (!s) throw new Error(`no starter ${template}`);
  return s.name;
};
const businessEvents = (w: Clinic, type: string) =>
  tx$(w, async (tx) =>
    Number(
      (
        await sql<{
          n: string;
        }>`select count(*)::text n from platform.business_event where type = ${type}`.execute(tx.db)
      ).rows[0]?.n,
    ),
  );

/** An appointment as Unite lists it. The patient is invented; the number is in the reserved range. */
const appt = (
  id: string,
  pin: string,
  start: string,
  over: Partial<UniteAppointment> = {},
): UniteAppointment => ({
  AppointmentId: id,
  ClinicId: 'C-1',
  DoctorId: 'D-1',
  PatientPIN: pin,
  PatientName: `Patient ${id}`,
  PatientMobile: '+971500006000',
  StartTime: start,
  EndTime: `${start.slice(0, 11)}${String(Number(start.slice(11, 13))).padStart(2, '0')}:30`,
  StatusCode: 'AAC',
  VisitType: 'Check-up',
  ...over,
});
const bookingOfAppointment = (appointmentId: string) =>
  tx$(
    A,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.booking_external_link')
          .select('booking_id')
          .where('appointment_id', '=', appointmentId)
          .executeTakeFirstOrThrow()
      ).booking_id,
  );
const rebookedTo = (bookingId: string) =>
  tx$(
    A,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.booking')
          .select('rebooked_booking_id')
          .where('id', '=', bookingId)
          .executeTakeFirstOrThrow()
      ).rebooked_booking_id,
  );
const count$ = (w: Clinic, table: string) =>
  tx$(w, async (tx) =>
    Number(
      (await sql<{ n: string }>`select count(*)::text n from ${sql.raw(table)}`.execute(tx.db)).rows[0]?.n,
    ),
  );

/** The whole administrator path for one type: wording, the old sender off, the switch. */
async function switchOnType(w: Clinic, code: NotificationTypeCode, startAt: Date): Promise<void> {
  await tx$(w, (tx) =>
    setNotificationConfig(nctx(w, tx), code, { templateName: TPL[code], templateLanguage: 'en' }),
  );
  await tx$(w, (tx) => confirmOldSenderOff(nctx(w, tx), code));
  await tx$(w, (tx) => switchNotificationOn(nctx(w, tx), code, { startAt }));
}

/** Publish a starter from its seeded draft, as an administrator does. */
const publishStarter = (w: Clinic, template: string) =>
  workflowId(w, starterName(template)).then((id) => tx$(w, (tx) => publishDraft(tx, lifecycle(w, tx), id)));

const refused = (fn: Promise<unknown>, field: string, code: string) =>
  expect(fn).rejects.toMatchObject({ code: 'bad_request', extra: { errors: [{ field, code }] } });

// ====================================================================================================================
// the story
// ====================================================================================================================
let A: Clinic;
let B: Clinic;
const people: Record<string, Patient> = {};
const visits: Record<string, string> = {};

beforeAll(async () => {
  // nothing may leave the machine: every request must go to a loopback address
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(
      typeof input === 'string' || input instanceof URL ? input.toString() : (input as Request).url,
    );
    if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost')
      throw new Error(`m6-simulated-day: a request left the machine: ${url.hostname}`);
    return realFetch(input, init);
  }) as typeof fetch;

  t = await createTestDb({ appPoolSize: 8 });

  // the real ports of the send path; only the provider is the simulator
  const sendDeps = {
    ...createSendDeps({
      clock,
      registry,
      logger,
      metrics,
      secrets,
      recipientKey: 'm620-day-recipient-key-0123456789',
      stepStillValid: (tx, a) => engine.stepStillValid(tx, a.idempotencyKey),
    }),
    channelFor: (connectionId: string): MessagingChannel => {
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
  };
  registry.register(sendKind(sendDeps));
  send = createSendPath(sendDeps);

  engine = createWorkflowEngine({
    clock,
    registry,
    bus,
    automation,
    executor: async () => {
      throw new Error('no executor');
    },
    planFor: async (tx) => ({ ...PLANS.plan1, automation_actions_month: planMax.get(tx.tenantId) ?? PLENTY }),
    log: engineLog,
    notify: engineNoticeTasks({ clock, registry }),
  });

  registerUniteKinds(registry, {
    clock,
    bus,
    secrets,
    hosts: { sandboxUrl: 'https://unite.test.invalid' },
    fetch: uniteFake.fetch,
    alerts: recordingAlerts,
    pacerGapMs: 0,
    writesEnabled: false,
  });

  A = await clinic('a', 'Palm Dental Group');
  B = await clinic('b', 'Harbour Smiles');
}, 120_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  recordMetrics(metrics.snapshot());
  await t?.dispose();
});

describe('M6-20 section 6 templates and a simulated clinic day on a controllable clock', () => {
  it('1. a clinic opens: a Location with its locale, a connection with approved templates, staff, the starters as drafts, the five types off', async () => {
    // the Location Scheduling owns, with its locale (the send reads the time zone and the name from it)
    const locale = await tx$(A, async ({ db }) =>
      db
        .selectFrom('platform.location_locale')
        .select('location_id')
        .where('location_id', '=', A.locationId)
        .executeTakeFirst(),
    );
    expect(locale?.location_id).toBe(A.locationId);
    // the approved templates, as the connection knows them
    const templates = await tx$(A, async ({ db }) =>
      db
        .selectFrom('inbound.whatsapp_template')
        .select(['template_name', 'effective_category', 'meta_status'])
        .orderBy('template_name')
        .execute(),
    );
    expect(templates.map((x) => x.template_name)).toEqual([...TEMPLATES.map((x) => x.name)].sort());
    expect(templates.every((x) => x.meta_status === 'APPROVED')).toBe(true);
    expect(Object.fromEntries(templates.map((x) => [x.template_name, x.effective_category]))).toMatchObject({
      visit_reminder: 'transactional',
      review_request: 'marketing',
    });
    // the Location is mapped to the connection: that is how the send path finds the sender
    const mapped = await tx$(A, async ({ db }) =>
      db
        .selectFrom('inbound.connection_location')
        .select('connection_id')
        .where('location_id', '=', A.locationId)
        .execute(),
    );
    expect(mapped.map((m) => m.connection_id)).toEqual([A.connection]);

    // the starters are seeded as drafts for both clinics: version 0, an empty live definition, nothing a run could read
    for (const w of [A, B]) {
      const written = await tx$(w, (tx) => seedStarterWorkflows(tx, { clock, automation }));
      expect(written).toBe(STARTER_WORKFLOWS.length);
    }
    const drafts = await tx$(A, async ({ db }) =>
      db.selectFrom('platform.workflow').select(['name', 'status', 'version']).orderBy('name').execute(),
    );
    expect(drafts).toHaveLength(8);
    expect(drafts.every((d) => d.status === 'draft' && d.version === 0)).toBe(true);
    expect(STARTER_WORKFLOWS.map((s) => s.template)).toEqual([
      'T1',
      'T2',
      'T5',
      'T6',
      'T7',
      'T8',
      'T9',
      'T10',
    ]);

    // the five types: off, no workflow, no wording
    const types = await tx$(A, (tx) => listNotificationTypes(tx));
    expect(types.map((x) => x.code)).toEqual(NOTIFICATION_TYPES.map((x) => x.code));
    for (const x of types) {
      expect(x.enabled).toBe(false);
      expect(x.workflowId).toBeNull();
      expect(x.templateName).toBeNull();
    }
    // the clinic is quiet: nothing sent, nothing run, no Task
    expect(total(A)).toBe(0);
    expect(await runs(A)).toHaveLength(0);
    expect(await tasks(A)).toHaveLength(0);
  });

  it('2. the administrator sets up the types: wording, the old sender off, the impact, the backfill; a blocker refuses the switch', async () => {
    // a visit booked while the old sender still ran: due after T, so the impact must count it
    people.zed = await patient(A, 'Zed Early');
    const zedVisit = D('02-11', '18:00');
    await book(A, [people.zed], zedVisit);
    // the booking's event is taken by the engine now, while no type is on: it starts nothing
    await settle();
    expect(await runs(A)).toHaveLength(0);
    const T = clock.now();

    const asAdmin = <R>(fn: (c: NotificationCtx) => Promise<R>) => tx$(A, (tx) => fn(nctx(A, tx)));
    const state = () => tx$(A, (tx) => getNotificationType(tx, 'reminder'));

    // the front desk may look but not set up: the wording needs workflows.manage
    await expect(
      tx$(A, (tx) =>
        setNotificationConfig(nctx(A, tx, A.frontDesk), 'reminder', {
          templateName: TPL.reminder,
          templateLanguage: 'en',
        }),
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|permission/) });

    // blocker 1: no wording yet
    await refused(
      asAdmin((c) => switchNotificationOn(c, 'reminder', { startAt: T })),
      'template_name',
      'required',
    );
    // blocker 2: wording, but nobody has said the old sender is off
    await asAdmin((c) =>
      setNotificationConfig(c, 'reminder', { templateName: TPL.reminder, templateLanguage: 'en' }),
    );
    await refused(
      asAdmin((c) => switchNotificationOn(c, 'reminder', { startAt: T })),
      'old_sender_off_at',
      'required',
    );
    // the front desk may not say it either (confirming is a statement by someone who may publish)
    await expect(
      tx$(A, (tx) => confirmOldSenderOff(nctx(A, tx, A.frontDesk), 'reminder')),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|permission/) });
    await asAdmin((c) => confirmOldSenderOff(c, 'reminder'));
    // blocker 3: a marketing-classed template, and one the connection does not know
    await asAdmin((c) =>
      setNotificationConfig(c, 'reminder', { templateName: 'review_request', templateLanguage: 'en' }),
    );
    await refused(
      asAdmin((c) => switchNotificationOn(c, 'reminder', { startAt: T })),
      'template_name',
      'template_is_marketing',
    );
    await asAdmin((c) =>
      setNotificationConfig(c, 'reminder', { templateName: 'visit_unknown', templateLanguage: 'en' }),
    );
    await refused(
      asAdmin((c) => switchNotificationOn(c, 'reminder', { startAt: T })),
      'template_name',
      'unknown_template',
    );
    // every refusal left the type off, with no workflow behind it
    expect((await state())?.enabled).toBe(false);
    expect((await state())?.workflowId).toBeNull();
    expect(
      await tx$(A, ({ db }) =>
        db.selectFrom('platform.workflow').select('id').where('system_type', 'is not', null).execute(),
      ),
    ).toHaveLength(0);

    // the right wording; the impact is read BEFORE the switch: the one visit booked earlier falls due inside the week
    await asAdmin((c) =>
      setNotificationConfig(c, 'reminder', { templateName: TPL.reminder, templateLanguage: 'en' }),
    );
    const impact = await tx$(A, (tx) => notificationImpact(tx, 'reminder', clock.now(), T));
    expect(impact).toMatchObject({ code: 'reminder', dueBookings: 1, dueRecipients: 1 });

    // the other four: wording, then the confirmation that the old sender is off (it belongs to ONE type), then the switch
    await asAdmin((c) =>
      setNotificationConfig(c, 'same_day_reminder', {
        templateName: TPL.same_day_reminder,
        templateLanguage: 'en',
      }),
    );
    await refused(
      asAdmin((c) => switchNotificationOn(c, 'same_day_reminder', { startAt: T })),
      'old_sender_off_at',
      'required',
    );
    for (const def of NOTIFICATION_TYPES) {
      await asAdmin(async (c) => {
        await setNotificationConfig(c, def.code, { templateName: TPL[def.code], templateLanguage: 'en' });
        if (def.code !== 'reminder') await confirmOldSenderOff(c, def.code);
      });
      await asAdmin((c) => switchNotificationOn(c, def.code, { startAt: T }));
    }
    const types = await tx$(A, (tx) => listNotificationTypes(tx));
    expect(types.every((x) => x.enabled && x.workflowId !== null && x.oldSenderOffAt !== null)).toBe(true);
    expect(types.map((x) => x.templateName)).toEqual(NOTIFICATION_TYPES.map((x) => TPL[x.code]));
    // five protected system workflows, active, one per type
    const wfs = await tx$(A, ({ db }) =>
      db
        .selectFrom('platform.workflow')
        .select(['name', 'status', 'system_type'])
        .where('system_type', 'is not', null)
        .execute(),
    );
    expect(wfs).toHaveLength(5);
    expect(wfs.every((x) => x.status === 'active' && x.name === `notification:${x.system_type}`)).toBe(true);
    // the protected ones refuse an ordinary pause
    await expect(
      workflowId(A, 'notification:reminder').then((id) =>
        tx$(A, (tx) => pauseWorkflow(tx, lifecycle(A, tx), id)),
      ),
    ).rejects.toMatchObject({
      code: 'bad_request',
      extra: { errors: [{ field: 'status', code: 'system_workflow' }] },
    });

    // the cutover: the preview is what is armed, and only once
    const preview = await tx$(A, (tx) => backfillPreview(tx, 'reminder', clock.now()));
    expect(preview).toMatchObject({ bookings: 1, recipients: 1 });
    const armed = await asAdmin((c) => armBackfill(c, 'reminder', { registry }));
    expect(armed.armed).toBe(1);
    expect((await asAdmin((c) => armBackfill(c, 'reminder', { registry }))).armed).toBe(0);
    await settle();
    // armed, not sent: its time has not come
    expect(total(A)).toBe(0);
    expect(await tx$(A, (tx) => notificationSendReport(tx, 'reminder', clock.now()))).toEqual([]);
  });

  it('3. a visit is booked: the confirmation once, the reminder and the same-day reminder at their own times, once per attendee, through the one send path with the step key', async () => {
    people.amal = await patient(A, 'Amal Test');
    people.bilal = await patient(A, 'Bilal Test');
    const { amal, bilal, zed } = people as Record<'amal' | 'bilal' | 'zed', Patient>;
    const visit = D('02-12', '06:00'); // 10:00 in Dubai
    const v1 = await book(A, [amal, bilal], visit);
    await settle();
    // the confirmation goes at once: one per attendee, to their own number, in the wording the administrator chose
    expect(count(A, TPL.booking_confirmation, amal)).toBe(1);
    expect(count(A, TPL.booking_confirmation, bilal)).toBe(1);
    expect(count(A, TPL.booking_confirmation)).toBe(2);
    const sentLanguages = A.sim.controls.messages.map((m) =>
      m.request.content.kind === 'template' ? m.request.content.language : '',
    );
    expect(sentLanguages).toEqual(['en', 'en']);
    // the reminder types have not fired; the booking made before the switch is waiting for ITS time
    expect(count(A, TPL.reminder)).toBe(0);
    expect(count(A, TPL.same_day_reminder)).toBe(0);

    // the booking made before the switch: reminded once, at its time, through the backfill; never before it
    await at(D('02-10', '17:59'));
    expect(count(A, TPL.reminder, zed)).toBe(0);
    await at(D('02-10', '18:00'));
    expect(count(A, TPL.reminder, zed)).toBe(1);
    // it was never confirmed (the confirmation is not backfilled): only the reminder of that visit went
    expect(count(A, TPL.booking_confirmation, zed)).toBe(0);
    await at(D('02-10', '18:00'));
    expect(count(A, TPL.reminder, zed)).toBe(1);

    // the reminder: 24 hours before 06:00 on the 12th, not a minute earlier
    await at(D('02-11', '05:59'));
    expect(count(A, TPL.reminder, amal)).toBe(0);
    await at(D('02-11', '06:00'));
    expect(count(A, TPL.reminder, amal)).toBe(1);
    expect(count(A, TPL.reminder, bilal)).toBe(1);
    expect(count(A, TPL.same_day_reminder)).toBe(0);
    // the same-day reminder: three hours before
    await at(D('02-12', '02:59'));
    expect(count(A, TPL.same_day_reminder)).toBe(0);
    await at(D('02-12', '03:00'));
    expect(count(A, TPL.same_day_reminder, amal)).toBe(1);
    expect(count(A, TPL.same_day_reminder, bilal)).toBe(1);
    // looking again changes nothing: still exactly one of each per attendee
    await at(D('02-12', '03:00'));
    await settle();
    for (const tpl of [TPL.booking_confirmation, TPL.reminder, TPL.same_day_reminder])
      for (const p of [amal, bilal]) expect(count(A, tpl, p), `${tpl} ${p.digits}`).toBe(1);

    // the one send path: every message of this visit has an attempt row, accepted, transactional, made for the type's own
    // workflow, and its key is the step's execution key plus the attendee and the visit's start
    const log = await actionLog(A);
    const rows = await attempts(A);
    const ofVisit = rows.filter((r) => r.booking_id === v1);
    expect(ofVisit).toHaveLength(6);
    expect(ofVisit.every((r) => r.status === 'accepted' && r.category === 'transactional')).toBe(true);
    expect(new Set(ofVisit.map((r) => r.idempotency_key)).size).toBe(6);
    const systemIds = new Set(
      await Promise.all(NOTIFICATION_TYPES.map((d) => workflowId(A, `notification:${d.code}`))),
    );
    for (const r of ofVisit) {
      expect(systemIds.has(r.workflow_id as string)).toBe(true);
      expect(r.idempotency_key).toMatch(
        /^[0-9a-f-]{36}\|send\|(-|\d{4}-\d\d-\d\dT[\d:.]+Z)\|[0-9a-f-]{36}@2026-02-12T06:00:00\.000Z$/,
      );
      const row = log.find((l) => r.idempotency_key.startsWith(`${l.execution_key}|`));
      expect(row, 'an action-log row stands for this attempt').toBeDefined();
      expect(row?.step_id).toBe('send');
    }
    // one action-log row per STEP (three types, one step each for this visit), not per attendee
    expect(
      log.filter((l) => ofVisit.some((r) => r.idempotency_key.startsWith(`${l.execution_key}|`))),
    ).toHaveLength(3);
    // every message the provider accepted has exactly one attempt row: nothing went around the send path
    expect(total(A)).toBe(rows.length);
    // the three runs of the visit are finished
    const visitRuns = (await runs(A)).filter((r) => r.entity_id === v1);
    expect(visitRuns.map((r) => `${r.name}:${r.state}`).sort()).toEqual([
      'notification:booking_confirmation:completed',
      'notification:reminder:completed',
      'notification:same_day_reminder:completed',
    ]);
    // the duplicate watch sees one action per day for the reminder: Zed on the 10th, the visit on the 11th
    expect(await tx$(A, (tx) => notificationSendReport(tx, 'reminder', clock.now()))).toEqual([
      { day: '2026-02-10', sends: 1 },
      { day: '2026-02-11', sends: 1 },
    ]);
  });

  it('4a. T1 and T2 publish from their drafts and an Inquiry starts them: three Tasks and two notices, no message', async () => {
    await at(D('02-12', '07:00'));
    for (const template of ['T1', 'T2', 'T5', 'T6', 'T7', 'T8', 'T9']) await publishStarter(A, template);
    // published ones are active at version 1; T10 was not asked for and stays a draft
    const states = await tx$(A, ({ db }) =>
      db
        .selectFrom('platform.workflow')
        .select(['name', 'status', 'version'])
        .where('system_type', 'is', null)
        .execute(),
    );
    expect(
      states
        .filter((s) => s.status === 'active')
        .map((s) => s.name)
        .sort(),
    ).toEqual(['T1', 'T2', 'T5', 'T6', 'T7', 'T8', 'T9'].map(starterName).sort());
    expect(states.find((s) => s.name === starterName('T10'))).toMatchObject({ status: 'draft', version: 0 });

    people.dina = await patient(A, 'Dina Enquirer');
    const before = total(A);
    const inquiryId = await tx$(
      A,
      async (tx) =>
        (
          await createInquiry(ictx(tx), {
            contactId: people.dina?.contactId as string,
            locationId: A.locationId,
          })
        ).id,
    );
    await settle();
    // T1: a first-reply Task due within the hour and a notice; T2: a call, a second try and a notice
    expect((await tasks(A, 'first_reply')).length).toBe(1);
    expect((await tasks(A, 'call_enquirer')).length).toBe(1);
    expect((await tasks(A, 'enquiry_follow_up')).length).toBe(1);
    expect((await tasks(A, ADMIN_ALERT_TASK_TYPE)).map((x) => x.title).sort()).toEqual([
      'enquiry_unanswered',
      'new_enquiry',
    ]);
    expect((await runs(A, starterName('T1'))).map((r) => r.state)).toEqual(['completed']);
    expect((await runs(A, starterName('T2'))).map((r) => r.state)).toEqual(['completed']);
    // nothing else went out: T1 and T2 write to staff, not to the enquirer
    expect(total(A)).toBe(before);
    // a second look makes no second Task (the execution key of each step)
    await settle();
    expect((await tasks(A, 'first_reply')).length).toBe(1);
    expect(inquiryId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('4b. T6 (a cancelled visit) makes one Task; a seat given up from a visit that goes ahead makes none; T5 (no-show) waits two hours after the start and then makes one', async () => {
    const { amal, bilal } = people as Record<'amal' | 'bilal', Patient>;
    people.jamal = await patient(A, 'Jamal Group');
    people.karima = await patient(A, 'Karima Group');
    people.esra = await patient(A, 'Esra Missed');
    const { jamal, karima, esra } = people as Record<'jamal' | 'karima' | 'esra', Patient>;
    // a group visit of two on the 14th, and a single visit on the 13th at 06:00
    const groupVisit = await book(A, [jamal, karima], D('02-14', '06:00'));
    const missedVisit = await book(A, [esra], D('02-13', '06:00'));
    await settle();

    // One attendee gives up a seat on a visit that still goes ahead. T6 is NOT about that: it starts on
    // `booking.cancelled`, the whole visit being called off (independent review 2026-12-04, finding H5), which is
    // also the only shape a Unite cancellation has. Nothing starts here, and the person still booked keeps the visit.
    await attend(A, groupVisit, karima, 'cancel');
    await settle();
    expect(await tasks(A, 'to_rebook')).toHaveLength(0);
    expect(await runs(A, starterName('T6'))).toHaveLength(0);

    // T6: a visit is called off. The Task to put the patient back on the list is made once the cancellation has
    // settled (the grace hold: a cancel-and-recreate that Unite sends as two moves is a move, not a cancellation).
    const calledOff = await book(A, [esra], D('02-15', '06:00'));
    await settle();
    await tx$(A, (tx) =>
      cancelBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId: calledOff, reason: 'patient_cancelled' },
      ),
    );
    await settle();
    await at(new Date(clock.now().getTime() + SYNC_CANCEL_GRACE_MS + MIN)); // past the grace hold
    const toRebook = await tasks(A, 'to_rebook');
    expect(toRebook).toHaveLength(1);
    expect(toRebook[0]?.booking_id).toBe(calledOff);
    expect((await runs(A, starterName('T6'))).map((r) => `${r.entity_id === calledOff}:${r.state}`)).toEqual([
      'true:completed',
    ]);
    // the group visit is moved an hour later in Scheduling: ONE notice, to the person still booked, and the reminder follows
    expect(count(A, TPL.reschedule_notice, jamal)).toBe(0);
    await tx$(A, (tx) =>
      rescheduleBooking(
        tx,
        { clock, events: { bus, origin: 'user', correlationId: uuidv7() } },
        { bookingId: groupVisit, startsAt: D('02-14', '07:00') },
      ),
    );
    await settle();
    expect(count(A, TPL.reschedule_notice, jamal)).toBe(1);
    expect(count(A, TPL.reschedule_notice, karima)).toBe(0);
    // the other moves have not started anything: no no-show run, no attended run
    expect(await runs(A, starterName('T5'))).toHaveLength(0);
    expect(await runs(A, starterName('T9'))).toHaveLength(0);

    // T5: the patient does not come; recorded half an hour after the start
    await at(D('02-13', '06:30'));
    await attend(A, missedVisit, esra, 'no_show');
    await settle();
    expect((await runs(A, starterName('T5'))).map((r) => r.state)).toEqual(['waiting']);
    expect(await tasks(A, 'rebook_call')).toHaveLength(0);
    await at(D('02-13', '07:59'));
    expect(await tasks(A, 'rebook_call')).toHaveLength(0);
    await at(D('02-13', '08:00'));
    const calls = await tasks(A, 'rebook_call');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.booking_id).toBe(missedVisit);
    expect((await runs(A, starterName('T5'))).map((r) => r.state)).toEqual(['completed']);
    // none of it wrote to a patient: no marketing template has gone to anyone
    for (const name of MARKETING) expect(count(A, name), name).toBe(0);
    // the first visit's attendees were not touched by T5/T6 (only their own reminders went)
    expect(count(A, TPL.reminder, amal)).toBe(1);
    expect(count(A, TPL.reminder, bilal)).toBe(1);
    // the moved group visit: the reminder of the person still booked goes at the NEW time's day, once; the seat that was
    // given up gets none; and at no time did the notice go twice
    expect(count(A, TPL.reminder, jamal)).toBe(1);
    expect(count(A, TPL.reminder, karima)).toBe(0);
    expect(count(A, TPL.reschedule_notice, jamal)).toBe(1);
  });

  it('4c. an attended visit starts T9, T7 and T8: a patient with marketing consent is asked of the send path at each time, one without never', async () => {
    people.hana = await patient(A, 'Hana Consented', true);
    people.ivan = await patient(A, 'Ivan Declined');
    const { hana, ivan } = people as Record<'hana' | 'ivan', Patient>;
    await at(D('02-13', '08:05'));
    const hanaVisit = await book(A, [hana], D('02-13', '09:00'));
    const ivanVisit = await book(A, [ivan], D('02-13', '09:00'));
    visits.hana = hanaVisit;
    visits.ivan = ivanVisit;
    await settle();
    await at(D('02-13', '09:30'));
    await attend(A, hanaVisit, hana, 'attended');
    await attend(A, ivanVisit, ivan, 'attended');
    await settle();
    // three waiting runs per visit (T7, T8, T9) - one attendance move, three automations; nothing has been asked yet
    for (const tpl of ['T7', 'T8', 'T9'])
      expect(
        (await runs(A, starterName(tpl))).map((r) => r.state),
        tpl,
      ).toEqual(['waiting', 'waiting']);
    for (const name of MARKETING) expect(await asked(A, name), name).toBe(0);

    // T9, the review request, two hours after the start
    await at(D('02-13', '10:59'));
    expect(await asked(A, 'review_request')).toBe(0);
    await at(D('02-13', '11:00'));
    expect(await asked(A, 'review_request', hanaVisit)).toBe(1);
    // Ivan has not said yes to marketing: the guard of the step ends his run, with its code on the history
    expect(await asked(A, 'review_request', ivanVisit)).toBe(0);
    const ivanT9 = (await runs(A, starterName('T9'))).find((r) => r.entity_id === ivanVisit);
    expect(`${ivanT9?.state}:${ivanT9?.reason}`).toBe('exited:guard_failed');
    expect(
      (await runs(A, starterName('T9'))).filter((r) => r.entity_id === hanaVisit).map((r) => r.state),
    ).toEqual(['completed']);
    // the attempt is a marketing one (deferrable), made for the T9 workflow, with the step's execution key
    const t9 = await workflowId(A, starterName('T9'));
    const ask = (await attempts(A)).filter((r) => r.workflow_id === t9 && r.booking_id === hanaVisit);
    expect(ask).toHaveLength(1);
    expect(ask[0]?.category).toBe('deferrable');
    expect(ask[0]?.idempotency_key).toMatch(/^[0-9a-f-]{36}\|ask\|2026-02-13T09:00:00\.000Z\|[0-9a-f-]{36}@/);

    // T7, the check-in, a day after the start
    await at(D('02-14', '08:59'));
    expect(await asked(A, 'post_treatment_check_in')).toBe(0);
    await at(D('02-14', '09:00'));
    expect(await asked(A, 'post_treatment_check_in', hanaVisit)).toBe(1);
    // Ivan's T7 guard (not held) passes and the send path itself refuses him: no marketing consent. The step is skipped
    // (nothing is owed), the run completes, no Task is made, nothing is asked
    expect(await asked(A, 'post_treatment_check_in', ivanVisit)).toBe(0);
    expect((await steps(A)).map((x) => x.outcome_code)).toContain('consent_missing');
    expect(
      (await runs(A, starterName('T7'))).filter((r) => r.entity_id === ivanVisit).map((r) => r.state),
    ).toEqual(['completed']);
    // no Task for what a patient chose not to receive
    expect(await tasks(A, 'deadline')).toHaveLength(0);
  });

  it('4d. T8 recalls six months on and, a fortnight later, a Task for a call; nothing else is asked of the send path', async () => {
    const { hana, ivan } = people as Record<'hana' | 'ivan', Patient>;
    await at(D('08-14', '08:59'));
    expect(await asked(A, 'recall')).toBe(0);
    await at(D('08-14', '09:00'));
    expect(await asked(A, 'recall', visits.hana)).toBe(1);
    expect(await asked(A, 'recall', visits.ivan)).toBe(0);
    expect(await tasks(A, 'recall_call')).toHaveLength(0);
    await at(D('08-28', '08:59'));
    expect(await tasks(A, 'recall_call')).toHaveLength(0);
    await at(D('08-28', '09:00'));
    expect(await tasks(A, 'recall_call')).toHaveLength(1);
    // the totals of the three marketing templates: asked once each, for the one patient who agreed to marketing
    for (const name of MARKETING) expect(await asked(A, name), name).toBe(1);
    // every T run has ended: completed, or exited for a reason with its code
    const states = (await runs(A)).filter((r) => r.name.startsWith('Starter: '));
    expect(states.every((r) => r.state === 'completed' || r.state === 'exited')).toBe(true);
    // every attempt of the story so far carries its step's execution key; every message the provider accepted has an
    // attempt row (nothing went around the send path)
    const log = await actionLog(A);
    const rows = await attempts(A);
    for (const r of rows)
      expect(
        log.some((l) => r.idempotency_key.startsWith(`${l.execution_key}|`)),
        r.idempotency_key,
      ).toBe(true);
    expect(rows.filter((r) => r.status === 'accepted')).toHaveLength(total(A));
    void hana;
    void ivan;
  });

  // The regression test for D1. Pool a asks the engine's `stepStillValid` just before the provider is called, and that
  // check used to accept a booked or confirmed seat only: an ATTENDED attendee was refused, so the send was dropped as
  // `step_no_longer_valid` and T7, T8 and T9 - which all send to `recipients: 'attended'` - could never be delivered.
  // The seat is now judged against the state the run's own trigger event is about.
  it('the review request, the check-in and the recall are actually delivered to the attended patient', async () => {
    const { hana } = people as Record<'hana', Patient>;
    expect(count(A, 'review_request', hana)).toBe(1);
    expect(count(A, 'post_treatment_check_in', hana)).toBe(1);
    expect(count(A, 'recall', hana)).toBe(1);
    expect(sentOf(A).find((s) => s.template === 'review_request')?.values).toEqual({ name: 'Hana' });
  });

  it('5a. the allowance is used up: confirmations and reminders STILL go - inside the grace, after it, and for a visit booked after it', async () => {
    const { amal } = people as Record<'amal', Patient>;
    await at(D('09-01', '06:00')); // a new month: the counter starts at nothing
    expect((await usage(A)).used).toBeLessThan(10); // the Aug 14 and Aug 28 steps of the month before are not this month's
    planMax.set(A.tenantId, 2);
    // the administrator gives the review request its own drop_after of three days: a review asked a week late is worse than none
    const t9 = await workflowId(A, starterName('T9'));
    const t9Def = STARTER_WORKFLOWS.find((s) => s.template === 'T9')?.definition;
    if (!t9Def) throw new Error('no T9');
    await tx$(A, (tx) =>
      editDraft(tx, lifecycle(A, tx), clock, t9, {
        triggerEvent: 'attendance.attended',
        definition: {
          steps: t9Def.steps.map((s) => (s.id === 'ask' ? { ...s, dropAfterMs: 3 * DAY } : s)),
        },
      }),
    );
    expect((await tx$(A, (tx) => publishDraft(tx, lifecycle(A, tx), t9))).version).toBe(2);

    people.nora = await patient(A, 'Nora Allowance');
    people.omar = await patient(A, 'Omar Allowance');
    people.mona = await patient(A, 'Mona Allowance', true);
    const { nora, omar, mona } = people as Record<'nora' | 'omar' | 'mona', Patient>;
    visits.nora = await book(A, [nora], D('09-03', '06:00'));
    visits.omar = await book(A, [omar], D('09-12', '06:00'));
    visits.mona = await book(A, [mona], D('09-08', '06:00'));
    await settle();
    // three confirmations against a budget of two: the budget is used, the grace has started, and all three went
    for (const p of [nora, omar, mona]) expect(count(A, TPL.booking_confirmation, p), p.name).toBe(1);
    const used = await usage(A);
    expect(used.used).toBeGreaterThanOrEqual(2);
    expect(used.overSince?.toISOString()).toBe(D('09-01', '06:00').toISOString());
    // the administrators were told once, as a Task with the notice's code and nothing else
    expect(
      (await tasks(A, ADMIN_ALERT_TASK_TYPE)).filter((x) => x.title === 'automation.allowance_warning'),
    ).toHaveLength(1);

    // inside the grace (seven days): the reminder and the same-day reminder go
    await at(D('09-02', '06:00'));
    expect(count(A, TPL.reminder, nora)).toBe(1);
    await at(D('09-03', '03:00'));
    expect(count(A, TPL.same_day_reminder, nora)).toBe(1);
    await at(D('09-07', '06:00'));
    expect(count(A, TPL.reminder, mona)).toBe(1);
    // the same reminders of a patient from February are untouched: exactly one each, as they were
    expect(count(A, TPL.reminder, amal)).toBe(1);
  });

  it('5b. after the grace: a visit booked AFTER exhaustion is confirmed and reminded; a reminder armed before still goes; the review request waits, is held on every look and is dropped under its drop_after', async () => {
    const { mona, omar } = people as Record<'mona' | 'omar', Patient>;
    // the second clinic is on its own plan, in the same month: its review request goes at the same time the first one is held
    people.bea = await patient(B, 'Bea Harbour', true);
    const bea = people.bea;
    await switchOnType(B, 'reminder', clock.now());
    await publishStarter(B, 'T9');
    const beaVisit = await book(B, [bea], D('09-08', '06:00'));
    visits.bea = beaVisit;
    await settle(); // its reminder is due now (a visit a day away): it goes at once
    expect(count(B, TPL.reminder, bea)).toBe(1);

    // the visit of the patient with marketing consent takes place; the attendance is recorded at half past six
    await at(D('09-08', '06:30'));
    await attend(A, visits.mona as string, mona, 'attended');
    await attend(B, beaVisit, bea, 'attended');
    await settle();
    // the grace ended at 06:00 (seven days after the budget was used); two hours after the start the review request is due
    await at(D('09-08', '07:59'));
    expect(await asked(A, 'review_request', visits.mona)).toBe(0);
    await at(D('09-08', '08:00'));
    // first clinic: the step is HELD (the run waits, its history says why), nothing is asked of the send path
    expect(await asked(A, 'review_request', visits.mona)).toBe(0);
    const held = (await runs(A, starterName('T9'))).filter((r) => r.entity_id === visits.mona);
    expect(held.map((r) => r.state)).toEqual(['waiting']);
    expect((await steps(A)).filter((x) => x.run_id === held[0]?.id).map((x) => x.outcome_code)).toContain(
      'held_allowance',
    );
    // second clinic: its own allowance is plentiful, so the same step is asked of ITS send path
    expect(await asked(B, 'review_request', beaVisit)).toBe(1);

    // a visit booked after exhaustion, with the grace over: confirmed at once, reminded at its time, same-day too
    people.lina = await patient(A, 'Lina Latecomer');
    const { lina } = people as Record<'lina', Patient>;
    await at(D('09-09', '06:00'));
    visits.lina = await book(A, [lina], D('09-10', '12:00'));
    await settle();
    expect(count(A, TPL.booking_confirmation, lina)).toBe(1);
    await at(D('09-09', '11:59'));
    expect(count(A, TPL.reminder, lina)).toBe(0);
    await at(D('09-09', '12:00'));
    expect(count(A, TPL.reminder, lina)).toBe(1);
    await at(D('09-10', '09:00'));
    expect(count(A, TPL.same_day_reminder, lina)).toBe(1);
    // a reminder armed BEFORE the exhaustion that falls due after the grace still goes
    expect(count(A, TPL.reminder, omar)).toBe(0);
    await at(D('09-11', '06:00'));
    expect(count(A, TPL.reminder, omar)).toBe(1);

    // the review request has been held on every look; it is still waiting and nothing was asked
    expect(await asked(A, 'review_request', visits.mona)).toBe(0);
    expect(
      (await runs(A, starterName('T9'))).filter((r) => r.entity_id === visits.mona).map((r) => r.state),
    ).toEqual(['waiting']);
    // its own window (three days after it fell due) ends at 08:00 on the 11th: one look later it is dropped, never sent late
    await at(D('09-11', '09:00'));
    const after = (await runs(A, starterName('T9'))).filter((r) => r.entity_id === visits.mona);
    expect(after.map((r) => `${r.state}:${r.reason}`)).toEqual(['dropped:expired']);
    expect((await steps(A)).filter((x) => x.run_id === after[0]?.id).map((x) => x.outcome_code)).toContain(
      'expired',
    );
    await at(D('09-12', '09:00'));
    expect(await asked(A, 'review_request', visits.mona)).toBe(0);
    // the reminders were never counted against a budget that is over: they are transactional, so the counter simply grew
    expect((await usage(A)).used).toBeGreaterThan(2);
  });

  it('5c. the control: a bigger plan frees what was held (the check-in with no drop_after goes, the held one is not resurrected) and the next review request goes', async () => {
    // the check-in of the same visit (T7) has no drop_after of its own: it was held, not lost, and goes when the plan allows
    expect(await asked(A, 'post_treatment_check_in', visits.mona)).toBe(0);
    planMax.set(A.tenantId, PLENTY);
    await at(D('09-12', '10:00')); // the hourly look of the held step
    expect(await asked(A, 'post_treatment_check_in', visits.mona)).toBe(1);
    // the review request that was dropped stays dropped
    expect(await asked(A, 'review_request', visits.mona)).toBe(0);
    // and a new attended visit gets its review request: the earlier hold was the allowance, nothing else
    people.pia = await patient(A, 'Pia Plenty', true);
    const { pia } = people as Record<'pia', Patient>;
    visits.pia = await book(A, [pia], D('09-12', '12:00'));
    await settle();
    await at(D('09-12', '12:30'));
    await attend(A, visits.pia, pia, 'attended');
    await at(D('09-12', '14:00'));
    expect(await asked(A, 'review_request', visits.pia)).toBe(1);
    expect(await asked(A, 'review_request', visits.mona)).toBe(0);
  });

  it('6a. a Location is bound to Unite: the first load is data, not news - no confirmation, no reminder, nothing sent', async () => {
    await at(D('09-14', '06:00'));
    const before = { sent: total(A), created: await businessEvents(A, 'booking.created') };
    const uniteLocationId = await tx$(A, async (tx) => {
      const r = await sql<{ id: string }>`
        insert into platform.location (name, country_code, time_zone, phone_country)
        values ('Palm Dental Marina', 'AE', 'Asia/Dubai', 'AE') returning id`.execute(tx.db);
      const id = r.rows[0]?.id as string;
      const pack = findPack('AE');
      if (!pack) throw new Error('no pack for AE');
      await insertSeededLocale(tx.db, id, pack, clock);
      // the same WhatsApp connection serves it: that is how its reminders find their sender
      await sql`insert into inbound.connection_location (connection_id, location_id)
                values (${A.connection}, ${id})`.execute(tx.db);
      return id;
    });
    A.uniteLocationId = uniteLocationId;
    uniteSim.seedClinics([{ ClinicId: 'C-1', Name: 'Marina clinic' }]);
    uniteSim.seedDoctors([{ DoctorId: 'D-1', ClinicId: 'C-1', Name: 'Dr One' }]);
    // an appointment that already exists in Unite (yesterday's visit): the first load brings it in
    uniteSim.seed('C-1', [appt('U0', 'U-0', '2026-09-13 11:00', { StatusCode: 'APH' })]);
    const ref = await secrets.put(
      A.tenantId,
      'unite_connection',
      JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
    );
    await tx$(A, async (tx) => {
      const c = {
        tx,
        clock,
        registry,
        actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
        origin: 'user' as const,
      };
      const conn = await createConnection(c, {
        name: 'Marina Unite',
        environment: 'sandbox',
        credentialRef: ref,
      });
      await bindLocation(c, conn.id, { locationId: uniteLocationId, externalClinicId: 'C-1' });
    });
    // every window of the Location has made its first load (the clinic's whole day is in, as data)
    await until(
      'the first load of every window',
      async () =>
        (await count$(
          A,
          `platform.unite_window_state where first_load_completed_at is not null and window_kind in ('near', 'recent', 'far', 'nightly')`,
        )) === 4,
      40,
    );
    expect(await count$(A, 'platform.booking_external_link')).toBe(1);
    // data, not news: the booking exists, no business event was published for it, nothing was sent to anyone
    expect(await businessEvents(A, 'booking.created')).toBe(before.created);
    expect(total(A)).toBe(before.sent);
    expect(uniteAlerts.filter((a) => a.kind === 'mass_absence' || a.kind === 'window_failed')).toEqual([]);
  });

  it('6b. a Unite reschedule moves the reminder: one reminder, at the new time, for the new start; one notice of the move', async () => {
    // a walk-in booked at the front desk is news: a booking.created of the sync origin
    const una = { digits: '971500006101', name: 'Una Unite' } as Patient;
    uniteSim.seed('C-1', [
      appt('U1', 'U-1', '2026-09-16 11:00', { PatientMobile: '+971500006101', PatientName: 'Una Unite' }),
    ]);
    await until(
      'the walk-in is brought in and confirmed',
      async () =>
        (await count$(A, 'platform.booking_external_link')) === 2 &&
        count(A, TPL.booking_confirmation, una) === 1,
      POLL_WAIT,
    );
    const u1 = await bookingOfAppointment('U1');
    expect(count(A, TPL.booking_confirmation, una)).toBe(1);
    expect(
      (await runs(A, 'notification:reminder')).filter((r) => r.entity_id === u1).map((r) => r.state),
    ).toEqual(['waiting']);
    expect(count(A, TPL.reschedule_notice, una)).toBe(0);

    // the front desk moves it from 11:00 to 14:00 (07:00Z to 10:00Z): the reminder follows
    uniteSim.editAppointment('U1', { StartTime: '2026-09-16 14:00', EndTime: '2026-09-16 14:30' });
    await until(
      'the move is seen and told',
      async () => count(A, TPL.reschedule_notice, una) === 1,
      POLL_WAIT,
    );
    expect(count(A, TPL.reschedule_notice, una)).toBe(1);
    expect(await businessEvents(A, 'booking.rescheduled')).toBeGreaterThanOrEqual(1);
    // the old time passes: no reminder; one minute before the new time: none; at the new time: exactly one
    await at(D('09-15', '07:00'));
    expect(count(A, TPL.reminder, una)).toBe(0);
    await at(D('09-15', '09:59'));
    expect(count(A, TPL.reminder, una)).toBe(0);
    await at(D('09-15', '10:00'));
    expect(count(A, TPL.reminder, una)).toBe(1);
    await at(D('09-15', '10:00'));
    expect(count(A, TPL.reminder, una)).toBe(1);
    // the send was made for the NEW start (the key carries the start the words were written for)
    const reminderSends = (await attempts(A)).filter(
      (r) =>
        r.booking_id === u1 &&
        /\|send\|2026-09-16T10:00:00\.000Z\|[0-9a-f-]{36}@2026-09-16T10:00:00\.000Z$/.test(r.idempotency_key),
    );
    expect(reminderSends).toHaveLength(1);
    expect(reminderSends[0]?.status).toBe('accepted');
    // and the one notice of the move went once, on its own template
    expect(count(A, TPL.reschedule_notice, una)).toBe(1);
  });

  it('6c. a Unite cancel-and-recreate: the cancellation is held, linkRebooking marks it rebooked, the run exits, no cancellation is asked, the new booking has its own confirmation and ONE reminder', async () => {
    const vera = { digits: '971500006102', name: 'Vera Unite' } as Patient;
    uniteSim.seed('C-1', [
      appt('U2', 'U-2', '2026-09-17 11:00', {
        PatientPIN: 'P-U2',
        PatientMobile: '+971500006102',
        PatientName: 'Vera Unite',
      }),
      appt('U3', 'U-3', '2026-09-17 15:00', {
        PatientPIN: 'P-U3',
        PatientMobile: '+971500006103',
        PatientName: 'Wael Unite',
      }),
    ]);
    await until(
      'both appointments are brought in and confirmed',
      async () =>
        count(A, TPL.booking_confirmation, vera) === 1 &&
        count(A, TPL.booking_confirmation, { digits: '971500006103' } as Patient) === 1,
      POLL_WAIT,
    );
    const old = await bookingOfAppointment('U2');
    const control = await bookingOfAppointment('U3');
    expect(count(A, TPL.booking_confirmation, vera)).toBe(1);
    // the person has one open Inquiry linked to the appointment: that is what lets the sync link a recreation with certainty
    const link = await tx$(A, async ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select(['id', 'contact_id'])
        .where('booking_id', '=', old)
        .executeTakeFirstOrThrow(),
    );
    await tx$(A, async (tx) => {
      const inquiry = await createInquiry(ictx(tx), {
        contactId: link.contact_id,
        locationId: A.uniteLocationId as string,
      });
      await linkAttendee(ictx(tx), inquiry.id, { bookingAttendeeId: link.id, method: 'exact' });
    });
    await settle();

    // Unite cancels both U2 (it will be recreated) and U3 (it will not)
    uniteSim.updateAppointmentStatus('U2', 'CVI');
    uniteSim.updateAppointmentStatus('U3', 'CVI');
    await until(
      'both cancellations are seen and held',
      async () =>
        (await runs(A, 'notification:cancellation_notice')).filter((r) => r.state === 'waiting').length === 2,
      POLL_WAIT,
    );
    // the cancellation notice is HELD for the grace (a cancel-and-recreate looks like a cancellation first): waiting, nothing asked
    expect(
      (await runs(A, 'notification:cancellation_notice'))
        .filter((r) => r.entity_id === old)
        .map((r) => r.state),
    ).toEqual(['waiting']);
    expect(await asked(A, TPL.cancellation_notice, old)).toBe(0);

    // the front desk recreates Vera's visit an hour later at the same clinic; the next poll links it to the cancelled one
    uniteSim.seed('C-1', [
      appt('U2b', 'U-2b', '2026-09-17 12:00', {
        PatientPIN: 'P-U2',
        PatientMobile: '+971500006102',
        PatientName: 'Vera Unite',
      }),
    ]);
    // the next poll finds it and links it to the cancelled one, inside the ten minutes of the hold
    await until(
      'the recreation is linked',
      async () => (await businessEvents(A, 'booking.rebooked')) === 1,
      POLL_WAIT,
    );
    const neu = await bookingOfAppointment('U2b');
    expect(await rebookedTo(old)).toBe(neu); // linkRebooking ran: the old booking points at the new one
    // the hold ends (ten minutes after the cancellation) and the held run leaves
    await until(
      'the held run is looked at again',
      async () =>
        (await runs(A, 'notification:cancellation_notice'))
          .filter((r) => r.entity_id === old)
          .every((r) => r.state !== 'waiting'),
      POLL_WAIT,
    );
    // the held run left with its reason; the patient was told nothing of a cancellation
    expect(
      (await runs(A, 'notification:cancellation_notice'))
        .filter((r) => r.entity_id === old)
        .map((r) => `${r.state}:${r.reason}`),
    ).toEqual(['exited:rebooked']);
    expect(await asked(A, TPL.cancellation_notice, old)).toBe(0);
    expect(count(A, TPL.cancellation_notice, vera)).toBe(0);
    // the control: the cancel with NO recreation is asked of the send path after the same hold (one cancellation notice)
    await until(
      'the control cancellation is asked',
      async () => (await asked(A, TPL.cancellation_notice, control)) === 1,
      POLL_WAIT,
    );
    expect(await asked(A, TPL.cancellation_notice, control)).toBe(1);
    // T6 on a Unite cancellation (independent review 2026-12-04, finding H5). Unite's one cancel status, CVI,
    // cancels the attendee and the booking together, so `booking.cancelled` is the only event it produces; T6 now
    // starts there, and the visit that was recreated instead gets no Task - a move is not a cancellation.
    await until(
      'T6 makes the to-rebook Task for the cancellation that was not recreated',
      async () => (await tasks(A, 'to_rebook')).some((t) => t.booking_id === control),
      POLL_WAIT,
    );
    expect((await tasks(A, 'to_rebook')).filter((t) => t.booking_id === control)).toHaveLength(1);
    expect((await tasks(A, 'to_rebook')).filter((t) => t.booking_id === old)).toHaveLength(0);
    expect(
      (await runs(A, starterName('T6')))
        .filter((r) => r.entity_id === old || r.entity_id === control)
        .map((r) => `${r.entity_id === control ? 'control' : 'rebooked'}:${r.state}:${r.reason ?? '-'}`)
        .sort(),
    ).toEqual(['control:completed:-', 'rebooked:exited:rebooked']);
    // the new booking is confirmed on its own (a second confirmation: one per booking) ...
    expect(count(A, TPL.booking_confirmation, vera)).toBe(2);
    // ... and reminded ONCE: the cancelled booking's reminder never goes, the new one's goes at its own time
    await at(D('09-16', '07:00'));
    expect(count(A, TPL.reminder, vera)).toBe(0);
    await at(D('09-16', '08:00'));
    expect(count(A, TPL.reminder, vera)).toBe(1);
    await at(D('09-16', '09:00'));
    expect(count(A, TPL.reminder, vera)).toBe(1);
    const reminders = (await runs(A, 'notification:reminder')).filter(
      (r) => r.entity_id === old || r.entity_id === neu,
    );
    expect(reminders.map((r) => `${r.entity_id === old ? 'old' : 'new'}:${r.state}`).sort()).toEqual([
      'new:completed',
      'old:exited',
    ]);
    expect(uniteAlerts.filter((a) => a.kind === 'mass_absence' || a.kind === 'window_failed')).toEqual([]);
  });

  // The regression test for D1b, the same line seen from the other side: the cancellation notice is asked of the send
  // path for the CANCELLED attendee (asserted in 6c) and used to be dropped before the provider was called.
  it('the cancellation notice of a Unite cancellation with no recreation is actually delivered', async () => {
    expect(count(A, TPL.cancellation_notice, { digits: '971500006103' } as Patient)).toBe(1);
  });

  it('6d. an appointment Unite marks attended arrives as `attendance.changed` AND the visit-scoped `attendance.attended`', async () => {
    const una = { digits: '971500006101', name: 'Una Unite' } as Patient;
    const u1 = await bookingOfAppointment('U1');
    await at(D('09-16', '10:30')); // the visit (14:00 in Dubai) has taken place
    const before = {
      changed: await businessEvents(A, 'attendance.changed'),
      attended: await businessEvents(A, 'attendance.attended'),
      t9: (await runs(A, starterName('T9'))).length,
    };
    uniteSim.updateAppointmentStatus('U1', 'APH');
    await until(
      "Unite's attendance is seen",
      async () => (await businessEvents(A, 'attendance.changed')) > before.changed,
      POLL_WAIT,
    );
    await settle();
    const attendee = await tx$(A, async ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select('status')
        .where('booking_id', '=', u1)
        .executeTakeFirstOrThrow(),
    );
    expect(attendee.status).toBe('attended');
    expect(await businessEvents(A, 'attendance.changed')).toBe(before.changed + 1);
    // and the event the starters wait for, said about the VISIT: exactly one, not one per poll
    expect(await businessEvents(A, 'attendance.attended')).toBe(before.attended + 1);
    expect((await runs(A, starterName('T9'))).length).toBe(before.t9 + 1);
    void una;
  });

  // The regression test for D2: an automation must not care which system the appointment came from. If the sync ever
  // stops publishing the visit-scoped event again, the first customer's own setup silently sends nothing, and this is
  // the test that says so.
  it('an appointment Unite marks attended starts the review request (T9) like a Scheduling one does', async () => {
    const u1 = await bookingOfAppointment('U1');
    expect((await runs(A, starterName('T9'))).filter((r) => r.entity_id === u1)).toHaveLength(1);
  });

  it('7a. a pause holds the waiting runs and starts no new one, and nothing is sent or made; a resume wakes each exactly once', async () => {
    people.rana = await patient(A, 'Rana Paused', true);
    people.sami = await patient(A, 'Sami Paused');
    people.tara = await patient(A, 'Tara Paused');
    people.uma = await patient(A, 'Uma Paused', true);
    const { rana, sami, tara, uma } = people as Record<'rana' | 'sami' | 'tara' | 'uma', Patient>;
    await at(D('09-17', '06:00'));
    const v10 = await book(A, [rana], D('09-17', '07:00'));
    const v11 = await book(A, [sami], D('09-17', '07:00'));
    const v12 = await book(A, [tara], D('09-17', '07:30'));
    const v13 = await book(A, [uma], D('09-17', '07:30'));
    await settle();
    await at(D('09-17', '07:45'));
    await attend(A, v10, rana, 'attended');
    await attend(A, v11, sami, 'no_show');
    await attend(A, v12, tara, 'no_show');
    await settle();
    const t9 = await workflowId(A, starterName('T9'));
    const t5 = await workflowId(A, starterName('T5'));
    // three runs are waiting for their time (T9 for Rana, T5 for the two who did not come)
    expect((await runs(A, starterName('T9'))).filter((r) => r.entity_id === v10).map((r) => r.state)).toEqual(
      ['waiting'],
    );
    expect(
      (await runs(A, starterName('T5'))).filter((r) => [v11, v12].includes(r.entity_id)).map((r) => r.state),
    ).toEqual(['waiting', 'waiting']);

    // the administrator pauses both before their time comes
    await at(D('09-17', '08:00'));
    await tx$(A, (tx) => pauseWorkflow(tx, lifecycle(A, tx), t9));
    await tx$(A, (tx) => pauseWorkflow(tx, lifecycle(A, tx), t5));
    // a visit attended while T9 is paused starts no run
    const runsOfT9 = (await runs(A, starterName('T9'))).length;
    await attend(A, v13, uma, 'attended');
    await settle();
    expect((await runs(A, starterName('T9'))).length).toBe(runsOfT9);
    const rebookCalls = (await tasks(A, 'rebook_call')).length;

    // their time passes, twice over: nothing is made, nothing is asked of the send path, the runs are still waiting
    await at(D('09-17', '10:00'));
    await at(D('09-17', '16:00'));
    expect(await asked(A, 'review_request', v10)).toBe(0);
    expect((await tasks(A, 'rebook_call')).length).toBe(rebookCalls);
    expect((await runs(A, starterName('T9'))).filter((r) => r.entity_id === v10).map((r) => r.state)).toEqual(
      ['waiting'],
    );
    expect(
      (await runs(A, starterName('T5'))).filter((r) => [v11, v12].includes(r.entity_id)).map((r) => r.state),
    ).toEqual(['waiting', 'waiting']);

    // the resume wakes the three; each re-reads its visit, finds its step due and still worth running, and goes ONCE
    await at(D('09-18', '09:00'));
    const woke9 = await tx$(A, (tx) => resumeWorkflow(tx, lifecycle(A, tx), t9));
    const woke5 = await tx$(A, (tx) => resumeWorkflow(tx, lifecycle(A, tx), t5));
    expect(woke9.wokenRuns).toBe(1);
    expect(woke5.wokenRuns).toBe(2);
    await settle();
    expect(await asked(A, 'review_request', v10)).toBe(1);
    const calls = (await tasks(A, 'rebook_call')).filter((x) => x.booking_id === v11 || x.booking_id === v12);
    expect(calls.map((x) => x.booking_id).sort()).toEqual([v11, v12].sort());
    expect((await tasks(A, 'rebook_call')).length).toBe(rebookCalls + 2);
    expect((await runs(A, starterName('T9'))).filter((r) => r.entity_id === v10).map((r) => r.state)).toEqual(
      ['completed'],
    );
    // looking again, and again later, adds nothing: the execution key makes a repeat the same step
    await settle();
    await at(D('09-18', '12:00'));
    expect(await asked(A, 'review_request', v10)).toBe(1);
    expect((await tasks(A, 'rebook_call')).length).toBe(rebookCalls + 2);
    // Uma's visit was attended while T9 was paused: no run, so nothing to wake, nothing asked, ever
    expect(await asked(A, 'review_request', v13)).toBe(0);
  });

  it('7b. a run whose own drop_after passed during the pause is dropped on the resume, logged on the run, and never sent late', async () => {
    people.vik = await patient(A, 'Vik Paused', true);
    const { vik } = people as Record<'vik', Patient>;
    const t9 = await workflowId(A, starterName('T9'));
    await at(D('09-18', '12:30'));
    const v14 = await book(A, [vik], D('09-18', '13:00'));
    await settle();
    await at(D('09-18', '13:30'));
    await attend(A, v14, vik, 'attended');
    await settle();
    // due at 15:00; its own window is three days from then (09-21 15:00)
    await at(D('09-18', '14:00'));
    await tx$(A, (tx) => pauseWorkflow(tx, lifecycle(A, tx), t9));
    await at(D('09-18', '16:00'));
    expect(await asked(A, 'review_request', v14)).toBe(0);
    await at(D('09-21', '16:00')); // past the window, still paused
    expect(await asked(A, 'review_request', v14)).toBe(0);
    expect((await runs(A, starterName('T9'))).filter((r) => r.entity_id === v14).map((r) => r.state)).toEqual(
      ['waiting'],
    );
    await tx$(A, (tx) => resumeWorkflow(tx, lifecycle(A, tx), t9));
    await settle();
    const dropped = (await runs(A, starterName('T9'))).filter((r) => r.entity_id === v14);
    expect(dropped.map((r) => `${r.state}:${r.reason}`)).toEqual(['dropped:expired']);
    expect((await steps(A)).filter((x) => x.run_id === dropped[0]?.id).map((x) => x.outcome_code)).toContain(
      'expired',
    );
    await at(D('09-21', '20:00'));
    expect(await asked(A, 'review_request', v14)).toBe(0);
  });

  it('8. a restore-origin write emits nothing and starts no run; the bus refuses the origin and the booking it was for is not made', async () => {
    // an ordinary workflow on `contact.created` (a welcome call), published by the administrator
    const draft = await tx$(A, (tx) =>
      createDraft(tx, lifecycle(A, tx), clock, {
        name: 'Welcome call',
        triggerEvent: 'contact.created',
        definition: {
          steps: [
            { id: 'call', type: 'action', action: 'create_task', params: { type_code: 'welcome_call' } },
          ],
        },
      }),
    );
    await tx$(A, (tx) => publishDraft(tx, lifecycle(A, tx), draft.id));
    // the control: a patient created in the clinic starts a run and makes ONE Task
    await at(D('09-22', '08:00'));
    await tx$(A, (tx) =>
      createContact(cctx(tx, { events: true }), { name: 'Xena Welcome', locationId: A.locationId }),
    );
    await settle();
    expect(await tasks(A, 'welcome_call')).toHaveLength(1);
    expect((await runs(A, 'Welcome call')).map((r) => r.state)).toEqual(['completed']);

    // the same write with the restore origin: the feed entry may be written, no business event, no run, no Task
    const snapshot = {
      events: await businessEvents(A, 'contact.created'),
      runs: (await runs(A)).length,
      tasks: (await tasks(A)).length,
      attempts: (await attempts(A)).length,
      sent: total(A),
      bookings: await count$(A, 'platform.booking'),
    };
    await tx$(A, (tx) =>
      createContact(cctx(tx, { events: true, origin: RESTORE }), {
        name: 'Yara Restored',
        locationId: A.locationId,
      }),
    );
    // and a restore-origin booking cannot publish its event: the bus refuses, and the transaction (the booking too) is undone
    const resource = await tx$(
      A,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.bookable_resource')
            .values({ location_id: A.locationId, name: `Chair ${++resourceSeq}` })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
    await expect(
      tx$(A, (tx) =>
        createBooking(
          tx,
          { clock, access: access(A, tx), events: { bus, origin: RESTORE, correlationId: uuidv7() } },
          {
            locationId: A.locationId,
            serviceId: A.serviceId,
            startsAt: D('09-25', '10:00'),
            resourceIds: [resource],
            contactIds: [],
          },
        ),
      ),
    ).rejects.toThrow(/restore never emits business events/);
    await settle();
    await at(D('09-24', '12:00')); // two days on: the reminders and follow-ups of everything else are long done
    expect(await businessEvents(A, 'contact.created')).toBe(snapshot.events);
    expect((await runs(A)).length).toBe(snapshot.runs);
    expect((await tasks(A)).length).toBe(snapshot.tasks);
    expect((await attempts(A)).length).toBe(snapshot.attempts);
    expect(total(A)).toBe(snapshot.sent);
    expect(await count$(A, 'platform.booking')).toBe(snapshot.bookings);
    // the restored patient exists (the write itself was fine)
    expect(
      await tx$(A, async ({ db }) =>
        db.selectFrom('contact.contact').select('id').where('name', '=', 'Yara Restored').execute(),
      ),
    ).toHaveLength(1);
  });

  it('9. the second clinic saw none of it, and its own day is intact', async () => {
    const aWorkflowIds = await tx$(A, async ({ db }) =>
      (await db.selectFrom('platform.workflow').select('id').execute()).map((r) => r.id),
    );
    const aRunIds = (await runs(A)).map((r) => r.id);
    const aPatients = Object.entries(people)
      .filter(([k]) => k !== 'bea')
      .map(([, p]) => p);
    const bea = people.bea as Patient;
    // B's own data is visible to B: its reminder type is on, its review request was asked once, its patient was messaged once
    const bTypes = await tx$(B, (tx) => listNotificationTypes(tx));
    expect(bTypes.filter((x) => x.enabled).map((x) => x.code)).toEqual(['reminder']);
    expect(count(B, TPL.reminder, bea)).toBe(1);
    expect(await asked(B, 'review_request', visits.bea)).toBe(1);
    expect((await runs(B)).map((r) => `${r.name}:${r.state}`).sort()).toEqual([
      'Starter: ask for a review:completed',
      'notification:reminder:completed',
    ]);
    const bDrafts = await tx$(B, async ({ db }) =>
      db
        .selectFrom('platform.workflow')
        .select(['name', 'status'])
        .where('system_type', 'is', null)
        .execute(),
    );
    expect(bDrafts.filter((x) => x.status === 'active').map((x) => x.name)).toEqual([starterName('T9')]);
    expect(bDrafts.filter((x) => x.status === 'draft')).toHaveLength(7);
    // none of A's rows is visible to B: workflows, runs, tasks, attempts, usage - and B's allowance was never touched by A's
    expect(
      await tx$(B, async ({ db }) =>
        db.selectFrom('platform.workflow').select('id').where('id', 'in', aWorkflowIds).execute(),
      ),
    ).toHaveLength(0);
    expect(
      await tx$(B, async ({ db }) =>
        db.selectFrom('platform.workflow_run').select('id').where('id', 'in', aRunIds).execute(),
      ),
    ).toHaveLength(0);
    expect(await tasks(B)).toHaveLength(0);
    expect((await attempts(B)).length).toBe(2);
    expect((await usage(B)).overSince).toBeNull();
    expect((await usage(A)).overSince).not.toBeNull();
    // B cannot touch A's automations: every write answers like an unknown record
    const t9OfA = await workflowId(A, starterName('T9'));
    await expect(tx$(B, (tx) => pauseWorkflow(tx, lifecycle(B, tx), t9OfA))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(tx$(B, (tx) => resumeWorkflow(tx, lifecycle(B, tx), t9OfA))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(tx$(B, (tx) => publishDraft(tx, lifecycle(B, tx), t9OfA))).rejects.toMatchObject({
      code: 'not_found',
    });
    // and A's T9 is exactly as it was
    expect(
      (
        await tx$(A, async ({ db }) =>
          db
            .selectFrom('platform.workflow')
            .select('status')
            .where('id', '=', t9OfA)
            .executeTakeFirstOrThrow(),
        )
      ).status,
    ).toBe('active');
    // each clinic's provider saw only its own patients
    const aDigits = new Set(
      aPatients.map((p) => p.digits).concat(['971500006101', '971500006102', '971500006103']),
    );
    expect(sentOf(B).every((s) => s.digits === bea.digits)).toBe(true);
    expect(sentOf(A).some((s) => s.digits === bea.digits)).toBe(false);
    expect(sentOf(A).every((s) => aDigits.has(s.digits))).toBe(true);
  });

  it('what the day wrote down holds no name, no number and no message text: the run history, the action log, the Tasks, the logs', async () => {
    const dump = JSON.stringify([
      await steps(A),
      await runs(A),
      await actionLog(A),
      (await tasks(A)).map((x) => [x.type_code, x.title, x.execution_key]),
      await steps(B),
      logLines,
    ]);
    const names = Object.values(people).map((p) => p.name);
    for (const n of [...names, 'Una Unite', 'Vera Unite', 'Wael Unite', 'Xena Welcome', 'Yara Restored'])
      expect(dump, n).not.toContain(n);
    expect(dump).not.toMatch(/9715000\d{5}/);
    // the logs carry codes: the allowance hold of the day is among them
    expect(logLines.some((l) => l.includes('automation.allowance_held'))).toBe(true);
  });
});
