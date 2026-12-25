// M12-03 (PADR-030, 021, 058 D): workflows, standard-message settings and templates in the export, the restore and the
// move. Written from the task's criteria (docs/build/TASKS-M12.md, M12-03). Real PostgreSQL 18, the real export, move, worker
// pools, workflow engine and send path; only the WhatsApp provider is the simulator. Synthetic data only; time from the
// TestClock. "Nothing was sent" is never asserted alone: an ordinary clinic with the same set-up, on the same clock and the
// same drain, does send. Reminders set up again in the target: M12-02c, not here.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSendDeps } from '../src/app/send-ports.ts';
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
import { raiseOverdueTasks } from '../src/modules/task/overdue.ts';
import { publishWorkflow } from '../src/platform/automation/engine.ts';
import { pauseWorkflow } from '../src/platform/automation/lifecycle.ts';
import { STARTER_PREFIX } from '../src/platform/automation/starters.ts';
import { createBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  applyMetaCategory,
  connectRoute,
  createWhatsAppConnection,
  getTemplate,
  registerTemplate,
  sendableTemplates,
  updateTemplateStatus,
} from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import {
  confirmOldSenderOff,
  type NotificationCtx,
  setNotificationConfig,
  switchNotificationOff,
  switchNotificationOn,
} from '../src/platform/notifications/index.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { checkLines, type LoadCtx, type RestoreSink, restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease, remindersDone } from './support/move.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1203' };
/** what joined with format 3 (M12-04) */
const FORMAT_THREE = [
  'contact_time_preferences',
  'contact_time_windows',
  'conversation_identifiers',
  'message_attempts',
  'messages',
  'whatsapp_consents',
  'whatsapp_conversations',
];
const NEW_ENTITIES = [
  'notification_duplicate_flags',
  'notification_type_locations',
  'notification_types',
  'whatsapp_templates',
  'workflow_actions',
  'workflow_run_steps',
  'workflow_runs',
  'workflow_versions',
  'workflows',
];
/** what must be equal in a moved clinic: every column but the tenant and the source's staff ids */
const EQUAL = {
  workflow: "'soft_warned_at'",
  workflow_version: "'published_by'",
  workflow_run_step: "''",
  workflow_action_log: "''",
  notification_type: "'old_sender_off_by' - 'backfill_armed_at' - 'backfill_armed_runs'",
  notification_type_location: "''",
} as const;
const clock = new TestClock('2026-12-22T06:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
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
  channelFor: async (connectionId) => {
    const s = sims.get(connectionId);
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

/** a move of a clinic that erased somebody needs the key of those erasures (M12-02f) */
const ERASURE_KEYS = fingerprintKeys(randomBytes(32));
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** a superuser session with triggers and foreign keys off: it plays the disaster that deletes rows */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-workflows-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: ERASURE_KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- a clinic: two Locations, a reminder workflow, one standard message on for the first Location only ------------------
interface World {
  tenantId: string;
  loc: string;
  loc2: string;
  serviceId: string;
  member: { kind: 'membership'; id: string };
  channel: SimulatedChannel;
  connectionId: string;
  contactId: string;
  reminder: string;
  starter: string;
}
const ctxOf = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
const accessOf = (tx: TenantTx, member: World['member']) =>
  createAccess({ tx, catalogue, actor: member, clock });
const actorCtx = (tx: TenantTx, w: World): NotificationCtx => ({
  tx,
  clock,
  access: accessOf(tx, w.member),
  actor: w.member,
  correlationId: uuidv7(),
});
/** the starter drafts every new clinic is made with (two are enough here), as provisioning writes them */
async function starters(tenantId: string): Promise<string> {
  const r = await root.query(
    `insert into platform.workflow (tenant_id, name, trigger_event, definition, status, version, draft_definition, draft_trigger_event, draft_allow_chained, draft_updated_at, created_at)
     values ($1, $2, 'booking.created', '{"steps":[]}', 'draft', 0, '{"steps":[]}', 'booking.created', false, $4, $4),
            ($1, $3, 'booking.created', '{"steps":[]}', 'draft', 0, '{"steps":[]}', 'booking.created', false, $4, $4)
     returning id`,
    [tenantId, `${STARTER_PREFIX}one`, `${STARTER_PREFIX}two`, clock.now()],
  );
  return r.rows[0].id;
}
const publish = (w: Pick<World, 'tenantId' | 'member'>, name: string, offsetMs: number) =>
  t.db.withTenant(w.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: accessOf(tx, w.member),
        automation: runtime.automation,
        actor: w.member,
        correlationId: uuidv7(),
      },
      {
        name,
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
              },
            },
          ],
        },
        allowChained: false,
      },
    ),
  );

async function world(label: string): Promise<World> {
  const { tenantId } = await makeTenant(t.db, `Workflows ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `wf-${seq}@example.invalid` });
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
  const channel = createSimulatedChannel({ clock });
  const connectionId = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-wf-${seq}-${uuidv7()}`),
      phoneNumberId: `pn_wf_${seq}`,
      displayPhone: '+971500000000',
      wabaId: `waba_wf_${seq}`,
    }),
  );
  sims.set(connectionId, channel);
  channel.controls.setTemplate({
    providerTemplateId: 'provider-template-id-1',
    name: 'appointment_reminder',
    language: 'en',
    category: 'UTILITY',
    status: 'APPROVED',
  });
  const base = await t.db.withTenant(tenantId, async (tx) => {
    const l = await tx.db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    const s = await tx.db
      .insertInto('platform.booking_service')
      .values({ name: 'Check-up', duration_minutes: 30, group_capacity: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await sql`insert into inbound.connection_location (connection_id, location_id) values (${connectionId}, ${l.id})`.execute(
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
        provider_template_id: 'provider-template-id-1',
      },
      clock,
    );
    const c = await createContact(ctxOf(tx), { name: `Synthetic ${seq}`, locationId: l.id });
    await addContactPoint(ctxOf(tx), c.id, { kind: 'phone', value: `+97150000${6000 + seq}` });
    return { loc: l.id, serviceId: s.id, contactId: c.id };
  });
  const loc2 = (
    await root.query(
      `insert into platform.location (tenant_id, id, name, country_code, time_zone, phone_country, created_at)
       select tenant_id, $2, 'Second', country_code, time_zone, phone_country, created_at from platform.location where id = $1 returning id`,
      [base.loc, uuidv7()],
    )
  ).rows[0].id as string;
  const starter = await starters(tenantId);
  await publish({ tenantId, member }, 'Reminder', -2 * HOUR);
  const reminder = (
    await root.query("select id from platform.workflow where tenant_id = $1 and name = 'Reminder'", [
      tenantId,
    ])
  ).rows[0].id as string;
  const w: World = { tenantId, member, channel, connectionId, loc2, starter, reminder, ...base };
  await t.db.withTenant(tenantId, async (tx) => {
    const c = actorCtx(tx, w);
    await setNotificationConfig(c, 'booking_confirmation', {
      templateName: 'appointment_reminder',
      templateLanguage: 'en',
      locationIds: [w.loc],
    });
    await confirmOldSenderOff(c, 'booking_confirmation');
    await switchNotificationOn(c, 'booking_confirmation', {
      startAt: new Date(clock.now().getTime() + 90 * DAY),
    });
  });
  return w;
}
const at = (ms: number) => new Date(clock.now().getTime() + ms);
async function book(
  w: Pick<World, 'tenantId' | 'loc' | 'serviceId' | 'contactId'>,
  access: World['member'],
  inHours: number,
) {
  const id = await t.db.withTenant(w.tenantId, async (tx) => {
    const r = await tx.db
      .insertInto('platform.bookable_resource')
      .values({ location_id: w.loc, name: `Chair ${++seq}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    return (
      await createBooking(
        tx,
        {
          clock,
          access: accessOf(tx, access),
          events: { bus: runtime.bus, origin: 'user', correlationId: uuidv7() },
        },
        {
          locationId: w.loc,
          serviceId: w.serviceId,
          startsAt: at(inHours * HOUR),
          resourceIds: [r.id],
          contactIds: [w.contactId],
        },
      )
    ).id;
  });
  await drain();
  return id;
}
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const p of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool: p,
          workerId: `wf-${p}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            accessOf(tx, { kind: 'membership', id: membershipId }).can(permission, locationId ?? undefined),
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
const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
/** the reminders step is not what these tests are about: its record is written first */
const reopen = async (tenantId: string) => {
  await remindersDone(t.db, clock, tenantId);
  return endMaintenance(t.db, command(tenantId));
};
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Workflows target ${++seq}`, 'AE');
  await starters(tenantId);
  await enter(tenantId);
  return tenantId;
}
async function takeExport(w: World): Promise<string> {
  const { id } = await t.db.withTenant(w.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: w.member.id, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
const deps = () => ({ db: t.db, clock, registry, files, batchSize: 3 });
const move = (w: { tenantId: string }, exportId: string, to: string, sinks?: readonly RestoreSink[]) =>
  moveTenant(
    { ...deps(), ...(sinks ? { sinks } : {}) },
    { fromTenantId: w.tenantId, exportId, toTenantId: to, confirm: true, ...OPS },
  );
const restore = (w: World, exportId: string) =>
  restoreTenant(deps(), { tenantId: w.tenantId, exportId, confirm: true, ...OPS });
const manifestOf = async (exportId: string): Promise<ExportManifest> =>
  (await root.query('select manifest from platform.tenant_export where id = $1', [exportId])).rows[0]
    .manifest;
const fileOf = async (tenantId: string, exportId: string, entity: string): Promise<string> =>
  (await files.get(tenantId, await exportFileKey(files, tenantId, exportId, `${entity}.jsonl`))).toString(
    'utf8',
  );
async function resign(
  tenantId: string,
  exportId: string,
  change: (m: ExportManifest) => void,
): Promise<void> {
  const key = await exportFileKey(files, tenantId, exportId, 'manifest.json');
  const m = JSON.parse((await files.get(tenantId, key)).toString('utf8')) as ExportManifest;
  change(m);
  await files.delete(tenantId, key);
  await files.put(tenantId, key, Buffer.from(JSON.stringify(m)));
  await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
    exportId,
    JSON.stringify(m),
  ]);
}
/** the rows of one table as text, without the tenant and the named columns */
const rowsOf = async (table: string, tenantId: string, without = "''"): Promise<string[]> =>
  (
    await root.query<{ r: string }>(
      `select (to_jsonb(x) - 'tenant_id' - ${without})::text as r from platform.${table} x where tenant_id = $1 order by 1`,
      [tenantId],
    )
  ).rows.map((x) => x.r);
const count = async (table: string, tenantId: string, where = 'true') =>
  Number(
    (await root.query(`select count(*) as n from ${table} where tenant_id = $1 and ${where}`, [tenantId]))
      .rows[0].n,
  );
const print = async (tenantId: string) =>
  JSON.stringify(
    await Promise.all(
      [...Object.keys(EQUAL), 'workflow_run', 'notification_duplicate_flag'].map((x) => rowsOf(x, tenantId)),
    ),
  );
/** without how a run stands: a move ends the waiting runs of coming visits in the source itself */
const settled = (text: string) => text.replaceAll(/\\"(state|reason|updated_at)\\": (null|\\"[^"]*\\")/g, '');
const sent = (w: World) => w.channel.controls.messages.length;

// ====================================================================================================================
describe('a move', () => {
  it('definitions, versions, settings and history are equal; a waiting run is ended; after the reopening nothing starts or sends by itself, and new visits start the workflows', async () => {
    const w = await world('move');
    const ordinary = await world('ordinary');
    await book(w, w.member, 3); // its reminder is sent before the export
    await live(2);
    expect(sent(w)).toBe(1);
    // the clinic made one starter its own; a second version of the reminder; a Task whose due time has passed
    await root.query(
      `update platform.workflow set draft_definition = '{"steps":[{"id":"mine"}]}' where id = $1`,
      [w.starter],
    );
    await root.query(
      `insert into platform.workflow_version (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
       select tenant_id, workflow_id, 2, definition, trigger_event, false, content_hash, published_at from platform.workflow_version where workflow_id = $1`,
      [w.reminder],
    );
    await root.query('update platform.workflow set version = 2 where id = $1', [w.reminder]);
    const task = uuidv7();
    await root.query(
      `insert into task.task (tenant_id, id, location_id, due_at, state, type_code, title, origin, created_at, updated_at)
       values ($1, $2, $3, $4, 'open', 'call_back', 'Call back', 'user', $5, $5)`,
      [w.tenantId, task, w.loc, at(-HOUR), at(-2 * HOUR)],
    );
    await root.query(
      'update platform.notification_type set backfill_armed_at = $2, backfill_armed_runs = 3 where tenant_id = $1',
      [w.tenantId, clock.now()],
    );
    // history older than its keeping time
    await root.query(
      `insert into platform.workflow_run_step (tenant_id, run_id, step_id, outcome_code, created_at)
       select tenant_id, id, 'old', 'done', $2 from platform.workflow_run where tenant_id = $1 limit 1`,
      [w.tenantId, at(-100 * DAY)],
    );
    const coming = await book(w, w.member, 30);
    const other = await book(ordinary, ordinary.member, 30);
    const waiting = (
      await root.query("select * from platform.workflow_run where entity_id = $1 and state = 'waiting'", [
        coming,
      ])
    ).rows;
    expect(waiting.length).toBe(1);

    const exportId = await takeExport(w);
    await enter(w.tenantId);
    const before = await print(w.tenantId);
    const third = await print(ordinary.tenantId);
    const to = await target();
    const report = await move(w, exportId, to);

    for (const [table, without] of Object.entries(EQUAL))
      expect(await rowsOf(table, to, without), table).toEqual(await rowsOf(table, w.tenantId, without));
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    for (const e of NEW_ENTITIES.filter((x) => x !== 'whatsapp_templates')) {
      expect(report.perEntity[e], e).toBe(manifest.files.find((f) => f.entity === e)?.rows);
      expect(report.missingReferences[e], e).toBe(0);
    }
    expect(report.notInExport).toEqual([]);
    // the staff ids of the old clinic do not travel
    expect(await count('platform.workflow_version', to, 'published_by is not null')).toBe(0);
    expect(await count('platform.notification_type', to, 'old_sender_off_by is not null')).toBe(0);
    // the reminders the old backfill armed are ended, so it must be possible to arm it again
    expect(await count('platform.notification_type', to, 'backfill_armed_at is null')).toBe(1);
    expect(await count('platform.notification_type', to, 'backfill_armed_runs is not null')).toBe(0);
    // templates: approved for the old number, so never carried; said in the report
    expect(await count('inbound.whatsapp_template', to)).toBe(0);
    expect(report.notRestored.whatsapp_templates).toBe('reconnect');
    // the waiting run is history now, with no timer
    const run = (
      await root.query('select state, reason from platform.workflow_run where tenant_id = $1 and id = $2', [
        to,
        waiting[0].id,
      ])
    ).rows[0];
    expect(run).toEqual({ state: 'exited', reason: 'restored' });
    expect(await count('platform.workflow_run', to, "state = 'waiting'")).toBe(0);
    expect(
      await count('platform.work_item', to, "kind like 'workflow.%' and kind <> 'workflow.history_prune'"),
    ).toBe(0);
    expect(report.attention).toEqual({
      waiting_runs_ended: {
        count: 1,
        ids: [w.reminder],
        runs: [
          {
            runId: waiting[0].id,
            workflowId: w.reminder,
            recordType: 'booking',
            recordId: coming,
            setupId: 'setup_1', // a workflow of the old form is one Setup, `setup_1` (M16-08a2)
            laterSetupsNotStarted: false,
            stepId: 'wait',
            dueAt: at(28 * HOUR),
            alreadyDue: false,
            recordMissing: false,
          },
        ],
      },
      // on, but the new clinic has no connection and no template yet
      notification_type_without_template: { count: 1, ids: ['booking_confirmation'] },
      task_overdue_not_raised: { count: 1, ids: [task] },
    });
    expect(await count('platform.business_event', to)).toBe(0);
    // the load changed no workflow row of the source but the run the move itself ends (M12-02a), and nobody else's
    expect(settled(await print(w.tenantId))).toBe(settled(before));
    expect(await print(ordinary.tenantId)).toBe(third);

    // the same move again changes nothing and says the same
    const loaded = await print(to);
    const again = await move(w, exportId, to);
    expect(await print(to)).toBe(loaded);
    expect(again.perEntity.workflows).toBe(0);
    expect(again.attention).toEqual(report.attention);

    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    const raised = (tenantId: string) =>
      t.db.withTenant(tenantId, (tx) => raiseOverdueTasks(tx, { clock, bus: runtime.bus }, 100));
    expect(await raised(to)).toBe(0); // the Task was overdue before the load
    await root.query(
      "delete from platform.processed_event where tenant_id = $1 and consumer = 'task.overdue'",
      [to],
    );
    const counted = await t.db
      .withTenant(to, async (tx) => {
        const n = await raiseOverdueTasks(tx, { clock, bus: runtime.bus }, 100);
        throw Object.assign(new Error('undo'), { n });
      })
      .catch((e: { n?: number }) => e.n);
    expect(counted).toBe(1); // not vacuous: without the mark it would start workflows
    const ordinaryBefore = sent(ordinary);
    const runsBefore = await count('platform.workflow_run', to);
    await live(31);
    expect(sent(ordinary)).toBe(ordinaryBefore + 1); // the same hours, the same queue
    expect(await count('platform.workflow_run', ordinary.tenantId, `entity_id = '${other}'`)).toBeGreaterThan(
      0,
    );
    expect(sent(w)).toBe(1);
    // the one sent before the export came along as history (M12-04); nothing was added to it
    expect(await count('inbound.message_attempt', to)).toBe(1);
    expect(await count('platform.workflow_run', to)).toBe(runsBefore);
    expect(await count('platform.workflow_run_step', to, "step_id = 'old'")).toBe(0); // the clean-up was armed

    // a new visit in the new clinic starts the moved workflows
    const m = await addStaffMember(t.db, testKeys(), {
      tenantId: to,
      email: `wf-new-${seq}@example.invalid`,
    });
    const fresh = await book({ ...w, tenantId: to }, { kind: 'membership', id: m.membershipId }, 30);
    expect(
      await count('platform.workflow_run', to, `entity_id = '${fresh}' and workflow_id = '${w.reminder}'`),
    ).toBe(1);
  });

  it('every ended run is listed, the earliest due first, over all batches; a Task that falls due after the load still raises its alert', async () => {
    const w = await world('list');
    const ids: string[] = [];
    for (const h of [50, 5, 40, 30, 20]) ids.push(await book(w, w.member, h));
    const [b50, b5, b40, b30, b20] = ids as [string, string, string, string, string];
    // a run whose version the export does not hold, and one held at its send step
    await root.query('update platform.workflow_run set workflow_version = 9 where entity_id = $1', [b40]);
    await root.query(
      'update platform.workflow_run set step_index = 1, updated_at = $2 where entity_id = $1',
      [b30, at(-HOUR)],
    );
    // a run about a record the export does not hold: not written back, but its next step will not happen either
    const nowhere = uuidv7();
    await root.query('update platform.workflow_run set entity_id = $2 where entity_id = $1', [b50, nowhere]);
    const later = uuidv7();
    await root.query(
      `insert into task.task (tenant_id, id, location_id, due_at, state, type_code, title, origin, created_at, updated_at)
       values ($1, $2, $3, $4, 'open', 'call_back', 'Call back', 'user', $5, $5)`,
      [w.tenantId, later, w.loc, at(6 * HOUR), clock.now()],
    );
    const start = clock.now().getTime();
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    clock.advance(4 * HOUR);
    const to = await target();
    const report = await move(w, exportId, to);
    const ended = report.attention.waiting_runs_ended;
    const due = (h: number) => new Date(start + h * HOUR);
    expect(ended?.count).toBe(5);
    expect(ended?.runs?.map((r) => [r.recordId, r.stepId, r.dueAt, r.alreadyDue])).toEqual([
      [b40, null, null, false],
      [b30, 'send', due(-1), true],
      [b5, 'wait', due(3), true],
      [b20, 'wait', due(18), false],
      [nowhere, 'wait', due(48), false],
    ]);
    expect(ended?.runs?.filter((r) => r.recordMissing).map((r) => r.recordId)).toEqual([nowhere]);
    expect(await count('platform.workflow_run', to, `entity_id = '${nowhere}'`)).toBe(0);
    const lines = checkLines(report.attention);
    expect(lines.filter((l) => l.includes(`workflow ${w.reminder}`)).length).toBe(5);
    expect(lines.filter((l) => l.endsWith('ALREADY DUE')).length).toBe(2);
    expect(lines.filter((l) => l.endsWith('  record not restored')).length).toBe(1);
    expect(lines).toContain('  end of this list: 5');
    expect(report.attention.task_overdue_not_raised).toBeUndefined();
    clock.advance(3 * HOUR); // the Task falls due while the new clinic is still closed
    expect((await move(w, exportId, to)).attention.task_overdue_not_raised).toBeUndefined();
    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    expect(await t.db.withTenant(to, (tx) => raiseOverdueTasks(tx, { clock, bus: runtime.bus }, 100))).toBe(
      1,
    );
  });

  it('a run about an erased person is not written back, nor are its steps and actions', async () => {
    const w = await world('erased');
    const booking = await book(w, w.member, 3);
    await live(2);
    const exportId = await takeExport(w);
    await live(3);
    await t.db.withTenant(w.tenantId, (tx) =>
      eraseContact(ctxOf(tx), w.contactId, {
        keys: ERASURE_KEYS,
        grants: new Grants(
          [
            'contacts.erase',
            'retention_hold.view',
            'retention.manage',
            'health_data.view',
            'sensitive_data.view',
          ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
        ),
      }),
    );
    await drain();
    await enter(w.tenantId);
    const to = await target();
    const report = await move(w, exportId, to);
    expect(report.skippedErasedIds).toBe(1);
    expect(await count('platform.workflow_run', w.tenantId, `entity_id = '${booking}'`)).toBeGreaterThan(0);
    for (const x of ['workflow_run', 'workflow_run_step', 'workflow_action_log'])
      expect(await count(`platform.${x}`, to), x).toBe(0);
    expect(report.missingReferences.workflow_actions).toBe(1);
  });

  it('a load that stopped is finished by the next run; a workflow that names a role the new tenant does not have is listed; another tenant cannot use the export', async () => {
    const w = await world('role');
    const role = uuidv7();
    await root.query(
      `update platform.workflow set draft_definition = jsonb_build_object('steps', jsonb_build_array(jsonb_build_object('id', 'a', 'params', jsonb_build_object('role_id', $2::text)))) where id = $1`,
      [w.starter, role],
    );
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    const stranger = await world('stranger');
    await enter(stranger.tenantId);
    const to = await target();
    const empty = await print(to);
    await expect(move(stranger, exportId, to)).rejects.toMatchObject({ code: 'export_not_found' });
    expect(await print(to)).toBe(empty);
    // somebody began to set up a standard message in the new tenant, never on: the clinic's own setting wins
    await root.query(
      `insert into platform.notification_type (tenant_id, type_code, template_name, created_at, updated_at) values ($1, 'booking_confirmation', 'other', $2, $2)`,
      [to, at(-DAY)],
    );
    // the load stops after the workflows and the standard messages; the next run finishes it
    const stops = RESTORE_SINKS.map((s) =>
      s.entity === 'workflow_versions'
        ? {
            ...s,
            load: async () => {
              throw new Error('stopped');
            },
          }
        : s,
    );
    await expect(move(w, exportId, to, stops)).rejects.toThrow('stopped');
    expect(await count('platform.workflow', to, "status = 'active'")).toBeGreaterThan(0);
    const report = await move(w, exportId, to);
    for (const [table, without] of Object.entries(EQUAL))
      expect(await rowsOf(table, to, without), table).toEqual(await rowsOf(table, w.tenantId, without));
    expect(report.attention.workflow_role_missing).toEqual({ count: 1, ids: [w.starter] });
  });

  it('M16-08c: a workflow whose step names a person, a Location, a field, a stage or a lost reason the new tenant does not have is listed as workflow_target_missing; one without such a step is not', async () => {
    const w = await world('targets');
    const hex = (uuidv7() as string).replaceAll('-', '');
    const add = async (name: string, action: string, params: Record<string, string>) =>
      (
        await root.query(
          `insert into platform.workflow (tenant_id, name, trigger_event, definition, draft_definition, created_at)
           values ($1, $2, 'inquiry.created', '{"steps":[]}'::jsonb, $3::jsonb, now()) returning id`,
          [
            w.tenantId,
            `targets-${name}-${uuidv7()}`,
            JSON.stringify({ steps: [{ id: 's1', type: 'action', action, params }] }),
          ],
        )
      ).rows[0].id as string;
    const missing = [
      await add('person', 'assign', { membership_id: uuidv7() }),
      await add('location', 'change_location', { location_id: uuidv7() }),
      await add('field', 'change_field', { field: `inquiry.cf_${hex}`, from: 'value', value: 'x' }),
      await add('stage', 'change_stage', { stage_id: uuidv7() }),
      await add('reason', 'change_stage', { stage_id: uuidv7(), lost_reason_id: uuidv7() }),
    ];
    const control = await add('control', 'notify_staff', { notice: 'changed_alert' });
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    const to = await target();
    const report = await move(w, exportId, to);
    const listed = report.attention.workflow_target_missing as { count: number; ids: string[] };
    expect(listed.ids).toEqual(expect.arrayContaining(missing));
    expect(listed.ids).not.toContain(control);
    expect(listed.count).toBe(listed.ids.length);
  });

  it('M16-08c: a lead step naming a stage or a field the export does not carry is listed and points at nothing; the same step naming a stage or field that IS in the export is not listed and points at the restored one', async () => {
    const w = await world('stage-field-negative');
    const key = (n: string) => `m16c_${n}_${uuidv7().slice(-8)}`;
    const stage = async (retired: boolean) => {
      const k = key('stage');
      const id = (
        await root.query(
          `insert into inquiry.stage (tenant_id, key, label, category, position, retired_at, created_at, updated_at)
           values ($1, $2, 'Test stage', 'open', 90, $3, now(), now()) returning id`,
          [w.tenantId, k, retired ? new Date('2026-12-01T00:00:00Z') : null],
        )
      ).rows[0].id as string;
      return { id, key: k };
    };
    const inExport = await stage(false);
    const retired = await stage(true);
    const field = await t.db.withTenant(w.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        clock,
        catalogue,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        { entityType: 'inquiry', key: key('field'), label: 'Test field', type: 'text', permission: null },
      ),
    );
    const fieldRef = (id: string) => `inquiry.cf_${id.replaceAll('-', '')}`;
    const notInExportStage = uuidv7(); // an id no tenant has
    const notInExportField = uuidv7();
    const add = async (name: string, action: string, params: Record<string, string>) =>
      (
        await root.query(
          `insert into platform.workflow (tenant_id, name, trigger_event, definition, draft_definition, created_at)
           values ($1, $2, 'inquiry.created', '{"steps":[]}'::jsonb, $3::jsonb, now()) returning id`,
          [
            w.tenantId,
            `neg-${name}-${uuidv7()}`,
            JSON.stringify({ steps: [{ id: 's1', type: 'action', action, params }] }),
          ],
        )
      ).rows[0].id as string;
    const wfStageMissing = await add('stage-missing', 'change_stage', { stage_id: notInExportStage });
    const wfStageRetired = await add('stage-retired', 'change_stage', { stage_id: retired.id });
    const wfFieldMissing = await add('field-missing', 'change_field', {
      field: fieldRef(notInExportField),
      from: 'value',
      value: 'x',
    });
    const wfStageControl = await add('stage-control', 'change_stage', { stage_id: inExport.id });
    const wfFieldControl = await add('field-control', 'change_field', {
      field: fieldRef(field.id),
      from: 'value',
      value: 'x',
    });
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    const to = await target();
    const report = await move(w, exportId, to);
    const listed = (report.attention.workflow_target_missing as { count: number; ids: string[] }).ids;
    // named the way the restore names other missing references (an attention entry with the workflow ids)
    expect(listed).toEqual(expect.arrayContaining([wfStageMissing, wfStageRetired, wfFieldMissing]));
    expect(listed).not.toContain(wfStageControl);
    expect(listed).not.toContain(wfFieldControl);
    // the missing targets point at nothing, in this tenant or any other: the step cannot act on a wrong record
    expect((await root.query('select 1 from inquiry.stage where id = $1', [notInExportStage])).rowCount).toBe(
      0,
    );
    expect(
      (await root.query('select 1 from platform.field_definition where id = $1', [notInExportField]))
        .rowCount,
    ).toBe(0);
    // the controls point at the restored stage and field of the new tenant (same key)
    const restored = async (id: string) =>
      (
        await root.query(
          `select params->>'stage_id' as stage, params->>'field' as field
             from platform.workflow w, jsonb_array_elements(w.draft_definition->'steps') s, lateral (select s->'params' as params) p
            where w.id = $1 and w.tenant_id = $2`,
          [id, to],
        )
      ).rows[0] as { stage: string | null; field: string | null } | undefined;
    const stageOfControl = (await restored(wfStageControl))?.stage as string;
    const there = await root.query('select key from inquiry.stage where id = $1 and tenant_id = $2', [
      stageOfControl,
      to,
    ]);
    expect(there.rows[0]?.key).toBe(inExport.key);
    const fieldOfControl = (await restored(wfFieldControl))?.field as string;
    const hexOf = /\.cf_([0-9a-f]{32})$/.exec(fieldOfControl)?.[1] as string;
    const fieldThere = await root.query(
      'select key from platform.field_definition where replace(id::text, $3, $4) = $1 and tenant_id = $2',
      [hexOf, to, '-', ''],
    );
    expect(fieldThere.rows[0]?.key).toBe(field.key);
  });
});

describe('a restore in place', () => {
  it('what the clinic changed after the export stays; what was lost comes back, without a version above the live one', async () => {
    const w = await world('place');
    await publish(w, 'Lost', -5 * HOUR);
    const lost = (
      await root.query("select id from platform.workflow where tenant_id = $1 and name = 'Lost'", [
        w.tenantId,
      ])
    ).rows[0].id as string;
    const booking = await book(w, w.member, 40);
    const exportId = await takeExport(w);
    // after the export: the reminder is paused, the standard message is switched off and set for the other Location
    await t.db.withTenant(w.tenantId, async (tx) => {
      const c = actorCtx(tx, w);
      await pauseWorkflow(tx, c, w.reminder);
      await switchNotificationOff(c, 'booking_confirmation');
      await setNotificationConfig(c, 'booking_confirmation', { locationIds: [w.loc2] });
    });
    await enter(w.tenantId);
    // the disaster: one workflow with all it had, and the templates; the reminder's number was set back by one
    const lostRun = (await root.query('select id from platform.workflow_run where workflow_id = $1', [lost]))
      .rows[0].id;
    await wipe.query('delete from platform.workflow_run where workflow_id = $1', [lost]);
    await wipe.query('delete from platform.workflow_version where workflow_id in ($1, $2)', [
      lost,
      w.reminder,
    ]);
    await wipe.query('delete from platform.workflow where id = $1', [lost]);
    await wipe.query('update platform.workflow set version = 0 where id = $1', [w.reminder]);
    await wipe.query('delete from inbound.whatsapp_template where tenant_id = $1', [w.tenantId]);

    const report = await restore(w, exportId);
    const one = async (q: string, id: string) => (await root.query(q, [id])).rows[0];
    expect(await one('select status, version from platform.workflow where id = $1', w.reminder)).toEqual({
      status: 'paused',
      version: 0,
    });
    expect(await count('platform.workflow_version', w.tenantId, `workflow_id = '${w.reminder}'`)).toBe(0);
    expect(report.missingReferences.workflow_versions).toBe(1);
    expect(await one('select status, version from platform.workflow where id = $1', lost)).toEqual({
      status: 'active',
      version: 1,
    });
    expect(await count('platform.workflow_version', w.tenantId, `workflow_id = '${lost}'`)).toBe(1);
    expect(await count('platform.notification_type', w.tenantId, 'enabled')).toBe(0);
    expect(
      (
        await root.query('select location_id from platform.notification_type_location where tenant_id = $1', [
          w.tenantId,
        ])
      ).rows,
    ).toEqual([{ location_id: w.loc2 }]);
    // the live waiting run goes on; the lost one is history
    expect(
      await count(
        'platform.workflow_run',
        w.tenantId,
        `entity_id = '${booking}' and workflow_id = '${w.reminder}' and state = 'waiting'`,
      ),
    ).toBe(1);
    expect(await one('select state, reason from platform.workflow_run where id = $1', lostRun)).toEqual({
      state: 'exited',
      reason: 'restored',
    });
    expect(
      await one(
        'select meta_status, meta_category, platform_category, effective_category, last_synced_at, provider_template_id from inbound.whatsapp_template where tenant_id = $1',
        w.tenantId,
      ),
    ).toEqual({
      meta_status: 'PENDING',
      meta_category: 'MARKETING',
      platform_category: 'transactional',
      effective_category: 'marketing',
      last_synced_at: null,
      provider_template_id: null,
    });
    // not sendable until the provider's own status AND category were read back; an approval alone is not enough
    await t.db
      .withTenant(w.tenantId, async (tx) => {
        const open = async () => (await sendableTemplates(tx, w.connectionId)).map((x) => x.category);
        const id = (await getTemplate(tx, w.connectionId, 'appointment_reminder', 'en'))?.id as string;
        const seen = [await open()];
        await updateTemplateStatus(tx, id, 'APPROVED', clock);
        seen.push(await open());
        await applyMetaCategory(tx, id, 'UTILITY', clock);
        seen.push(await open());
        throw Object.assign(new Error('undo'), { seen });
      })
      .catch((e: { seen?: unknown }) => expect(e.seen).toEqual([[], [], ['transactional']]));
    expect(await fileOf(w.tenantId, exportId, 'whatsapp_templates')).not.toContain('provider-template-id-1');
    // the lost run's timer is still in the queue: it finds an ended run and does nothing
    await reopen(w.tenantId);
    await live(41);
    expect(sent(w)).toBe(0);
  });
});

describe('a standard message never reaches more Locations than the clinic chose', () => {
  it('a missing Location, or a workflow that is not active, loads it switched off and says so; the list is there with the type or not at all', async () => {
    const w = await world('locations');
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    const read = async (e: string) =>
      (await fileOf(w.tenantId, exportId, e))
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
    const types = await read('notification_types');
    const wipeTypes = async () => {
      await wipe.query('delete from platform.notification_type_location where tenant_id = $1', [w.tenantId]);
      await wipe.query('delete from platform.notification_type where tenant_id = $1', [w.tenantId]);
    };
    const load = (locations: Record<string, unknown>[]) =>
      t.db.withTenant(w.tenantId, (tx) =>
        (RESTORE_SINKS.find((s) => s.entity === 'notification_types') as RestoreSink).load(tx, types, {
          move: false,
          inserted: new Map(),
          exportRows: new Map([['notification_type_locations', locations]]),
          now: clock.now(),
          correlationId: uuidv7(),
          registry,
        } satisfies LoadCtx),
      );
    const locations = await read('notification_type_locations');
    expect(locations).toEqual([{ type_code: 'booking_confirmation', location_id: w.loc }]);

    await wipeTypes();
    expect((await load(locations)).attention).toEqual({});
    // stopped right after the type: its Location is already there
    expect(await count('platform.notification_type_location', w.tenantId, `location_id = '${w.loc}'`)).toBe(
      1,
    );
    expect(await count('platform.notification_type', w.tenantId, 'enabled')).toBe(1);

    const off = { notification_type_switched_off: { count: 1, ids: ['booking_confirmation'] } };
    await wipeTypes();
    expect((await load([{ type_code: 'booking_confirmation', location_id: uuidv7() }])).attention).toEqual(
      off,
    );
    expect(await count('platform.notification_type', w.tenantId, 'enabled')).toBe(0);
    // the next run writes nothing and still says it; once the clinic itself decided, it does not
    const second = await load([{ type_code: 'booking_confirmation', location_id: uuidv7() }]);
    expect([second.inserted, second.attention]).toEqual([0, off]);
    await root.query('update platform.notification_type set version = version + 1 where tenant_id = $1', [
      w.tenantId,
    ]);
    expect((await load(locations)).attention).toEqual({});

    await wipeTypes();
    await root.query(
      "update platform.workflow set status = 'paused' where tenant_id = $1 and system_type is not null",
      [w.tenantId],
    );
    expect((await load(locations)).attention).toEqual(off);
    expect(await count('platform.notification_type', w.tenantId, 'enabled')).toBe(0);
  });
});

describe('an export of format 1', () => {
  it('still loads, and the report names what it does not hold; an unknown format is refused', async () => {
    const w = await world('format');
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    const to = await target();
    await resign(w.tenantId, exportId, (m) => {
      m.format_version = EXPORT_FORMAT_VERSION + 1;
    });
    await expect(move(w, exportId, to)).rejects.toMatchObject({ code: 'export_mismatch' });
    await resign(w.tenantId, exportId, (m) => {
      m.format_version = 1;
      m.files = m.files.filter((f) => ![...NEW_ENTITIES, ...FORMAT_THREE].includes(f.entity));
    });
    const report = await move(w, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.perEntity.contacts).toBe(1);
    expect([...report.notInExport].sort()).toEqual([...NEW_ENTITIES, ...FORMAT_THREE].sort());
    expect(await count('platform.workflow_version', to)).toBe(0);
  });
});

// ====================================================================================================================
// M16-08a2 (export format 8): a run carries its Setup. Proved: the export holds the three columns; a load keeps the Setup of
// a run, and a waiting run is ended with nothing left to hand on; an export of an older format loads with the columns empty.
// NOT proved here: a restore of a run whose later Setups were already started (their runs are separate rows, each loaded by
// the same rule).
describe('the Setup of a run in an export (format 8)', () => {
  /** the one waiting run of the booking, made to look like the middle of a pass: Setup 2, with Setup 3 still to start */
  async function inMiddleOfPass(w: World, booking: string): Promise<string> {
    const run = (
      await root.query(
        "select id from platform.workflow_run where tenant_id = $1 and entity_id = $2 and state = 'waiting'",
        [w.tenantId, booking],
      )
    ).rows[0].id as string;
    await root.query(
      `update platform.workflow_run set setup_id = 'setup_2', next_setup_id = 'setup_3', setup_checked_at = $2 where id = $1`,
      [run, at(-HOUR)],
    );
    return run;
  }
  const setupColumns = (tenantId: string, id: string) =>
    root
      .query(
        'select setup_id, next_setup_id, setup_checked_at, state, reason from platform.workflow_run where tenant_id = $1 and id = $2',
        [tenantId, id],
      )
      .then((r) => r.rows[0]);

  it('the export holds setup_id, next_setup_id and setup_checked_at of every run; a move keeps the Setup and the check time, ends the waiting run, and hands nothing on; the report says so', async () => {
    const w = await world('setups-move');
    const booking = await book(w, w.member, 30);
    const run = await inMiddleOfPass(w, booking);
    const exportId = await takeExport(w);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(EXPORT_FORMAT_VERSION).toBeGreaterThanOrEqual(8);
    const lines = (await fileOf(w.tenantId, exportId, 'workflow_runs'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const mine = lines.find((l) => l.id === run);
    expect(mine, 'the run is in the file').toBeDefined();
    expect(mine).toMatchObject({ setup_id: 'setup_2', next_setup_id: 'setup_3' });
    expect(new Date(String(mine?.setup_checked_at)).getTime()).toBe(at(-HOUR).getTime());
    for (const l of lines)
      for (const k of ['setup_id', 'next_setup_id', 'setup_checked_at']) expect(k in l, k).toBe(true);

    await enter(w.tenantId);
    const to = await target();
    const report = await move(w, exportId, to);
    const moved = await setupColumns(to, run);
    expect(moved).toMatchObject({
      setup_id: 'setup_2',
      next_setup_id: null,
      state: 'exited',
      reason: 'restored',
    });
    expect(new Date(moved.setup_checked_at).getTime()).toBe(at(-HOUR).getTime());
    // nothing starts in the new tenant on the strength of it: no run of Setup 3, no timer
    expect(await count('platform.workflow_run', to, "setup_id = 'setup_3'")).toBe(0);
    expect(await count('platform.workflow_run', to, "state = 'waiting'")).toBe(0);
    expect(
      await count('platform.work_item', to, "kind like 'workflow.%' and kind <> 'workflow.history_prune'"),
    ).toBe(0);
    const ended = report.attention.waiting_runs_ended;
    expect(ended?.runs).toEqual([
      expect.objectContaining({ runId: run, setupId: 'setup_2', laterSetupsNotStarted: true }),
    ]);
    // control: the source tenant is not touched by the load (its own run is ended by the move itself, and keeps its columns)
    const source = await setupColumns(w.tenantId, run);
    expect(source).toMatchObject({ setup_id: 'setup_2' });
  });

  it('an export of format 6 (no Setup keys on its runs) loads: the columns are empty, which reads as the first Setup', async () => {
    const w = await world('setups-old');
    const booking = await book(w, w.member, 30);
    const run = await inMiddleOfPass(w, booking);
    const exportId = await takeExport(w);
    // rewrite the file as an older export wrote it: no Setup keys; fix the manifest so the file still checks out
    const key = await exportFileKey(files, w.tenantId, exportId, 'workflow_runs.jsonl');
    const rewritten = (await fileOf(w.tenantId, exportId, 'workflow_runs'))
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const o = JSON.parse(l) as Record<string, unknown>;
        delete o.setup_id;
        delete o.next_setup_id;
        delete o.setup_checked_at;
        return JSON.stringify(o);
      })
      .join('\n');
    const body = Buffer.from(`${rewritten}\n`);
    await files.delete(w.tenantId, key);
    await files.put(w.tenantId, key, body);
    await resign(w.tenantId, exportId, (m) => {
      m.format_version = 6;
      const f = m.files.find((x) => x.entity === 'workflow_runs');
      if (!f) throw new Error('workflow_runs is not in the manifest');
      f.bytes = body.length;
      f.sha256 = createHash('sha256').update(body).digest('hex');
    });
    await enter(w.tenantId);
    const to = await target();
    const report = await move(w, exportId, to);
    expect(report.marked).toBe(true);
    const moved = await setupColumns(to, run);
    expect(moved).toMatchObject({
      setup_id: null,
      next_setup_id: null,
      setup_checked_at: null,
      state: 'exited',
      reason: 'restored',
    });
    // an export of an older format is not refused (the format-1 test above covers the refusal of a newer number)
  });
});
