// M12-02a (PADR-021, 031, 058 D): a moved clinic can only live in one place. Written from the task's criteria
// (docs/build/TASKS-M12.md, M12-02a). Real PostgreSQL 18, the real worker pools, workflow engine, send path and outbox, the
// real export and move; only the WhatsApp provider is the simulator. Synthetic data only (range 97150000xxxx, .invalid);
// time from the TestClock. "Nothing was sent" is never asserted alone: an ordinary tenant with the same set-up, on the same
// clock and the same drain, does send. The refusal of a suspended source is in restore.test.ts; the five offboarding steps
// of a moved clinic are in offboarding.test.ts. Reminders set up again after a cancel: M12-02c, not here.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import { createSendDeps, deleteOutboxRows } from '../src/app/send-ports.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import {
  addContactPoint,
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
  registerContactGuards,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { publishWorkflow } from '../src/platform/automation/engine.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EXPORT_FORMAT_VERSION, notExportedIn, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { ensureRawMessagePurge, registerRawMessagePurge } from '../src/platform/inbound/raw-purge.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import {
  createSendPath,
  RECIPIENT_ERASED,
  SEND_KIND,
  type SendDeps,
  sendKind,
} from '../src/platform/messaging/send.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  cancelMove,
  closeMoveSource,
  type RestoreSink,
  restoreTenant,
  useOutboxDiscard,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { endMaintenance, reactivate, startMaintenance, suspend } from '../src/platform/tenancy/lifecycle.ts';
import {
  claimMoveTarget,
  markMovedOut,
  moveMarkOf,
  sealMoveTarget,
} from '../src/platform/tenancy/moved-out.ts';
import { deleteTenant, freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { LEASE_MARGIN_MS, WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease, remindersDone } from './support/move.ts';
import { recordLog } from './support/telemetry-capture.ts';

const fpKeys = fingerprintKeys(randomBytes(32));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1202' };
const clock = new TestClock('2026-12-22T06:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const sims = new Map<string, SimulatedChannel>();
/** set by a test: a provider call waits for it (a call in progress) */
let gate: Promise<void> | undefined;
/** set by a test: a worker that claimed a send stands still before it does anything (a stopped process) */
let hold: Promise<void> | undefined;
const sink = {
  write: (line: string) => {
    recordLog(line);
    return true;
  },
} as never;
const sendDeps: SendDeps = {
  ...createSendDeps({
    clock,
    registry,
    logger: createLogger({ clock, destination: sink }),
    metrics: new MetricsRegistry(),
    stepStillValid: (tx, a) => runtime.workflow.stepStillValid(tx, a.idempotencyKey),
  }),
  channelFor: async (connectionId) => {
    const s = sims.get(connectionId);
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
const realSend = sendKind(sendDeps);
registry.register({
  ...realSend,
  handler: async (ctx) => {
    await hold;
    return realSend.handler(ctx);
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
  dir = mkdtempSync(join(tmpdir(), 'crm-moved-out-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
  registerRawMessagePurge(registry, { clock });
  registry.register(contactErasureKind(t.db));
  runtime.inbound.port = createInboundIdentity({ clock });
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  gate = undefined;
  hold = undefined;
  useOutboxDiscard(deleteOutboxRows);
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

// ---- a clinic with one reminder two hours before each visit, and its helpers --------------------------------------------------
interface World {
  tenantId: string;
  locationId: string;
  serviceId: string;
  member: { kind: 'membership'; id: string };
  channel: SimulatedChannel;
  routeId: string;
  contactId: string;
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
const accessOf = (tx: TenantTx, w: World) => createAccess({ tx, catalogue, actor: w.member, clock });

async function world(label: string): Promise<World> {
  const { tenantId } = await makeTenant(t.db, `Moved ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `moved-${seq}@example.invalid` });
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
  const { connection, routeId } = await t.db.withConnector(tenantId, async (tx) => {
    const rid = await connectRoute(tx, 'gallabox', `digest-moved-${seq}-${uuidv7()}`);
    const id = await createWhatsAppConnection(tx, {
      routeId: rid,
      phoneNumberId: `pn_moved_${seq}`,
      displayPhone: '+971500000000',
      wabaId: `waba_moved_${seq}`,
    });
    return { connection: id, routeId: rid };
  });
  sims.set(connection, channel);
  channel.controls.setTemplate({
    providerTemplateId: 'tp_reminder',
    name: 'appointment_reminder',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
  });
  const digits = `97150000${7000 + seq}`;
  const base = await t.db.withTenant(tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${connection}, ${l.id})`.execute(tx.db);
    await registerTemplate(
      tx,
      {
        connection_id: connection,
        meta_status: 'APPROVED',
        template_name: 'appointment_reminder',
        language: 'en',
        meta_category: 'UTILITY',
        platform_category: 'transactional',
      },
      clock,
    );
    const c = await createContact(ctxOf(tx), { name: `Synthetic ${seq}`, locationId: l.id });
    const p = await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+${digits}` });
    return { locationId: l.id, serviceId: s.id, contactId: c.id, pointId: p.id };
  });
  const w: World = { tenantId, member, channel, routeId, digits, ...base };
  await publish(w, -2 * HOUR);
  return w;
}
const publish = (w: World, offsetMs: number) =>
  t.db.withTenant(w.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: accessOf(tx, w),
        automation: runtime.automation,
        actor: w.member,
        correlationId: uuidv7(),
      },
      {
        name: `wf-moved-${++seq}`,
        triggerEvent: 'booking.created',
        definition: {
          steps: [
            { id: 'wait', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs },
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
                var_where: 'location_name',
              },
            },
          ],
        },
        allowChained: false,
      },
    ),
  );
async function book(w: World, inHours: number): Promise<string> {
  const id = await t.db.withTenant(w.tenantId, async (tx) => {
    const r = await tx.db
      .insertInto('platform.bookable_resource')
      .values({ location_id: w.locationId, name: `Chair ${++seq}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return (
      await createBooking(
        tx,
        {
          clock,
          access: accessOf(tx, w),
          events: { bus: runtime.bus, origin: 'user', correlationId: uuidv7() },
        },
        {
          locationId: w.locationId,
          serviceId: w.serviceId,
          startsAt: new Date(clock.now().getTime() + inHours * HOUR),
          resourceIds: [r.id],
          contactIds: [w.contactId],
        },
      )
    ).id;
  });
  await drain(); // the run is made and waits for its time
  return id;
}
/** a message about a visit already asked for, waiting in the queue */
async function queueSend(w: World, bookingId: string, notBefore = clock.now()): Promise<string> {
  const r = await t.db.withTenant(w.tenantId, (tx) =>
    send.requestSend(tx, {
      category: 'transactional',
      locationId: w.locationId,
      contactId: w.contactId,
      contactPointId: w.pointId,
      senderKey: w.digits,
      to: { kind: 'phone', digits: w.digits },
      content: {
        kind: 'template',
        templateName: 'appointment_reminder',
        language: 'en',
        bodyValues: { name: 'Synthetic' },
      },
      bookingId,
    } as never),
  );
  expect(r).toMatchObject({ ok: true });
  const id = (r as { attemptId: string }).attemptId;
  // a later time, as after a retry or a paused connection
  await root.query('update platform.work_item set not_before = $1 where tenant_id = $2 and ref_id = $3', [
    notBefore,
    w.tenantId,
    id,
  ]);
  return id;
}
const pool = (p: 'a' | 'b' | 'c' | 'd' | 'e') =>
  new WorkerPool(t.db, registry, clock, {
    pool: p,
    workerId: `moved-${p}`,
    concurrency: 4,
    holdsPermission: (tx, membershipId, permission, locationId) =>
      createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
        permission,
        locationId ?? undefined,
      ),
  });
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const p of ['a', 'b', 'c', 'd', 'e'] as const) n += (await pool(p).runOnce()).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
/** moves the clock in steps past everything that could be due, with every pool running */
// A test that ran out of time is reported while its code goes on: it must not move the clock the next test uses.
let testsEnded = 0;
afterEach(() => {
  testsEnded++;
});
async function live(hours: number): Promise<void> {
  const mine = testsEnded;
  // one hour at a time: a reminder is dropped once its visit has begun
  for (let h = 0; h < hours; h++) {
    if (testsEnded !== mine) throw new Error('the test that asked for these hours has ended');
    clock.advance(HOUR);
    await drain();
  }
}
const sent = (w: World) => w.channel.controls.messages.length;
const attempts = async (w: { tenantId: string }) =>
  (
    await root.query<{ id: string; status: string; error_code: string | null }>(
      'select id, status, error_code from inbound.message_attempt where tenant_id = $1 order by created_at, id',
      [w.tenantId],
    )
  ).rows;
const runs = async (w: { tenantId: string }) =>
  (
    await root.query<{ state: string; reason: string | null; entity_id: string }>(
      'select state, reason, entity_id from platform.workflow_run where tenant_id = $1 order by created_at, id',
      [w.tenantId],
    )
  ).rows;
const count = async (table: string, tenantId: string, where = 'true') =>
  Number(
    (await root.query(`select count(*) as n from ${table} where tenant_id = $1 and ${where}`, [tenantId]))
      .rows[0].n,
  );
const audits = (tenantId: string, action: string) =>
  count('platform.audit_log', tenantId, `action = '${action}'`);

const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
/** the reminders step is not what these tests are about: its record is written first */
const reopen = async (tenantId: string) => {
  await remindersDone(t.db, clock, tenantId);
  return endMaintenance(t.db, command(tenantId));
};
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Moved target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
/** exports the clinic, then puts it in maintenance: ready to be moved */
async function exported(w: World): Promise<string> {
  const { id } = await t.db.withTenant(w.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: w.member.id, correlationId: uuidv7() }),
  );
  await drain();
  await enter(w.tenantId);
  return id;
}
const move = (w: World, exportId: string, to: string, o: { sinks?: RestoreSink[]; dry?: boolean } = {}) =>
  moveTenant(
    { db: t.db, clock, registry, files, batchSize: 5, ...(o.sinks ? { sinks: o.sinks } : {}) },
    { fromTenantId: w.tenantId, exportId, toTenantId: to, confirm: o.dry !== true, ...OPS },
  );
const cancel = (from: string, to: string, confirm = true) =>
  cancelMove({ db: t.db, clock }, { fromTenantId: from, toTenantId: to, confirm, ...OPS });
/** the claim and the mark of a move, with nothing loaded */
async function mark(tenantId: string, otherTenantId: string): Promise<boolean> {
  const i = { ...OPS, clock, correlationId: uuidv7() };
  await claimMoveTarget(t.db, { ...i, tenantId: otherTenantId, otherTenantId: tenantId });
  return markMovedOut(t.db, { ...i, tenantId, otherTenantId, targetChanges: 1 });
}
/** as a finished load leaves the target, for tests where what was loaded does not matter */
const loaded = (tenantId: string) =>
  root.query('update platform.tenant set move_loaded_at = $1 where id = $2', [clock.now(), tenantId]);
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
/** a sink list whose first rows run `hook` (inside the batch's transaction) */
const hooked = (hook: () => void): RestoreSink[] => {
  let fired = false;
  return RESTORE_SINKS.map((s) => ({
    ...s,
    async load(tx, rows, ctx) {
      const r = await s.load(tx, rows, ctx);
      if (rows.length > 0 && !fired) {
        fired = true;
        hook();
      }
      return r;
    },
  }));
};
/** a sink list that fails before the first rows of `entity` are loaded: everything before it stays */
const failsAt = (entity: string): RestoreSink[] =>
  RESTORE_SINKS.map((s) => ({
    ...s,
    load: (tx, rows, ctx) =>
      s.entity === entity && rows.length > 0
        ? Promise.reject(new Error('the load stopped'))
        : s.load(tx, rows, ctx),
  }));
/** until `n` sessions of this database wait for a lock */
const waiting = (n: number) =>
  expect
    .poll(
      async () =>
        (
          await root.query(
            `select count(distinct l.pid)::int as n from pg_locks l join pg_stat_activity s on s.pid = l.pid
              where not l.granted and s.datname = current_database()`,
          )
        ).rows[0].n,
      { timeout: 10_000 },
    )
    .toBeGreaterThanOrEqual(n);
/** one write as the provisioning role on the tenant's own row, rolled back: 'ok' or the constraint / SQLSTATE */
async function asProvisioner(tenantId: string, set: string, params: unknown[] = []): Promise<string> {
  const p = await t.raw('crm_provisioner');
  await p.query('begin');
  try {
    await p.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const r = await p.query(`update platform.tenant set ${set} where id = '${tenantId}'`, params);
    return r.rowCount === 1 ? 'ok' : 'no row';
  } catch (e) {
    const x = e as { code?: string; constraint?: string };
    return x.constraint ?? x.code ?? 'error';
  } finally {
    await p.query('rollback');
    await p.end();
  }
}
const MARK = `moved_out_at = now(), moved_to = $1, moved_target_changes = 1`;

// ====================================================================================================================
describe('the mark (the database rule, as the provisioning role)', () => {
  it('is accepted only on an active tenant in maintenance; half a mark and a mark naming the tenant itself are refused', async () => {
    const { tenantId } = await makeTenant(t.db, `Moved mark ${++seq}`, 'AE');
    const other = await target();
    expect(await asProvisioner(tenantId, MARK, [other])).toBe('tenant_moved_out');
    await root.query("update platform.tenant set state = 'suspended' where id = $1", [tenantId]);
    expect(await asProvisioner(tenantId, MARK, [other])).toBe('tenant_moved_out');
    await root.query("update platform.tenant set state = 'active' where id = $1", [tenantId]);
    // not together with entering maintenance either
    expect(await asProvisioner(tenantId, `mode = 'maintenance', ${MARK}`, [other])).toBe('tenant_moved_out');
    await enter(tenantId);
    expect(await asProvisioner(tenantId, MARK, [other])).toBe('ok'); // control
    expect(await asProvisioner(tenantId, 'moved_out_at = now()')).toBe('tenant_moved_shape');
    expect(await asProvisioner(tenantId, MARK, [tenantId])).toBe('tenant_moved_shape');
    // never by the application role
    expect(
      await codeOf(
        t.db.withTenant(tenantId, (tx) => sql`update platform.tenant set moved_to = null`.execute(tx.db)),
      ),
    ).toBe('42501');
  });

  it('a marked tenant cannot be reopened, reactivated, suspended or put in maintenance: not by the commands, not by direct SQL', async () => {
    const { tenantId } = await makeTenant(t.db, `Moved marked ${++seq}`, 'AE');
    const other = await target();
    await root.query("update platform.tenant set clinic_phone = '+97145550142' where id = $1", [tenantId]);
    await enter(tenantId);
    expect(await mark(tenantId, other)).toBe(true);
    for (const c of [endMaintenance, reactivate, suspend, startMaintenance])
      expect(await codeOf(c(t.db, command(tenantId))), c.name).toBe('moved_out');
    let tried = 0;
    for (const state of ['provisioning', 'active', 'suspended', 'offboarding', 'deleted'])
      for (const mode of ['normal', 'maintenance']) {
        if (state === 'active' && mode === 'maintenance') continue; // where it stands
        expect(
          await asProvisioner(tenantId, `state = '${state}', mode = '${mode}'`),
          `${state}/${mode}`,
        ).not.toBe('ok');
        tried++;
      }
    expect(tried).toBe(9);
    // clearing the mark and leaving maintenance in one statement, and pointing the mark at another tenant
    expect(
      await asProvisioner(
        tenantId,
        `moved_out_at = null, moved_to = null, moved_target_changes = null, mode = 'normal'`,
      ),
    ).toBe('tenant_moved_out');
    expect(
      await asProvisioner(
        tenantId,
        `moved_out_at = null, moved_to = null, moved_target_changes = null, state = 'suspended', mode = 'normal'`,
      ),
    ).toBe('tenant_moved_out');
    expect(await asProvisioner(tenantId, 'moved_to = $1', [uuidv7()])).toBe('tenant_moved_out');
    expect(
      await asProvisioner(tenantId, 'moved_out_at = null, moved_to = null, moved_target_changes = null'),
    ).toBe('ok'); // the cancel's write
    // once its offboarding has begun the mark is never cleared
    await loaded(other);
    await nothingToRelease(t.db, clock, other);
    await reopen(other);
    await requestOffboarding(t.db, { tenantId, ...OPS, clock });
    expect(
      await asProvisioner(tenantId, 'moved_out_at = null, moved_to = null, moved_target_changes = null'),
    ).toBe('tenant_moved_out');
    expect(await codeOf(reopen(tenantId))).toBe('moved_out');
    // nothing is loaded into it, in place or by a move
    expect(
      await codeOf(
        restoreTenant({ db: t.db, clock, registry, files }, { tenantId, exportId: uuidv7(), confirm: false }),
      ),
    ).toBe('moved_out');
  });
});

// 150 hours of the worker per test: seconds alone, over 30 s on a busy machine
describe('a confirmed move ends the reminders of the coming visits in the source', {
  timeout: 120_000,
}, () => {
  it('the reminder run and the queued message of a coming visit are ended and never go out; a run about a past visit is left; an ordinary clinic on the same clock sends', async () => {
    const w = await world('ends');
    const third = await world('third');
    await publish(w, 3 * DAY); // a message three days after a visit
    const past = await book(w, 3);
    await live(5); // that visit is over; its reminder went out
    expect(sent(w)).toBe(1);
    const coming = await book(w, 48);
    await book(third, 48);
    const queued = await queueSend(w, coming, new Date(clock.now().getTime() + HOUR));
    const exportId = await exported(w);
    const to = await target();

    const dry = await move(w, exportId, to, { dry: true });
    expect(dry.sourceEnded).toBeNull();
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBeNull();
    expect((await runs(w)).filter((r) => r.state === 'waiting')).toHaveLength(3);

    const report = await move(w, exportId, to);
    expect(report.sourceEnded).toEqual({ runs: 2, sends: 1, unknownSends: 0, bookings: [coming] });
    expect(report.marked).toBe(true);
    expect(await moveMarkOf(t.db, w.tenantId)).toMatchObject({
      state: 'active',
      mode: 'maintenance',
      movedTo: to,
    });
    const after = await runs(w);
    expect(after.filter((r) => r.entity_id === coming).map((r) => [r.state, r.reason])).toEqual([
      ['exited', 'tenant_moved'],
      ['exited', 'tenant_moved'],
    ]);
    expect(after.filter((r) => r.entity_id === past && r.state === 'waiting')).toHaveLength(1);
    expect((await attempts(w)).find((a) => a.id === queued)).toMatchObject({
      status: 'failed',
      error_code: 'tenant_moved',
    });
    expect(await count('inbound.message_outbox', w.tenantId)).toBe(0); // the number and the text are gone
    expect(await count('platform.work_item', w.tenantId, `kind = '${SEND_KIND}' and state = 'ready'`)).toBe(
      0,
    );
    expect(await audits(w.tenantId, 'tenant.moved_out')).toBe(1);
    expect(await audits(w.tenantId, 'tenant.moved_out_work_ended')).toBe(1);

    // the same move again changes nothing in the source
    expect((await move(w, exportId, to)).sourceEnded).toEqual({
      runs: 0,
      sends: 0,
      unknownSends: 0,
      bookings: [coming],
    });
    expect(await runs(w)).toEqual(after);
    expect(await audits(w.tenantId, 'tenant.moved_out')).toBe(1);

    await live(6 * 24);
    expect(sent(w)).toBe(1); // nothing after the move
    expect(sent(third)).toBe(1); // control and isolation: the third clinic's reminder went out
    expect((await moveMarkOf(t.db, third.tenantId))?.movedTo).toBeNull();
  });

  it('a crash after the mark (S1), and one after the runs were ended (S2): nobody sends, the source cannot be reopened, and the next run finishes', async () => {
    const w = await world('crash');
    const control = await world('crash-control');
    const booking = await book(w, 72);
    await book(control, 72);
    await queueSend(w, booking, new Date(clock.now().getTime() + HOUR));
    const exportId = await exported(w);
    const to = await target();
    // S2 fails at its last write and rolls back: the mark stands alone
    useOutboxDiscard(() => Promise.reject(new Error('crash in S2')));
    await expect(move(w, exportId, to)).rejects.toThrow('crash in S2');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(to);
    expect((await runs(w)).map((r) => r.state)).toEqual(['waiting']);
    expect(await count('inbound.message_outbox', w.tenantId)).toBe(1);
    expect(await count('contact.contact', to)).toBe(0); // nothing in the target yet
    await live(12); // the queued message is due, and stays held
    expect(sent(w)).toBe(0);
    expect(await codeOf(reopen(w.tenantId))).toBe('moved_out');

    // S2 commits, then the load fails on its first rows
    useOutboxDiscard(deleteOutboxRows);
    await expect(
      move(w, exportId, to, {
        sinks: hooked(() => {
          throw new Error('crash in the load');
        }),
      }),
    ).rejects.toThrow('crash in the load');
    expect((await runs(w)).map((r) => r.reason)).toEqual(['tenant_moved']);
    expect(await count('platform.booking', to)).toBe(0);

    const done = await move(w, exportId, to);
    expect(done).toMatchObject({ marked: true, sourceEnded: { runs: 0, sends: 0 } });
    expect(await count('platform.booking', to)).toBe(1);
    await live(96);
    expect(sent(w)).toBe(0);
    expect(sent(control)).toBe(1);
  });

  it('a message a worker is sending right now: the move is refused before anything is written; when the call is over the move goes through, and the patient got one message', async () => {
    const w = await world('call');
    const booking = await book(w, 48);
    const attempt = await queueSend(w, booking);
    const other = await queueSend(w, booking, new Date(clock.now().getTime() + 5 * HOUR));
    const { id: exportId } = await t.db.withTenant(w.tenantId, (tx) =>
      requestExport(tx, { registry, clock }, { membershipId: w.member.id, correlationId: uuidv7() }),
    );
    for (const p of ['b', 'c', 'd', 'e'] as const) while ((await pool(p).runOnce()).length > 0);
    let release = () => {};
    gate = new Promise((r) => {
      release = r;
    });
    const working = pool('a').runOnce();
    await expect
      .poll(async () => (await attempts(w)).find((a) => a.id === attempt)?.status, { timeout: 10_000 })
      .toBe('pending');
    await enter(w.tenantId);
    const to = await target();
    expect(await codeOf(move(w, exportId, to))).toBe('work_in_flight');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBeNull();
    expect(await count('contact.contact', to)).toBe(0);
    release();
    await working;
    expect((await move(w, exportId, to)).sourceEnded).toEqual({
      runs: 1,
      sends: 1,
      unknownSends: 0,
      bookings: [booking],
    });
    await live(72);
    expect(sent(w)).toBe(1);
    const all = await attempts(w);
    expect(all.find((a) => a.id === attempt)?.status).not.toBe('failed');
    expect(all.find((a) => a.id === other)?.error_code).toBe('tenant_moved');
  });

  it('claimed work: a live lease of a send or a timer refuses the move; a dead worker is not waited for, and its message is never sent (again)', async () => {
    const w = await world('leases');
    const booking = await book(w, 48);
    const notCalled = await queueSend(w, booking, new Date(clock.now().getTime() + HOUR));
    const called = await queueSend(w, booking, new Date(clock.now().getTime() + HOUR));
    const exportId = await exported(w);
    const to = await target();
    const lease = (where: string, ms: number) =>
      root.query(
        `update platform.work_item set state = 'claimed', claimed_by = 'gone', claimed_at = $1, lease_until = $2, attempt = 1
          where tenant_id = $3 and state in ('ready', 'claimed') and ${where}`,
        [clock.now(), new Date(clock.now().getTime() + ms), w.tenantId],
      );
    const free = () =>
      root.query(
        "update platform.work_item set state = 'ready', claimed_by = null, claimed_at = null, lease_until = null where tenant_id = $1 and state = 'claimed'",
        [w.tenantId],
      );
    for (const kind of [SEND_KIND, 'workflow.timer']) {
      expect((await lease(`kind = '${kind}'`, 60_000)).rowCount, kind).toBeGreaterThan(0);
      expect(await codeOf(move(w, exportId, to)), kind).toBe('work_in_flight');
      expect((await moveMarkOf(t.db, w.tenantId))?.movedTo, kind).toBeNull();
      await free();
    }
    // two dead workers: one before its call, one that may have called
    await lease(`kind = '${SEND_KIND}'`, -1000);
    expect(await codeOf(move(w, exportId, to))).toBe('work_in_flight'); // just over: the operator's clock may be ahead
    await lease(`kind = '${SEND_KIND}'`, -LEASE_MARGIN_MS);
    await root.query("update inbound.message_attempt set status = 'pending' where id = $1", [called]);
    expect((await move(w, exportId, to)).sourceEnded).toEqual({
      runs: 1,
      sends: 1,
      unknownSends: 1,
      bookings: [booking],
    });
    const all = await attempts(w);
    expect(all.find((a) => a.id === notCalled)).toMatchObject({
      status: 'failed',
      error_code: 'tenant_moved',
    });
    expect(all.find((a) => a.id === called)).toMatchObject({
      status: 'outcome_unknown',
      error_code: 'send_outcome_unknown',
    });
    expect(await count('inbound.message_outbox', w.tenantId)).toBe(0);
    await live(72);
    expect(sent(w)).toBe(0);
  });

  it('two operators at once: the same move twice ends in one moved clinic; two moves to different tenants leave exactly one, and the other target stays empty', async () => {
    const w = await world('two');
    await book(w, 48);
    const exportId = await exported(w);
    const to = await target();
    const both = await Promise.all([move(w, exportId, to), move(w, exportId, to)]);
    expect(both.map((r) => r.sourceEnded?.runs).sort()).toEqual([0, 1]);
    expect(await audits(w.tenantId, 'tenant.moved_out')).toBe(1);
    expect(await count('platform.booking', to)).toBe(1);

    const v = await world('two-targets');
    await book(v, 48);
    const exportV = await exported(v);
    const targets = [await target(), await target()];
    const codes = await Promise.all(targets.map((x) => codeOf(move(v, exportV, x))));
    expect([...codes].sort()).toEqual(['ok', 'source_moved']);
    const winner = targets[codes.indexOf('ok')] as string;
    const loser = targets[codes.indexOf('source_moved')] as string;
    expect((await moveMarkOf(t.db, v.tenantId))?.movedTo).toBe(winner);
    expect(await count('platform.booking', winner)).toBe(1);
    expect(await count('platform.booking', loser)).toBe(0);
    // later, too: a moved clinic is never moved to a third place
    expect(await codeOf(move(v, exportV, loser, { dry: true }))).toBe('source_moved');
  });

  it('M12-02g: two loads of one export into one tenant take turns: while a batch of the first is open the second writes nothing, then it finds every row present', async () => {
    const w = await world('turns');
    const booking = await book(w, 48);
    const exportId = await exported(w);
    const wipe = await t.raw('postgres'); // plays the disaster: the attendees are gone
    await wipe.query('set session_replication_role = replica');
    await wipe.query('delete from platform.booking_attendee where tenant_id = $1', [w.tenantId]);
    await wipe.end();
    let opened = () => {};
    let release = () => {};
    const isOpen = new Promise<void>((r) => {
      opened = r;
    });
    const go = new Promise<void>((r) => {
      release = r;
    });
    const entered: string[] = [];
    const load = (before: (entity: string) => void, after: (entity: string) => Promise<void>) =>
      restoreTenant(
        {
          db: t.db,
          clock,
          registry,
          files,
          sinks: RESTORE_SINKS.map((s) => ({
            ...s,
            async load(tx, rows, ctx) {
              before(s.entity);
              const r = await s.load(tx, rows, ctx);
              await after(s.entity);
              return r;
            },
          })),
        },
        { tenantId: w.tenantId, exportId, confirm: true, ...OPS },
      );
    const first = load(
      () => {},
      async (entity) => {
        if (entity !== 'booking_attendees') return;
        opened();
        await go;
      },
    );
    await isOpen;
    const second = load(
      (entity) => entered.push(entity),
      async () => {},
    );
    let early: string[];
    try {
      await waiting(1);
      early = [...entered];
    } finally {
      release();
    }
    const [one, two] = await Promise.all([first, second]);
    expect(early).toEqual([]);
    expect([one.perEntity.booking_attendees, one.alreadyPresent.booking_attendees]).toEqual([1, 0]);
    expect([two.perEntity.booking_attendees, two.alreadyPresent.booking_attendees]).toEqual([0, 1]);
    expect(await count('platform.booking_attendee', w.tenantId, `booking_id = '${booking}'`)).toBe(1);
  });
});

describe('cancelling a move', () => {
  it('before the target was ever opened: the source can be reopened, the target never; a second cancel changes nothing', async () => {
    const w = await world('cancel');
    const b = await book(w, 48);
    const exportId = await exported(w);
    const to = await target();
    await move(w, exportId, to);
    expect(await cancel(w.tenantId, to, false)).toEqual({
      dryRun: true,
      repeated: false,
      releaseStarted: false,
      bookings: [b],
      entriesLeft: [],
    });
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(to); // the dry run wrote nothing
    expect((await moveMarkOf(t.db, to))?.movedTo).toBeNull();

    // the two tenants given the wrong way round, on a live move: not "already cancelled", and nothing changes
    expect(await codeOf(cancel(to, w.tenantId))).toBe('wrong_way_round');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(to);
    expect(await cancel(w.tenantId, to)).toEqual({
      dryRun: false,
      repeated: false,
      releaseStarted: false,
      bookings: [b],
      entriesLeft: [],
    });
    expect(await codeOf(cancel(to, w.tenantId))).toBe('wrong_way_round');
    expect(await moveMarkOf(t.db, w.tenantId)).toMatchObject({ movedTo: null, mode: 'maintenance' });
    expect((await moveMarkOf(t.db, to))?.movedTo).toBe(w.tenantId);
    expect(await codeOf(reopen(to))).toBe('moved_out');
    expect(await codeOf(move(w, exportId, to))).toBe('moved_out');
    expect(await cancel(w.tenantId, to)).toEqual({
      dryRun: false,
      repeated: true,
      releaseStarted: false,
      bookings: [b],
      entriesLeft: [],
    });
    expect(await audits(w.tenantId, 'tenant.move_cancelled')).toBe(1);
    expect(await codeOf(reopen(w.tenantId))).toBe('ok');
    // the clinic may move again, to a new tenant
    await enter(w.tenantId);
    expect((await move(w, exportId, await target())).marked).toBe(true);
  });

  it('refused once the target was opened, also when it is back in maintenance; refused for tenants that are not this move', async () => {
    const w = await world('opened');
    const exportId = await exported(w);
    const to = await target();
    const stranger = await target();
    expect(await codeOf(cancel(w.tenantId, to))).toBe('not_moved');
    await move(w, exportId, to);
    expect(await codeOf(cancel(w.tenantId, stranger))).toBe('not_moved');
    expect((await moveMarkOf(t.db, stranger))?.movedTo).toBeNull();
    clock.advance(60_000);
    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    expect(await codeOf(cancel(w.tenantId, to))).toBe('target_opened');
    clock.advance(60_000);
    await enter(to);
    expect(await codeOf(cancel(w.tenantId, to))).toBe('target_opened');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(to);
    expect(await codeOf(reopen(w.tenantId))).toBe('moved_out');
  });

  it('against the target being opened at the same moment: exactly one of the two wins, every time', async () => {
    const w = await world('race');
    const exportId = await exported(w);
    const wins = { cancel: 0, open: 0 };
    for (let i = 0; i < 12; i++) {
      const to = await target();
      if (i === 0) await move(w, exportId, to);
      else {
        expect(await mark(w.tenantId, to)).toBe(true);
        await loaded(to);
      }
      await nothingToRelease(t.db, clock, to);
      const pair = [() => codeOf(cancel(w.tenantId, to)), () => codeOf(reopen(to))];
      const [a, b] = await Promise.all(
        i % 2 === 0 ? pair.map((f) => f()) : [...pair].reverse().map((f) => f()),
      );
      const [cancelled, opened] = i % 2 === 0 ? [a, b] : [b, a];
      const source = await moveMarkOf(t.db, w.tenantId);
      const now = await moveMarkOf(t.db, to);
      if (cancelled === 'ok') {
        wins.cancel++;
        expect(opened).toBe('moved_out');
        expect(source?.movedTo).toBeNull();
        expect(now).toMatchObject({ movedTo: w.tenantId, mode: 'maintenance' });
      } else {
        wins.open++;
        expect([cancelled, opened]).toEqual(['target_opened', 'ok']);
        expect(source?.movedTo).toBe(to);
        expect(now).toMatchObject({ movedTo: null, mode: 'normal' });
        // start the next round from an unmarked source
        await root.query(
          'update platform.tenant set moved_out_at = null, moved_to = null, moved_target_changes = null where id = $1',
          [w.tenantId],
        );
      }
    }
    expect(wins.cancel + wins.open).toBe(12);
  });

  it('stopped half way: neither tenant can be opened or offboarded, the seal is never taken off, and the same command finishes', async () => {
    const w = await world('half');
    const to = await target();
    await enter(w.tenantId);
    await mark(w.tenantId, to);
    const seal = (targetChanges: number) =>
      sealMoveTarget(t.db, {
        tenantId: to,
        otherTenantId: w.tenantId,
        targetChanges,
        ...OPS,
        clock,
        correlationId: uuidv7(),
      });
    expect(await seal(2)).toBe(false); // only the exact count
    expect(await seal(1)).toBe(true); // the first half of a cancel
    for (const x of [w.tenantId, to]) {
      expect(await codeOf(reopen(x))).toBe('moved_out');
      expect(await codeOf(requestOffboarding(t.db, { tenantId: x, ...OPS, clock }))).toBe('move_cancelled');
    }
    expect(await asProvisioner(to, 'moved_out_at = null, moved_to = null')).toBe('tenant_moved_out');
    // the move run again says to finish the cancel
    expect(await codeOf(move(w, uuidv7(), to))).toBe('cancel_unfinished');
    expect(await cancel(w.tenantId, to)).toMatchObject({ dryRun: false, repeated: false });
    expect(await codeOf(reopen(w.tenantId))).toBe('ok');
    expect(await codeOf(requestOffboarding(t.db, { tenantId: to, ...OPS, clock }))).toBe('ok');
  });

  it('while the move is still loading: the load stops, no restore marker is set, and the source is free', async () => {
    const w = await world('loading');
    await book(w, 48);
    const exportId = await exported(w);
    const to = await target();
    let cancelling: Promise<unknown> = Promise.resolve();
    const outside = AsyncLocalStorage.snapshot(); // another operator's process: not inside the batch's transaction
    // the cancel waits for the batch in progress; the next batch waits for the cancel
    const loading = codeOf(
      move(w, exportId, to, {
        sinks: hooked(() => {
          cancelling = outside(() => cancel(w.tenantId, to));
        }),
      }),
    );
    expect(await loading).toBe('move_cancelled');
    await cancelling;
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBeNull();
    expect((await moveMarkOf(t.db, to))?.movedTo).toBe(w.tenantId);
    expect(await audits(to, 'tenant.restored')).toBe(0);
    // the half loaded target stays shut for good: not opened, and not unsealed by direct SQL either
    expect(await codeOf(reopen(to))).toBe('moved_out');
    expect(await asProvisioner(to, 'moved_out_at = null, moved_to = null')).toBe('tenant_moved_out');
    expect(await codeOf(cancel(w.tenantId, to))).toBe('ok');
    expect((await moveMarkOf(t.db, to))?.movedTo).toBe(w.tenantId);
  });

  it('two hosts whose clocks are hours apart: a target never opened can be sealed, one opened and closed again cannot', async () => {
    const host = (hours: number) =>
      new TestClock(new Date(clock.now().getTime() + hours * HOUR).toISOString());
    const w = await world('clocks');
    const exportId = await exported(w);
    const to = (await makeTenant(t.db, `Moved target ${++seq}`, 'AE')).tenantId;
    // the target entered maintenance "three hours after" the move that came later
    await startMaintenance(t.db, { ...command(to), clock: host(3) });
    await move(w, exportId, to);
    expect(await codeOf(cancel(w.tenantId, to))).toBe('ok');

    const second = await target();
    await move(w, exportId, second);
    // opened, and back in maintenance "three hours before" the move began
    await nothingToRelease(t.db, clock, second);
    await remindersDone(t.db, clock, second);
    await endMaintenance(t.db, { ...command(second), clock: host(-3) });
    await startMaintenance(t.db, { ...command(second), clock: host(-3) });
    expect(await codeOf(cancel(w.tenantId, second))).toBe('target_opened');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(second);
  });

  it('a move stopped after it claimed its target: the source is free, the target cannot be opened, and the cancel seals it; so does the target that lost against another one', async () => {
    const w = await world('claimed');
    const exportId = await exported(w);
    const [claimed, winner] = [await target(), await target()];
    await claimMoveTarget(t.db, {
      tenantId: claimed,
      otherTenantId: w.tenantId,
      ...OPS,
      clock,
      correlationId: uuidv7(),
    });
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBeNull();
    expect(await codeOf(reopen(claimed))).toBe('move_unfinished');
    await move(w, exportId, winner);
    expect(await codeOf(cancel(w.tenantId, claimed))).toBe('ok');
    expect(await codeOf(reopen(claimed))).toBe('moved_out');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(winner); // the real move is untouched
  });
});

describe('the old clinic is given up only when the new one holds everything and was opened', () => {
  /** the answer of each of the three steps, as if the one before had been recorded */
  async function steps(tenantId: string): Promise<string[]> {
    const a = { tenantId, ...OPS, clock };
    const out: string[] = [];
    const set = (sqlText: string) =>
      root.query(`update platform.tenant set ${sqlText} where id = $1`, [tenantId]);
    out.push(await codeOf(requestOffboarding(t.db, a)));
    await set('offboarding_step = 1');
    out.push(await codeOf(freezeTenant(t.db, a)));
    await set(
      "state = 'offboarding', mode = 'normal', offboarding_step = 4, offboarding_wait_until = '2026-01-01'",
    );
    out.push(
      await codeOf(
        deleteTenant(t.db, {
          ...a,
          files,
          secrets: new InMemorySecretStore(),
          outside: [],
          acceptNotExported: notExportedIn(EXPORT_FORMAT_VERSION).map((c) => c.code),
        }),
      ),
    );
    await set(
      "state = 'active', mode = 'maintenance', offboarding_step = null, offboarding_wait_until = null",
    );
    return out;
  }
  const REFUSED = ['move_unfinished', 'move_unfinished', 'move_unfinished'];

  it('refused at the request, the freeze and the deletion: after a load that stopped part way, and when loaded but never opened; allowed once opened, also when suspended later', async () => {
    const w = await world('give-up');
    await book(w, 48);
    const exportId = await exported(w);
    const to = await target();
    await root.query("update platform.tenant set clinic_phone = '+97145550142' where id = $1", [to]);
    await expect(move(w, exportId, to, { sinks: failsAt('booking_attendees') })).rejects.toThrow(
      'the load stopped',
    );
    expect(await count('platform.booking', to)).toBe(1);
    expect(await count('platform.booking_attendee', to)).toBe(0); // nobody to remind
    expect(await steps(w.tenantId)).toEqual(REFUSED);
    // half a clinic is never opened: not by the command, not by direct SQL
    expect(await codeOf(reopen(to))).toBe('move_unfinished');
    expect(await asProvisioner(to, "mode = 'normal'")).toBe('tenant_move_unfinished');
    expect(await asProvisioner(to, "mode = 'normal', move_loaded_at = now()")).toBe('tenant_move_unfinished');
    expect(await asProvisioner(to, 'move_source = null')).toBe('tenant_move_unfinished');

    expect((await move(w, exportId, to)).marked).toBe(true); // the same move goes on from there
    expect(await count('platform.booking', to)).toBe(1);
    expect(await count('platform.booking_attendee', to)).toBe(1);
    expect(await steps(w.tenantId)).toEqual(REFUSED);

    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    await suspend(t.db, command(to));
    expect(await codeOf(requestOffboarding(t.db, { tenantId: w.tenantId, ...OPS, clock }))).toBe('ok');
    await reactivate(t.db, command(to));
    await enter(to);
    expect(await codeOf(freezeTenant(t.db, { tenantId: w.tenantId, ...OPS, clock }))).toBe('ok');
    // the deletion now stops at its own next rule only
    expect(
      await codeOf(
        deleteTenant(t.db, {
          tenantId: w.tenantId,
          ...OPS,
          clock,
          files,
          secrets: new InMemorySecretStore(),
          outside: [],
          acceptNotExported: notExportedIn(EXPORT_FORMAT_VERSION).map((c) => c.code),
        }),
      ),
    ).toBe('out_of_order');
    expect(await codeOf(move(w, exportId, to))).not.toBe('ok'); // nothing more is loaded into the opened clinic
  });

  it('a cancel after a load that stopped part way: the half loaded target can never be opened, the source can', async () => {
    const w = await world('half-loaded');
    await book(w, 48);
    const exportId = await exported(w);
    const to = await target();
    await expect(move(w, exportId, to, { sinks: failsAt('booking_attendees') })).rejects.toThrow(
      'the load stopped',
    );
    expect(await codeOf(cancel(w.tenantId, to))).toBe('ok');
    expect(await codeOf(reopen(to))).toBe('moved_out');
    expect(await asProvisioner(to, "moved_out_at = null, moved_to = null, mode = 'normal'")).toBe(
      'tenant_moved_out',
    );
    expect(await codeOf(reopen(w.tenantId))).toBe('ok');
    expect(await codeOf(requestOffboarding(t.db, { tenantId: to, ...OPS, clock }))).toBe('ok');
  });
});

describe('a move goes only into a new and empty tenant', () => {
  it('another real clinic in maintenance, one opened before, one restored into, one of another move, one with a message: refused on the dry run and confirmed, nothing changes', async () => {
    const w = await world('source');
    await book(w, 48);
    const exportId = await exported(w);
    const real = await world('real');
    await enter(real.tenantId); // for the first time, like a new tenant
    const opened = await target();
    await reopen(opened);
    await enter(opened);
    const restored = await target();
    await root.query('update platform.tenant set last_restore_at = $1 where id = $2', [
      clock.now(),
      restored,
    ]);
    const claimed = await target();
    await claimMoveTarget(t.db, {
      tenantId: claimed,
      otherTenantId: real.tenantId,
      ...OPS,
      clock,
      correlationId: uuidv7(),
    });
    const messaged = await target();
    const routeId = await t.db.withConnector(messaged, (tx) =>
      connectRoute(tx, 'gallabox', `digest-messaged-${uuidv7()}`),
    );
    await t.db.withTenant(messaged, async (tx) => {
      await storeInboxEntry(tx, {
        routeId,
        system: 'gallabox',
        vendorEventId: `wamid.synthetic-${uuidv7()}`,
        eventType: 'message',
        payload: {},
      });
    });
    const before = await moveMarkOf(t.db, real.tenantId);
    for (const [name, id] of Object.entries({ real: real.tenantId, opened, restored, claimed, messaged }))
      for (const dry of [true, false])
        expect(await codeOf(move(w, exportId, id, { dry })), `${name} ${dry}`).toBe('target_not_new');
    expect(await moveMarkOf(t.db, real.tenantId)).toEqual(before);
    expect(await count('contact.contact', real.tenantId)).toBe(1);
    expect(await count('platform.booking', real.tenantId)).toBe(0);
    expect(await moveMarkOf(t.db, w.tenantId)).toMatchObject({ movedTo: null, movedTargetChanges: null });
    expect((await runs(w)).map((r) => r.state)).toEqual(['waiting']); // its reminder is still there
    expect((await move(w, exportId, await target())).marked).toBe(true); // control
  });

  it('a clinic in use without any record yet (a WhatsApp number, a Meta Page, a published workflow, a second person) is refused; a new tenant with its first admin is not', async () => {
    const w = await world('source-2');
    const exportId = await exported(w);
    const route = (to: string, system: 'gallabox' | 'meta_leadgen') =>
      t.db.withConnector(to, (tx) => connectRoute(tx, system, `used-${uuidv7()}`));
    const use: [string, (to: string) => Promise<unknown>][] = [
      [
        'connections',
        async (to) => {
          const routeId = await route(to, 'gallabox');
          return t.db.withConnector(to, (tx) =>
            createWhatsAppConnection(tx, {
              routeId,
              phoneNumberId: `pn_used_${seq}`,
              displayPhone: '+971500000001',
              wabaId: 'waba_used',
            }),
          );
        },
      ],
      [
        'connections',
        async (to) =>
          root.query(
            `insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref)
             values ($1, $2, '100000000000001', 'Synthetic page', $3)`,
            [to, await route(to, 'meta_leadgen'), `meta/${to}/${uuidv7()}`],
          ),
      ],
      [
        'workflows',
        (to) =>
          root.query(
            `insert into platform.workflow (tenant_id, name, trigger_event, definition, status, created_at)
             values ($1, 'Used', 'booking.created', '{"steps":[]}', 'active', now())`,
            [to],
          ),
      ],
      [
        'people',
        (to) => addStaffMember(t.db, testKeys(), { tenantId: to, email: `target-${++seq}@example.invalid` }),
      ],
    ];
    for (const [what, make] of use) {
      const to = await target(); // with its first admin
      await make(to);
      for (const dry of [true, false])
        await expect(move(w, exportId, to, { dry }), what).rejects.toMatchObject({
          code: 'target_not_new',
          entity: what,
        });
      expect((await moveMarkOf(t.db, to))?.moveSource).toBeNull();
    }
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBeNull();
    const fresh = await target();
    expect(await count('iam.membership', fresh)).toBe(1);
    expect((await move(w, exportId, fresh)).marked).toBe(true); // control
  });

  it('a new tenant row never carries a mark, a claim or a count; the count is the database’s own', async () => {
    const insert = async (columns: string, values: string): Promise<string> => {
      const p = await t.raw('crm_provisioner');
      const id = uuidv7();
      await p.query('begin');
      try {
        await p.query("select set_config('app.tenant_id', $1, true)", [id]);
        await p.query(
          `insert into platform.tenant (id, name, country_code${columns}) values ('${id}', 'Synthetic', 'AE'${values})`,
        );
        return 'ok';
      } catch (e) {
        return (e as { constraint?: string }).constraint ?? (e as Error).message;
      } finally {
        await p.query('rollback');
        await p.end();
      }
    };
    const x = uuidv7();
    expect(await insert('', '')).toBe('ok'); // control
    expect(await insert(', moved_out_at, moved_to', `, now(), '${x}'`)).toBe('tenant_moved_out');
    expect(await insert(', move_source', `, '${x}'`)).toBe('tenant_moved_out');
    expect(await insert(', move_source, move_loaded_at', `, '${x}', now()`)).toBe('tenant_moved_out');
    expect(await insert(', mode_changes', ', 1')).toBe('tenant_moved_out');
    const to = await target();
    expect(await asProvisioner(to, 'mode_changes = 0')).toBe('42501');
    await root.query('update platform.tenant set mode_changes = 0 where id = $1', [to]);
    expect((await moveMarkOf(t.db, to))?.modeChanges).toBe(1);
  });
});

describe('the source while its work is ended (S2)', () => {
  /** the claim, S1 and S2 of a move without its first checks and without a load */
  const close = (w: World, to: string) =>
    closeMoveSource(t.db, {
      source: w.tenantId,
      target: to,
      targetChanges: 1,
      discardOutbox: deleteOutboxRows,
      ...OPS,
      clock,
      correlationId: uuidv7(),
    });
  it('a worker that stood still with a claimed message and comes back after the move finds its claim gone and calls nobody', async () => {
    const w = await world('returns');
    const booking = await book(w, 48);
    const exportId = await exported(w);
    await reopen(w.tenantId);
    const attempt = await queueSend(w, booking);
    let wake = () => {};
    hold = new Promise((r) => {
      wake = r;
    });
    const working = pool('a').runOnce();
    await expect
      .poll(() => count('platform.work_item', w.tenantId, `kind = '${SEND_KIND}' and state = 'claimed'`), {
        timeout: 10_000,
      })
      .toBe(1);
    await enter(w.tenantId);
    clock.advance(HOUR); // long past its lease
    const to = await target();
    expect((await move(w, exportId, to)).sourceEnded).toMatchObject({ sends: 1, unknownSends: 0 });
    wake();
    await working;
    expect(sent(w)).toBe(0);
    expect((await attempts(w)).find((a) => a.id === attempt)).toMatchObject({
      status: 'failed',
      error_code: 'tenant_moved',
    });
    expect(await count('platform.work_item', w.tenantId, `kind = '${SEND_KIND}' and state = 'dropped'`)).toBe(
      1,
    );
  });

  it('work a worker still holds after the mark: S2 itself refuses and ends nothing; the same move finishes later', async () => {
    const w = await world('recheck');
    await queueSend(w, await book(w, 48), new Date(clock.now().getTime() + HOUR));
    await enter(w.tenantId);
    const to = await target();
    await root.query(
      `update platform.work_item set state = 'claimed', claimed_by = 'busy', claimed_at = $1, lease_until = $2, attempt = 1
        where tenant_id = $3 and state = 'ready' and kind = $4`,
      [clock.now(), new Date(clock.now().getTime() + 60_000), w.tenantId, SEND_KIND],
    );
    expect(await codeOf(close(w, to))).toBe('work_in_flight');
    expect((await moveMarkOf(t.db, w.tenantId))?.movedTo).toBe(to); // closed already, so nothing runs
    expect((await runs(w)).map((r) => r.state)).toEqual(['waiting']);
    expect((await attempts(w)).map((a) => a.status)).toEqual(['queued']);
    clock.advance(HOUR);
    expect(await close(w, to)).toMatchObject({ runs: 1, sends: 1 });
  });

  it('a cancel that seals the target between the claim and the mark: the mark is taken off again, nothing is ended, and the source can be opened', async () => {
    const w = await world('late-seal');
    await queueSend(w, await book(w, 48), new Date(clock.now().getTime() + HOUR));
    await enter(w.tenantId);
    const to = await target();
    const holder = await t.raw('postgres');
    await holder.query('begin');
    await holder.query("select pg_advisory_xact_lock(hashtextextended('tenant-lifecycle:' || $1, 0))", [
      w.tenantId,
    ]);
    const closing = codeOf(close(w, to)); // has claimed the target, waits to mark the source
    await waiting(1);
    const claimed = await root.query('select move_source from platform.tenant where id = $1', [to]);
    expect(claimed.rows[0].move_source).toBe(w.tenantId);
    // the first half of a cancel, from another process (the provisioning connection of this one is waiting)
    await root.query('update platform.tenant set moved_out_at = $1, moved_to = $2 where id = $3', [
      clock.now(),
      w.tenantId,
      to,
    ]);
    await holder.query('commit');
    await holder.end();
    expect(await closing).toBe('move_cancelled');
    expect(await audits(w.tenantId, 'tenant.moved_out')).toBe(1); // it was marked, and then cleared
    expect(await moveMarkOf(t.db, w.tenantId)).toMatchObject({ movedTo: null, movedTargetChanges: null });
    expect((await runs(w)).map((r) => r.state)).toEqual(['waiting']);
    expect((await attempts(w)).map((a) => a.status)).toEqual(['queued']);
    expect(await codeOf(reopen(w.tenantId))).toBe('ok');
    expect(await codeOf(reopen(to))).toBe('moved_out');
  });

  it('against an erasure of the same person, in both orders: no deadlock, both finish, no message, number or text is left', async () => {
    const erase = (w: World) =>
      t.db.withTenant(w.tenantId, (tx) =>
        eraseContact(ctxOf(tx), w.contactId, {
          keys: fpKeys,
          grants: new Grants(
            ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map(
              (permission) => ({ permission, scope: { type: 'tenant' as const } }),
            ),
          ),
          messages: createMessageErasure(fpKeys),
        }),
      );
    for (const first of ['move', 'erasure']) {
      const w = await world(`erase-${first}`);
      const booking = await book(w, 48);
      const ids = [];
      for (let i = 1; i <= 3; i++)
        ids.push(await queueSend(w, booking, new Date(clock.now().getTime() + i * HOUR)));
      await enter(w.tenantId);
      const to = await target();
      // both want the messages; a third session holds the last one, so each stands with its other locks taken
      const holder = await t.raw('postgres');
      await holder.query('begin');
      await holder.query('select 1 from inbound.message_attempt where id = $1 for update', [
        [...ids].sort().at(-1),
      ]);
      const start = { move: () => close(w, to), erasure: () => erase(w) };
      const one = first === 'move' ? start.move() : start.erasure();
      await waiting(1);
      const two = first === 'move' ? start.erasure() : start.move();
      await waiting(2);
      await holder.query('commit');
      await holder.end();
      await Promise.all([one, two]);
      const after = await attempts(w);
      expect(after.map((a) => a.status)).toEqual(['failed', 'failed', 'failed']);
      expect(new Set(after.map((a) => a.error_code)), first).toEqual(
        new Set([first === 'move' ? 'tenant_moved' : RECIPIENT_ERASED]),
      );
      expect(await count('inbound.message_outbox', w.tenantId)).toBe(0);
      expect((await runs(w)).map((r) => r.reason)).toEqual(['tenant_moved']);
    }
  });
});

describe('a moved clinic that is being offboarded (state offboarding, mode normal)', () => {
  it('with a queued message, a due reminder and a new incoming message: no provider call, no new attempt, no new run; an ordinary clinic with the same sends', async () => {
    const w = await world('frozen');
    const control = await world('frozen-control');
    for (const x of [w, control]) {
      const b = await book(x, 24);
      await queueSend(x, b, new Date(clock.now().getTime() + HOUR));
    }
    // only the mark, so the send and the run are still there: the worst case
    await enter(w.tenantId);
    const to = await target();
    expect(await mark(w.tenantId, to)).toBe(true);
    await loaded(to);
    // M12-07: the hourly clearing of raw messages is let in; the send beside it stays held, in both states
    const clearing = async () => {
      const id = uuidv7();
      await t.db.withTenant(w.tenantId, (tx) =>
        storeInboxEntry(tx, {
          routeId: w.routeId,
          system: 'gallabox',
          vendorEventId: id,
          eventType: 'message',
          payload: { id },
        }),
      );
      await root.query(
        'update inbound.inbox set received_at = $2, processed = true, processed_at = $2 where vendor_event_id = $1',
        [id, new Date(clock.now().getTime() - 31 * 24 * HOUR)],
      );
      expect(
        await t.db.withTenant(w.tenantId, (tx) => ensureRawMessagePurge(tx, registry, clock, uuidv7())),
      ).toBe(true);
      await live(2); // past the moment the send was due
      const r = await root.query('select payload from inbound.inbox where vendor_event_id = $1', [id]);
      expect(r.rows[0].payload).toEqual({ erased: true });
      expect((await attempts(w)).map((x) => x.status)).toEqual(['queued']);
      expect(sent(w)).toBe(0);
    };
    await clearing();
    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    await requestOffboarding(t.db, { tenantId: w.tenantId, ...OPS, clock });
    await freezeTenant(t.db, { tenantId: w.tenantId, ...OPS, clock });
    expect(await moveMarkOf(t.db, w.tenantId)).toMatchObject({ state: 'offboarding', mode: 'normal' });
    await live(24); // the clearing is armed at most once a day
    await clearing();
    const before = { attempts: await attempts(w), runs: await runs(w) };
    expect(before.attempts.map((a) => a.status)).toEqual(['queued']);
    expect(before.runs.map((r) => r.state)).toEqual(['waiting']);
    const inbox: string[] = [];
    for (const x of [w, control])
      await t.db.withTenant(x.tenantId, async (tx) => {
        const id = `wamid.synthetic-moved-${uuidv7()}`;
        const r = await storeInboxEntry(tx, {
          routeId: x.routeId,
          system: 'gallabox',
          vendorEventId: id,
          eventType: 'message',
          payload: {
            id,
            accountId: 'acct-synthetic',
            channelId: 'chan-synthetic',
            whatsapp: {
              from: x.digits,
              type: 'text',
              text: { body: 'hello' },
              time: clock.now().toISOString(),
            },
          },
        });
        await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
        inbox.push(r.id);
      });
    await live(48);
    expect(sent(w)).toBe(0);
    expect({ attempts: await attempts(w), runs: await runs(w) }).toEqual(before);
    const processed = async (id: string | undefined) =>
      (await root.query('select processed from inbound.inbox where id = $1', [id])).rows[0].processed;
    expect(await processed(inbox[0])).toBe(false);
    expect(await processed(inbox[1])).toBe(true);
    expect(sent(control)).toBe(2);
  });
});
