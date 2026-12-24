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
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowVisits } from '../src/app/workflow-visits.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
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
    await book(c, 100, first);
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
    // nothing else is named as going on
    expect(reminderLines(r, clock.now()).filter((l) => l.includes('s3'))).toHaveLength(1);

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
