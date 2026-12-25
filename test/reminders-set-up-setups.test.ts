// M16-08a2 part 2, reminders of a restored or moved business whose automation has several Setups. Written from the task
// (docs/build/TASKS-M16.md, M16-08a2), amendment 2 to PADR-101 and the plan's lists "MUST IN PART 2" and "DECIDED CHANGES",
// before the code of part 2 exists. The model is test/reminders-set-up.test.ts: the real export, restore, move, worker pools,
// workflow engine and send path; only WhatsApp is the simulator, counted per patient. Synthetic data only (range 97150000xxxx,
// .invalid); time from the TestClock. "Not sent" is never asserted alone: the same patient gets the other reminder.
// Definitions with several Setups are stored BELOW the application (the publish gate stays closed until M16-08d).
//
//   H1 restore in place, two reminder Setups: each is set up again once, each goes once, a second and a parallel run set up nothing twice
//   H2 a Setup with conditions is on the call list, named (`cannot_be_set_up`); the plain Setup's reminder goes, the other never does
//   H3 a move: the old business sent Setup 1's reminder; Setup 2's is NOT taken for "an earlier version" and goes once there
//   H4 a Setup that did not match at the visit's event reminds nobody: `nothing setup_not_matched`; the other Setup is set up
//   H5 a visit given to a person to call: the reminders of both Setups end, nothing is sent, a later Setup that is no reminder
//      goes on, and the printed check list NAMES it (booking, automation, Setup)
//   H6 the opening: Setup 1's reminder passed while closed is named and never sent late; Setup 2's, not yet due, goes once
//
// NOT covered: a visit moved while a Setup run waits (test/workflow-setups-move.test.ts); the reminders of visits a poll makes after the
// opening (`remindNewVisits`, same judgement); what the operator tool prints beyond the lines named here.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { remindNew, setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { buildToolRuntime, setupsNotStartedLines } from '../src/app/tool-runtime.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowVisits } from '../src/app/workflow-visits.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { engineNoticeTasks } from '../src/modules/task/index.ts';
import { publishWorkflow, type Step } from '../src/platform/automation/engine.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import {
  type ReminderLine,
  readUniteBeforeReopen,
  reminderLines,
  restoreTenant,
  type SetUpRemindersInput,
  setUpReminders,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease } from './support/move.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1202' };
const keys = fingerprintKeys(randomBytes(32));
const clock = new TestClock('2026-12-22T06:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());
const sims = new Map<string, SimulatedChannel>();
const sendDeps: SendDeps = {
  ...createSendDeps({
    clock,
    registry,
    logger: createLogger({ clock, destination: { write: () => true } as never }),
    metrics: new MetricsRegistry(),
    stepStillValid: (tx, a) => runtime.workflow.stepStillValid(tx, a.idempotencyKey),
  }),
  channelFor: async (id) => {
    const s = sims.get(id);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
};
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));
runtime.automation.registerTrigger({
  name: 'booking.created',
  module: 'scheduling',
  eventType: 'booking.created',
  guards: ['record_state'],
  expiry: { dropAfterMs: 30 * DAY },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
});
registerWorkflowMessaging(runtime.automation, { clock, registry, sendPath: () => send });
registerContactGuards(runtime.automation);
registerWorkflowVisits(runtime.automation); // the conditions about a person's other visits (H2, H4)

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it plays the disaster, and writes facts an old clinic left */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-reminders-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

// ---- a clinic, its patients and their visits -------------------------------------------------------------------------------------
interface Clinic {
  tenantId: string;
  loc: string;
  serviceId: string;
  member: { kind: 'membership'; id: string };
  channel: SimulatedChannel;
  connectionId: string;
  workflowId: string;
}
interface Patient {
  id: string;
  pointId: string;
  digits: string;
}
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const accessOf = (tx: TenantTx, member: Clinic['member']) =>
  createAccess({ tx, catalogue, actor: member, clock });
const reminder = (id: string, hoursBefore: number): Step[] => [
  { id: `wait_${id}`, type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -hoursBefore * HOUR },
  message(id),
];
const message = (id: string): Step => ({
  id,
  type: 'action',
  action: 'send_message',
  guards: ['booking_active'],
  params: {
    template: 'appointment_reminder',
    language: 'en',
    category: 'transactional',
    var_name: 'first_name',
    var_time: 'appointment_time',
  },
});
async function publish(c: Pick<Clinic, 'tenantId' | 'member'>, name: string, steps: Step[]): Promise<string> {
  await t.db.withTenant(c.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: accessOf(tx, c.member),
        automation: runtime.automation,
        actor: c.member,
        correlationId: uuidv7(),
      },
      { name, triggerEvent: 'booking.created', definition: { steps }, allowChained: false },
    ),
  );
  return (
    await root.query('select id from platform.workflow where tenant_id = $1 and name = $2', [
      c.tenantId,
      name,
    ])
  ).rows[0].id;
}
async function connect(tenantId: string, loc: string) {
  const channel = createSimulatedChannel({ clock });
  const connectionId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-rem-${++seq}-${uuidv7()}`),
      phoneNumberId: `pn_rem_${seq}`,
      displayPhone: '+971500000000',
      wabaId: `waba_rem_${seq}`,
    }),
  );
  sims.set(connectionId, channel);
  channel.controls.setTemplate({
    providerTemplateId: 'tp_reminder',
    name: 'appointment_reminder',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
  });
  await t.db.withTenant(tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${connectionId}, ${loc})`.execute(
      tx.db,
    );
    await registerTemplate(
      tx,
      {
        connection_id: connectionId,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
  });
  return { channel, connectionId };
}
async function clinic(label: string, steps: Step[] = reminder('send', 2)): Promise<Clinic> {
  const { tenantId } = await makeTenant(t.db, `Reminders ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `rem-${seq}@example.invalid` });
  const member = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenantId, member, [
    'workflows.manage',
    'workflows.publish',
    'conversations.manage',
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const base = await t.db.withTenant(tenantId, async (tx) => ({
    loc: (await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow()).id,
    serviceId: (
      await tx.db
        .insertInto('platform.booking_service')
        .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id,
  }));
  const c = { tenantId, member, ...base, ...(await connect(tenantId, base.loc)) };
  return { ...c, workflowId: await publish(c, 'Reminder', steps) };
}
const patient = (c: Clinic): Promise<Patient> =>
  t.db.withTenant(c.tenantId, async (tx) => {
    const digits = `97150000${3000 + ++seq}`;
    const k = await createContact(ctxOf(tx), { name: `Synthetic ${seq}`, locationId: c.loc });
    const p = await addContactPoint(ctxOf(tx), k.id, { kind: 'phone', value: `+${digits}` });
    return { id: k.id, pointId: p.id, digits };
  });
const at = (hours: number) => new Date(clock.now().getTime() + hours * HOUR);
const events = () => ({ bus: runtime.bus, origin: 'user' as const, correlationId: uuidv7() });
const book = async (c: Clinic, inHours: number, ...people: Patient[]): Promise<string> =>
  bookIn(
    c,
    await t.db.withTenant(
      c.tenantId,
      async (tx) =>
        (
          await tx.db
            .insertInto('platform.bookable_resource')
            .values({ location_id: c.loc, name: `Chair ${++seq}` })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    ),
    inHours,
    ...people,
  );
async function bookIn(c: Clinic, chair: string, inHours: number, ...people: Patient[]): Promise<string> {
  const id = await t.db.withTenant(c.tenantId, async (tx) => {
    return (
      await createBooking(
        tx,
        { clock, access: accessOf(tx, c.member), events: events() },
        {
          locationId: c.loc,
          serviceId: c.serviceId,
          startsAt: at(inHours),
          resourceIds: [chair],
          contactIds: people.map((p) => p.id),
        },
      )
    ).id;
  });
  await drain();
  return id;
}

// ---- the clock, the queue and the commands -----------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const p of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool: p,
          workerId: `rem-${p}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            accessOf(tx, { kind: 'membership', id }).can(permission, locationId ?? undefined),
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
async function live(hours: number): Promise<void> {
  for (let h = 0; h < hours; h++) {
    clock.advance(HOUR);
    await drain();
  }
}
const sentTo = (c: Pick<Clinic, 'channel'>, p: Patient): number =>
  c.channel.controls.messages.filter((m) => JSON.stringify(m).includes(p.digits)).length;
const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
// the engine's hand-on goes in with the opening (M16-08a2, plan MUST a): a reminder run that ends there starts its later Setup
const open = (tenantId: string, acceptNotOnUnite: string[] = []) =>
  endMaintenance(t.db, { ...command(tenantId), acceptNotOnUnite, handOn: runtime.workflow.handOn });
async function takeExport(c: Clinic): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.member.id, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Reminders target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
const deps = () => ({ db: t.db, clock, registry, files });
const move = (c: Clinic, exportId: string, to: string) =>
  moveTenant(deps(), {
    fromTenantId: c.tenantId,
    exportId,
    toTenantId: to,
    confirm: true,
    acceptWaiting: true,
    ...OPS,
  });
const restore = (c: Clinic, exportId: string) =>
  restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
/** the read before the opening; every Unite Location here answers nothing, so none of them is ever `complete` */
const readUnite = (tenantId: string) =>
  readUniteBeforeReopen(
    {
      db: t.db,
      clock,
      registry,
      keys,
      pacerGapMs: 0,
      readerFor: () => ({ getAllAppointments: () => Promise.reject(new Error('no answer (injected)')) }),
      applier: {} as never,
    },
    { tenantId, confirm: true, ...OPS },
  );
const setUp = (tenantId: string, o: Partial<SetUpRemindersInput> = {}) =>
  setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry, handOn: runtime.workflow.handOn }), {
    tenantId,
    confirm: true,
    ...OPS,
    ...o,
  });
/** the moved clinic with its own number, read and ready for the step */
async function arrived(c: Clinic, exportId: string): Promise<Clinic> {
  const to = await target();
  await move(c, exportId, to);
  const n = { ...c, tenantId: to, ...(await connect(to, c.loc)) };
  await nothingToRelease(t.db, clock, to);
  await readUnite(to);
  return n;
}

/** the disaster: the visits and their automations are lost */
async function lose(tenantId: string): Promise<void> {
  for (const table of [
    'workflow_run_step',
    'workflow_run',
    'resource_occupancy',
    'booking_resource',
    'booking_attendee',
    'booking',
  ])
    await wipe.query(`delete from platform.${table} where tenant_id = $1`, [tenantId]);
}
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code !== 'string') throw e;
    return code;
  }
};
const count = async (table: string, tenantId: string, where = 'true') =>
  Number(
    (await root.query(`select count(*) as n from ${table} where tenant_id = $1 and ${where}`, [tenantId]))
      .rows[0].n,
  );
/** booking -> `group reason` of each of its lines */
const said = (lines: readonly ReminderLine[], bookingId: string): string[] =>
  lines.filter((l) => l.bookingId === bookingId).map((l) => `${l.group} ${l.reason}`);

// ---- definitions with several Setups, stored below the application (the publish gate stays closed) --------------------------------
type Json = Record<string, unknown>;
const setup = (id: string, steps: Json[] | Step[], conditions: Json[] = []): Json => ({
  id,
  title: '',
  mode: conditions.length > 0 ? 'all' : 'none',
  conditions,
  steps,
});
/** the person has no other visit still to come: true for a patient with this one visit */
const aloneCondition: Json = {
  id: 'c_alone',
  type: 'condition',
  kind: 'visit',
  test: 'upcoming_booking',
  is: 'absent',
};
/** the person has another visit still to come: false for a patient with this one visit */
const otherVisitCondition: Json = {
  id: 'c_other',
  type: 'condition',
  kind: 'visit',
  test: 'upcoming_booking',
  is: 'present',
};
/** a Setup that is no reminder: a message an hour after the visit ends (a review request) */
const afterTheVisit = (id: string): Json[] => [
  { id: `w_${id}`, type: 'wait_anchor', anchor: 'booking.ends_at', offsetMs: HOUR },
  {
    id,
    type: 'action',
    action: 'send_message',
    guards: ['booking_active'],
    params: {
      template: 'appointment_reminder',
      language: 'en',
      category: 'transactional',
      recipients: 'attended',
      var_name: 'first_name',
      var_time: 'appointment_time',
    },
  },
];
async function storeBelow(workflowId: string, definition: unknown): Promise<void> {
  const json = JSON.stringify(definition);
  await root.query('update platform.workflow set definition = $2::jsonb where id = $1', [workflowId, json]);
  await root.query('update platform.workflow_version set definition = $2::jsonb where workflow_id = $1', [
    workflowId,
    json,
  ]);
}
const runsOfVisit = async (c: Pick<Clinic, 'tenantId'>, bookingId: string) =>
  (
    await root.query(
      `select setup_id, next_setup_id, state, reason from platform.workflow_run
        where tenant_id = $1 and entity_id = $2 order by setup_id, id`,
      [c.tenantId, bookingId],
    )
  ).rows as { setup_id: string | null; next_setup_id: string | null; state: string; reason: string | null }[];
const stateOfRun = (r: { setup_id: string | null; state: string; reason: string | null }) =>
  `${r.setup_id}:${r.state}:${r.reason}`;
/** every line of a visit, by step: `step group reason`, in a fixed order */
const byStep = (lines: readonly ReminderLine[], bookingId: string): string[] =>
  lines
    .filter((l) => l.bookingId === bookingId)
    .map((l) => `${l.stepId} ${l.group} ${l.reason}`)
    .sort();
/** the disaster and the way back of one business, up to the step that sets up its reminders */
async function loseAndRestore(c: Clinic): Promise<void> {
  const exportId = await takeExport(c);
  await enter(c.tenantId);
  await lose(c.tenantId);
  await restore(c, exportId);
  await readUnite(c.tenantId);
}

// ====================================================================================================================================
describe('a business restored in place, with several Setups', () => {
  it('H1 two reminder Setups: each is set up again once (a dry run, a second and a parallel run set up nothing twice), nothing goes before the opening, and each goes once at its own time', async () => {
    const c = await clinic('two-reminders');
    await storeBelow(c.workflowId, {
      setups: [setup('s1', reminder('r1', 24)), setup('s2', reminder('r2', 2))],
    });
    const p = await patient(c);
    const b = await book(c, 72, p);
    expect(
      (await runsOfVisit(c, b)).map(stateOfRun),
      'the engine ran both Setups before the disaster',
    ).toEqual(['s1:waiting:null', 's2:waiting:null']);

    await loseAndRestore(c);
    expect(await count('platform.workflow_run', c.tenantId, "state = 'waiting'")).toBe(0);
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up');
    const dry = await setUp(c.tenantId, { confirm: false });
    expect(dry).toMatchObject({ dryRun: true, started: 2 });
    expect(byStep(dry.lines, b)).toEqual(['r1 set_up set_up', 'r2 set_up set_up']);
    expect(
      await count('platform.workflow_run', c.tenantId, "state = 'waiting'"),
      'a dry run wrote nothing',
    ).toBe(0);

    const both = await Promise.all([setUp(c.tenantId), setUp(c.tenantId)]);
    expect(
      both.map((r) => r.started).sort(),
      'one of two parallel steps set up both, the other none',
    ).toEqual([0, 2]);
    for (const r of both)
      expect([
        ['r1 set_up set_up', 'r2 set_up set_up'],
        ['r1 nothing already_waiting', 'r2 nothing already_waiting'],
      ]).toContainEqual(byStep(r.lines, b));
    const again = await setUp(c.tenantId);
    expect(again.started, 'a third step finds each Setup waiting and starts none').toBe(0);
    expect(byStep(again.lines, b)).toEqual(['r1 nothing already_waiting', 'r2 nothing already_waiting']);
    const waiting = (await runsOfVisit(c, b)).filter((r) => r.state === 'waiting');
    expect(
      waiting.map((r) => [r.setup_id, r.next_setup_id]),
      'one waiting run for each Setup, owing nothing',
    ).toEqual([
      ['s1', null],
      ['s2', null],
    ]);
    expect(sentTo(c, p), 'nothing before the opening').toBe(0);

    await open(c.tenantId);
    await live(47);
    expect(sentTo(c, p)).toBe(0);
    await live(2); // 24 hours before the visit
    expect(sentTo(c, p)).toBe(1);
    await live(21); // 2 hours before the visit
    expect(sentTo(c, p)).toBe(2);
    await live(10);
    expect(sentTo(c, p), 'each reminder went once').toBe(2);
  }, 180_000);

  it('H2 a Setup with conditions is on the call list, named, and never sent; the Setup without conditions is set up and goes once', async () => {
    const c = await clinic('conditions');
    await storeBelow(c.workflowId, {
      setups: [
        setup('s1', reminder('r1', 24)),
        setup('s2', reminder('r2', 2), [aloneCondition]), // true for this patient: the engine ran it
      ],
    });
    const p = await patient(c);
    const b = await book(c, 72, p);
    expect(
      (await runsOfVisit(c, b)).map(stateOfRun),
      'the engine judged the condition true and both Setups wait',
    ).toEqual(['s1:waiting:null', 's2:waiting:null']);

    await loseAndRestore(c);
    const r = await setUp(c.tenantId);
    expect(byStep(r.lines, b), 'the plain Setup is set up; the one with conditions goes to a person').toEqual(
      ['r1 set_up set_up', 'r2 call cannot_be_set_up'],
    );
    expect(r.started).toBe(1);
    const printed = reminderLines(r, clock.now()).filter(
      (l) => l.includes(b) && l.includes(`${c.workflowId}/r2`) && l.includes('cannot_be_set_up'),
    );
    expect(printed, 'the call list names the automation, the step and the reason').toHaveLength(1);
    expect((await runsOfVisit(c, b)).filter((x) => x.state === 'waiting').map((x) => x.setup_id)).toEqual([
      's1',
    ]);

    await open(c.tenantId);
    await live(80);
    expect(sentTo(c, p), 'the reminder of the plain Setup, once; the one with conditions never').toBe(1);
  }, 180_000);

  it("H4 a Setup that did not match at the visit's event reminds nobody: `nothing setup_not_matched`; the other Setup is set up", async () => {
    const c = await clinic('not-matched');
    await storeBelow(c.workflowId, {
      setups: [
        setup('s1', reminder('r1', 24)),
        setup('s2', reminder('r2', 2), [otherVisitCondition]), // false: the patient has this one visit only
      ],
    });
    const p = await patient(c);
    const b = await book(c, 72, p);
    expect(
      (await runsOfVisit(c, b)).map(stateOfRun),
      'at the event the engine let Setup 2 go: its conditions were not true',
    ).toEqual(['s1:waiting:null', 's2:exited:setup_not_matched']);

    await loseAndRestore(c);
    expect(
      (await runsOfVisit(c, b)).map(stateOfRun),
      'the load kept the ended run as it was, with its reason',
    ).toEqual(['s1:exited:restored', 's2:exited:setup_not_matched']);
    const r = await setUp(c.tenantId);
    expect(byStep(r.lines, b)).toEqual(['r1 set_up set_up', 'r2 nothing setup_not_matched']);
    expect(r.started).toBe(1);
    await open(c.tenantId);
    await live(80);
    expect(sentTo(c, p), 'one reminder, from Setup 1').toBe(1);
  }, 180_000);
});

describe('a business moved, with several Setups', () => {
  it('H3 the old business sent Setup 1\'s reminder after the export: it is not sent again, and Setup 2\'s is set up (not mistaken for "an earlier version") and goes once, from the new business only', async () => {
    const c = await clinic('move');
    await root.query("update platform.tenant set clinic_phone = '+97145550142' where id = $1", [c.tenantId]);
    await storeBelow(c.workflowId, {
      setups: [setup('s1', reminder('r1', 24)), setup('s2', reminder('r2', 2))],
    });
    const p = await patient(c);
    const b = await book(c, 30, p);
    const exportId = await takeExport(c);
    await live(7); // Setup 1's reminder (6 hours from now) goes out of the old business, after the export
    expect(sentTo(c, p)).toBe(1);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    const r = await setUp(n.tenantId);
    expect(byStep(r.lines, b), 'r1 is known as sent; r2 is not read as sent by another version').toEqual([
      'r1 nothing already_sent',
      'r2 set_up set_up',
    ]);
    expect(r.started).toBe(1);
    expect((await runsOfVisit(n, b)).filter((x) => x.state === 'waiting').map((x) => x.setup_id)).toEqual([
      's2',
    ]);
    await open(n.tenantId);
    await live(22); // 2 hours before the visit is 28 hours after the export
    expect([sentTo(c, p), sentTo(n, p)], 'one message in each business, never a second of the same').toEqual([
      1, 1,
    ]);
    await live(10);
    expect([sentTo(c, p), sentTo(n, p)]).toEqual([1, 1]);
  }, 180_000);
});

describe('a visit given to a person to call, with several Setups', () => {
  it('H5 both reminder runs end and nothing is sent; a later Setup that is no reminder goes on, and the printed check list names it', async () => {
    const c = await clinic('given');
    // stay 1: the business was restored once, so the step has run for it and may run again in a later stay
    const first = await patient(c);
    const earlier = await book(c, 100, first);
    await loseAndRestore(c);
    await setUp(c.tenantId);
    await open(c.tenantId);
    // then the automation grows to three Setups; a new visit is run by the engine
    await storeBelow(c.workflowId, {
      setups: [
        setup('s1', reminder('r1', 24)),
        setup('s2', reminder('r2', 2)),
        setup('s3', afterTheVisit('review')),
      ],
    });
    const q = await patient(c);
    const b = await book(c, 100, q);
    expect((await runsOfVisit(c, b)).map(stateOfRun)).toEqual([
      's1:waiting:null',
      's2:waiting:null',
      's3:waiting:null',
    ]);
    // stay 2: the operator gives this visit to a person
    await enter(c.tenantId);
    const r = await setUp(c.tenantId, { leaveOut: [b] });
    expect(said(r.lines, b)).toEqual(['call left_out']);
    expect(r.ended, 'the two reminders ended').toBe(2);
    expect(
      (await runsOfVisit(c, b)).map(stateOfRun),
      'the later Setup is not a reminder: it goes on',
    ).toEqual(['s1:exited:reminder_by_hand', 's2:exited:reminder_by_hand', 's3:waiting:null']);
    const printed = reminderLines(r, clock.now()).filter(
      (l) => l.includes(b) && l.includes(c.workflowId) && l.includes('s3'),
    );
    expect(printed, 'the check list names the visit, the automation and the Setup that goes on').toHaveLength(
      1,
    );
    // nothing else is named as going on; the earlier visit, from before the automation had this Setup, is named as not started
    expect(r.goesOn).toEqual([{ bookingId: b, workflowId: c.workflowId, setupId: 's3' }]);
    expect(r.notStarted).toEqual([{ bookingId: earlier, workflowId: c.workflowId, setupId: 's3' }]);

    await open(c.tenantId);
    clock.advance(DAY * 6);
    await drain();
    expect(sentTo(c, q), 'neither reminder is sent').toBe(0);
  }, 180_000);
});

describe('the opening of a restored business, with several Setups', () => {
  it("H6 Setup 1's reminder fell due while it was closed: it is named and never sent late; Setup 2's, not yet due, goes once", async () => {
    const c = await clinic('opening');
    await storeBelow(c.workflowId, {
      setups: [setup('s1', reminder('day', 24)), setup('s2', reminder('soon', 3))],
    });
    const p = await patient(c);
    const b = await book(c, 41, p);
    await loseAndRestore(c);
    const r = await setUp(c.tenantId);
    expect(byStep(r.lines, b)).toEqual(['day set_up set_up', 'soon set_up set_up']);
    clock.advance(18 * HOUR); // 24 hours before the visit was an hour ago; 3 hours before is 20 hours ahead
    const opened = await open(c.tenantId);
    expect(
      opened.remindersPassed?.map((x) => [x.bookingId, x.stepId]),
      'only the overdue one is named',
    ).toEqual([[b, 'day']]);
    expect(
      (await runsOfVisit(c, b)).filter((x) => x.reason !== 'restored').map(stateOfRun),
      'Setup 1 ended at the opening; Setup 2 still waits',
    ).toEqual(['s1:exited:reminder_passed_at_opening', 's2:waiting:null']);
    await live(1);
    expect(sentTo(c, p), 'the passed reminder is not sent late').toBe(0);
    await live(19);
    expect(sentTo(c, p), 'the later one goes at its time').toBe(1);
    await live(10);
    expect(sentTo(c, p), 'and only once').toBe(1);
  }, 180_000);
});

// ====================================================================================================================================
// Review of part 2, 2026-12-24 (the databases were down when these were written: they have not been run).
//   C  a visit moved while closed, Setup 2 already handed on (but without its first look): r2 goes once, its line agrees, `ended` is true
//   D1 NOT STARTED names a non-reminder Setup that never started for an ACTIVE automation, never one of a paused automation
//   D2 `remindNewVisits`: the visit stays in the answer, no attention item, one audit row per automation per poll, none for a paused one
//   E  the runtime of an operator tool: bare (no triggers) -> `trigger_not_known`, one admin Task, the opening goes through;
//      `buildToolRuntime` -> the trigger's own deadline and the later Setup's action once; a dry run says "would" and makes no Task
describe('a visit moved while the business was closed, with Setup 2 handed on', () => {
  it('C r2 is sent exactly once, its line says what happened, and `ended` is the number of runs really ended', async () => {
    const c = await clinic('moved-closed');
    // stay 1: the step has run for this business, so it may run again in a later stay
    const first = await patient(c);
    await book(c, 100, first);
    await loseAndRestore(c);
    await setUp(c.tenantId);
    await open(c.tenantId);
    await storeBelow(c.workflowId, {
      setups: [setup('s1', reminder('r1', 24)), setup('s2', reminder('r2', 2))],
    });
    const q = await patient(c);
    const b = await book(c, 100, q);
    // Setup 2 was handed on just before the closing: its first look did not happen
    await root.query(
      `update platform.workflow_run set anchor_value = null, step_index = 0
        where tenant_id = $1 and entity_id = $2 and setup_id = 's2'`,
      [c.tenantId, b],
    );
    await enter(c.tenantId);
    // the visit is one hour later while closed (as a read of the outside system can do)
    await root.query(
      `update platform.booking set starts_at = starts_at + interval '1 hour', ends_at = ends_at + interval '1 hour'
        where id = $1`,
      [b],
    );
    const endedBefore = await count(
      'platform.workflow_run',
      c.tenantId,
      "state = 'exited' and reason = 'reminder_by_hand'",
    );
    const r = await setUp(c.tenantId);
    const endedReally =
      (await count('platform.workflow_run', c.tenantId, "state = 'exited' and reason = 'reminder_by_hand'")) -
      endedBefore;
    expect(r.ended, 'the number the step reports is the number of runs it ended').toBe(endedReally);
    const line = r.lines.find((l) => l.bookingId === b && l.stepId === 'r2');
    expect(line, 'r2 has a line').toBeDefined();
    expect(line?.group, 'r2 is not given to a person').not.toBe('call');
    const waiting = (await runsOfVisit(c, b)).filter((x) => x.state === 'waiting').map((x) => x.setup_id);
    expect(
      waiting.filter((id) => id === 's2'),
      'exactly one run waits for r2',
    ).toHaveLength(1);

    await open(c.tenantId);
    await live(80); // past r1 (77 hours before the visit moved to 101 hours)
    const sentOf = (step: string) =>
      count(
        'platform.workflow_action_log',
        c.tenantId,
        `step_id = '${step}' and run_id in (select id from platform.workflow_run where entity_id = '${b}')`,
      );
    expect(await sentOf('r1')).toBe(1);
    expect(await sentOf('r2'), 'not before its time').toBe(0);
    await live(24);
    expect(await sentOf('r2'), 'r2 went exactly once').toBe(1);
    expect(sentTo(c, q), 'one message for each reminder').toBe(2);
  }, 300_000);
});

describe('Setups that are no reminder and never started, said by the step', () => {
  it('D1 NOT STARTED names the Setup of an active automation, and none of a paused one', async () => {
    for (const status of ['active', 'paused'] as const) {
      const c = await clinic(`not-started-${status}`);
      await storeBelow(c.workflowId, {
        setups: [setup('s1', reminder('r1', 24)), setup('s2', afterTheVisit('review'))],
      });
      // no event reaches the engine for this visit: the automation is paused while it is booked, so it has no run
      await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
      const p = await patient(c);
      const b = await book(c, 72, p);
      expect(await runsOfVisit(c, b), 'the visit has no run').toEqual([]);
      await loseAndRestore(c);
      if (status === 'active')
        await root.query("update platform.workflow set status = 'active' where id = $1", [c.workflowId]);
      const out = reminderLines(await setUp(c.tenantId), clock.now());
      const named = out.filter((l) => l.includes(b) && l.includes(c.workflowId) && l.includes('s2'));
      if (status === 'active') {
        expect(
          out.some((l) => l.includes('NOT STARTED')),
          'the check list has the heading',
        ).toBe(true);
        expect(named, 'and names the visit, the automation and the Setup').toHaveLength(1);
      } else {
        expect(
          out.some((l) => l.includes('NOT STARTED')),
          'a paused automation says nothing',
        ).toBe(false);
        expect(named).toEqual([]);
      }
    }
  }, 300_000);

  it('D2 a quiet poll: the visit stays in the answer, no attention item is opened, one audit row says how many visits and which Setups; a paused automation gives no row', async () => {
    const c = await clinic('polled');
    await storeBelow(c.workflowId, {
      setups: [setup('s1', reminder('r1', 24)), setup('s2', afterTheVisit('review'))],
    });
    await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
    const [p1, p2, p3] = [await patient(c), await patient(c), await patient(c)];
    const [v1, v2] = [await book(c, 100, p1), await book(c, 100, p2)];
    const v3 = await book(c, 100, p3);
    await root.query("update platform.workflow set status = 'active' where id = $1", [c.workflowId]);
    const poll = (ids: string[]) =>
      t.db.withTenant(c.tenantId, (tx) =>
        remindNew({ clock, registry, handOn: runtime.workflow.handOn })(tx, ids, uuidv7()),
      );
    const rows = () =>
      root
        .query(
          `select entity_id, data from platform.audit_log
            where tenant_id = $1 and action = 'workflow.setups_not_started_for_new_visits'`,
          [c.tenantId],
        )
        .then((r) => r.rows as { entity_id: string; data: { setups: string[]; visits: number } }[]);
    expect(await rows()).toEqual([]);
    const answer = await poll([v1, v2]);
    expect([...answer].sort(), 'both visits are reminded: they stay in the answer').toEqual([v1, v2].sort());
    expect(
      await count(
        'platform.sync_attention_item',
        c.tenantId,
        `booking_id = any(array['${v1}', '${v2}']::uuid[])`,
      ),
      'no attention item for them',
    ).toBe(0);
    const row = await rows();
    expect(row, 'one row for the automation in this poll').toHaveLength(1);
    expect(row[0]?.entity_id).toBe(c.workflowId);
    expect(row[0]?.data, 'the Setup ids and how many visits, nothing else').toEqual({
      setups: ['s2'],
      visits: 2,
    });
    expect(JSON.stringify(row)).not.toContain(v1);

    // a paused automation gives no row
    await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
    await poll([v3]);
    expect(await rows(), 'still the one row of the first poll').toHaveLength(1);
  }, 300_000);
});

describe('the runtime of an operator tool, at an opening that starts a later Setup', () => {
  /**
   * A closed business whose reminder run owes Setup 2 (a message at once, no reminder): the restore's step set up Setup 1, and
   * the run is made to look as a pass that was cut in the middle. Its reminder (6 hours ahead) is over when the clinic opens.
   */
  async function closedWithOwedSetup(label: string) {
    const c = await clinic(label);
    const p = await patient(c);
    const b = await book(c, 30, p);
    await loseAndRestore(c);
    await storeBelow(c.workflowId, {
      setups: [setup('s1', reminder('r1', 24)), setup('s2', [message('conf')])],
    });
    await setUp(c.tenantId);
    await root.query(
      `update platform.workflow_run set next_setup_id = 's2'
        where tenant_id = $1 and entity_id = $2 and setup_id = 's1' and state = 'waiting'`,
      [c.tenantId, b],
    );
    clock.advance(8 * HOUR);
    return { c, p, b };
  }
  const noticeTasks = (tenantId: string) =>
    count('task.task', tenantId, "execution_key like 'wf_setups_not_started:%:trigger_not_known:%'");

  it('E1 a bare runtime (no triggers): `trigger_not_known`, one admin Task, the opening goes through, nothing is sent', async () => {
    const { c, p } = await closedWithOwedSetup('tool-bare');
    const bare = buildRuntime(clock);
    bare.notices.notify = engineNoticeTasks({ clock, registry: bare.registry });
    const opened = await endMaintenance(t.db, {
      ...command(c.tenantId),
      acceptNotOnUnite: [],
      handOn: bare.workflow.handOn,
    });
    expect(
      opened.remindersPassed?.map((x) => x.stepId),
      'the clinic opens',
    ).toEqual(['r1']);
    expect(await count('platform.workflow_run', c.tenantId, "setup_id = 's2'"), 'Setup 2 did not start').toBe(
      0,
    );
    expect(
      await count(
        'platform.workflow_run_step',
        c.tenantId,
        "step_id = 's2' and outcome_code = 'trigger_not_known'",
      ),
      'a line on the run says why',
    ).toBe(1);
    expect(await noticeTasks(c.tenantId), 'one Task for the administrators').toBe(1);
    await drain();
    expect(sentTo(c, p)).toBe(0);
  }, 300_000);

  it("E2 buildToolRuntime: the later Setup starts with the trigger's own deadline, and its action runs once", async () => {
    const { c, p } = await closedWithOwedSetup('tool-real');
    const tool = buildToolRuntime(clock, 'test-tool');
    const opened = await endMaintenance(t.db, {
      ...command(c.tenantId),
      acceptNotOnUnite: [],
      handOn: tool.runtime.workflow.handOn,
    });
    expect(opened.remindersPassed?.map((x) => x.stepId)).toEqual(['r1']);
    expect(tool.setupsNotStarted, 'every later Setup started').toEqual([]);
    const later = (
      await root.query(
        `select created_at, deadline from platform.workflow_run where tenant_id = $1 and setup_id = 's2'`,
        [c.tenantId],
      )
    ).rows;
    expect(later, 'Setup 2 has its run').toHaveLength(1);
    const trigger = tool.runtime.automation.triggers().find((x) => x.eventType === 'booking.created');
    expect(trigger, 'the tool knows the real trigger').toBeDefined();
    expect(
      new Date(later[0].deadline).getTime() - new Date(later[0].created_at).getTime(),
      "the deadline is the trigger's own window, not a guess of one day",
    ).toBe(trigger?.expiry.dropAfterMs);
    expect(trigger?.expiry.dropAfterMs ?? 0).toBeGreaterThan(DAY);
    await drain();
    expect(sentTo(c, p), 'its message went out once (the passed reminder did not)').toBe(1);
    await live(3);
    expect(sentTo(c, p)).toBe(1);
  }, 300_000);

  it('E3 a dry run says "would" and mentions no Task, and it made none; the real run makes one', async () => {
    // the words
    expect(setupsNotStartedLines([])).toEqual([]);
    const list = [{ workflowId: uuidv7(), runId: uuidv7(), reason: 'trigger_not_known' }];
    const dry = setupsNotStartedLines(list, true).join('\n');
    expect(dry).toMatch(/would/i);
    expect(dry).not.toMatch(/task/i);
    const real = setupsNotStartedLines(list, false).join('\n');
    expect(real).toMatch(/Task/);
    expect(real).not.toMatch(/would/i);
    // the step itself: the visit is given to a person, so the run that owes Setup 2 ends and hands on; the engine here cannot start it
    const { c, b } = await closedWithOwedSetup('tool-dry');
    const bare = buildRuntime(clock);
    bare.notices.notify = engineNoticeTasks({ clock, registry: bare.registry });
    const step = (confirm: boolean) =>
      setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry, handOn: bare.workflow.handOn }), {
        tenantId: c.tenantId,
        confirm,
        ...OPS,
        leaveOut: [b],
      });
    const before = await runsOfVisit(c, b);
    const dryRun = await step(false);
    expect(dryRun.dryRun).toBe(true);
    expect(await noticeTasks(c.tenantId), 'a dry run made no Task').toBe(0);
    expect(await runsOfVisit(c, b), 'and changed no run').toEqual(before);
    await step(true);
    expect(await noticeTasks(c.tenantId), 'the real run made one').toBe(1);
  }, 300_000);
});

// ====================================================================================================================================
// M16-08d B4: the five low gaps of part 2, written from the outline (.local/m16-plans/m16-08d-b4-outline.md, "Low known gaps").
//   L1 a quiet poll after the opening that finds a visit whose later Setup cannot start: ONE Task for the administrators per
//      automation and day (a second poll the same day adds none, the next day one, a paused automation none), besides the audit row
//   L2 the CALL NOW list: a reminder of a LATER Setup (its conditions were never judged) is marked "may not apply", the run's own is not
//   L3 an opening whose first try was undone says nothing of a Task it did not make; the one that committed does
//   L4 a run is never left waiting on a send step by a pass at the opening, a leave-out or a restore (the passed-reminder mark relies on it)
//   L5 the engine's log lines of an operator tool name the business it works on, not `platform`
// Not covered: the staff words for these notices (screen), the wording of the lines beyond the marker.
describe('the low gaps of the restore tools, with several Setups (M16-08d B4)', () => {
  /** the commands read the host's clock: the test clock is brought up to it (it only moves forward, so it is never set back) */
  const sync = () => {
    if (clock.now().getTime() < Date.now()) clock.set(new Date());
  };
  const lines = (out: string) => out.split('\n');
  /** the Tasks of a quiet poll: the key of the automation and the day; the title is the fixed code of the quiet poll */
  const NEW_VISITS_CODE = 'automation.new_visits_not_started';
  const noticeKey = 'wf_setups_not_started:%';
  const day = () => clock.now().toISOString().slice(0, 10);
  const cli = (tool: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((done) =>
      execFile(
        process.execPath,
        [`tools/ops/${tool}.ts`, ...args, '--operator', 'ops.handle', '--ticket', 'OPS-1202'],
        {
          timeout: 120_000,
          env: {
            PATH: process.env.PATH ?? '',
            NODE_ENV: 'test',
            CRM_DB_HOST: t.config.host,
            CRM_DB_PORT: String(t.config.port),
            CRM_DB_NAME: t.name,
            CRM_DB_PASSWORD: DB_PASSWORD,
            CRM_DEV_SECRETS_DIR: dir,
            CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
            FILES_ROOT: dir,
            FILES_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
          },
        },
        (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, out: `${stdout}\n${stderr}` }),
      ),
    );
  /** the visit of this business, brought to 90 minutes from the real now (the commands read the host's clock) */
  const visitSoon = (b: string) =>
    wipe.query(
      "update platform.booking set starts_at = $2, ends_at = $2::timestamptz + interval '30 minutes' where id = $1",
      [b, new Date(Date.now() + 90 * 60_000)],
    );
  /**
   * A closed business whose reminder run (Setup 1, 24 hours before) owes `next`: a pass cut in the middle. Setup 2 is `later`.
   * The restore's step has set up Setup 1; the visit is 30 hours away on the clock, so nothing is overdue yet.
   */
  async function closedOwing(
    label: string,
    later: Step[] | Json[],
    next: string,
    first: Step[] = reminder('r1', 24),
    o: { noRunForLater?: boolean } = {},
  ) {
    sync();
    const c = await clinic(label);
    const p = await patient(c);
    const b = await book(c, 30, p);
    await loseAndRestore(c);
    await storeBelow(c.workflowId, { setups: [setup('s1', first), setup('s2', later)] });
    await setUp(c.tenantId);
    // the step's own time is the test clock's, which may be ahead of the host's (the commands read the host's): said an hour back
    await wipe.query(
      `update platform.audit_log set data = jsonb_set(data, '{at}', to_jsonb($2::text))
        where tenant_id = $1 and action = 'tenant.reminders_set_up'`,
      [c.tenantId, new Date(Date.now() - HOUR).toISOString()],
    );
    if (o.noRunForLater) {
      // the later Setup has not started for this visit (a pass cut in the middle): only the earlier run stands, owing it
      const ids = `(select id from platform.workflow_run where tenant_id = $1 and entity_id = $2 and setup_id = 's2')`;
      await wipe.query(`delete from platform.workflow_run_step where run_id in ${ids}`, [c.tenantId, b]);
      await wipe.query(`delete from platform.work_item where ref_id in ${ids}`, [c.tenantId, b]);
      await wipe.query(`delete from platform.workflow_run where id in ${ids}`, [c.tenantId, b]);
    }
    await root.query(
      `update platform.workflow_run set next_setup_id = $3
        where tenant_id = $1 and entity_id = $2 and setup_id = 's1' and state = 'waiting'`,
      [c.tenantId, b, next],
    );
    return { c, p, b };
  }

  it('L2 + L5 the opening by the real command: a reminder of a LATER Setup is on the CALL NOW list marked "may not apply", the run\'s own is not; the engine\'s log lines name the business', async () => {
    // Setup 1 has a second reminder (1 hour before) that is not due yet, so its run goes on waiting and Setup 2 is still owed:
    // its overdue reminder is named on the list without its conditions ever having been judged for this visit
    const { c, b } = await closedOwing(
      'cli-later',
      reminder('r2', 2),
      's2',
      [...reminder('r1', 24), ...reminder('r1b', 1)],
      { noRunForLater: true },
    );
    await visitSoon(b);
    const opened = await cli(
      'tenant-lifecycle',
      'end-maintenance',
      '--tenant',
      c.tenantId,
      '--reason',
      'restore',
      '--confirm',
    );
    expect(opened.code, opened.out).toBe(0);
    expect(opened.out).toContain('CALL NOW: 2 reminder(s)');
    const own = lines(opened.out).filter((l) => l.includes(`${c.workflowId}/`) && /\/\w*r1\b/.test(l));
    const later = lines(opened.out).filter((l) => l.includes(`${c.workflowId}/`) && /\/\w*r2\b/.test(l));
    expect(own, "the run's own reminder is on the list").toHaveLength(1);
    expect(later, "and the later Setup's reminder").toHaveLength(1);
    expect(own[0], 'its own is a sure call').not.toContain('may not apply');
    expect(later[0], "a later Setup's conditions were never judged for this visit").toContain(
      'may not apply',
    );
    expect(opened.out, 'the visit is named by its id only').not.toContain('Synthetic');

    // L5: a later Setup that is not there: the engine logs it, and the line names THIS business
    const lost = await closedOwing('cli-log', reminder('r2', 2), 's9');
    await visitSoon(lost.b);
    const second = await cli(
      'tenant-lifecycle',
      'end-maintenance',
      '--tenant',
      lost.c.tenantId,
      '--reason',
      'restore',
      '--confirm',
    );
    expect(second.code, second.out).toBe(0);
    const logged = lines(second.out)
      .filter((l) => l.startsWith('{') && l.includes('automation.setups_not_started'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged, `the engine logged it:\n${second.out}`).toHaveLength(1);
    expect(logged[0]?.tenant_id, 'the line names the business').toBe(lost.c.tenantId);
    expect(second.out, 'and no line of this tool names `platform`').not.toContain('"tenant_id":"platform"');
    expect(second.out, 'the committed Task is told').toContain('The administrators have a Task');
  }, 300_000);

  it('L1 a quiet poll: one Task for the administrators per automation and day, besides the audit row; none for a paused automation; the other business has its own', async () => {
    sync();
    const [a, other] = [await clinic('quiet-a'), await clinic('quiet-b')];
    for (const c of [a, other])
      await storeBelow(c.workflowId, {
        setups: [setup('s1', reminder('r1', 24)), setup('s2', afterTheVisit('review'))],
      });
    // visits made while the automations are paused: no run, no event for them
    for (const c of [a, other])
      await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
    const visits: Record<string, string[]> = { a: [], b: [] };
    for (const [k, c] of [
      ['a', a],
      ['b', other],
    ] as const)
      for (let i = 0; i < 3; i++) visits[k]?.push(await book(c, 100, await patient(c)));
    for (const c of [a, other])
      await root.query("update platform.workflow set status = 'active' where id = $1", [c.workflowId]);
    const poll = (c: Clinic, ids: string[]) =>
      t.db.withTenant(c.tenantId, (tx) =>
        remindNew({ clock, registry, handOn: runtime.workflow.handOn })(tx, ids, uuidv7()),
      );
    const tasks = (c: Clinic) => count('task.task', c.tenantId, `execution_key like '${noticeKey}'`);
    const audits = (c: Clinic) =>
      count('platform.audit_log', c.tenantId, "action = 'workflow.setups_not_started_for_new_visits'");

    expect(await tasks(a)).toBe(0);
    await poll(a, [visits.a?.[0] as string]);
    expect(await tasks(a), 'the first poll: one Task').toBe(1);
    const made = (
      await root.query(
        `select execution_key, title from task.task where tenant_id = $1 and execution_key like '${noticeKey}'`,
        [a.tenantId],
      )
    ).rows as { execution_key: string; title: string }[];
    expect(made[0]?.title, "its title is the fixed code of the quiet poll, not the engine's").toBe(
      NEW_VISITS_CODE,
    );
    expect(made[0]?.execution_key, 'its key is per automation and day').toContain(a.workflowId);
    expect(made[0]?.execution_key.endsWith(`:${day()}`)).toBe(true);
    await poll(a, [visits.a?.[1] as string]);
    expect(await audits(a), 'the second poll of the day has its own audit row').toBe(2);
    expect(await tasks(a), 'but adds no second Task').toBe(1);
    // the other business: its own Task, and the first one is not touched
    expect(await tasks(other)).toBe(0);
    await poll(other, [visits.b?.[0] as string]);
    expect(await tasks(other), "the other business's own poll made its own Task").toBe(1);
    expect(await tasks(a), "and did not add to the first business's").toBe(1);
    // the next day: one more
    clock.advance(DAY);
    await poll(a, [visits.a?.[2] as string]);
    expect(await tasks(a), 'the next day has its own Task').toBe(2);
    // a paused automation: nothing, no audit row, no Task
    await root.query("update platform.workflow set status = 'paused' where id = $1", [a.workflowId]);
    const before = [await tasks(a), await audits(a)];
    await poll(a, [visits.a?.[2] as string]);
    expect([await tasks(a), await audits(a)], 'a paused automation says nothing').toEqual(before);
    // the Task carries a code and ids only: no visit, no person
    const everything = JSON.stringify(
      (await root.query('select * from task.task where tenant_id = $1', [a.tenantId])).rows,
    );
    for (const v of visits.a ?? []) expect(everything).not.toContain(v);
  }, 300_000);

  it('L3 an opening whose first try was undone says nothing of a Task it did not make; the opening that committed does', async () => {
    const make = async (label: string) => {
      const x = await closedOwing(label, [message('conf')], 's9'); // a later Setup that is not there: a notice
      clock.advance(8 * HOUR); // the reminder (6 hours ahead of the visit's 30) is over
      return x;
    };
    const tasksOf = (tenantId: string) =>
      count('task.task', tenantId, "execution_key like 'wf_setups_not_started:%:setup_not_found:%'");
    const first = await make('undone');
    const tool = buildToolRuntime(clock, 'undone-tool', first.c.tenantId);
    // the first try fails after the engine had its say: the database refuses the opening's own audit row
    await root.query(`create function public.m16b4_undo() returns trigger language plpgsql as
      $f$ begin raise exception 'm16b4 planted failure'; end $f$`);
    await root.query(`create trigger m16b4_undo before insert on platform.audit_log for each row
      when (new.action = 'tenant.reopening') execute function public.m16b4_undo()`);
    try {
      await expect(
        endMaintenance(t.db, {
          ...command(first.c.tenantId),
          acceptNotOnUnite: [],
          handOn: tool.runtime.workflow.handOn,
        }),
      ).rejects.toThrow();
    } finally {
      await root.query('drop trigger m16b4_undo on platform.audit_log');
      await root.query('drop function public.m16b4_undo()');
    }
    expect(tool.setupsNotStarted.length, 'the engine did raise the notice in the undone try').toBeGreaterThan(
      0,
    );
    expect(await tasksOf(first.c.tenantId), 'but its Task was undone with it').toBe(0);
    // what the tool may print is what is in the database: nothing
    const told = await tool.committedSetupsNotStarted(t.db, first.c.tenantId);
    expect(told).toEqual([]);
    expect(setupsNotStartedLines(told)).toEqual([]);
    // the second try finds the Setup after all (the owner put it back) and starts it: still nothing to say
    await root.query(
      `update platform.workflow_run set next_setup_id = 's2'
        where tenant_id = $1 and entity_id = $2 and setup_id = 's1'`,
      [first.c.tenantId, first.b],
    );
    const opened = await endMaintenance(t.db, {
      ...command(first.c.tenantId),
      acceptNotOnUnite: [],
      handOn: tool.runtime.workflow.handOn,
    });
    expect(opened.remindersPassed?.map((x) => x.stepId)).toEqual(['r1']);
    expect(await count('platform.workflow_run', first.c.tenantId, "setup_id = 's2'"), 'Setup 2 started').toBe(
      1,
    );
    expect(await tool.committedSetupsNotStarted(t.db, first.c.tenantId)).toEqual([]);

    // control: an opening that commits with the notice tells it, once, with the Task it made
    const kept = await make('kept');
    const tool2 = buildToolRuntime(clock, 'kept-tool', kept.c.tenantId);
    await endMaintenance(t.db, {
      ...command(kept.c.tenantId),
      acceptNotOnUnite: [],
      handOn: tool2.runtime.workflow.handOn,
    });
    const said2 = await tool2.committedSetupsNotStarted(t.db, kept.c.tenantId);
    expect(said2.map((x) => [x.workflowId, x.reason])).toEqual([[kept.c.workflowId, 'setup_not_found']]);
    expect(await tasksOf(kept.c.tenantId)).toBe(1);
    expect(setupsNotStartedLines(said2).join('\n')).toContain('The administrators have a Task');
    // and another business's list does not see it
    expect(await tool2.committedSetupsNotStarted(t.db, first.c.tenantId)).toEqual([]);
  }, 300_000);

  it('L4 after a pass at the opening, a leave-out and a restore, no run of a visit is left waiting on a send step; what is still due goes once', async () => {
    sync();
    const c = await clinic('send-step');
    // three reminders in Setup 1 and two in Setup 2, so that a pass lands between, on and after the due ones
    await storeBelow(c.workflowId, {
      setups: [
        setup('s1', [...reminder('a48', 48), ...reminder('a24', 24), ...reminder('a2', 2)]),
        setup('s2', [...reminder('b36', 36), ...reminder('b3', 3)]),
      ],
    });
    const [p1, p2, p3] = [await patient(c), await patient(c), await patient(c)];
    const visits = [await book(c, 60, p1), await book(c, 60, p2), await book(c, 60, p3)];
    const onASendStep = async (): Promise<string[]> => {
      const rows = (
        await root.query(
          `select r.id, r.setup_id, r.step_index, v.definition
             from platform.workflow_run r
             join platform.workflow_version v on v.workflow_id = r.workflow_id and v.version = r.workflow_version
            where r.tenant_id = $1 and r.state = 'waiting'`,
          [c.tenantId],
        )
      ).rows as { id: string; setup_id: string | null; step_index: number; definition: { setups: Json[] } }[];
      return rows
        .filter((r) => {
          const s = (r.definition.setups.find((x) => x.id === r.setup_id)?.steps ?? []) as Step[];
          return s[r.step_index]?.type === 'action';
        })
        .map((r) => `${r.setup_id}@${r.step_index}`);
    };
    // the visits' runs, from the event, before anything is lost
    expect(await onASendStep(), 'to begin with').toEqual([]);
    await loseAndRestore(c);
    expect(await onASendStep(), 'after the restore').toEqual([]);
    await setUp(c.tenantId, { leaveOut: [visits[2] as string] }); // a person to call: its reminders end
    expect(await onASendStep(), 'after the set-up with a leave-out').toEqual([]);
    clock.advance(30 * HOUR); // 30 hours closed: 48 and 36 hours before the visit are over, 24 hours before is not yet
    await open(c.tenantId);
    expect(await onASendStep(), 'after the opening, which passed some reminders').toEqual([]);
    // every visit still due is reminded once per reminder, and a run is never on a send step on the way
    for (let h = 0; h < 40; h++) {
      await live(1);
      expect(await onASendStep(), `hour ${h + 1} after the opening`).toEqual([]);
    }
    for (const p of [p1, p2])
      expect(sentTo(c, p), 'the three still due (24, 3 and 2 hours before) went once each').toBe(3);
    expect(sentTo(c, p3), 'the person given to be called is sent nothing').toBe(0);
  }, 300_000);
});
