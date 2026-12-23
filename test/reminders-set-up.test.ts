// M12-02c (PADR-058 D 4, PADR-051, 062): the reminders of a restored or moved clinic are set up again before it opens. Written from
// the task's criteria (docs/build/TASKS-M12.md, M12-02c). Real PostgreSQL 18, the real export, restore, move, worker pools, workflow
// engine and send path; only WhatsApp is the simulator, and what it was asked to send is counted per patient. Synthetic data only
// (range 97150000xxxx, .invalid); time from the TestClock. "Not sent" is never asserted alone: another patient of the same clinic, on
// the same clock, is reminded.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  recordConsent,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { createConnection } from '../src/modules/integration/connections.ts';
import { publishWorkflow, type Step } from '../src/platform/automation/engine.ts';
import { cancelBooking, createBooking, rescheduleBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { countWaiting } from '../src/platform/export/core.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { holdDeliveryNotice } from '../src/platform/inbound/delivery-notice.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  optOut,
  registerTemplate,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import {
  armBackfill,
  backfillPreview,
  confirmOldSenderOff,
  type NotificationCtx,
  setNotificationConfig,
  switchNotificationOn,
} from '../src/platform/notifications/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import {
  cancelMove,
  type ReminderLine,
  readUniteBeforeReopen,
  reminderLines,
  restoreTenant,
  type SetUpRemindersInput,
  setUpReminders,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { endMaintenance, reactivate, startMaintenance, suspend } from '../src/platform/tenancy/lifecycle.ts';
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
const stop = (tenantId: string, p: Pick<Patient, 'pointId'>, kind: 'opt_in' | 'opt_out' = 'opt_out') =>
  t.db.withTenant(tenantId, (tx) =>
    recordConsent(ctxOf(tx), {
      contactPointId: p.pointId,
      channel: 'whatsapp',
      purpose: 'transactional',
      kind,
      source: 'staff',
    }),
  );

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
const open = (tenantId: string, acceptNotOnUnite: string[] = []) =>
  endMaintenance(t.db, { ...command(tenantId), acceptNotOnUnite });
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
  setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry }), {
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
/** a WhatsApp message reaches the clinic, and nothing processes it; its inbox id */
async function writes(c: Clinic, from: string): Promise<string> {
  const { route_id: routeId } = (
    await root.query('select route_id from inbound.whatsapp_connection where id = $1', [c.connectionId])
  ).rows[0];
  const vendorEventId = `wamid.synthetic-${uuidv7()}`;
  await t.db.withTenant(c.tenantId, (tx) =>
    storeInboxEntry(tx, {
      routeId,
      system: 'gallabox',
      vendorEventId,
      eventType: 'message',
      payload: {
        id: `m-${uuidv7()}`,
        accountId: 'acc',
        channelId: 'chan',
        contact: { name: 'Synthetic' },
        whatsapp: { from, type: 'text', text: { body: 'hello' }, time: clock.now().toISOString() },
      },
    }),
  );
  return (await root.query('select id from inbound.inbox where vendor_event_id = $1', [vendorEventId]))
    .rows[0].id;
}
/** WhatsApp says in maintenance what became of a message of ours; as the webhook keeps it. The inbox id */
async function told(c: Clinic, attemptId: string, status: 'failed' | 'delivered'): Promise<string> {
  const a = (
    await root.query(
      `select a.provider_message_id, w.route_id from inbound.message_attempt a
         join inbound.whatsapp_connection w on w.id = a.connection_id where a.id = $1 and a.tenant_id = $2`,
      [attemptId, c.tenantId],
    )
  ).rows[0];
  return t.db.withTenant(c.tenantId, async (tx) => {
    const n = {
      attemptId,
      connectionId: c.connectionId,
      providerMessageId: a.provider_message_id as string,
      status,
      failureCodes: [131026],
      at: clock.now(),
    };
    const { id } = await holdDeliveryNotice(tx, clock, a.route_id, n);
    await enqueueInboxProcessing(tx, registry, clock, id, uuidv7());
    return id;
  });
}
/** the database, with one of its two ways in replaced */
const dbWith = (over: Partial<Record<'withTenant' | 'withProvisioner', unknown>>): typeof t.db =>
  new Proxy(t.db, {
    get: (db, key) => {
      if (key in over) return over[key as keyof typeof over];
      const real = Reflect.get(db, key) as unknown;
      return typeof real === 'function' ? real.bind(db) : real;
    },
  });
/** an opening that wrote its mark and stopped before the clinic was open */
const stopsBeforeOpen = () => {
  const modeOf = async (tx: TenantTx, id: string) =>
    (await sql<{ mode: string }>`select mode from platform.tenant where id = ${id}`.execute(tx.db)).rows[0]
      ?.mode;
  return dbWith({
    withProvisioner: (id: string, fn: (tx: TenantTx) => Promise<unknown>) =>
      t.db.withProvisioner(id, async (tx) => {
        const before = await modeOf(tx, id);
        const r = await fn(tx);
        if ((await modeOf(tx, id)) !== before) throw new Error('the host stopped');
        return r;
      }),
  });
};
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
const insert = async (table: string, row: Record<string, unknown>): Promise<string> => {
  const full: Record<string, unknown> = { id: uuidv7(), ...row };
  const cols = Object.keys(full);
  await wipe.query(
    `insert into ${table} (${cols.join(', ')}) values (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(full),
  );
  return String(full.id);
};
/** a message an automation asked for, as the send path stores it */
async function attempted(
  c: Clinic,
  bookingId: string,
  p: Patient,
  status: string,
  o: { forTime?: Date; category?: string } = {},
): Promise<string> {
  const b = (
    await root.query(
      `select b.starts_at, a.id from platform.booking b join platform.booking_attendee a on a.booking_id = b.id
        where b.id = $1 and b.tenant_id = $2 and a.contact_id = $3`,
      [bookingId, c.tenantId, p.id],
    )
  ).rows[0];
  const start = (o.forTime ?? new Date(b.starts_at)).toISOString();
  return insert('inbound.message_attempt', {
    tenant_id: c.tenantId,
    connection_id: c.connectionId,
    location_id: c.loc,
    booking_id: bookingId,
    category: o.category ?? 'transactional',
    status,
    recipient_hash: randomBytes(16).toString('hex'),
    provider_message_id: status === 'failed' ? null : `provider-${++seq}`,
    workflow_id: c.workflowId,
    idempotency_key: `${uuidv7()}|send|${start}|${b.id}@${start}`,
    created_at: clock.now(),
    updated_at: clock.now(),
  });
}

// ====================================================================================================================================
describe('a message of the clinic that did not arrive, said in maintenance (M12-02d)', () => {
  const tasks = (tenantId: string, attemptId: string) =>
    count('task.task', tenantId, `execution_key = 'message_failed:${attemptId}'`);

  it('restored in place: it makes its one Task when the clinic is open', async () => {
    const c = await clinic('failed-in-place');
    const p = await patient(c);
    const b = await book(c, 48, p);
    const attempt = await attempted(c, b, p, 'sent');
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await told(c, attempt, 'failed');
    await lose(c.tenantId);
    await restore(c, exportId);
    await readUnite(c.tenantId);
    await setUp(c.tenantId);
    await drain();
    expect(await tasks(c.tenantId, attempt)).toBe(0);
    await open(c.tenantId);
    await drain();
    await drain();
    expect(await tasks(c.tenantId, attempt)).toBe(1);
  }, 60_000);

  it('moved: its visit is on the call list, one without a coming visit is named, others are not; one that comes after the step stops the opening', async () => {
    const c = await clinic('failed-moved', [message('confirm'), ...reminder('send', 2)]);
    const names = ['failed', 'arrived', 'advert', 'gone', 'late'] as const;
    const who = {} as Record<(typeof names)[number], Patient>;
    const visit = {} as Record<(typeof names)[number], string>;
    const attempt = {} as Record<(typeof names)[number], string>;
    for (const x of names) {
      who[x] = await patient(c);
      visit[x] = await book(c, 48, who[x]);
      // the first one is the confirmation that really went out; its reminder is still ahead
      attempt[x] =
        x === 'failed'
          ? (await root.query('select id from inbound.message_attempt where booking_id = $1', [visit[x]]))
              .rows[0].id
          : await attempted(c, visit[x], who[x], 'sent', x === 'advert' ? { category: 'deferrable' } : {});
    }
    await t.db.withTenant(c.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: events() }, { bookingId: visit.gone, reason: 'synthetic' }),
    );
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await told(c, attempt.failed, 'failed');
    await told(c, attempt.arrived, 'delivered');
    await told(c, attempt.advert, 'failed');
    const gone = await told(c, attempt.gone, 'failed');
    // it is no message of a patient, so it is not counted as one
    expect((await t.db.withTenant(c.tenantId, countWaiting)).whatsapp).toBe(0);
    const n = await arrived(c, exportId);
    expect(await codeOf(setUp(n.tenantId))).toBe('messages_not_accepted');
    const r = await setUp(n.tenantId, { acceptUnprocessedMessages: 1 });
    const failed = 'call message_failed_in_old_clinic';
    expect(said(r.lines, visit.failed).sort()).toEqual([failed, 'set_up set_up']);
    for (const x of ['arrived', 'advert', 'late'] as const)
      expect(said(r.lines, visit[x])).not.toContain(failed);
    expect(r.untied).toEqual([gone]);
    expect(r.untiedFailed).toEqual([{ id: gone, bookingId: visit.gone }]);
    expect(reminderLines(r, clock.now()).join('\n')).toContain(`${gone}  a message of the clinic`);

    const late = await told(c, attempt.late, 'failed');
    const refused = await open(n.tenantId).catch((e) => e);
    expect([refused.code, refused.ids]).toEqual(['messages_since_reminders', [late]]);
    const again = await setUp(n.tenantId, { acceptUnprocessedMessages: 1 });
    expect(said(again.lines, visit.late)).toContain(failed);
    // one that cannot be read is not passed over: a person looks at it
    await wipe.query('update inbound.inbox set payload = \'{"delivery_notice": {}}\' where id = $1', [gone]);
    const unreadable = await setUp(n.tenantId, { confirm: false });
    expect([unreadable.untied, unreadable.untiedFailed]).toEqual([[gone], []]);
    await open(n.tenantId);
    // the call is about the confirmation; the later reminder of the same visit goes out all the same, once
    await live(48);
    expect([sentTo(c, who.failed), sentTo(n, who.failed)]).toEqual([1, 1]);
    // the old clinic stays closed: nothing was made of them there
    expect(await count('task.task', c.tenantId, "execution_key like 'message_failed:%'")).toBe(0);
  }, 60_000);
});

// ====================================================================================================================================
describe('a clinic restored in place', () => {
  it('each patient is reminded once, on time, with no event and no second confirmation; it does not open before the step ran; a second and a parallel run set nothing up twice; stopped before its end it wrote nothing', async () => {
    const c = await clinic('in-place', [message('confirm'), ...reminder('send', 2)]);
    const [p, later] = [await patient(c), await patient(c)];
    const b = await book(c, 30, p);
    const b2 = await book(c, 50, later);
    expect(sentTo(c, p)).toBe(1); // the confirmation
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await lose(c.tenantId);
    await restore(c, exportId);
    expect(await count('platform.workflow_run', c.tenantId, "state = 'waiting'")).toBe(0);

    expect(await codeOf(setUp(c.tenantId))).toBe('unite_not_read');
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up');
    await readUnite(c.tenantId);
    const refused = await open(c.tenantId).catch((e) => e);
    expect([refused.code, refused.ids]).toEqual(['reminders_not_set_up', [b, b2]]);

    const before = await count('platform.audit_log', c.tenantId);
    const dry = await setUp(c.tenantId, { confirm: false });
    expect(dry).toMatchObject({ dryRun: true, started: 2 });
    expect(dry.exportRequestedAt).not.toBeNull();
    expect(await count('platform.audit_log', c.tenantId)).toBe(before);
    expect(await count('platform.workflow_run', c.tenantId, "state = 'waiting'")).toBe(0);
    // stopped after the runs were written, before the end
    const stopped = setUpRemindersDeps({ db: t.db, clock, registry });
    await expect(
      setUpReminders(
        {
          ...stopped,
          db: new Proxy(t.db, {
            get: (db, key) =>
              key !== 'withTenant'
                ? (Reflect.get(db, key) as () => unknown).bind(db)
                : (id: string, fn: (tx: TenantTx) => Promise<unknown>, o?: object) =>
                    db.withTenant(
                      id,
                      async (tx) => {
                        const r = await fn(tx);
                        if (o) throw new Error('the host stopped');
                        return r;
                      },
                      o as never,
                    ),
          }),
        },
        { tenantId: c.tenantId, confirm: true, ...OPS },
      ),
    ).rejects.toThrow('the host stopped');
    expect(await count('platform.workflow_run', c.tenantId, "state = 'waiting'")).toBe(0);
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up');

    const eventsBefore = await count('platform.business_event', c.tenantId);
    const both = await Promise.all([setUp(c.tenantId), setUp(c.tenantId)]);
    expect(both.map((r) => r.started).sort()).toEqual([0, 2]);
    for (const r of both) expect(['set_up set_up', 'nothing already_waiting']).toContain(said(r.lines, b)[0]);
    expect((await setUp(c.tenantId)).started).toBe(0);
    expect(await count('platform.business_event', c.tenantId)).toBe(eventsBefore);
    expect(sentTo(c, p)).toBe(1); // nothing before the clinic is open
    await open(c.tenantId);
    await live(27);
    expect(sentTo(c, p)).toBe(1);
    await live(1);
    expect(sentTo(c, p)).toBe(2); // two hours before the visit
    // a visit that is moved takes the new run with it
    await t.db.withTenant(c.tenantId, (tx) =>
      rescheduleBooking(tx, { clock, events: events() }, { bookingId: b2, startsAt: at(40) }),
    );
    await live(37);
    expect(sentTo(c, later)).toBe(1);
    await live(6);
    expect([sentTo(c, p), sentTo(c, later)]).toEqual([2, 2]);
  }, 120_000);

  it('two reminders: the one whose time passed is not sent late, the later one goes; a time that passes between the step and the opening is not sent either, and is named', async () => {
    const c = await clinic('two', [...reminder('day', 24), ...reminder('soon', 3)]);
    const [p, q] = [await patient(c), await patient(c)];
    const b = await book(c, 41, p);
    const b2 = await book(c, 26, q);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await lose(c.tenantId);
    clock.advance(11 * HOUR); // b2: 24 h before was 9 hours ago
    await restore(c, exportId);
    await readUnite(c.tenantId);
    const r = await setUp(c.tenantId);
    expect(said(r.lines, b)).toEqual(['set_up set_up', 'set_up set_up']);
    expect(said(r.lines, b2)).toEqual(['call time_passed', 'set_up set_up']);
    clock.advance(13 * HOUR); // b: 24 h before was 7 hours ago; b2: 3 h before was an hour ago
    const opened = await open(c.tenantId);
    expect(opened.remindersPassed?.map((x) => [x.bookingId, x.stepId]).sort()).toEqual(
      [
        [b, 'day'],
        [b2, 'soon'],
      ].sort(),
    );
    await live(1);
    expect([sentTo(c, p), sentTo(c, q)]).toEqual([0, 0]);
    await live(15);
    expect([sentTo(c, p), sentTo(c, q)]).toEqual([1, 0]);
  }, 60_000);

  it('every case of the table: the group and the reason, and who gets a message in the end', async () => {
    const c = await clinic('table');
    const names = [
      'ok',
      'sent',
      'oldTime',
      'failed',
      'noPhone',
      'stopped',
      'leftOut',
      'slot',
      'item',
      'soon',
      'rebooked',
      'otherLoc',
    ] as const;
    const who = {} as Record<(typeof names)[number], Patient>;
    const visit = {} as Record<(typeof names)[number], string>;
    for (const n of names) {
      who[n] = await patient(c);
      visit[n] = await book(c, n === 'soon' ? 3 : 48, who[n]);
    }
    const [g1, g2, h1, h2] = [await patient(c), await patient(c), await patient(c), await patient(c)];
    const partly = await book(c, 48, g1, g2);
    const some = await book(c, 48, h1, h2);
    const past = await book(c, 1, await patient(c));
    const off = await book(c, 48, await patient(c));
    await t.db.withTenant(c.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: events() }, { bookingId: off, reason: 'synthetic' }),
    );
    await drain();
    const exportId = await takeExport(c);
    const chair = (
      await root.query('select resource_id from platform.booking_resource where booking_id = $1', [
        visit.slot,
      ])
    ).rows[0].resource_id as string;
    await lose(c.tenantId);
    // before the clinic is closed, another patient gets the time of a lost visit; the real load (M12-06a) marks that visit
    const taker = await patient(c);
    const taken = await bookIn(c, chair, 48, taker);
    await enter(c.tenantId);
    clock.advance(2 * HOUR);
    await restore(c, exportId);
    await readUnite(c.tenantId);
    // what happened to these visits
    await attempted(c, visit.sent, who.sent, 'failed');
    await attempted(c, visit.sent, who.sent, 'delivered');
    await attempted(c, visit.oldTime, who.oldTime, 'read', { forTime: at(90) });
    await attempted(c, visit.failed, who.failed, 'failed');
    await attempted(c, partly, g1, 'sent');
    await wipe.query('delete from contact.contact_point_link where contact_id = any($1)', [
      [who.noPhone.id, h2.id],
    ]);
    await stop(c.tenantId, who.stopped);
    await wipe.query('update platform.booking set rebooked_booking_id = $2 where id = $1', [
      visit.rebooked,
      visit.ok,
    ]);
    const loc2 = uuidv7();
    await root.query(
      `insert into platform.location (tenant_id, id, name, country_code, time_zone, phone_country, created_at)
       select tenant_id, $2, 'Second', country_code, time_zone, phone_country, created_at from platform.location where id = $1`,
      [c.loc, loc2],
    );
    await wipe.query('update platform.booking set location_id = $2 where id = $1', [visit.otherLoc, loc2]);
    await insert('platform.sync_attention_item', {
      tenant_id: c.tenantId,
      unite_connection_id: uuidv7(),
      location_id: c.loc,
      kind: 'needs_attention',
      appointment_id: `appt-${++seq}`,
      booking_id: visit.item,
      created_at: clock.now(),
      updated_at: clock.now(),
    });

    const stranger = await clinic('stranger');
    const other = await patient(stranger);
    const theirs = await book(stranger, 48, other);
    expect(await codeOf(setUp(c.tenantId, { leaveOut: [visit.leftOut, theirs] }))).toBe('unknown_booking');
    const r = await setUp(c.tenantId, { leaveOut: [visit.leftOut] });
    const got = Object.fromEntries(names.map((n) => [n, said(r.lines, visit[n])]));
    expect(got).toEqual({
      ok: ['set_up set_up'],
      sent: ['nothing already_sent'],
      oldTime: ['call sent_for_old_time'],
      failed: ['call outcome_not_known'],
      noPhone: ['call contact_not_usable'],
      stopped: ['call contact_not_usable'],
      leftOut: ['call left_out'],
      slot: ['call slot_taken'],
      item: ['call unite_item_open'],
      soon: ['call time_passed'],
      rebooked: ['nothing rebooked'],
      otherLoc: ['call no_connection'],
    });
    expect(said(r.lines, partly)).toEqual(['call partly_sent']);
    expect(said(r.lines, some)).toEqual(['set_up set_up', 'call some_contacts_not_usable']);
    // the visit that took the time was made here after the export: its own reminder still waits
    expect(said(r.lines, taken)).toEqual(['nothing already_waiting']);
    for (const id of [past, off, theirs]) expect(said(r.lines, id)).toEqual([]);
    // the list names nobody
    const text = reminderLines(r, clock.now()).join('\n');
    expect(text).toContain(visit.slot);
    expect(text).not.toMatch(/Synthetic|97150000/);
    for (const p of Object.values(who)) expect(text).not.toContain(p.id);
    // remembered: the second run is not told again
    expect(said((await setUp(c.tenantId)).lines, visit.leftOut)).toEqual(['call left_out']);

    await open(c.tenantId);
    await live(48);
    for (const n of names) expect([n, sentTo(c, who[n])]).toEqual([n, n === 'ok' ? 1 : 0]);
    expect(sentTo(c, taker)).toBe(1);
    expect([g1, g2, h1, h2].map((p) => sentTo(c, p))).toEqual([0, 0, 1, 0]);
    expect(sentTo(stranger, other)).toBe(1); // the clinic next door is reminded as always, once
  }, 120_000);

  it('a paused, an archived and a changed automation: no active one is said once per visit; a new version starts under its own number; one that cannot start in the middle is on the list', async () => {
    const c = await clinic('workflows');
    const p = await patient(c);
    const b = await book(c, 48, p);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await lose(c.tenantId);
    await restore(c, exportId);
    await readUnite(c.tenantId);
    await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
    expect(said((await setUp(c.tenantId, { confirm: false })).lines, b)).toEqual([
      'call no_reminder_workflow',
    ]);
    await root.query("update platform.workflow set status = 'active' where id = $1", [c.workflowId]);
    // a Location without its settings: the message would stop at its time, so it is not promised
    const kept = (
      await wipe.query('delete from platform.location_locale where tenant_id = $1 returning *', [c.tenantId])
    ).rows[0];
    expect(said((await setUp(c.tenantId, { confirm: false })).lines, b)).toEqual([
      'call no_location_settings',
    ]);
    await wipe.query(
      'insert into platform.location_locale select * from jsonb_populate_record(null::platform.location_locale, $1)',
      [JSON.stringify(kept)],
    );
    await publish(c, 'Asks first', [
      { id: 'wait_a', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -5 * HOUR },
      { id: 'pause', type: 'wait', durationMs: HOUR },
      message('odd'),
    ]);
    expect((await setUp(c.tenantId)).lines.map((l) => `${l.group} ${l.reason}`).sort()).toEqual([
      'call cannot_be_set_up',
      'set_up set_up',
    ]);
    // a later load ends nothing that waits here; the same run goes on, and the step must be run again
    await restore(c, exportId);
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up');
    await readUnite(c.tenantId);
    expect((await setUp(c.tenantId)).started).toBe(0);
    await readUnite(c.tenantId);
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up'); // a read after it
    await setUp(c.tenantId);
    // lost and loaded once more: the new run was not in the export, so it is started under the same key as before
    await lose(c.tenantId);
    await restore(c, exportId);
    await readUnite(c.tenantId);
    expect((await setUp(c.tenantId)).started).toBe(1);
    await open(c.tenantId);
    await live(47);
    expect(sentTo(c, p)).toBe(1);
  }, 120_000);

  it('a message type switched on with a backfill after the restore: the preview equals what is armed; who was told, left to a person, or lost the time is not reminded, the rest once', async () => {
    const c = await clinic('backfill');
    await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
    const list = [await patient(c), await patient(c), await patient(c), await patient(c)] as const;
    const [free, told, out, slot] = list;
    const visits: string[] = [];
    for (const p of list) visits.push(await book(c, 72, p));
    const type = 'reminder';
    const nctx = (tx: TenantTx): NotificationCtx => ({
      tx,
      clock,
      access: accessOf(tx, c.member),
      actor: c.member,
      correlationId: uuidv7(),
    });
    await t.db.withTenant(c.tenantId, async (tx) => {
      await setNotificationConfig(nctx(tx), type, {
        templateName: 'appointment_reminder',
        templateLanguage: 'en',
        locationIds: [],
      });
      await confirmOldSenderOff(nctx(tx), type);
      await switchNotificationOn(nctx(tx), type, { startAt: clock.now() });
    });
    const wf = (
      await root.query('select id from platform.workflow where tenant_id = $1 and system_type = $2', [
        c.tenantId,
        type,
      ])
    ).rows[0].id as string;
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await restore(c, exportId);
    await readUnite(c.tenantId);
    await attempted({ ...c, workflowId: wf }, visits[1] as string, told, 'delivered');
    await wipe.query(
      `update platform.resource_occupancy set overbooked = true, overbook_reason = 'restored_slot_taken'
        where booking_resource_id in (select id from platform.booking_resource where booking_id = $1)`,
      [visits[3]],
    );
    const r = await setUp(c.tenantId, { leaveOut: [visits[2] as string] });
    expect(visits.map((v) => said(r.lines, v)[0])).toEqual([
      'set_up set_up',
      'nothing already_sent',
      'call left_out',
      'call slot_taken',
    ]);
    // as if nothing had been set up: the backfill alone
    await wipe.query("delete from platform.workflow_run where tenant_id = $1 and state = 'waiting'", [
      c.tenantId,
    ]);
    await open(c.tenantId);
    const [preview, armed] = await t.db.withTenant(c.tenantId, async (tx) => [
      await backfillPreview(tx, type, clock.now()),
      await armBackfill(nctx(tx), type, { registry }),
    ]);
    expect([preview?.bookings, armed?.armed]).toEqual([1, 1]);
    expect(
      (
        await root.query(
          "select data->'left_out' as n from platform.audit_log where tenant_id = $1 and action = 'notification_type.backfill_armed'",
          [c.tenantId],
        )
      ).rows,
    ).toEqual([{ n: 3 }]);
    // the marked visit cannot be moved; cancelled and booked again it is reminded like any other
    await expect(
      t.db.withTenant(c.tenantId, (tx) =>
        rescheduleBooking(
          tx,
          { clock, events: events() },
          { bookingId: visits[3] as string, startsAt: at(80) },
        ),
      ),
    ).rejects.toMatchObject({ extra: { errors: [{ code: 'overbooked_cannot_move' }] } });
    await t.db.withTenant(c.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: events() }, { bookingId: visits[3] as string, reason: 'synthetic' }),
    );
    await book(c, 76, slot);
    await live(76);
    expect([free, told, out, slot].map((p) => sentTo(c, p))).toEqual([1, 0, 0, 1]);
  }, 120_000);

  it('an ordinary maintenance asks for nothing, and the step has nothing to do in it', async () => {
    const c = await clinic('ordinary');
    await book(c, 48, await patient(c));
    await enter(c.tenantId);
    expect(await codeOf(setUp(c.tenantId))).toBe('nothing_to_set_up');
    expect(await open(c.tenantId)).not.toHaveProperty('remindersPassed');
    expect(await codeOf(setUp(c.tenantId))).toBe('not_in_maintenance');
  });
});

describe('a moved clinic', () => {
  it('suspended is refused; reactivated, one reminder is sent there; after the move nobody gets a second one, and a later switch-on knows it from the old clinic', async () => {
    const c = await clinic('sent-there');
    await root.query("update platform.tenant set clinic_phone = '+97145550142' where id = $1", [c.tenantId]);
    const [p, q] = [await patient(c), await patient(c)];
    const b = await book(c, 5, p);
    const b2 = await book(c, 30, q);
    const exportId = await takeExport(c);
    await suspend(t.db, command(c.tenantId));
    expect(await codeOf(move(c, exportId, await target()))).toBe('source_suspended');
    await reactivate(t.db, command(c.tenantId));
    await live(3); // its reminder goes out here, after the export
    expect(sentTo(c, p)).toBe(1);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    const r = await setUp(n.tenantId);
    expect([said(r.lines, b), said(r.lines, b2)]).toEqual([['nothing already_sent'], ['set_up set_up']]);
    expect(
      await count(
        'platform.audit_log',
        n.tenantId,
        `action = 'workflow.sent_in_old_clinic' and data->'bookings' ? '${b}'`,
      ),
    ).toBe(1);
    await open(n.tenantId);
    await live(28);
    expect([sentTo(c, p), sentTo(n, p)]).toEqual([1, 0]);
    expect([sentTo(c, q), sentTo(n, q)]).toEqual([0, 1]);
  }, 120_000);

  it('what happened in the old clinic after the export: cancelled, moved and new visits, opt-outs and unread messages; the opt-out keeps its time, and a later yes here wins', async () => {
    const c = await clinic('after-export');
    const names = ['kept', 'cancelled', 'moved', 'stopped', 'yes', 'wrote'] as const;
    const who = {} as Record<(typeof names)[number], Patient>;
    const visit = {} as Record<(typeof names)[number], string>;
    for (const x of names) {
      who[x] = await patient(c);
      visit[x] = await book(c, 60, who[x]);
    }
    const thread = await insert('inbound.whatsapp_conversation', {
      tenant_id: c.tenantId,
      connection_id: c.connectionId,
      contact_wa_id: 'synthetic-user-1',
      sender_kind: 'provider_user',
      last_inbound_at: clock.now(),
      window_expires_at: at(24),
      created_at: clock.now(),
      updated_at: clock.now(),
    });
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    await t.db.withTenant(c.tenantId, async (tx) => {
      await cancelBooking(
        tx,
        { clock, events: events() },
        { bookingId: visit.cancelled, reason: 'synthetic' },
      );
      await rescheduleBooking(tx, { clock, events: events() }, { bookingId: visit.moved, startsAt: at(80) });
    });
    const fresh = await book(c, 60, who.kept);
    const no = await stop(c.tenantId, who.stopped);
    const no2 = await stop(c.tenantId, who.yes);
    const newcomer = await patient(c);
    const unknown = await stop(c.tenantId, newcomer);
    await wipe.query(
      'update inbound.whatsapp_conversation set opted_out = true, opted_out_at = $2 where id = $1',
      [thread, clock.now()],
    );
    const route = (
      await root.query('select route_id from inbound.whatsapp_connection where id = $1', [c.connectionId])
    ).rows[0].route_id as string;
    const wrote = async (from: string) =>
      t.db.withTenant(c.tenantId, (tx) =>
        storeInboxEntry(tx, {
          routeId: route,
          system: 'gallabox',
          vendorEventId: `wamid.synthetic-${uuidv7()}`,
          eventType: 'message',
          payload: {
            id: `m-${uuidv7()}`,
            accountId: 'acc',
            channelId: 'chan',
            contact: { name: 'Synthetic' },
            whatsapp: { from, type: 'text', text: { body: 'hello' }, time: clock.now().toISOString() },
          },
        }),
      );
    await wrote(who.wrote.digits);
    await wrote('971500009999');
    const stoppedAt = clock.now();
    await enter(c.tenantId);

    const n = await arrived(c, exportId);
    clock.advance(HOUR);
    await stop(n.tenantId, who.yes, 'opt_in');
    for (const wrong of [undefined, 0, 2])
      expect(
        await codeOf(setUp(n.tenantId, wrong === undefined ? {} : { acceptUnprocessedMessages: wrong })),
      ).toBe('messages_not_accepted');
    expect(await count('platform.workflow_run', n.tenantId, "state = 'waiting'")).toBe(0);
    const dry = await setUp(n.tenantId, { confirm: false });
    expect(dry.untied).toHaveLength(1);
    const r = await setUp(n.tenantId, { acceptUnprocessedMessages: 1 });
    expect(Object.fromEntries(names.map((x) => [x, said(r.lines, visit[x])]))).toEqual({
      kept: ['set_up set_up'],
      cancelled: ['call changed_in_old_clinic'],
      moved: ['call changed_in_old_clinic'],
      stopped: ['call contact_not_usable'],
      yes: ['set_up set_up'],
      wrote: ['call message_waiting'],
    });
    expect(said(r.lines, fresh)).toEqual(['call only_in_old_clinic']);
    expect(r.optOuts.unmatched).toEqual([unknown.id]);
    const copied = await root.query(
      'select id, recorded_at from contact.consent where tenant_id = $1 and id = any($2) order by id',
      [n.tenantId, [no.id, no2.id]],
    );
    expect(copied.rows).toEqual([no.id, no2.id].sort().map((id) => ({ id, recorded_at: stoppedAt })));
    expect((await setUp(n.tenantId, { acceptUnprocessedMessages: 1 })).optOuts.copied).toBe(0);

    await open(n.tenantId);
    await live(80);
    for (const x of names) expect([x, sentTo(n, who[x])]).toEqual([x, ['kept', 'yes'].includes(x) ? 1 : 0]);
    expect(names.map((x) => sentTo(c, who[x])).every((k) => k === 0)).toBe(true);
  }, 120_000);

  it('people changed in the old clinic after the export: no automatic reminder; an erased person is never to be contacted, a new number is looked up there; a waiting reminder of such a visit ends', async () => {
    const c = await clinic('people');
    const names = [
      'same',
      'erased',
      'number',
      'primary',
      'noNumber',
      'held',
      'merged',
      'otherPerson',
      'otherPlace',
      'cancelledErased',
      'movedNumber',
    ] as const;
    const who = {} as Record<(typeof names)[number], Patient>;
    const visit = {} as Record<(typeof names)[number], string>;
    for (const x of names) {
      who[x] = await patient(c);
      visit[x] = await book(c, 60, who[x]);
    }
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    // made there after the export, by somebody who was erased there later
    const gone = await patient(c);
    const theirs = await book(c, 60, gone);
    const erase = async (...ids: string[]) => {
      await wipe.query("update contact.contact set status = 'erased' where id = any($1) and tenant_id = $2", [
        ids,
        c.tenantId,
      ]);
      await wipe.query(
        'delete from contact.contact_point_link where contact_id = any($1) and tenant_id = $2',
        [ids, c.tenantId],
      );
    };
    await erase(who.erased.id, who.cancelledErased.id, gone.id);
    const renumber = (p: Patient, value: string) =>
      wipe.query('update contact.contact_point set value = $2 where id = $1 and tenant_id = $3', [
        p.pointId,
        value,
        c.tenantId,
      ]);
    await renumber(who.number, '+971500009991');
    await renumber(who.movedNumber, '+971500009992');
    await t.db.withTenant(c.tenantId, async (tx) => {
      await addContactPoint(ctxOf(tx), who.primary.id, {
        kind: 'phone',
        value: '+971500009993',
        primary: true,
      });
      await cancelBooking(
        tx,
        { clock, events: events() },
        { bookingId: visit.cancelledErased, reason: 'synthetic' },
      );
      await rescheduleBooking(
        tx,
        { clock, events: events() },
        { bookingId: visit.movedNumber, startsAt: at(80) },
      );
    });
    await wipe.query('delete from contact.contact_point_link where contact_id = $1 and tenant_id = $2', [
      who.noNumber.id,
      c.tenantId,
    ]);
    await insert('platform.retention_hold', {
      tenant_id: c.tenantId,
      entity_type: 'contact',
      record_id: who.held.id,
      reason: 'dispute',
      review_on: '2027-06-01',
      placed_at: clock.now(),
    });
    await wipe.query(
      "update contact.contact set status = 'merged', merged_into = $2 where id = $1 and tenant_id = $3",
      [who.merged.id, who.same.id, c.tenantId],
    );
    await wipe.query(
      'update platform.booking_attendee set contact_id = $2 where booking_id = $1 and tenant_id = $3',
      [visit.otherPerson, who.same.id, c.tenantId],
    );
    const loc2 = uuidv7();
    await root.query(
      `insert into platform.location (tenant_id, id, name, country_code, time_zone, phone_country, created_at)
       select tenant_id, $2, 'Second', country_code, time_zone, phone_country, created_at from platform.location
        where id = $1 and tenant_id = $3`,
      [c.loc, loc2, c.tenantId],
    );
    await wipe.query('update platform.booking set location_id = $2 where id = $1 and tenant_id = $3', [
      visit.otherPlace,
      loc2,
      c.tenantId,
    ]);
    await enter(c.tenantId);

    const n = await arrived(c, exportId);
    const r = await setUp(n.tenantId);
    expect(Object.fromEntries(names.map((x) => [x, said(r.lines, visit[x])]))).toEqual({
      same: ['set_up set_up'],
      erased: ['call person_erased_in_old_clinic'],
      number: ['call number_changed_in_old_clinic'],
      primary: ['call number_changed_in_old_clinic'],
      noNumber: ['call number_changed_in_old_clinic'],
      held: ['call person_changed_in_old_clinic'],
      merged: ['call person_changed_in_old_clinic'],
      otherPerson: ['call changed_in_old_clinic'],
      otherPlace: ['call changed_in_old_clinic'],
      cancelledErased: ['call person_erased_in_old_clinic'], // not a second line that says to ask or call
      movedNumber: ['call number_changed_in_old_clinic', 'call changed_in_old_clinic'],
    });
    expect(said(r.lines, theirs)).toEqual(['call person_erased_in_old_clinic']);
    const text = reminderLines(r, clock.now()).join('\n');
    expect(text).toMatch(/person_erased_in_old_clinic: .*do NOT contact/);
    expect(text).toMatch(/number_changed_in_old_clinic: .*look it up in the old clinic/);
    expect(text).not.toMatch(/Synthetic|97150000/);
    await open(n.tenantId);
    await live(62);
    for (const x of names) expect([x, sentTo(n, who[x])]).toEqual([x, x === 'same' ? 1 : 0]);
    expect(n.channel.controls.messages).toHaveLength(1);
  }, 120_000);

  it('a STOP after the export, on the thread of a patient with a visit: in the new clinic before it opens; no marketing message, and the reminder still goes, once', async () => {
    const c = await clinic('stop-word');
    const [p, q] = [await patient(c), await patient(c)];
    for (const x of [p, q]) {
      await book(c, 48, x);
      await insert('inbound.whatsapp_conversation', {
        tenant_id: c.tenantId,
        connection_id: c.connectionId,
        contact_wa_id: x.digits,
        sender_kind: 'phone',
        last_inbound_at: clock.now(),
        window_expires_at: at(24),
        created_at: clock.now(),
        updated_at: clock.now(),
      });
      await t.db.withTenant(c.tenantId, (tx) =>
        recordConsent(ctxOf(tx), {
          contactPointId: x.pointId,
          channel: 'whatsapp',
          purpose: 'marketing',
          kind: 'opt_in',
          source: 'staff',
        }),
      );
    }
    const exportId = await takeExport(c);
    await t.db.withTenant(c.tenantId, (tx) => optOut(tx, c.connectionId, p.digits, clock));
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    const stopped = () =>
      count('inbound.whatsapp_conversation', n.tenantId, `opted_out and contact_wa_id = '${p.digits}'`);
    expect(await stopped()).toBe(0);
    expect((await setUp(n.tenantId)).optOuts).toEqual({ copied: 1, unmatched: [] });
    expect(await stopped()).toBe(1);
    expect((await setUp(n.tenantId)).optOuts.copied).toBe(0);
    await open(n.tenantId);
    const marketing = (x: Patient) =>
      t.db.withTenant(n.tenantId, (tx) =>
        send.checkSend(tx, {
          category: 'deferrable',
          locationId: n.loc,
          contactId: x.id,
          contactPointId: x.pointId,
          senderKey: x.digits,
          to: { kind: 'phone', digits: x.digits },
          content: {
            kind: 'template',
            templateName: 'appointment_reminder',
            language: 'en',
            bodyValues: { name: 'x', time: 'x' },
          },
        }),
      );
    expect(await marketing(p)).toEqual({ ok: false, code: 'opted_out' });
    expect(await marketing(q)).toEqual({ ok: true });
    await live(48);
    expect([sentTo(n, p), sentTo(n, q)]).toEqual([1, 1]);
  }, 60_000);

  it('a reminder the old clinic switched off after the export is not sent here by itself', async () => {
    const c = await clinic('switched-off');
    const second = await publish(c, 'Second reminder', reminder('late', 1));
    const p = await patient(c);
    const b = await book(c, 48, p);
    const exportId = await takeExport(c);
    await root.query("update platform.workflow set status = 'paused' where id = $1 and tenant_id = $2", [
      second,
      c.tenantId,
    ]);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    const r = await setUp(n.tenantId);
    expect(said(r.lines, b).sort()).toEqual(['call switched_off_in_old_clinic', 'set_up set_up']);
    await open(n.tenantId);
    await live(48);
    expect(sentTo(n, p)).toBe(1);
  }, 60_000);

  it('messages that reach the old clinic after the step: the opening is refused with their ids until the step ran again; the step keeps the ids that were accepted', async () => {
    const c = await clinic('late-message');
    const p = await patient(c);
    const b = await book(c, 48, p);
    const exportId = await takeExport(c);
    const stranger = await writes(c, '971500009999');
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    expect(said((await setUp(n.tenantId, { acceptUnprocessedMessages: 1 })).lines, b)).toEqual([
      'set_up set_up',
    ]);
    const row = await root.query(
      "select data from platform.audit_log where tenant_id = $1 and action = 'tenant.reminders_set_up'",
      [n.tenantId],
    );
    expect(row.rows[0].data.messages_accepted).toEqual([stranger]);
    const late = await writes(c, p.digits);
    const refused = await open(n.tenantId).catch((e) => e);
    expect([refused.code, refused.ids]).toEqual(['messages_since_reminders', [late]]);
    const r = await setUp(n.tenantId, { acceptUnprocessedMessages: 1 });
    expect(said(r.lines, b)).toEqual(['call message_waiting']);
    await open(n.tenantId);
    await live(48);
    expect(sentTo(n, p)).toBe(0);
  }, 60_000);

  it('a message that reaches the old clinic when the opening has begun: it does not stop the opening, and is named', async () => {
    const c = await clinic('check-now');
    const p = await patient(c);
    await book(c, 48, p);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    await setUp(n.tenantId);
    await expect(endMaintenance(stopsBeforeOpen(), command(n.tenantId))).rejects.toThrow('the host stopped');
    const first = await writes(c, p.digits);
    // a second one, after the last look at the old clinic and before the clinic is open
    let second: string | undefined;
    const late = dbWith({
      withTenant: async (...a: Parameters<typeof t.db.withTenant>) => {
        const r = await t.db.withTenant(...a);
        const marks = "action = 'tenant.move_target_opening'";
        if (!second && (await count('platform.audit_log', n.tenantId, marks)) > 1)
          second = await writes(c, p.digits);
        return r;
      },
    });
    const r = await endMaintenance(late, command(n.tenantId));
    expect(second).toBeDefined();
    expect(r.messagesUnread).toEqual([first, second]);
  }, 60_000);

  it('somebody else opened the clinic first: refused, and only one opening is written', async () => {
    const c = await clinic('twice');
    await book(c, 48, await patient(c));
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    await setUp(n.tenantId);
    const slower = endMaintenance(t.db, {
      ...command(n.tenantId),
      leadFates: async () => {
        await open(n.tenantId);
        return new Map();
      },
    });
    expect(await codeOf(slower)).toBe('illegal_transition');
    for (const action of ['tenant.move_target_opening', 'tenant.maintenance_ended'])
      expect([action, await count('platform.audit_log', n.tenantId, `action = '${action}'`)]).toEqual([
        action,
        1,
      ]);
    expect(await count('platform.audit_log', n.tenantId, "action = 'tenant.reopening'")).toBe(0);
  }, 60_000);

  it.each([
    ['time_zone', 'Asia/Kolkata'],
    ['name', 'Another name'],
  ])(
    'a Location whose %s was corrected in the old clinic after the export: no automatic reminder, the clinic calls',
    async (column, value) => {
      const c = await clinic(`place-${column}`);
      const p = await patient(c);
      const b = await book(c, 48, p);
      const exportId = await takeExport(c);
      await root.query(`update platform.location set ${column} = $2 where id = $1 and tenant_id = $3`, [
        c.loc,
        value,
        c.tenantId,
      ]);
      await enter(c.tenantId);
      const n = await arrived(c, exportId);
      expect(said((await setUp(n.tenantId)).lines, b)).toEqual(['call location_changed_in_old_clinic']);
      await open(n.tenantId);
      await live(48);
      expect(sentTo(n, p)).toBe(0);
    },
    60_000,
  );

  it('a move cancelled while its target is being opened: refused before the mark of an opening is written', async () => {
    const c = await clinic('race');
    await book(c, 48, await patient(c));
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    await setUp(n.tenantId);
    const opening = endMaintenance(t.db, {
      ...command(n.tenantId),
      // asked between the first look and the lock
      leadFates: async () => {
        await cancelMove(
          { db: t.db, clock },
          { fromTenantId: c.tenantId, toTenantId: n.tenantId, confirm: true, ...OPS },
        );
        return new Map();
      },
    });
    expect(await codeOf(opening)).toBe('moved_out');
    expect(
      await count(
        'platform.audit_log',
        n.tenantId,
        "action in ('tenant.move_target_opening', 'tenant.reopening')",
      ),
    ).toBe(0);
  }, 60_000);

  it('a reminder that waits ends when its visit goes on the call list, and one that waits for another time is set up anew', async () => {
    const c = await clinic('waits');
    const names = ['same', 'item', 'stopped', 'paused', 'earlier', 'later'] as const;
    const who = {} as Record<(typeof names)[number], Patient>;
    const visit = {} as Record<(typeof names)[number], string>;
    for (const x of names) {
      who[x] = await patient(c);
      visit[x] = await book(c, 30, who[x]);
    }
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await lose(c.tenantId);
    await restore(c, exportId);
    await readUnite(c.tenantId);
    expect((await setUp(c.tenantId)).started).toBe(6);
    await insert('platform.sync_attention_item', {
      tenant_id: c.tenantId,
      unite_connection_id: uuidv7(),
      location_id: c.loc,
      kind: 'needs_attention',
      appointment_id: `appt-${++seq}`,
      booking_id: visit.item,
      created_at: clock.now(),
      updated_at: clock.now(),
    });
    await stop(c.tenantId, who.stopped);
    // the time changed and nothing told the run
    for (const [id, h] of [
      [visit.earlier, 10],
      [visit.later, 50],
    ] as const)
      await wipe.query('update platform.booking set starts_at = $2, ends_at = $3 where id = $1', [
        id,
        at(h),
        at(h + 0.5),
      ]);
    const other = await publish(c, 'Paused reminder', reminder('other', 1));
    await root.query("update platform.workflow set status = 'paused' where id = $1", [other]);
    await wipe.query('update platform.workflow_run set workflow_id = $2 where entity_id = $1', [
      visit.paused,
      other,
    ]);
    await root.query("update platform.workflow set status = 'paused' where id = $1", [c.workflowId]);
    const none = await setUp(c.tenantId, { confirm: false });
    expect(said(none.lines, visit.paused)).toEqual(['call no_reminder_workflow']);
    // a paused automation is resumed one day: its waiting runs end too
    expect(none.ended).toBe(6);
    await root.query("update platform.workflow set status = 'active' where id = $1", [c.workflowId]);

    const r = await setUp(c.tenantId);
    expect(said(r.lines, visit.same)).toEqual(['nothing already_waiting']);
    expect(said(r.lines, visit.item)).toEqual(['call unite_item_open']);
    expect(said(r.lines, visit.stopped)).toEqual(['call contact_not_usable']);
    expect(said(r.lines, visit.earlier)).toEqual(['set_up set_up']);
    expect(said(r.lines, visit.later)).toEqual(['set_up set_up']);
    for (const x of ['item', 'stopped'] as const)
      expect(
        await count('platform.workflow_run', c.tenantId, `entity_id = '${visit[x]}' and state = 'waiting'`),
      ).toBe(0);
    await open(c.tenantId);
    await live(7);
    expect(sentTo(c, who.earlier)).toBe(0);
    await live(1);
    expect(sentTo(c, who.earlier)).toBe(1);
    await live(39);
    expect(sentTo(c, who.later)).toBe(0);
    await live(3);
    for (const x of ['same', 'earlier', 'later'] as const) expect([x, sentTo(c, who[x])]).toEqual([x, 1]);
    expect([sentTo(c, who.item), sentTo(c, who.stopped)]).toEqual([0, 0]);
  }, 120_000);

  it('a cancelled move: the old clinic does not open before its reminders are back, and reminds once; nothing had to be read from Unite', async () => {
    const c = await clinic('cancelled');
    const p = await patient(c);
    const b = await book(c, 48, p);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    await move(c, exportId, to);
    expect(await codeOf(setUp(c.tenantId))).toBe('moved_out');
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: c.tenantId, toTenantId: to, confirm: true, ...OPS },
    );
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up');
    expect(said((await setUp(c.tenantId)).lines, b)).toEqual(['set_up set_up']);
    // moved and cancelled once more in the same maintenance: the earlier step no longer counts
    const again = await target();
    await move(c, exportId, again);
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: c.tenantId, toTenantId: again, confirm: true, ...OPS },
    );
    expect(await codeOf(open(c.tenantId))).toBe('reminders_not_set_up');
    expect((await setUp(c.tenantId)).started).toBe(1);
    // the number was gone: on the list; connected later, the step may be run in a new maintenance
    await wipe.query(
      "update platform.workflow_run set state = 'exited', reason = 'reminder_by_hand' where entity_id = $1 and state = 'waiting'",
      [b],
    );
    await wipe.query('delete from inbound.connection_location where tenant_id = $1', [c.tenantId]);
    expect(said((await setUp(c.tenantId)).lines, b)).toEqual(['call no_connection']);
    await open(c.tenantId);
    await wipe.query(
      'insert into inbound.connection_location (tenant_id, connection_id, location_id) values ($1, $2, $3)',
      [c.tenantId, c.connectionId, c.loc],
    );
    await enter(c.tenantId);
    expect(said((await setUp(c.tenantId)).lines, b)).toEqual(['set_up set_up']);
    await open(c.tenantId);
    await live(47);
    expect(sentTo(c, p)).toBe(1);
  }, 120_000);

  it('a cancelled move, the reminders step in the old clinic, then the move again with the same export: each reminder goes once, and only from the new clinic', async () => {
    const c = await clinic('cancelled-again', [
      message('confirm'),
      ...reminder('day', 24),
      ...reminder('send', 2),
    ]);
    const [p, other] = [await patient(c), await patient(c)];
    const visits = [await book(c, 48, p), await book(c, 72, other)];
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const first = await arrived(c, exportId);
    expect((await setUp(first.tenantId)).started).toBe(2);
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: c.tenantId, toTenantId: first.tenantId, confirm: true, ...OPS },
    );
    // the step in the old clinic writes there after the export was made
    expect((await setUp(c.tenantId)).started).toBe(2);
    const second = await arrived(c, exportId);
    const waiting = "state = 'waiting'";
    expect(await count('platform.workflow_run', c.tenantId, waiting)).toBe(0);
    const r = await setUp(second.tenantId);
    // one run for each visit, and a line for each of its two reminders
    const both = ['set_up set_up', 'set_up set_up'];
    expect([r.started, ...visits.map((v) => said(r.lines, v))]).toEqual([2, both, both]);
    await open(second.tenantId);
    await live(72);
    // one confirmation from the old clinic, then the two reminders from the new one
    for (const who of [p, other])
      expect([sentTo(c, who), sentTo(first, who), sentTo(second, who)]).toEqual([1, 0, 2]);
  }, 60_000);

  it('an opening that began: no load, no read and no second step behind it; the opening itself can be finished', async () => {
    const c = await clinic('begun');
    const p = await patient(c);
    await book(c, 48, p);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    await setUp(n.tenantId);
    await expect(endMaintenance(stopsBeforeOpen(), command(n.tenantId))).rejects.toThrow('the host stopped');
    expect(await codeOf(readUnite(n.tenantId))).toBe('opening_begun');
    expect(await codeOf(move(c, exportId, n.tenantId))).toBe('opening_begun');
    expect(await codeOf(setUp(n.tenantId))).toBe('opening_begun');
    await open(n.tenantId);
    await live(47);
    expect(sentTo(n, p)).toBe(1);
  }, 120_000);

  it('Locations Unite ran in the old clinic: refused by id until connected or named; the named one is in the audit row; a visit nobody compared is on the list', async () => {
    const c = await clinic('unite');
    const loc2 = uuidv7();
    await root.query(
      `insert into platform.location (tenant_id, id, name, country_code, time_zone, phone_country, created_at)
       select tenant_id, $2, 'Second', country_code, time_zone, phone_country, created_at from platform.location where id = $1`,
      [c.loc, loc2],
    );
    const bind = async (tenantId: string, ...locations: string[]) =>
      t.db
        .withTenant(tenantId, async (tx) => {
          const conn = await createConnection(ctxOf(tx), {
            name: `Unite ${++seq}`,
            environment: 'sandbox',
            credentialRef: `ref-${uuidv7()}`,
          });
          return conn.id;
        })
        .then(async (id) => {
          // a Location with visits of its own is not bound by the settings: as an older binding, or one of connect-target
          for (const locationId of locations)
            await insert('platform.location_booking_connection', {
              tenant_id: tenantId,
              location_id: locationId,
              provider: 'unite',
              unite_connection_id: id,
              external_clinic_id: String(100 + ++seq),
            });
        });
    const p = await patient(c);
    const b = await book(c, 48, p);
    await bind(c.tenantId, c.loc, loc2);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const n = await arrived(c, exportId);
    const refusal = () =>
      open(n.tenantId).then(
        () => ['ok'],
        (e) => [e.code, ...e.ids],
      );
    expect(await refusal()).toEqual(['location_not_on_unite', ...[c.loc, loc2].sort()]);
    await bind(n.tenantId, c.loc);
    expect(await refusal()).toEqual(['location_not_on_unite', loc2]);
    await wipe.query(
      `insert into platform.booking_external_link (tenant_id, booking_id, unite_connection_id, clinic_id, appointment_id, raw_start, raw_end, raw_status, fingerprint)
       select $1, $2, unite_connection_id, external_clinic_id, 'appt-1', 'x', 'x', 'AAC', 'f' from platform.location_booking_connection where tenant_id = $1`,
      [n.tenantId, b],
    );
    await readUnite(n.tenantId);
    const r = await setUp(n.tenantId);
    expect(said(r.lines, b)).toEqual(['call unite_not_read']);
    expect(r.uniteNotWorking).toContain(c.loc);
    expect(await refusal()).toEqual(['location_not_on_unite', loc2]);
    await open(n.tenantId, [loc2, uuidv7()]);
    expect(
      (
        await root.query(
          "select data->'not_on_unite' as x from platform.audit_log where tenant_id = $1 and action = 'tenant.move_target_opening'",
          [n.tenantId],
        )
      ).rows,
    ).toEqual([{ x: [loc2] }]);
    await live(48);
    expect(sentTo(n, p)).toBe(0);
  }, 120_000);
});
