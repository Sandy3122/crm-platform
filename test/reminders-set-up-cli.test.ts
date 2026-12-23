// M12-02c: the whole real way of a move in the runbook's order, to the reminder that arrives: move, connect-unite, read-unite,
// prepare-keys, release-connections, connect-target, confirm-gap, the early look at the entries left behind, set-up-reminders,
// end-maintenance. No record of a step and no connection of the new clinic is written by the test. Real PostgreSQL 18, the real
// workflow engine and send path. The workers run on a TestClock that starts now; the commands use the host's clock.
//
// Every step is the operator's own command, except three: prepare-keys, release-connections and connect-target call the provider,
// and the command has no other address for it. They run here as the command calls them, against the local fake of Gallabox.
// What stays by hand: the clinic of the old side is made by the test (its number too), the send at the end goes to the simulator,
// and "two hours passed" for the reminder that is too late is a changed visit time. Unite and Meta Pages: not in this clinic
// (test/restore-unite-read.test.ts, test/move-connections.test.ts). Synthetic data only.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { moveConnectionDeps } from '../src/app/restore-connections.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { addContactPoint, createContact, registerContactGuards } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { publishWorkflow } from '../src/platform/automation/engine.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { registerTemplate } from '../src/platform/inbound/index.ts';
import { localDateTime } from '../src/platform/locale/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  type ConnectDeps,
  connectGallaboxStored,
  createSimulatedChannel,
  setLocationConnection,
} from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { connectTarget } from '../src/platform/restore/connect-target.ts';
import { exportForMove } from '../src/platform/restore/index.ts';
import { prepareKeys, releaseConnections } from '../src/platform/restore/release-connections.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { FAKE_ACCOUNT, FAKE_CHANNEL, FAKE_KEY, FAKE_SECRET, GallaboxFake } from './support/gallabox-fake.ts';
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
const gallabox = new GallaboxFake();
let secrets: LocalFileSecretStore;
let outside: ReturnType<typeof moveConnectionDeps>;

beforeAll(async () => {
  t = await createTestDb();
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-reminders-cli-test-'));
  files = createFiles({ dir, encryptionKey: fileKey });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
  await gallabox.start();
  secrets = new LocalFileSecretStore(dir, { NODE_ENV: 'test' });
  outside = moveConnectionDeps({
    db: t.db,
    clock,
    logger: createLogger({ clock, destination: { write: () => true } as never }),
    config: {
      http: { publicBaseUrl: 'https://crm.example.test' },
      unite: { sandboxUrl: undefined, productionUrl: undefined },
    } as never,
    secrets,
    files,
    gallaboxBaseUrl: gallabox.baseUrl,
  });
}, 90_000);
afterAll(async () => {
  await gallabox.stop();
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
  it('each step in the order of the runbook; the opening asks for what is missing; the reminder then arrives once, two hours before the visit, with the time of its Location; one that is too late is not sent, and the command says CALL NOW', async () => {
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
    // half an hour and more away from the zone of its country's pack
    const zone = 'Asia/Kolkata';
    await wipe.query('update platform.location set time_zone = $2 where tenant_id = $1', [from, zone]);
    const oldNumber = (
      await connectGallaboxStored(outside.whatsapp as ConnectDeps, from, {
        secretRef: await secrets.put(
          from,
          'gallabox_keys',
          JSON.stringify({ apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }),
        ),
        accountId: FAKE_ACCOUNT,
        channelId: FAKE_CHANNEL,
        displayPhone: '+971 4 000 1202',
      })
    ).id;
    const { booking, tooLate, startsAt } = await t.db.withTenant(from, async (tx) => {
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
                  var_time: 'appointment_time',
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
      await setLocationConnection(tx, l.id, oldNumber);
      await registerTemplate(
        tx,
        {
          connection_id: oldNumber,
          meta_status: 'APPROVED',
          template_name: 'appointment_reminder',
          language: 'en',
          meta_category: 'UTILITY',
          platform_category: 'transactional',
        },
        clock,
      );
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
      const startsAt = new Date(clock.now().getTime() + 30 * HOUR);
      const visit = async (name: string, phone: string, at: Date) => {
        const k = await createContact(c, { name, locationId: l.id });
        await addContactPoint(c, k.id, { kind: 'phone', value: phone });
        return (
          await createBooking(
            tx,
            { clock, access, events: { bus: runtime.bus, origin: 'user', correlationId: uuidv7() } },
            { locationId: l.id, serviceId: s.id, startsAt: at, resourceIds: [r.id], contactIds: [k.id] },
          )
        ).id;
      };
      return {
        startsAt,
        booking: await visit('Synthetic One', '+971500004001', startsAt),
        tooLate: await visit('Synthetic Two', '+971500004002', new Date(startsAt.getTime() + 2 * HOUR)),
      };
    });
    await drain();
    const { tenantId: to } = await makeTenant(t.db, 'Whole way target', 'AE');
    const life = (command: string, tenant: string, ...more: string[]) =>
      run('tenant-lifecycle', command, '--tenant', tenant, '--reason', 'move', '--confirm', ...more);
    for (const id of [from, to]) expect((await life('start-maintenance', id)).code).toBe(0);
    // the export of the move, made after both clinics were closed (M12-02d)
    const { exportId } = await exportForMove(
      { db: t.db, clock, registry, files, permissions: catalogue },
      {
        tenantId: from,
        membershipId: m.membershipId,
        confirm: true,
        operator: 'ops.handle',
        ticket: 'OPS-1224',
      },
    );
    if (exportId === null) throw new Error('no export was asked for');
    await drain();
    // a website entry that comes after the export
    const late = uuidv7();
    await wipe.query(
      `insert into inbound.inbox (id, hosted_form_id, tenant_id, system, vendor_event_id, event_type, payload, source, received_at, processed)
       values ($1::uuid, $1::uuid, $2, 'hosted_form', 'late', 'entry', '{}', 'hosted_form', $3, false)`,
      [late, from, new Date()],
    );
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
    const pair = ['--from', from, '--to', to] as const;
    expect(await ok('move-connections', 'connect-unite', ...pair, '--confirm')).toContain(
      'no Unite connection',
    );
    const setUpFirst = await run('restore-tenant', 'set-up-reminders', '--tenant', to, '--confirm');
    expect(setUpFirst.out).toContain('Refused (unite_not_read)');
    expect(await ok('restore-tenant', 'read-unite', '--tenant', to, '--confirm')).toContain('Skipped');

    const step = { from, to, confirm: true, operator: 'ops.handle', ticket: 'OPS-1202' };
    gallabox.clearTemplates();
    gallabox.addTemplate('appointment_reminder', 'en', 'UTILITY', 'approved');
    const keys = { whatsapp: [{ id: oldNumber, apiKey: FAKE_KEY, apiSecret: FAKE_SECRET }], pages: [] };
    expect(await prepareKeys(outside, { ...step, keys })).toMatchObject([{ keys: 'checked' }]);
    expect(await releaseConnections(outside, { ...step, side: 'source', giveUp: [] })).toMatchObject({
      complete: true,
      connections: [{ id: oldNumber, outcome: 'released' }],
    });
    expect((await life('end-maintenance', to)).out).toContain('Refused (connection_gap_open)');
    // the template and what it is for come from the provider and the export, not from this test
    expect(await connectTarget(outside, { ...step, leave: [] })).toMatchObject({
      complete: true,
      whatsapp: [{ outcome: 'connected', locations: 1, purposesRead: true, withoutPurpose: [] }],
    });
    expect(await ok('move-connections', 'confirm-gap', ...pair, '--confirm')).toContain(
      'the gap is confirmed',
    );
    sim.controls.setTemplate({
      providerTemplateId: 'tp_reminder',
      name: 'appointment_reminder',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
    });

    const setUp = ['restore-tenant', 'set-up-reminders', '--tenant', to] as const;
    // the early look: refused, and the entries are named all the same
    const held = await life('end-maintenance', to);
    expect(held.code).toBe(2);
    expect(held.out).toContain('Refused (reminders_not_set_up)');
    expect(held.out).toContain(`  ${booking}`);
    expect(held.out).toContain(`  ${late}  website form`);
    expect(await ok(...setUp)).toContain('Dry run: nothing was set up');
    expect((await life('end-maintenance', to)).out).toContain('Refused (reminders_not_set_up)');
    const done = await ok(...setUp, '--confirm');
    expect(done).toContain('reminders: 2 set up, 0 on the call list, 0 nothing to do');
    expect(done).toContain('CALL LIST: empty.');
    // two hours pass for one of them before the clinic opens
    const near = new Date(Date.now() + HOUR);
    await wipe.query(
      "update platform.booking set starts_at = $2, ends_at = $2::timestamptz + interval '30 minutes' where id = $1",
      [tooLate, near],
    );
    // now, and only now, the opening goes on to the entries
    const entries = await life('end-maintenance', to);
    expect(entries.out).toContain('Refused (entries_left_behind)');
    expect(entries.out).toContain(late);
    const opened = await life('end-maintenance', to, '--accept-entries-left-behind');
    expect(opened.code, opened.out).toBe(0);
    expect(opened.out).toContain('CALL NOW: 1 reminder(s)');
    expect(opened.out).toContain(`  ${tooLate}  ${near.toISOString()}`);
    expect(opened.out).not.toContain(booking);

    clock.set(new Date(clock.now().getTime() + 27 * HOUR));
    await drain();
    expect(sim.controls.messages).toHaveLength(0);
    clock.set(new Date(clock.now().getTime() + HOUR));
    await drain();
    expect(sim.controls.messages).toHaveLength(1);
    const message = JSON.stringify(sim.controls.messages[0]);
    expect(message).toContain('971500004001');
    expect(message).toContain('appointment_reminder');
    const clockOf = (timeZone: string) => {
      const { minutes } = localDateTime(startsAt, timeZone);
      return [Math.floor(minutes / 60), minutes % 60].map((n) => String(n).padStart(2, '0')).join(':');
    };
    expect(clockOf(zone)).not.toBe(clockOf('Asia/Dubai'));
    expect(message).toContain(`"${clockOf(zone)}"`);
    clock.set(new Date(clock.now().getTime() + 2 * HOUR));
    await drain();
    expect(sim.controls.messages).toHaveLength(1);
  }, 240_000);
});
