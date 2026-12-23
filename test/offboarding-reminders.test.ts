// M12-20 (PADR-031 steps 1-5): a clinic with reminders goes through the real offboarding. Nothing is sent after the freeze, no rule, run,
// message or job of a reminder is left after the deletion, and the reminders of another clinic, on the same clock and the same
// workers, stay and go out. Real PostgreSQL 18, the real workflow engine, send path, export and deletion; only WhatsApp is the
// simulator. Synthetic data only (range 97150000xxxx, .invalid).
// M12-28: a message a worker took just before the freeze, or just before a maintenance, waits like one nobody took, and the export of the
// offboarding waits for the work a worker still holds.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerTenantExport } from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { addContactPoint, createContact, registerContactGuards } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { publishWorkflow, WORKFLOW_TIMER_KIND } from '../src/platform/automation/engine.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { manifestDigest, readExport } from '../src/platform/export/core.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  upsertConversation,
} from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, SEND_KIND, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  KEPT_TABLES,
  notInConfirmedExport,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { type ClaimedItem, claim, enqueue, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1220' };
const REMINDER_TABLES = [
  'inbound.message_attempt',
  'platform.workflow',
  'platform.workflow_run',
  'platform.work_item',
];
const clock = new TestClock('2026-12-24T06:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());
const sims = new Map<string, SimulatedChannel>();
/** set by a test: the provider answers only when it ends (a call under way) */
let gate: Promise<void> | undefined;
/** done once, when an export is about to write its Contacts: after its first look and before its last */
let whileWritten: (() => Promise<unknown>) | undefined;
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
    return {
      ...s.channel,
      send: async (r) => {
        await gate;
        return s.channel.send(r);
      },
    };
  },
};
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));
/** a kind that runs while a clinic is being offboarded, not in maintenance, and says nothing about an export */
const WHILE_CLOSING = 'test.while_closing';
registry.register({
  name: WHILE_CLOSING,
  pool: 'c',
  priority: 3,
  orderingKey: 'none',
  expiry: { kind: 'never', reason: 'a kind of this test only' },
  pause: { maintenance: 'hold', suspended: 'run', offboarding: 'run' },
  retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 1000 },
  leaseMs: 60_000,
  timeoutMs: 30_000,
  deadLetterOwner: 'platform_operations',
  handler: async (ctx) => {
    await ctx.inTenant((tx) => ctx.completeIn(tx));
    return { status: 'done' };
  },
});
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
let files: Files;
let dir: string;
let seq = 0;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-offboarding-reminders-'));
  const plain = createFiles({ dir, encryptionKey: randomBytes(32) });
  files = {
    ...plain,
    put: async (...a: Parameters<Files['put']>) => {
      if (a[1].endsWith('/contacts.jsonl')) {
        const f = whileWritten;
        whileWritten = undefined;
        await f?.();
      }
      return plain.put(...a);
    },
  } as Files;
  registerTenantExport(registry, { db: t.db, clock, files });
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- a clinic that reminds each patient two hours before the visit -------------------------------------------------------------
interface Clinic {
  tenantId: string;
  loc: string;
  serviceId: string;
  member: { kind: 'membership'; id: string };
  channel: SimulatedChannel;
  connectionId: string;
}
const accessOf = (tx: TenantTx, member: Clinic['member']) =>
  createAccess({ tx, catalogue, actor: member, clock });

async function clinic(label: string): Promise<Clinic> {
  const { tenantId } = await makeTenant(t.db, `Leaving ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `leaving-${seq}@example.invalid` });
  const member = { kind: 'membership' as const, id: m.membershipId };
  await grantPermissions(t.db, tenantId, member, [
    'workflows.publish',
    'conversations.manage',
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const channel = createSimulatedChannel({ clock });
  channel.controls.setTemplate({
    providerTemplateId: 'tp_reminder',
    name: 'appointment_reminder',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
  });
  const connectionId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-leaving-${seq}-${uuidv7()}`),
      phoneNumberId: `pn_leaving_${seq}`,
      displayPhone: '+971500000000',
      wabaId: `waba_leaving_${seq}`,
    }),
  );
  sims.set(connectionId, channel);
  return t.db.withTenant(tenantId, async (tx) => {
    const loc = (await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow()).id;
    const serviceId = (
      await tx.db
        .insertInto('platform.booking_service')
        .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connectionId}, ${loc})`.execute(tx.db);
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
    await publishWorkflow(
      tx,
      {
        clock,
        access: accessOf(tx, member),
        automation: runtime.automation,
        actor: member,
        correlationId: uuidv7(),
      },
      {
        name: 'Reminder',
        triggerEvent: 'booking.created',
        definition: {
          steps: [
            { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -2 * HOUR },
            {
              id: 'send',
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
            },
          ],
        },
        allowChained: false,
      },
    );
    return { tenantId, loc, serviceId, member, channel, connectionId };
  });
}

/** A visit of a new patient whose reminder is due in `hours`; answers the patient's number, to count what they were sent. */
async function reminderIn(c: Clinic, hours: number): Promise<string> {
  const digits = `97150000${5000 + ++seq}`;
  await t.db.withTenant(c.tenantId, async (tx) => {
    const ctx = {
      tx,
      clock,
      registry,
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
      origin: 'user' as const,
    };
    const k = await createContact(ctx, { name: `Synthetic ${seq}`, locationId: c.loc });
    await addContactPoint(ctx, k.id, { kind: 'phone', value: `+${digits}` });
    const chair = await tx.db
      .insertInto('platform.bookable_resource')
      .values({ location_id: c.loc, name: `Chair ${seq}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    await createBooking(
      tx,
      {
        clock,
        access: accessOf(tx, c.member),
        events: { bus: runtime.bus, origin: 'user', correlationId: uuidv7() },
      },
      {
        locationId: c.loc,
        serviceId: c.serviceId,
        startsAt: new Date(clock.now().getTime() + (hours + 2) * HOUR),
        resourceIds: [chair.id],
        contactIds: [k.id],
      },
    );
  });
  await drain();
  return digits;
}
/** A staff member's answer to a patient who wrote a moment ago; answers the patient's number. */
async function reply(c: Clinic): Promise<string> {
  const digits = `97150000${5000 + ++seq}`;
  await t.db.withTenant(c.tenantId, async (tx) => {
    await upsertConversation(tx, c.connectionId, digits, clock);
    const r = await send.requestSend(tx, {
      category: 'reply',
      locationId: c.loc,
      senderKey: digits,
      to: { kind: 'phone', digits },
      content: { kind: 'text', body: 'Synthetic answer' },
      membershipId: c.member.id,
    });
    if (!r.ok) throw new Error(r.code);
  });
  return digits;
}
const sentTo = (c: Clinic, digits: string): number =>
  c.channel.controls.messages.filter((m) => JSON.stringify(m).includes(digits)).length;

// ---- the workers ---------------------------------------------------------------------------------------------------------------
type Pool = 'a' | 'b' | 'c' | 'd' | 'e';
const worker = (pool: Pool) =>
  new WorkerPool(t.db, registry, clock, {
    pool,
    workerId: `leaving-${pool}`,
    concurrency: 4,
    holdsPermission: (tx, id, permission, locationId) =>
      accessOf(tx, { kind: 'membership', id }).can(permission, locationId ?? undefined),
  });
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const p of ['a', 'b', 'c', 'd', 'e'] as const) n += (await worker(p).runOnce()).length;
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
/** A worker takes what is due in `pool` now and does it, but stands still with the one job of this kind of clinic `c`. */
async function takeAndStop(pool: Pool, c: Clinic, kind: string): Promise<ClaimedItem> {
  const items = await claim(t.db, {
    pool,
    workerId: `stopped-${pool}`,
    batch: 20,
    perTenantPerRound: 10,
    inflightCapPerTenant: 10,
    leaseMsByKind: new Map(registry.all().map((k) => [k.name, k.leaseMs])),
    defaultLeaseMs: 60_000,
    now: clock.now(),
  });
  const mine = items.filter((i) => i.tenantId === c.tenantId && i.kind === kind);
  for (const i of items) if (!mine.includes(i)) await worker(pool).process(i);
  if (mine.length !== 1) throw new Error(`${mine.length} jobs of ${kind} were due`);
  return mine[0] as ClaimedItem;
}

// ---- the offboarding -----------------------------------------------------------------------------------------------------------
const actorOf = (c: Clinic) => ({ tenantId: c.tenantId, ...OPS, clock });
async function close(c: Clinic): Promise<void> {
  await requestOffboarding(t.db, actorOf(c));
  await freezeTenant(t.db, actorOf(c));
}
/** one store for the outside steps and for the last call of the deletion (M12-06c), as in the operator's command */
const secrets = new InMemorySecretStore();
const remove = async (c: Clinic) =>
  deleteTenant(t.db, {
    ...actorOf(c),
    files,
    secrets,
    outside: offboardingOutsideSteps({
      db: t.db,
      clock,
      registry: new WorkRegistry(),
      secrets,
    }),
    acceptNotExported: (await notInConfirmedExport(t.db, c.tenantId)).map((x) => x.code),
  });

const askExport = async (c: Clinic): Promise<string> =>
  (
    await exportForOffboarding(t.db, {
      ...actorOf(c),
      adminMembershipId: c.member.id,
      permissions: catalogue,
      registry,
      files,
    })
  ).exportId;
const exportOf = (c: Clinic, id: string) => t.db.withTenant(c.tenantId, (tx) => readExport(tx, id));
/** The state of each message as the export tells it. */
async function attemptsIn(c: Clinic, exportId: string): Promise<string[]> {
  const key = await exportFileKey(files, c.tenantId, exportId, 'message_attempts.jsonl');
  const text = (await files.get(c.tenantId, key)).toString('utf8');
  return text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l).status);
}

/** What the database says of a job and its message. */
async function stateOf(job: ClaimedItem) {
  const r = await root.query(
    `select w.state, w.failures, w.last_error_code, a.status, a.attempt_no, a.error_code
       from platform.work_item w join inbound.message_attempt a on a.id = w.ref_id where w.id = $1`,
    [job.id],
  );
  return r.rows[0];
}
const UNTOUCHED = {
  state: 'ready',
  failures: 0,
  last_error_code: null,
  status: 'queued',
  attempt_no: 0,
  error_code: null,
};
const tasksOf = async (c: Clinic): Promise<number> =>
  (await root.query('select count(*)::int as n from task.task where tenant_id = $1', [c.tenantId])).rows[0].n;

/** How many rows of the clinic each table holds, for every table with a tenant (read as the superuser). */
async function rowsOf(c: Clinic): Promise<Record<string, number>> {
  const tables = await root.query<{ name: string }>(
    `select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as name
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'graphile_migrate')
        and exists (select 1 from pg_attribute a
                     where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
      order by 1`,
  );
  const out: Record<string, number> = {};
  for (const { name } of tables.rows) {
    const r = await root.query(`select count(*)::int as n from ${name} where tenant_id = $1`, [c.tenantId]);
    if (r.rows[0].n > 0) out[name] = r.rows[0].n;
  }
  return out;
}

describe('the offboarding of a clinic with reminders', () => {
  it('nothing goes out after the freeze, the deletion leaves no rule, run, message or job, a worker that comes back later does nothing; the other clinic reminds its patients', async () => {
    const start = clock.now().getTime();
    const A = await clinic('A');
    const B = await clinic('B');
    // for both: a reminder that is sent, one a worker holds, one due while the offboarding runs, one due after the deletion
    const early: Record<string, string> = {};
    const held: Record<string, string> = {};
    const during: Record<string, string> = {};
    const after: Record<string, string> = {};
    for (const c of [A, B]) {
      early[c.tenantId] = await reminderIn(c, 1);
      held[c.tenantId] = await reminderIn(c, 3);
      during[c.tenantId] = await reminderIn(c, 8);
      after[c.tenantId] = await reminderIn(c, 40 * 24);
    }
    const to = (c: Clinic, which: Record<string, string>) => sentTo(c, which[c.tenantId] as string);
    await live(2);
    expect([to(A, early), to(B, early)]).toEqual([1, 1]);

    clock.advance(HOUR);
    const job = await takeAndStop('b', A, WORKFLOW_TIMER_KIND);
    await close(A);
    const exportId = await askExport(A);
    await live(8);
    expect([to(B, held), to(B, during)]).toEqual([1, 1]);
    expect([to(A, held), to(A, during)]).toEqual([0, 0]);

    // the checksum of the manifest as the clinic downloads it (the download itself: test/offboarding.test.ts)
    const exported = await t.db.withTenant(A.tenantId, (tx) => readExport(tx, exportId));
    if (!exported?.manifest) throw new Error(`the export is ${exported?.state}`);
    const { waitUntil } = await confirmReceipt(t.db, {
      ...actorOf(A),
      files,
      sha256: manifestDigest(exported.manifest),
    });
    clock.set(waitUntil);
    await drain();
    const before = await rowsOf(A);
    for (const table of REMINDER_TABLES) expect(before[table], table).toBeGreaterThan(0);

    // while a worker still has the job, the deletion does not begin
    const lease = (until: Date) =>
      root.query("update platform.work_item set lease_until = $2 where id = $1 and state = 'claimed'", [
        job.id,
        until,
      ]);
    expect((await lease(new Date(waitUntil.getTime() + HOUR))).rowCount).toBe(1);
    await expect(remove(A)).rejects.toMatchObject({ code: 'work_in_flight' });
    expect(await rowsOf(A)).toEqual(before);
    await lease(new Date(waitUntil.getTime() - HOUR));

    const ofB = await rowsOf(B);
    expect(await remove(A)).toMatchObject({ alreadyDeleted: false });
    const left = Object.keys(await rowsOf(A));
    expect(left.filter((name) => !KEPT_TABLES.includes(name))).toEqual([]);
    expect(await rowsOf(B)).toEqual(ofB);

    // the worker that stood still all that time: its job is gone, so it can only fail
    await worker('b')
      .process(job)
      .catch(() => undefined);
    clock.set(new Date(start + 40 * DAY));
    await drain();
    expect(to(B, after)).toBe(1);
    expect(A.channel.controls.messages).toHaveLength(1);
    expect(Object.keys(await rowsOf(A)).sort()).toEqual(left.sort());
  }, 180_000);

  it('a message a worker took just before the freeze is not sent after it, a reminder and a staff answer: it waits as if nobody took it', async () => {
    const A = await clinic('held');
    const B = await clinic('held control');
    const [a, b] = [await reminderIn(A, 1), await reminderIn(B, 1)];
    clock.advance(HOUR);
    while ((await worker('b').runOnce()).length > 0); // the wait is over: the messages are handed to the workers that send
    const job = await takeAndStop('a', A, SEND_KIND);
    const answer = await reply(A);
    const second = await takeAndStop('a', A, SEND_KIND);
    await close(A);
    clock.advance(30 * 60_000); // longer than any lease
    for (const j of [job, second]) await worker('a').process(j);
    await live(1);
    expect(sentTo(B, b)).toBe(1);
    expect([sentTo(A, a), sentTo(A, answer)]).toEqual([0, 0]);
    for (const j of [job, second]) expect(await stateOf(j)).toEqual(UNTOUCHED);
    expect(await tasksOf(A)).toBe(0);
  }, 120_000);

  it('the same for a maintenance: nothing goes out in it, and each message goes once when the clinic opens again', async () => {
    const A = await clinic('maintenance');
    const a = await reminderIn(A, 3);
    clock.advance(3 * HOUR);
    while ((await worker('b').runOnce()).length > 0);
    const job = await takeAndStop('a', A, SEND_KIND);
    const answer = await reply(A);
    const second = await takeAndStop('a', A, SEND_KIND);
    const command = { ...actorOf(A), reason: 'maintenance', registry };
    await startMaintenance(t.db, command);
    for (const j of [job, second]) await worker('a').process(j);
    clock.advance(10 * 60_000);
    await drain();
    expect([sentTo(A, a), sentTo(A, answer)]).toEqual([0, 0]);
    for (const j of [job, second]) expect(await stateOf(j)).toEqual(UNTOUCHED);
    await endMaintenance(t.db, command);
    await drain();
    await live(1);
    expect([sentTo(A, a), sentTo(A, answer)]).toEqual([1, 1]);
  }, 120_000);

  it('the export waits for a call under way at the freeze and holds how it ended; a killed worker is waited for about 20 minutes', async () => {
    const A = await clinic('under way');
    const digits = await reply(A);
    const job = await takeAndStop('a', A, SEND_KIND);
    let answered = () => {};
    gate = new Promise((r) => {
      answered = r;
    });
    const call = worker('a').process(job);
    try {
      while ((await stateOf(job)).status !== 'pending') await new Promise((r) => setTimeout(r, 20));
      await close(A);
      const exportId = await askExport(A);
      await drain();
      expect(await exportOf(A, exportId)).toMatchObject({ state: 'queued', error_code: 'work_in_flight' });
      answered();
      await call;
      clock.advance(61_000);
      await drain();
      expect(await exportOf(A, exportId)).toMatchObject({ state: 'done', error_code: null });
      expect(sentTo(A, digits)).toBe(1);
      expect(await attemptsIn(A, exportId)).toEqual(['accepted']);
    } finally {
      answered();
      gate = undefined;
    }

    const K = await clinic('killed');
    await reply(K);
    await takeAndStop('a', K, SEND_KIND);
    await close(K);
    const ofK = await askExport(K);
    clock.advance(17 * 60_000); // the lease is 3 minutes, the margin 15
    await drain();
    expect(await exportOf(K, ofK)).toMatchObject({ state: 'queued', error_code: 'work_in_flight' });
    clock.advance(2 * 60_000);
    await drain();
    expect(await exportOf(K, ofK)).toMatchObject({ state: 'done' });
    expect(await attemptsIn(K, ofK)).toEqual(['queued']);
  }, 120_000);

  it('the export looks again at its end: work that a worker took up meanwhile makes it fail, and the next one is whole', async () => {
    const A = await clinic('looks again');
    await reply(A);
    const job = await takeAndStop('a', A, SEND_KIND);
    await close(A);
    clock.advance(20 * 60_000);
    let happened = false;
    whileWritten = async () => {
      happened = true;
      // the worker that was given up goes on: it renews its lease, as a handler does
      await root.query('update platform.work_item set lease_until = $2 where id = $1', [
        job.id,
        new Date(clock.now().getTime() + 60_000),
      ]);
    };
    const first = await askExport(A);
    await drain();
    expect(happened).toBe(true);
    expect(await exportOf(A, first)).toMatchObject({ state: 'failed', error_code: 'changed_meanwhile' });
    await worker('a').process(job);
    const next = await askExport(A);
    expect(next).not.toBe(first);
    await drain();
    expect(await exportOf(A, next)).toMatchObject({ state: 'done', error_code: null });
  }, 120_000);

  it('the export also sees work that came, ran and ended while it was written', async () => {
    const A = await clinic('came and went');
    await close(A);
    let ran: unknown;
    whileWritten = async () => {
      await t.db.withTenant(A.tenantId, (tx) =>
        enqueue(tx, registry, clock, { kind: WHILE_CLOSING, correlationId: uuidv7() }),
      );
      await worker('c').runOnce();
      const r = await root.query('select state from platform.work_item where tenant_id = $1 and kind = $2', [
        A.tenantId,
        WHILE_CLOSING,
      ]);
      ran = r.rows;
    };
    const first = await askExport(A);
    await drain();
    expect(ran).toEqual([{ state: 'done' }]);
    expect(await exportOf(A, first)).toMatchObject({ state: 'failed', error_code: 'changed_meanwhile' });
    const next = await askExport(A);
    await drain();
    expect(await exportOf(A, next)).toMatchObject({ state: 'done', error_code: null });
  }, 120_000);
});
