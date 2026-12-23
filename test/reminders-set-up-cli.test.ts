// M12-02c: the whole real way of a move, by the operator's own commands and in the runbook's order, to the reminder that arrives:
// move, connect the number, release-connections, read-unite, set-up-reminders, the entries left behind, end-maintenance. No record of a
// step is written by the test. The workers run on a TestClock that starts now; the commands use the host's clock. Real PostgreSQL 18,
// the real workflow engine and send path; WhatsApp is the simulator. Synthetic data only.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { addContactPoint, createContact, registerContactGuards } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { publishWorkflow } from '../src/platform/automation/engine.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { testKeys } from './support/identity.ts';

const HOUR = 3_600_000;
const clock = new TestClock(new Date().toISOString());
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());
const sim = createSimulatedChannel({ clock });
const sendDeps: SendDeps = {
  ...createSendDeps({
    clock,
    registry,
    logger: createLogger({ clock, destination: { write: () => true } as never }),
    metrics: new MetricsRegistry(),
    stepStillValid: (tx, a) => runtime.workflow.stepStillValid(tx, a.idempotencyKey),
  }),
  channelFor: async () => sim.channel,
};
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));
runtime.automation.registerTrigger({
  name: 'booking.created',
  module: 'scheduling',
  eventType: 'booking.created',
  guards: ['record_state'],
  expiry: { dropAfterMs: 720 * HOUR },
  idempotencyKey: 'run_step_anchor',
  entityType: 'booking',
  onLateEvent: 'start',
});
registerWorkflowMessaging(runtime.automation, { clock, registry, sendPath: () => send });
registerContactGuards(runtime.automation);

const fileKey = randomBytes(32);
const erasureKey = randomBytes(32).toString('base64');
let t: TestDb;
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;

beforeAll(async () => {
  t = await createTestDb();
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-reminders-cli-test-'));
  files = createFiles({ dir, encryptionKey: fileKey });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const run = (tool: string, ...args: string[]) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(
      process.execPath,
      [`tools/ops/${tool}.ts`, ...args, '--operator', 'ops.handle', '--ticket', 'OPS-1202'],
      {
        timeout: 90_000,
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'test',
          CRM_DB_HOST: t.config.host,
          CRM_DB_PORT: String(t.config.port),
          CRM_DB_NAME: t.name,
          CRM_DB_PASSWORD: DB_PASSWORD,
          CRM_DEV_SECRETS_DIR: dir,
          CRM_ERASURE_FINGERPRINT_KEY: erasureKey,
          FILES_ROOT: dir,
          FILES_ENCRYPTION_KEY: fileKey.toString('base64'),
        },
      },
      (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, out: `${stdout}\n${stderr}` }),
    ),
  );
async function ok(tool: string, ...args: string[]): Promise<string> {
  const r = await run(tool, ...args);
  expect(r.code, r.out).toBe(0);
  return r.out;
}
async function drain(): Promise<void> {
  for (let n = 1; n > 0; ) {
    n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `rem-cli-${pool}`,
          concurrency: 2,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
  }
}

describe('a move by the commands alone', () => {
  it('each step in the order of the runbook; the opening asks for what is missing; the reminder then arrives once, two hours before the visit', async () => {
    const { tenantId: from } = await makeTenant(t.db, 'Whole way', 'AE');
    const m = await addStaffMember(t.db, testKeys(), { tenantId: from, email: 'whole@example.invalid' });
    const member = { kind: 'membership' as const, id: m.membershipId };
    await grantPermissions(t.db, from, member, [
      'workflows.publish',
      'conversations.manage',
      'export.run',
      'health_data.view',
      'sensitive_data.view',
      'revenue.view',
      'conversations.view',
    ]);
    const { loc, booking } = await t.db.withTenant(from, async (tx) => {
      const access = createAccess({ tx, catalogue, actor: member, clock });
      await publishWorkflow(
        tx,
        { clock, access, automation: runtime.automation, actor: member, correlationId: uuidv7() },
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
                },
              },
            ],
          },
          allowChained: false,
        },
      );
      const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
      const s = await tx.db
        .insertInto('platform.booking_service')
        .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 1 })
        .returning('id')
        .executeTakeFirstOrThrow();
      const r = await tx.db
        .insertInto('platform.bookable_resource')
        .values({ location_id: l.id, name: 'Chair' })
        .returning('id')
        .executeTakeFirstOrThrow();
      const c = {
        tx,
        clock,
        registry,
        actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
        origin: 'user' as const,
      };
      const k = await createContact(c, { name: 'Synthetic One', locationId: l.id });
      await addContactPoint(c, k.id, { kind: 'phone', value: '+971500004001' });
      const b = await createBooking(
        tx,
        { clock, access, events: { bus: runtime.bus, origin: 'user', correlationId: uuidv7() } },
        {
          locationId: l.id,
          serviceId: s.id,
          startsAt: new Date(clock.now().getTime() + 30 * HOUR),
          resourceIds: [r.id],
          contactIds: [k.id],
        },
      );
      return { loc: l.id, booking: b.id };
    });
    await drain();
    const { id: exportId } = await t.db.withTenant(from, (tx) =>
      requestExport(tx, { registry, clock }, { membershipId: m.membershipId, correlationId: uuidv7() }),
    );
    await drain();
    // a website entry that comes after the export
    const late = uuidv7();
    await wipe.query(
      `insert into inbound.inbox (id, hosted_form_id, tenant_id, system, vendor_event_id, event_type, payload, source, received_at, processed)
       values ($1::uuid, $1::uuid, $2, 'hosted_form', 'late', 'entry', '{}', 'hosted_form', $3, false)`,
      [late, from, new Date()],
    );
    const { tenantId: to } = await makeTenant(t.db, 'Whole way target', 'AE');
    const life = (command: string, tenant: string, ...more: string[]) =>
      run('tenant-lifecycle', command, '--tenant', tenant, '--reason', 'move', '--confirm', ...more);
    for (const id of [from, to]) expect((await life('start-maintenance', id)).code).toBe(0);
    await ok(
      'restore-tenant',
      'move',
      '--from',
      from,
      '--to',
      to,
      '--export',
      exportId,
      '--accept-waiting-left-behind',
      '--confirm',
    );
    expect((await life('end-maintenance', to)).out).toContain('Refused (connections_not_released)');
    await ok('move-connections', 'release-connections', '--from', from, '--to', to, '--confirm');
    // the number of the new clinic, as its administrator connects it
    const connection = await t.db.withConnector(to, async (tx) =>
      createWhatsAppConnection(tx, {
        routeId: await connectRoute(tx, 'gallabox', 'digest-whole-way'),
        phoneNumberId: 'pn_whole',
        displayPhone: '+971500000000',
        wabaId: 'waba_whole',
      }),
    );
    sim.controls.setTemplate({
      providerTemplateId: 'tp_reminder',
      name: 'appointment_reminder',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });
    await t.db.withTenant(to, async (tx) => {
      await sql`insert into inbound.connection_location (connection_id, location_id) values (${connection}, ${loc})`.execute(
        tx.db,
      );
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
    });

    const setUp = ['restore-tenant', 'set-up-reminders', '--tenant', to] as const;
    expect((await run(...setUp, '--confirm')).out).toContain('Refused (unite_not_read)');
    expect(await ok('restore-tenant', 'read-unite', '--tenant', to, '--confirm')).toContain('Skipped');
    const held = await life('end-maintenance', to);
    expect(held.code).toBe(2);
    expect(held.out).toContain('Refused (reminders_not_set_up)');
    expect(held.out).toContain(`  ${booking}`);
    expect(await ok(...setUp)).toContain('Dry run: nothing was set up');
    expect((await life('end-maintenance', to)).out).toContain('Refused (reminders_not_set_up)');
    const done = await ok(...setUp, '--confirm');
    expect(done).toContain('reminders: 1 set up, 0 on the call list, 0 nothing to do');
    expect(done).toContain('CALL LIST: empty.');
    // now, and only now, the opening goes on to the entries
    const entries = await life('end-maintenance', to);
    expect(entries.out).toContain('Refused (entries_left_behind)');
    expect(entries.out).toContain(late);
    const opened = await life('end-maintenance', to, '--accept-entries-left-behind');
    expect(opened.code, opened.out).toBe(0);
    expect(opened.out).not.toContain('CALL NOW');

    clock.set(new Date(clock.now().getTime() + 27 * HOUR));
    await drain();
    expect(sim.controls.messages).toHaveLength(0);
    clock.set(new Date(clock.now().getTime() + HOUR));
    await drain();
    expect(sim.controls.messages).toHaveLength(1);
    expect(JSON.stringify(sim.controls.messages[0])).toContain('971500004001');
    clock.set(new Date(clock.now().getTime() + HOUR));
    await drain();
    expect(sim.controls.messages).toHaveLength(1);
  }, 240_000);
});
