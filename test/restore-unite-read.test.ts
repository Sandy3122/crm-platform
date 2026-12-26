// M12-02b (PADR-058 D 2, PADR-046): Unite is read once before a restored clinic reopens. Written from the task's criteria
// (docs/build/TASKS-M12.md, M12-02b). Real PostgreSQL 18, the real export, restore and move, worker pools, workflow engine and
// send path; the parts the operator tool uses (uniteReadDeps) over the real Unite HTTP client. Only the two providers are
// simulated: Unite by the local fake (no network), WhatsApp by the simulated channel. Synthetic data only.
// "No second message" is never asserted alone: the same clinics do send a message about a later change.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createMessageErasure } from '../src/app/message-erasure.ts';
import { connectUnite as connectMovedUnite } from '../src/app/restore-connections.ts';
import { remindNew, setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { uniteReadDeps } from '../src/app/restore-unite.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { registerWorkflowMessaging } from '../src/app/workflow-messaging.ts';
import { registerWorkflowTriggers } from '../src/app/workflow-triggers.ts';
import { contactErasureKind, eraseContact, registerContactGuards } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { createInquiry, ensureInquirySetup, linkAttendee } from '../src/modules/inquiry/index.ts';
import { bindLocation, createConnection } from '../src/modules/integration/connections.ts';
import { registerUniteKinds } from '../src/modules/integration/index.ts';
import { publishWorkflow } from '../src/platform/automation/engine.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { Database, TenantTx } from '../src/platform/db/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute, createWhatsAppConnection, registerTemplate } from '../src/platform/inbound/index.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { createSimulatedChannel, type SimulatedChannel } from '../src/platform/messaging/index.ts';
import { createSendPath, type SendDeps, sendKind } from '../src/platform/messaging/send.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  abandonRestore,
  readUniteBeforeReopen,
  restoreTenant,
  setUpReminders,
  type UniteReadDeps,
  unfinishedRestores,
  uniteChangesSinceRestore,
  uniteReadState,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys, recordErasure } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { LifecycleLockBusy } from '../src/platform/tenancy/lifecycle-lock.ts';
import { OutsideRefused } from '../src/platform/tenancy/outside.ts';
import {
  beginRestoreRun,
  loadSpans,
  restoresBegun,
  stillThisRun,
  unfinishedRuns,
} from '../src/platform/tenancy/restore-marker.ts';
import {
  quietAfterRestore,
  quietWithoutWatch,
  recordQuietPoll,
  recordVisitsLoaded,
} from '../src/platform/unite/after-restore.ts';
import { enqueueWindowPoll, type UniteAppointment, UniteSimulator } from '../src/platform/unite/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { fakeUnite } from './support/fake-unite.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease, remindersDone } from './support/move.ts';
import { recordLog } from './support/telemetry-capture.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1203' };
const ROOT_KEY = randomBytes(32);
const fpKeys = fingerprintKeys(ROOT_KEY);
const clock = new TestClock('2026-12-22T05:00:00Z'); // 09:00 in Dubai
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());
const sim = new UniteSimulator();
const fake = fakeUnite(sim);
/** set by a test: runs when Unite is asked for a list, before it answers */
let onList: ((clinicId: string) => Promise<void> | void) | undefined;
const uniteFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.pathname === '/gateway/getallappointments') await onList?.(url.searchParams.get('clinic_id') ?? '');
  return fake.fetch(input, init);
}) as typeof fetch;
/** set by a test: the poll's apply fails after it has changed the booking */
let failFollow = false;
let failedFollows = 0;
const quietAlerts: { tenantId: string; locationId: string; hours: number }[] = [];
const quietly = () => undefined;
const secrets = new InMemorySecretStore();
const channels = new Map<string, SimulatedChannel>();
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
  channelFor: async (id) => {
    const s = channels.get(id);
    if (!s) throw new Error('unknown connection');
    return s.channel;
  },
};
const send = createSendPath(sendDeps);
runtime.messaging.send = send;
registry.register(sendKind(sendDeps));
registerWorkflowTriggers(runtime.automation);
registerWorkflowMessaging(runtime.automation, { clock, registry, sendPath: () => send });
registerContactGuards(runtime.automation);
const hosts = { sandboxUrl: 'https://unite.invalid', productionUrl: undefined };
registerUniteKinds(registry, {
  clock,
  bus: runtime.bus,
  secrets,
  hosts,
  keys: fpKeys,
  followBooking: (...a) =>
    failFollow && ++failedFollows > 0
      ? Promise.reject(new Error('refused'))
      : runtime.workflow.followBooking(...a),
  remindNew: remindNew({ clock, registry }),
  pacerGapMs: 0,
  fetch: uniteFetch,
  alerts: {
    massAbsence: quietly,
    windowFailed: quietly,
    absenceOfSuccess: quietly,
    absenceCleared: quietly,
    contractCheck: quietly,
    quietTooLong: (i) => quietAlerts.push(i),
  },
});

/** the operator tool's own composition: only the kinds it registers, no workflow trigger, no send path */
const toolRuntime = buildRuntime(clock);
registerRestoreRebuildKinds(toolRuntime.registry);

let t: TestDb;
let root: pg.Client;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-unite-read-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: fpKeys });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(async () => {
  failFollow = false;
  failedFollows = 0;
  onList = undefined;
  sim.setOutage(false);
  sim.injectFault(null);
  sim.restoreAuth();
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
  expect(sim.writes).toEqual([]); // whatever a test did, no write reached Unite
});

// ---- a clinic on Unite, with a reminder two hours before a visit and a message when one is cancelled ----------------------
interface Place {
  id: string;
  clinic: string;
}
interface World {
  tenantId: string;
  member: { kind: 'membership'; id: string };
  /** in id order: the order they are read in */
  locations: Place[];
  connectionId: string;
  channel: SimulatedChannel;
}
const sysCtx = (tx: TenantTx) => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
  origin: 'user' as const,
});
const local = (inHours: number): string =>
  new Date(clock.now().getTime() + (4 + inHours) * HOUR).toISOString().slice(0, 16).replace('T', ' ');
let apptNo = 700_000;
let phoneNo = 1000;
/** a new appointment in Unite, `inHours` from now; the id is the vendor's number */
function appoint(clinic: string, inHours: number, over: Partial<UniteAppointment> = {}): UniteAppointment {
  const id = String(++apptNo);
  const a: UniteAppointment = {
    AppointmentId: id,
    ClinicId: clinic,
    DoctorId: '11',
    PatientPIN: `9${id}`,
    PatientName: `Synthetic ${id}`,
    PatientMobile: `+97150000${++phoneNo}`,
    StartTime: local(inHours),
    EndTime: local(inHours + 0.5),
    StatusCode: 'AAC',
    VisitType: 'Check-up',
    ...over,
  };
  sim.seed(clinic, [a]);
  return a;
}
const moveInUnite = (a: UniteAppointment, inHours: number) =>
  sim.editAppointment(a.AppointmentId, { StartTime: local(inHours), EndTime: local(inHours + 0.5) });
const cancelInUnite = (a: UniteAppointment) => sim.editAppointment(a.AppointmentId, { StatusCode: 'CVI' });

async function connectUnite(tenantId: string, locationIds: string[]) {
  const ref = await secrets.put(
    tenantId,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  return t.db.withTenant(tenantId, async (tx) => {
    const conn = await createConnection(sysCtx(tx), {
      name: `Unite ${++seq}`,
      environment: 'sandbox',
      credentialRef: ref,
    });
    const locations: Place[] = [];
    for (const id of [...locationIds].sort()) {
      const clinic = String(100 + ++seq);
      sim.seedClinics([{ ClinicId: clinic, Name: 'Clinic U' }]);
      sim.seedDoctors([{ DoctorId: '11', ClinicId: clinic, Name: 'Dr U' }]);
      await bindLocation(sysCtx(tx), conn.id, { locationId: id, externalClinicId: clinic });
      locations.push({ id, clinic });
    }
    return { connectionId: conn.id, locations };
  });
}
const publish = (w: Pick<World, 'tenantId' | 'member'>, on: string, template: string, before?: number) =>
  t.db.withTenant(w.tenantId, (tx) =>
    publishWorkflow(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: w.member, clock }),
        automation: runtime.automation,
        actor: w.member,
        correlationId: uuidv7(),
      },
      {
        name: `wf-uread-${++seq}`,
        triggerEvent: on,
        definition: {
          steps: [
            ...(before === undefined
              ? []
              : [
                  {
                    id: 'wait',
                    type: 'wait_anchor' as const,
                    anchor: 'booking.starts_at' as const,
                    offsetMs: before,
                  },
                ]),
            {
              id: 'send',
              type: 'action' as const,
              action: 'send_message',
              guards: [before === undefined ? 'not_rebooked' : 'booking_active'],
              params: {
                template,
                language: 'en',
                category: 'transactional',
                ...(before === undefined ? { recipients: 'cancelled' } : {}),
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
async function world(label: string, nLocations = 1): Promise<World> {
  const { tenantId } = await makeTenant(t.db, `Unite read ${label} ${++seq}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `uread-${seq}@example.invalid` });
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
  const wa = await t.db.withConnector(tenantId, async (tx) =>
    createWhatsAppConnection(tx, {
      routeId: await connectRoute(tx, 'gallabox', `digest-uread-${seq}-${uuidv7()}`),
      phoneNumberId: `pn_uread_${seq}`,
      displayPhone: '+971500000000',
      wabaId: `waba_uread_${seq}`,
    }),
  );
  channels.set(wa, channel);
  const ids = await t.db.withTenant(tenantId, async (tx) => {
    for (let i = 1; i < nLocations; i++)
      await sql`insert into platform.location (name, country_code, time_zone, phone_country)
                values (${`Branch ${i}`}, 'AE', 'Asia/Dubai', 'AE')`.execute(tx.db);
    // a branch without its locale sends no message: give the extra ones the first one's
    await sql`insert into platform.location_locale (location_id, pack_code, pack_version, settings, updated_at)
              select l.id, x.pack_code, x.pack_version, x.settings, x.updated_at
                from platform.location l cross join (select * from platform.location_locale limit 1) x
               where not exists (select 1 from platform.location_locale y where y.location_id = l.id)`.execute(
      tx.db,
    );
    const ls = await tx.db.selectFrom('platform.location').select('id').execute();
    for (const l of ls)
      await sql`insert into inbound.connection_location (connection_id, location_id)
                values (${wa}, ${l.id})`.execute(tx.db);
    for (const name of ['appointment_reminder', 'visit_cancelled']) {
      channel.controls.setTemplate({
        providerTemplateId: `tp_${name}`,
        name,
        language: 'en',
        category: 'UTILITY',
        status: 'APPROVED',
      });
      await registerTemplate(
        tx,
        {
          connection_id: wa,
          meta_status: 'APPROVED',
          template_name: name,
          language: 'en',
          meta_category: 'UTILITY',
          platform_category: 'transactional',
        },
        clock,
      );
    }
    return ls.map((l) => l.id);
  });
  const w = { tenantId, member, channel, ...(await connectUnite(tenantId, ids)) };
  await publish(w, 'booking.created', 'appointment_reminder', -2 * HOUR);
  await publish(w, 'booking.cancelled', 'visit_cancelled');
  // the first load of every window at every Location: what comes after it is news. Windows share the connection's turn, so how
  // many polls that takes is not fixed
  for (let i = 0; ; i++) {
    await poll();
    const open = await count(
      'platform.unite_window_state',
      tenantId,
      "window_kind <> 'sweep' and first_load_completed_at is null",
    );
    if (open === 0) break;
    if (i > 20) throw new Error('the first load did not finish');
  }
  return w;
}

const pools = (['a', 'b', 'c', 'd', 'e'] as const).map(
  (pool) => () =>
    new WorkerPool(t.db, registry, clock, {
      pool,
      workerId: `uread-${pool}`,
      concurrency: 4,
      holdsPermission: (tx, membershipId, permission, locationId) =>
        createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
          permission,
          locationId ?? undefined,
        ),
    }),
);
async function drain(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    let n = 0;
    for (const p of pools) n += (await p().runOnce()).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
/** twenty minutes of the clock: the near window is polled, also when another window had the connection's turn first */
async function poll(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    clock.advance(5 * 60_000);
    await drain();
  }
}
/** the clock runs until each of these appointments is a visit here */
async function arrive(w: Pick<World, 'tenantId'>, ...appointments: UniteAppointment[]): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await poll();
    const seen = await Promise.all(appointments.map((a) => visit(w.tenantId, a)));
    if (seen.every((v) => v !== undefined)) return;
  }
  throw new Error('an appointment did not arrive');
}
async function live(hours: number): Promise<void> {
  // one call at a time per connection: a window that found the turn taken tries again soon. In steps of half an hour only, all
  // windows are due together each time and one of them can lose for hours, so a half hour ends in short steps (in a long wait
  // only in its first and last four hours: that is where something is expected)
  const SHORT = 60_000;
  for (let i = 0; i < hours * 2; i++) {
    const short = i < 8 || i >= hours * 2 - 8 ? 5 : 0;
    clock.advance(HOUR / 2 - short * SHORT);
    await drain();
    for (let k = 0; k < short; k++) {
      clock.advance(SHORT);
      await drain();
    }
  }
}
const sentTo = (w: World, a: UniteAppointment) =>
  w.channel.controls.messages
    .map((m) => JSON.stringify(m))
    .filter((m) => m.includes(a.PatientMobile.slice(1)))
    .map((m) => (m.includes('visit_cancelled') ? 'cancelled' : 'reminder'));
const rows = async <T = Record<string, unknown>>(q: string, p: unknown[]): Promise<T[]> =>
  (await root.query(q, p)).rows as T[];
const count = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (
    await rows<{ n: number }>(`select count(*)::int as n from ${table} where tenant_id = $1 and ${where}`, [
      tenantId,
    ])
  )[0]?.n ?? -1;
interface Visit {
  id: string;
  status: string;
  starts_at: Date;
  sync_state: string;
  contact_id: string;
  attendee: string;
  version: number;
}
const visit = async (tenantId: string, a: UniteAppointment): Promise<Visit> =>
  (
    await rows<Visit>(
      `select b.id, b.status, b.starts_at, b.version, l.sync_state, at.contact_id, at.id as attendee
         from platform.booking b
         join platform.booking_external_link l on l.tenant_id = b.tenant_id and l.booking_id = b.id
         join platform.booking_attendee at on at.tenant_id = b.tenant_id and at.booking_id = b.id
        where b.tenant_id = $1 and l.appointment_id = $2`,
      [tenantId, a.AppointmentId],
    )
  )[0] as Visit;
/** the rows a read may touch, for "nothing changed": of one Location, or of the whole tenant with its feed, audit and work */
async function picture(tenantId: string, locationId?: string): Promise<string> {
  const at = locationId ? `and x.location_id = '${locationId}'` : '';
  const via = locationId
    ? `and exists (select 1 from platform.booking b where b.id = x.booking_id and b.location_id = '${locationId}')`
    : '';
  const tables: [string, string][] = [
    ['platform.booking', at],
    ['platform.booking_attendee', via],
    ['platform.booking_external_link', via],
    ['platform.sync_attention_item', at],
    ['platform.unite_window_state', at],
    ['platform.business_event', ''],
    ['platform.erasure_ledger', ''],
  ];
  if (!locationId)
    tables.push(
      ['contact.contact', ''],
      ['platform.workflow_run', ''],
      ['platform.change_entry', ''],
      ['platform.audit_log', ''],
      ['platform.work_item', ''],
    );
  const out: unknown[] = [];
  for (const [table, where] of tables)
    out.push(
      table,
      await rows(
        `select to_jsonb(x) as j from ${table} x where x.tenant_id = $1 ${where} order by to_jsonb(x)::text`,
        [tenantId],
      ),
    );
  return JSON.stringify(out);
}
const command = (tenantId: string) => ({ tenantId, reason: 'restore', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
/** the reminders step is not what these tests are about: its record is written first */
const reopen = async (tenantId: string) => {
  await remindersDone(t.db, clock, tenantId);
  return endMaintenance(t.db, command(tenantId));
};
/** the real step, for what a test says about reminders */
const setUp = (tenantId: string) =>
  setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry: toolRuntime.registry }), {
    tenantId,
    confirm: true,
    ...OPS,
  });
async function takeExport(w: World): Promise<string> {
  const { id } = await t.db.withTenant(w.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: w.member.id, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
/** the disaster: every booking of the clinic is lost (its runs and messages are not) */
async function lose(tenantId: string): Promise<void> {
  const c = await t.raw('postgres');
  await c.query('set session_replication_role = replica');
  for (const table of ['booking_external_link', 'booking_resource', 'booking_attendee', 'booking'])
    await c.query(`delete from platform.${table} where tenant_id = $1`, [tenantId]);
  await c.query('set session_replication_role = origin');
}
const restore = (w: World, exportId: string) =>
  restoreTenant(
    { db: t.db, clock, registry, files },
    { tenantId: w.tenantId, exportId, confirm: true, ...OPS },
  );
type Follow = typeof runtime.workflow.followBooking;
const deps = (over: Partial<UniteReadDeps> = {}, followBooking?: Follow): UniteReadDeps => ({
  ...uniteReadDeps({
    db: t.db,
    clock,
    runtime: toolRuntime,
    config: { unite: hosts, retention: { fingerprintRootKey: ROOT_KEY } } as never,
    secrets,
    fetch: uniteFetch,
    pacerGapMs: 0,
    ...(followBooking ? { followBooking } : {}),
  }),
  ...over,
});
/** The step. It asks Unite for a login and for the appointment list, and for nothing else, in every test. */
async function read(tenantId: string, o: { deps?: UniteReadDeps; dry?: boolean } = {}) {
  const from = fake.calls.length;
  try {
    return await readUniteBeforeReopen(o.deps ?? deps(), { tenantId, confirm: o.dry !== true, ...OPS });
  } finally {
    for (const c of fake.calls.slice(from))
      expect(c).toMatch(
        /^(POST|GET) \/gateway\/(authorize|refreshtoken)$|^GET \/gateway\/getallappointments$/,
      );
  }
}
const state = async (tenantId: string) => {
  const s = await t.db.withTenant(tenantId, (tx) => uniteReadState(tx, clock.now()));
  return s && Object.fromEntries([...s].map(([id, x]) => [id, x.outcome]));
};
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
const instant = (a: UniteAppointment): string => {
  const now = sim.getAppointment(a.AppointmentId) as UniteAppointment;
  return new Date(`${now.StartTime.replace(' ', 'T')}:00+04:00`).toISOString();
};
const MESSAGE_WORK = "kind in ('workflow.event', 'workflow.timer', 'messaging.send')";

// ====================================================================================================================
describe('a restored clinic is brought to what Unite says before it reopens', () => {
  it('cancelled, moved, new and vanished visits are corrected and listed; no event, no run and no message comes from it, also after the reopening; a clinic whose read FAILED sends nothing either: its reminders are for a person, its first polls are quiet, later changes are messaged again', async () => {
    const w = await world('main');
    const without = await world('without');
    const place = w.locations[0] as Place;
    const make = async (x: World) => {
      const { clinic } = x.locations[0] as Place;
      const told = appoint(clinic, 60);
      const later = appoint(clinic, 50);
      const kept = appoint(clinic, 40);
      const gone = appoint(clinic, 45);
      await arrive(x, told, later, kept, gone);
      const exportId = await takeExport(x);
      cancelInUnite(told);
      for (let i = 0; i < 10 && sentTo(x, told).length === 0; i++) await poll(); // after the grace hold: the patient is told
      expect(sentTo(x, told)).toEqual(['cancelled']);
      moveInUnite(later, 70);
      await poll();
      await lose(x.tenantId);
      await enter(x.tenantId);
      await restore(x, exportId);
      expect((await visit(x.tenantId, told)).status).toBe('booked'); // the old state is back
      return { told, later, kept, gone, clinic };
    };
    const b = await make(without);
    const a = await make(w);
    // while the clinic is closed: one more visit is made, one disappears
    const fresh = appoint(a.clinic, 55);
    sim.deleteAppointment(a.gone.AppointmentId);

    const feedBefore = (
      await rows<{ id: string }>('select id::text as id from platform.change_entry where tenant_id = $1', [
        w.tenantId,
      ])
    ).map((r) => r.id);
    const before = {
      events: await count('platform.business_event', w.tenantId),
      runs: await count('platform.workflow_run', w.tenantId),
      work: await count('platform.work_item', w.tenantId, MESSAGE_WORK),
      whole: await picture(w.tenantId),
      other: await picture(without.tenantId),
    };
    const calls = fake.calls.length;
    const dry = await read(w.tenantId, { dry: true });
    expect(dry).toMatchObject({
      dryRun: true,
      skipped: false,
      locations: [{ outcome: 'ready' }],
      changes: [],
    });
    expect(fake.calls.length).toBe(calls);
    expect(await picture(w.tenantId)).toBe(before.whole);
    expect(await state(w.tenantId)).toBeNull();

    const report = await read(w.tenantId);
    expect(fake.calls.length).toBeGreaterThan(calls);
    expect(report.locations).toEqual([
      { locationId: place.id, outcome: 'complete', reason: null, appointments: 4 },
    ]);
    const told = await visit(w.tenantId, a.told);
    const later = await visit(w.tenantId, a.later);
    const gone = await visit(w.tenantId, a.gone);
    const made = await visit(w.tenantId, fresh);
    expect(told.status).toBe('cancelled');
    expect(later.status).toBe('booked');
    expect(later.starts_at.toISOString()).toBe(instant(a.later));
    expect(gone).toMatchObject({ status: 'booked', sync_state: 'missing_in_external' });
    expect(made.status).toBe('booked');
    // the list for staff: the four, and nothing about the visit that did not change
    expect(report.changes.find((c) => c.bookingId === told.id)?.mayNotKnow).toBe(false);
    expect(report.changes.filter((c) => c.mayNotKnow)).toHaveLength(3);
    expect(report.changes.map((c) => [c.bookingId, c.what, c.status]).sort()).toEqual(
      [
        [told.id, 'changed', 'cancelled'],
        [later.id, 'changed', 'booked'],
        [gone.id, 'missing', 'booked'],
        [made.id, 'new', 'booked'],
      ].sort(),
    );
    expect(await state(w.tenantId)).toEqual({ [place.id]: 'complete' });
    // no event, no run, no message work; every feed entry of the read says `restore`, attention items and contacts too
    expect(await count('platform.business_event', w.tenantId)).toBe(before.events);
    expect(await count('platform.workflow_run', w.tenantId)).toBe(before.runs);
    expect(await count('platform.work_item', w.tenantId, MESSAGE_WORK)).toBe(before.work);
    const feed = await rows<{ entity_type: string; origin: string }>(
      `select distinct entity_type, origin from platform.change_entry
        where tenant_id = $1 and not (id::text = any($2)) order by 1`,
      [w.tenantId, feedBefore],
    );
    expect(new Set(feed.map((f) => f.origin))).toEqual(new Set(['restore']));
    expect(feed.map((f) => f.entity_type)).toEqual(
      expect.arrayContaining(['booking', 'contact', 'sync_attention_item']),
    );
    // the other clinic, which is on the same Unite, is untouched
    expect(await picture(without.tenantId)).toBe(before.other);

    // a second read changes nothing more, and its list is whole
    const again = await read(w.tenantId);
    expect(again.changes).toEqual(report.changes);
    expect((await visit(w.tenantId, a.gone)).sync_state).toBe('missing_in_external');

    // the other clinic cannot be read, and the step gives all its Unite visits to a person
    expect(await codeOf(setUp(without.tenantId))).toBe('unite_not_read');
    onList = () => {
      throw new TypeError('fetch failed');
    };
    expect((await read(without.tenantId)).locations.map((l) => l.outcome)).toEqual(['not_done']);
    onList = undefined;
    const byHand = (await setUp(without.tenantId)).lines;
    for (const x of [b.told, b.later, b.kept, b.gone]) {
      const { id } = await visit(without.tenantId, x);
      const said = byHand.filter((l) => l.bookingId === id).map((l) => `${l.group} ${l.reason}`);
      expect(said).toEqual(['call unite_not_read']);
    }
    await setUp(w.tenantId);
    for (const x of [w, without]) await endMaintenance(t.db, command(x.tenantId));
    await live(2);
    // without the read: corrected by its first polls, said to nobody but staff
    expect((await visit(without.tenantId, b.told)).status).toBe('cancelled');
    expect((await visit(without.tenantId, b.later)).starts_at.toISOString()).toBe(instant(b.later));
    const quiet = await uniteChangesSinceRestore(t.db, without.tenantId);
    expect(quiet.map((c) => [c.bookingId, c.what, c.status, c.mayNotKnow, c.afterReopening]).sort()).toEqual(
      [
        // this patient was told of the cancellation before the disaster; nobody was told of the new time
        [(await visit(without.tenantId, b.told)).id, 'changed', 'cancelled', false, true],
        [(await visit(without.tenantId, b.later)).id, 'changed', 'booked', true, true],
      ].sort(),
    );
    // only the first poll is quiet: a cancellation after it is news and is messaged, once, in both clinics
    cancelInUnite(b.gone);
    cancelInUnite(a.kept);
    await live(78);
    expect(sentTo(without, b.told)).toEqual(['cancelled']); // no second message
    expect(sentTo(without, b.gone)).toEqual(['cancelled']);
    expect(sentTo(without, b.later)).toEqual([]); // on the call list: a person reminds them
    expect(sentTo(without, b.kept)).toEqual([]);
    expect(await uniteChangesSinceRestore(t.db, without.tenantId)).toHaveLength(2);
    expect(sentTo(w, a.told)).toEqual(['cancelled']);
    expect(sentTo(w, fresh)).toEqual(['reminder']); // the read started nothing for it, the step did
    expect(sentTo(w, a.kept)).toEqual(['cancelled']);
    expect(sentTo(w, a.gone)).toEqual([]); // it vanished: a person decides, no reminder goes out
    expect(sentTo(w, a.later)).toEqual(['reminder']);
    expect(await state(w.tenantId)).toBeNull(); // reopened: the result is no longer valid
  }, 240_000);

  it('a visit that was not lost and moved EARLIER in Unite: the reminder that waits follows it; one cancelled there gets none', async () => {
    const w = await world('earlier');
    const { clinic } = w.locations[0] as Place;
    const early = appoint(clinic, 72);
    const off = appoint(clinic, 30);
    await arrive(w, early, off);
    await enter(w.tenantId);
    moveInUnite(early, 26);
    cancelInUnite(off);
    const report = await read(w.tenantId);
    expect(report.changes).toHaveLength(2);
    await reopen(w.tenantId);
    await live(23);
    expect(sentTo(w, early)).toEqual([]);
    await live(2);
    expect(sentTo(w, early)).toEqual(['reminder']);
    await live(50);
    expect(sentTo(w, early)).toEqual(['reminder']);
    expect(sentTo(w, off)).toEqual([]);
  }, 180_000);

  it('changed in Unite after the reminders were set up, seen by a second read: moved earlier or later, one reminder at the new time; cancelled, none; the clinic opens only after the step ran again', async () => {
    const w = await world('after-step');
    const { clinic } = w.locations[0] as Place;
    const early = appoint(clinic, 72);
    const later = appoint(clinic, 40);
    const off = appoint(clinic, 30);
    const same = appoint(clinic, 30);
    await arrive(w, early, later, off, same);
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    await lose(w.tenantId);
    // their automations are lost too, so the step starts new ones
    const c = await t.raw('postgres');
    await c.query('set session_replication_role = replica');
    await c.query('delete from platform.workflow_run where tenant_id = $1', [w.tenantId]);
    await restore(w, exportId);
    await read(w.tenantId);
    expect((await setUp(w.tenantId)).started).toBe(4);
    moveInUnite(early, 26);
    moveInUnite(later, 60);
    cancelInUnite(off);
    expect((await read(w.tenantId)).changes).toHaveLength(3);
    expect(await codeOf(endMaintenance(t.db, command(w.tenantId)))).toBe('reminders_not_set_up');
    const r = await setUp(w.tenantId);
    const saidOf = async (a: UniteAppointment) => {
      const { id } = await visit(w.tenantId, a);
      return r.lines.filter((l) => l.bookingId === id).map((l) => l.group);
    };
    for (const a of [early, later, same]) expect(['set_up', 'nothing']).toContain((await saidOf(a)).join());
    expect(await saidOf(off)).toEqual([]);
    const waits = await rows<{ entity_id: string; anchor_value: Date }>(
      "select entity_id, anchor_value from platform.workflow_run where tenant_id = $1 and state = 'waiting'",
      [w.tenantId],
    );
    for (const a of [early, later, same]) {
      const v = await visit(w.tenantId, a);
      expect(waits.filter((x) => x.entity_id === v.id).map((x) => x.anchor_value)).toEqual([v.starts_at]);
    }
    await endMaintenance(t.db, command(w.tenantId));
    await live(23);
    expect(sentTo(w, early)).toEqual([]);
    await live(2);
    expect(sentTo(w, early)).toEqual(['reminder']);
    await live(32);
    expect(sentTo(w, later)).toEqual([]);
    await live(10);
    for (const a of [early, later, same]) expect(sentTo(w, a)).toEqual(['reminder']);
    expect(sentTo(w, off)).toEqual([]);
  }, 180_000);

  it('a cancelled and a new visit of one patient are not joined by the read, even with one open lead: staff are asked', async () => {
    const w = await world('rebook');
    const { id: locationId, clinic } = w.locations[0] as Place;
    const old = appoint(clinic, 48);
    await arrive(w, old);
    const o = await visit(w.tenantId, old);
    const inquiry = await t.db.withTenant(w.tenantId, async (tx) => {
      const c = {
        ...sysCtx(tx),
        actor: { actorType: 'membership' as const, actorId: w.member.id, correlationId: uuidv7() },
      };
      await ensureInquirySetup(c);
      const i = await createInquiry(c, { contactId: o.contact_id, locationId });
      await linkAttendee(c, i.id, { bookingAttendeeId: o.attendee, method: 'exact' });
      return i.id;
    });
    await enter(w.tenantId);
    const events = await count('platform.business_event', w.tenantId);
    cancelInUnite(old);
    const next = appoint(clinic, 90, { PatientPIN: old.PatientPIN, PatientMobile: old.PatientMobile });
    const report = await read(w.tenantId);
    const n = await visit(w.tenantId, next);
    expect(n.contact_id).toBe(o.contact_id);
    expect(report.changes.map((c) => [c.bookingId, c.what])).toEqual(
      expect.arrayContaining([
        [o.id, 'changed'],
        [n.id, 'new'],
      ]),
    );
    expect(report.changes.map((c) => c.what)).toContain('possible_rebooking');
    expect(await count('platform.business_event', w.tenantId)).toBe(events);
    expect(await count('platform.booking', w.tenantId, 'rebooked_booking_id is not null')).toBe(0);
    expect(await count('inquiry.attendee_link', w.tenantId, `inquiry_id = '${inquiry}'`)).toBe(1);
  }, 60_000);
});

describe('a read that cannot be trusted changes nothing for that Location', () => {
  it.each([
    ['timeout', 'timeout'],
    ['partial_response', 'shape'], // cut off in the middle: the client cannot read it
    ['shape_error', 'shape'],
    ['cancelled list', 'timeout'],
    ['outage', 'timeout'],
    ['auth', 'auth'],
  ] as const)(
    '%s: the first Location is left exactly as it was and is reported as not done; the second is done; the next run finishes',
    async (fault, reason) => {
      const w = await world(`fault-${fault.replace(' ', '-')}`, 2);
      const [one, two] = w.locations as [Place, Place];
      const a = appoint(one.clinic, 48);
      const b = appoint(two.clinic, 48);
      await arrive(w, a, b);
      await enter(w.tenantId);
      cancelInUnite(a);
      cancelInUnite(b);
      const before = await picture(w.tenantId, one.id);
      let armed = true;
      onList = (clinic) => {
        if (fault === 'outage') sim.setOutage(clinic === one.clinic);
        else if (clinic !== one.clinic) return;
        else if (fault === 'auth') fake.reject401('/gateway/getallappointments', 1);
        else if (armed) {
          armed = false;
          if (fault === 'cancelled list') sim.injectCancelledListFault('timeout');
          else sim.injectFault(fault);
        }
      };
      const r = await read(w.tenantId);
      expect(r.locations).toEqual([
        { locationId: one.id, outcome: 'not_done', reason, appointments: null },
        { locationId: two.id, outcome: 'complete', reason: null, appointments: 1 },
      ]);
      expect(await picture(w.tenantId, one.id)).toBe(before);
      expect((await visit(w.tenantId, b)).status).toBe('cancelled');
      expect(await state(w.tenantId)).toEqual({ [one.id]: 'not_done', [two.id]: 'complete' });
      onList = undefined;
      sim.setOutage(false);
      expect((await read(w.tenantId)).locations.map((l) => l.outcome)).toEqual(['complete', 'complete']);
      expect((await visit(w.tenantId, a)).status).toBe('cancelled');
      expect(await state(w.tenantId)).toEqual({ [one.id]: 'complete', [two.id]: 'complete' });
    },
    60_000,
  );

  it('too many visits missing at once, a write to Unite without a known result, a paused connection, a change that cannot be stored: not done, nothing changed', async () => {
    const w = await world('doubt');
    const { id, clinic } = w.locations[0] as Place;
    const all = Array.from({ length: 8 }, (_, i) => appoint(clinic, 48 + i));
    const last = all[7] as UniteAppointment;
    await arrive(w, ...all);
    await enter(w.tenantId);
    cancelInUnite(last);
    const before = await picture(w.tenantId, id);
    const reason = async (follow?: Follow) =>
      (await read(w.tenantId, { deps: deps({}, follow) })).locations[0]?.reason;
    // refused after the booking was already changed in the same transaction
    expect(await reason(() => Promise.reject(new Error('refused')))).toBe('apply_failed');
    expect(await picture(w.tenantId, id)).toBe(before);
    // M12-02d: other work held the clinic's lock through both tries
    expect(await reason(() => Promise.reject(new LifecycleLockBusy()))).toBe('waited_too_long');
    expect(await picture(w.tenantId, id)).toBe(before);
    for (const a of all.slice(0, 6)) sim.deleteAppointment(a.AppointmentId);
    expect(await reason()).toBe('mass_absence');
    await root.query(
      `insert into platform.external_operation
         (tenant_id, unite_connection_id, booking_id, appointment_key, kind, correlation_id, state)
       values ($1, $2, $3, $4, 'reschedule', $5, 'outcome_unknown')`,
      [w.tenantId, w.connectionId, (await visit(w.tenantId, last)).id, last.AppointmentId, uuidv7()],
    );
    expect(await reason()).toBe('write_open');
    await root.query("update platform.unite_connection set health = 'paused' where tenant_id = $1", [
      w.tenantId,
    ]);
    expect(await reason()).toBe('connection_unhealthy');
    expect(await picture(w.tenantId, id)).toBe(before);
    expect(await state(w.tenantId)).toEqual({ [id]: 'not_done' });
  }, 60_000);
});

/** the open items a quiet poll made for staff: booking and what they say */
const told = async (w: World): Promise<[string, string][]> =>
  (
    await rows<{ booking_id: string; what: string }>(
      `select i.booking_id, a.data ->> 'after_restore' as what
         from platform.sync_attention_item i
         join platform.audit_log a on a.entity_type = 'sync_attention_item' and a.entity_id = i.id
          and a.action = 'unite.sync.attention.opened'
        where i.tenant_id = $1 and i.kind = 'operation_conflict' and i.state = 'open'`,
      [w.tenantId],
    )
  )
    .map((x): [string, string] => [x.booking_id, x.what])
    .sort();

describe('a Location that was not read before the reopening is corrected quietly', () => {
  /** two Locations with a visit each; restored, `skip` cannot be read, the clinic is open again */
  async function reopened(label: string) {
    const w = await world(label, 2);
    const [one, two] = w.locations as [Place, Place];
    const visits = {
      first: appoint(one.clinic, 60),
      second: appoint(two.clinic, 60),
      stale: appoint(one.clinic, 58),
    };
    await arrive(w, visits.first, visits.second, visits.stale);
    const exportId = await takeExport(w);
    cancelInUnite(visits.stale);
    await live(4);
    expect(sentTo(w, visits.stale)).toEqual(['cancelled']);
    await lose(w.tenantId);
    await enter(w.tenantId);
    await restore(w, exportId);
    onList = (clinic) => {
      if (clinic === one.clinic) throw new TypeError('fetch failed'); // for this Location only
    };
    expect((await read(w.tenantId)).locations.map((l) => l.outcome)).toEqual(['not_done', 'complete']);
    await reopen(w.tenantId);
    return { w, one, two, ...visits };
  }

  it('stays quiet through failed reads and a failed apply until one has completed; a change made meanwhile is on the staff list; the Location that was read, and later changes, are messaged', async () => {
    const x = await reopened('quiet');
    const { w } = x;
    cancelInUnite(x.first); // real changes, after the reopening
    cancelInUnite(x.second);
    const fresh = appoint(x.first.ClinicId, 62); // and a new visit
    await live(4); // Unite does not answer for the first Location
    expect(sentTo(w, x.second)).toEqual(['cancelled']);
    expect((await visit(w.tenantId, x.stale)).status).toBe('booked');
    onList = undefined;
    failFollow = true;
    // until it has failed at least once, and no longer: after ten failures the poll's work item is dead and waits for a person
    for (let i = 0; i < 6 && failedFollows === 0; i++) await live(0.5);
    expect(failedFollows).toBeGreaterThan(0);
    expect((await visit(w.tenantId, x.stale)).status).toBe('booked'); // rolled back, and tried again
    failFollow = false;
    await live(3);
    expect((await visit(w.tenantId, x.stale)).status).toBe('cancelled');
    expect((await visit(w.tenantId, x.first)).status).toBe('cancelled');
    const list = await uniteChangesSinceRestore(t.db, w.tenantId);
    expect(list.map((c) => [c.locationId, c.bookingId, c.mayNotKnow, c.afterReopening]).sort()).toEqual(
      [
        [w.locations[0]?.id, (await visit(w.tenantId, x.first)).id, true, true],
        [w.locations[0]?.id, (await visit(w.tenantId, x.stale)).id, false, true],
        [w.locations[0]?.id, (await visit(w.tenantId, fresh)).id, true, true],
      ].sort(),
    );
    // staff are told in the app of each changed booking; the new one has its reminder and needs nobody
    expect(await told(w)).toEqual(
      [
        [(await visit(w.tenantId, x.first)).id, 'changed'],
        [(await visit(w.tenantId, x.stale)).id, 'changed'],
      ].sort(),
    );
    const later = appoint(x.first.ClinicId, 40);
    await arrive(w, later);
    cancelInUnite(later);
    await live(4);
    expect(sentTo(w, x.stale)).toEqual(['cancelled']);
    expect(sentTo(w, x.first)).toEqual([]);
    expect(sentTo(w, later)).toEqual(['cancelled']);
  }, 120_000);

  it('a visit first seen by a quiet poll gets its reminder, once, and no item; one that cannot be reminded gets the item; a reminder that then cannot go out makes a Task', async () => {
    const { w, one, stale, second } = await reopened('fresh');
    onList = undefined;
    const fresh = appoint(one.clinic, 14);
    const blocked = appoint(one.clinic, 20);
    const soon = appoint(one.clinic, 1.8); // two hours before it is over already
    const noNumber = appoint(one.clinic, 16, { PatientMobile: '' });
    await arrive(w, fresh, blocked, soon, noNumber);
    const ids = await Promise.all([fresh, blocked, soon, noNumber].map((a) => visit(w.tenantId, a)));
    const [freshId, blockedId, soonId, noNumberId] = ids.map((v) => v.id);
    expect(await told(w)).toEqual(
      [
        [(await visit(w.tenantId, stale)).id, 'changed'],
        [soonId, 'new'],
        [noNumberId, 'new'],
      ].sort(),
    );
    const runs = await rows<{ entity_id: string; state: string; not_before: Date }>(
      `select r.entity_id, r.state, i.not_before from platform.workflow_run r
         join platform.work_item i on i.ref_id = r.id and i.state = 'ready'
        where r.tenant_id = $1 and r.entity_id = any($2::uuid[])`,
      [w.tenantId, ids.map((v) => v.id)],
    );
    expect(runs.map((r) => [r.entity_id, r.state, r.not_before.getTime()]).sort()).toEqual(
      [ids[0], ids[1]].map((v) => [v?.id, 'waiting', (v?.starts_at.getTime() ?? 0) - 2 * HOUR]).sort(),
    );
    // it is still on the operator's list: nobody confirmed it to the patient
    expect((await uniteChangesSinceRestore(t.db, w.tenantId)).map((c) => c.bookingId)).toContain(freshId);
    await live(14);
    expect(sentTo(w, fresh)).toEqual(['reminder']);
    expect(sentTo(w, soon)).toEqual([]);
    await root.query("update inbound.whatsapp_template set meta_status = 'PAUSED' where tenant_id = $1", [
      w.tenantId,
    ]);
    await live(7);
    expect(sentTo(w, blocked)).toEqual([]);
    expect(await count('task.task', w.tenantId, `booking_id = '${blockedId}'`)).toBe(1);
    expect(sentTo(w, fresh)).toEqual(['reminder']);
    expect(sentTo(w, second)).toEqual([]); // the clinic lives on: its other visit is still ahead
  }, 120_000);

  it('a new visit with one reminder that waits and one that cannot be set up keeps its item: somebody must know of the second', async () => {
    const { w, one, stale } = await reopened('mixed');
    onList = undefined;
    await publish(w, 'booking.created', 'visit_cancelled', -3 * HOUR);
    await root.query(
      "update inbound.whatsapp_template set meta_status = 'PAUSED' where tenant_id = $1 and template_name = 'visit_cancelled'",
      [w.tenantId],
    );
    const mixed = appoint(one.clinic, 14);
    await arrive(w, mixed);
    const { id } = await visit(w.tenantId, mixed);
    expect(
      await count('platform.workflow_run', w.tenantId, `entity_id = '${id}' and state = 'waiting'`),
    ).toBe(1);
    expect(await told(w)).toEqual(
      [
        [(await visit(w.tenantId, stale)).id, 'changed'],
        [id, 'new'],
      ].sort(),
    );
    await live(14);
    expect(sentTo(w, mixed)).toEqual(['reminder']);
  }, 120_000);

  it('the row that says a load wrote visits here is lost: a Location that was not read stays quiet, the one that was read is ordinary, and one that only got a visit from elsewhere too', async () => {
    const { w, one, two, first, second } = await reopened('lostrow');
    const c = await t.raw('postgres');
    await c.query('set session_replication_role = replica');
    const gone = await c.query(
      "delete from platform.audit_log where tenant_id = $1 and action = 'unite.restore_loaded'",
      [w.tenantId],
    );
    expect(gone.rowCount).toBe(2);
    onList = undefined;
    cancelInUnite(first);
    cancelInUnite(second);
    const range = { from: '2027-01-01 00:00', to: '2027-01-15 23:59' };
    const quiet = (locationId: string) =>
      t.db.withTenant(w.tenantId, (tx) => quietAfterRestore(tx, { locationId, window: 'near', range }));
    expect(await quiet(one.id)).toBe(1);
    expect(await quiet(two.id)).toBeNull();
    // only what a load wrote counts, not a later upgrade of the data
    const origin = 'update platform.change_entry set origin = $1 where tenant_id = $2 and origin = $3';
    await c.query(origin, ['migration', w.tenantId, 'restore']);
    expect(await quiet(one.id)).toBeNull();
    await c.query(origin, ['restore', w.tenantId, 'migration']);
    // a Location no load wrote into, with a loaded visit that was moved there since
    const other = uuidv7();
    await c.query(
      `insert into platform.location (tenant_id, id, name, country_code, time_zone, phone_country)
       values ($1, $2, 'Branch new', 'AE', 'Asia/Dubai', 'AE')`,
      [w.tenantId, other],
    );
    const move = 'update platform.booking set location_id = $1, version = version + $2 where id = $3';
    const moved = (await visit(w.tenantId, second)).id;
    await c.query(move, [other, 1, moved]);
    expect(await quiet(other)).toBeNull();
    await c.query(move, [two.id, -1, moved]);
    await live(4);
    expect((await visit(w.tenantId, first)).status).toBe('cancelled');
    expect(sentTo(w, first)).toEqual([]);
    expect(sentTo(w, second)).toEqual(['cancelled']);
  }, 120_000);

  it('a load that stopped and was finished by a second run, its row lost: the Location still stays quiet, and what the load wrote lies between a start and an end', async () => {
    const w = await world('spans');
    const { id: locationId, clinic } = w.locations[0] as Place;
    await arrive(w, appoint(clinic, 60));
    const exportId = await takeExport(w);
    await lose(w.tenantId);
    await enter(w.tenantId);
    // the first run writes the visits and dies at their links
    const dying = RESTORE_SINKS.map((s) =>
      s.entity === 'booking_external_links' ? { ...s, load: () => Promise.reject(new Error('died')) } : s,
    );
    await expect(
      restoreTenant(
        { db: t.db, clock, registry, files, sinks: dying },
        { tenantId: w.tenantId, exportId, confirm: true, ...OPS },
      ),
    ).rejects.toThrow('died');
    await restore(w, exportId);
    await reopen(w.tenantId);
    const c = await t.raw('postgres');
    await c.query('set session_replication_role = replica');
    await c.query("delete from platform.audit_log where tenant_id = $1 and action = 'unite.restore_loaded'", [
      w.tenantId,
    ]);
    const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(w.tenantId, fn);
    const range = { from: '2027-01-01 00:00', to: '2027-01-15 23:59' };
    expect(await inTenant((tx) => quietAfterRestore(tx, { locationId, window: 'near', range }))).toBe(2);
    const OPEN = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
    const outside = async () => {
      const spans = await inTenant(loadSpans);
      const ids = await rows<{ id: string }>(
        "select id from platform.change_entry where tenant_id = $1 and origin = 'restore'",
        [w.tenantId],
      );
      expect(ids.length).toBeGreaterThan(0);
      return {
        open: spans.filter((s) => s.to === OPEN).length,
        entries: ids.filter((e) => !spans.some((s) => s.from < e.id && e.id < s.to)).length,
      };
    };
    expect(await outside()).toEqual({ open: 0, entries: 0 });

    // two runs at once: the older one writes after the newer has finished, begins again with that batch, and is finished by a third
    const export2 = uuidv7();
    const begin = (runId: string) =>
      inTenant((tx) => beginRestoreRun(tx, { runId, exportId: export2, sourceTenantId: w.tenantId }));
    const finish = (restores: number) =>
      c.query(
        `insert into platform.audit_log (tenant_id, actor_type, action, entity_type, entity_id, correlation_id, data)
         values ($1, 'operator', 'tenant.restored', 'tenant', $1, $2, $3)`,
        [w.tenantId, uuidv7(), { export_id: export2, source_tenant: w.tenantId, restores }],
      );
    const older = uuidv7();
    await begin(older);
    await finish((await begin(uuidv7())).restores);
    await c.query(
      `insert into platform.change_entry (tenant_id, entity_type, entity_id, entity_version, op, origin)
       values ($1, 'booking', $2, 1, 'created', 'restore')`,
      [w.tenantId, uuidv7()],
    );
    await begin(older);
    expect(await outside()).toEqual({ open: 1, entries: 0 });
    await finish((await begin(uuidv7())).restores);
    expect(await outside()).toEqual({ open: 0, entries: 0 });
  }, 120_000);

  it('a Location that was not read and has no working Unite connection is named a day after the reopening, once; not in maintenance, not when the operator opened it without Unite', async () => {
    const look = (w: World) => t.db.withTenant(w.tenantId, (tx) => quietWithoutWatch(tx, clock.now()));
    const connection = (w: World, state: string) =>
      root.query('update platform.unite_connection set state = $1 where tenant_id = $2', [state, w.tenantId]);
    const unbind = (w: World) =>
      root.query("update platform.location_booking_connection set state = 'disabled' where tenant_id = $1", [
        w.tenantId,
      ]);
    for (const off of [(w: World) => connection(w, 'disabled'), unbind]) {
      const { w, one } = await reopened('dead');
      expect(await look(w)).toEqual([]);
      clock.advance(25 * HOUR);
      expect(await look(w)).toEqual([]); // the watch of a working connection looks after it
      await off(w);
      expect(await look(w)).toEqual([]); // seen for the first time
      clock.advance(23 * HOUR);
      expect(await look(w)).toEqual([]);
      clock.advance(HOUR);
      expect(await look(w)).toEqual([{ locationId: one.id, hours: 24 }]);
      clock.advance(HOUR);
      expect(await look(w)).toEqual([]);
    }
    const w = await world('dead-named');
    const locationId = w.locations[0]?.id as string;
    await arrive(w, appoint(w.locations[0]?.clinic as string, 90));
    const exportId = await takeExport(w);
    await lose(w.tenantId);
    await enter(w.tenantId);
    await restore(w, exportId);
    await unbind(w);
    expect(await look(w)).toEqual([]);
    clock.advance(25 * HOUR);
    expect(await look(w)).toEqual([]); // still closed
    await remindersDone(t.db, clock, w.tenantId);
    await endMaintenance(t.db, { ...command(w.tenantId), acceptNotOnUnite: [locationId] });
    expect(await look(w)).toEqual([]);
    clock.advance(25 * HOUR);
    expect(await look(w)).toEqual([]);
  }, 120_000);

  it('still quiet a day after the reopening: one ops alert for that Location, none for the one that was read', async () => {
    const { w, one } = await reopened('late');
    const mine = () => quietAlerts.filter((a) => a.tenantId === w.tenantId);
    await live(23);
    expect(mine()).toEqual([]);
    await live(4);
    expect(mine()).toEqual([{ tenantId: w.tenantId, locationId: one.id, hours: 24 }]);
    await live(6);
    expect(mine()).toHaveLength(1);
  }, 120_000);

  it('proofs and starts that do not fit together, a proof from before the last load, and a Location no load wrote visits into', async () => {
    const w = await world('rows');
    const locationId = w.locations[0]?.id as string;
    const a = appoint(w.locations[0]?.clinic as string, 60);
    await arrive(w, a);
    const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(w.tenantId, fn);
    const range = { from: '2027-01-01 00:00', to: '2027-01-15 23:59' };
    const quiet = () => inTenant((tx) => quietAfterRestore(tx, { locationId, window: 'near', range }));
    const prove = () =>
      inTenant((tx) =>
        recordQuietPoll(tx, {
          locationId,
          window: 'near',
          range,
          restores: 1,
          correlationId: uuidv7(),
          askedAt: clock.now(),
          appointments: 1,
        }),
      );
    const audited = async (sql: string) => {
      const force = await t.raw('postgres');
      await force.query('set session_replication_role = replica');
      await force.query(sql, [w.tenantId]);
    };
    const run = { runId: uuidv7(), exportId: uuidv7(), sourceTenantId: w.tenantId };
    const mark = await inTenant((tx) => beginRestoreRun(tx, run));
    expect(await quiet()).toBeNull(); // the load wrote no visit here
    const booking = (await visit(w.tenantId, a)).id;
    await inTenant((tx) => recordVisitsLoaded(tx, mark, [booking], clock.now(), run.runId));
    expect(await quiet()).toBe(1);
    await prove();
    expect(await quiet()).toBeNull();
    // the same number of loads, but the proof is of an earlier stay than the load: rows were lost and came back
    await audited(
      `update platform.audit_log set data = jsonb_set(data, '{mode_changes}', '5')
        where tenant_id = $1 and action = 'unite.restore_loaded'`,
    );
    expect(await quiet()).toBe(1);
    await audited(
      `update platform.audit_log set data = jsonb_set(data, '{mode_changes}', '0')
        where tenant_id = $1 and action = 'unite.restore_loaded'`,
    );
    expect(await quiet()).toBeNull();
    // the tenant's own row knows of a restore the audit log does not
    clock.advance(1000);
    await root.query('update platform.tenant set last_restore_at = $1 where id = $2', [
      clock.now(),
      w.tenantId,
    ]);
    expect(await quiet()).toBe(1);
    await prove();
    expect(await quiet()).toBeNull();
    // every start row is gone
    clock.advance(1000);
    await root.query('update platform.tenant set last_restore_at = $1 where id = $2', [
      clock.now(),
      w.tenantId,
    ]);
    await audited(
      `delete from platform.audit_log where tenant_id = $1 and action = 'tenant.restore_started'`,
    );
    expect(await quiet()).toBe(0);
  }, 60_000);

  it('a window is ordinary only once everything in its range was compared: the next day is quiet again until a wide window was applied', async () => {
    const w = await world('days');
    const locationId = w.locations[0]?.id as string;
    const a = appoint(w.locations[0]?.clinic as string, 60);
    await arrive(w, a);
    const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => t.db.withTenant(w.tenantId, fn);
    const today = { from: '2027-01-01 00:00', to: '2027-01-15 23:59' };
    const tomorrow = { from: '2027-01-02 00:00', to: '2027-01-16 23:59' };
    const quiet = (window: 'near' | 'nightly' | 'far', range = today) =>
      inTenant((tx) => quietAfterRestore(tx, { locationId, window, range }));
    const applied = (window: 'near' | 'nightly', restores: number) =>
      inTenant((tx) =>
        recordQuietPoll(tx, {
          locationId,
          window,
          range: today,
          restores,
          correlationId: uuidv7(),
          askedAt: clock.now(),
          appointments: 0,
        }),
      );
    expect(await quiet('near')).toBeNull(); // nothing was ever loaded
    const run = { runId: uuidv7(), exportId: uuidv7(), sourceTenantId: w.tenantId };
    const load = async () => {
      const booking = (await visit(w.tenantId, a)).id;
      await inTenant(async (tx) =>
        recordVisitsLoaded(tx, await beginRestoreRun(tx, run), [booking], clock.now(), run.runId),
      );
    };
    await load();
    expect(await quiet('near')).toBe(1);
    await applied('near', 1);
    expect(await quiet('near')).toBeNull();
    expect(await quiet('near', tomorrow)).toBe(1);
    expect(await quiet('far')).toBe(1);
    await applied('nightly', 1);
    expect(await quiet('near', tomorrow)).toBeNull();
    expect(await quiet('far')).toBe(1); // each window has its own first poll
    await load();
    expect(await quiet('near')).toBe(2); // loaded again: all of it is old again
  });

  it('a clinic that was in maintenance and never restored is polled as before: a cancellation made meanwhile is messaged', async () => {
    const w = await world('never');
    const a = appoint(w.locations[0]?.clinic as string, 60);
    await arrive(w, a);
    await enter(w.tenantId);
    cancelInUnite(a);
    clock.advance(HOUR);
    await reopen(w.tenantId);
    await live(4);
    expect(sentTo(w, a)).toEqual(['cancelled']);
    expect(await uniteChangesSinceRestore(t.db, w.tenantId)).toEqual([]);
  }, 60_000);
});

describe('stopped, repeated, or crossed by another command', () => {
  it('a restore that began makes the result stale and refuses the read until it has finished; so does a batch of an older run', async () => {
    const w = await world('begun');
    const { id, clinic } = w.locations[0] as Place;
    await arrive(w, appoint(clinic, 48));
    const exportId = await takeExport(w);
    await lose(w.tenantId);
    await enter(w.tenantId);
    await restore(w, exportId);
    await read(w.tenantId);
    expect(await state(w.tenantId)).toEqual({ [id]: 'complete' });
    // a run that stops at its first transaction after it began
    const dying = new Proxy(t.db, {
      get: (db, k: keyof Database) => {
        const f = db[k] as unknown;
        if (typeof f !== 'function') return f;
        const go = (x: unknown[]) => (f as (...y: unknown[]) => unknown).apply(db, x);
        if (k !== 'withTenant') return (...x: unknown[]) => go(x);
        return async (...x: unknown[]) => {
          if ((await unfinishedRestores(t.db, w.tenantId)).length > 0) throw new Error('the process died');
          return go(x);
        };
      },
    });
    await expect(
      restoreTenant(
        { db: dying, clock, registry, files },
        { tenantId: w.tenantId, exportId, confirm: true, ...OPS },
      ),
    ).rejects.toThrow('the process died');
    expect(await state(w.tenantId)).toBeNull();
    expect(await codeOf(read(w.tenantId))).toBe('restore_unfinished');
    // it may be given up instead: named, on purpose, and only once
    const [open] = await unfinishedRestores(t.db, w.tenantId);
    const give = (runId: string, confirm = true) =>
      abandonRestore(t.db, { tenantId: w.tenantId, runId, confirm, ...OPS });
    expect(open?.exportId).toBe(exportId);
    expect(await codeOf(give(uuidv7()))).toBe('run_not_found');
    await give(open?.runId as string, false);
    expect(await codeOf(read(w.tenantId))).toBe('restore_unfinished');
    const begun = () => t.db.withTenant(w.tenantId, restoresBegun);
    const n = await begun();
    await give(open?.runId as string);
    expect(await begun()).toBe(n + 1);
    expect(await state(w.tenantId)).toBeNull(); // counts as a load: the earlier read is not valid again
    await read(w.tenantId);
    expect(await state(w.tenantId)).toEqual({ [id]: 'complete' });
    expect(await codeOf(give(open?.runId as string))).toBe('run_not_found');
    expect(
      await rows(
        "select data ->> 'ticket' as t from platform.audit_log where tenant_id = $1 and action = 'tenant.restore_abandoned'",
        [w.tenantId],
      ),
    ).toEqual([{ t: OPS.ticket }]);
    await restore(w, exportId);
    expect(await state(w.tenantId)).toBeNull(); // finished, but not compared since
    await read(w.tenantId);
    expect(await state(w.tenantId)).toEqual({ [id]: 'complete' });

    // two operators: an older run of the same export writes a batch after the other one finished
    const older = await t.db.withTenant(w.tenantId, (tx) =>
      beginRestoreRun(tx, { runId: uuidv7(), exportId, sourceTenantId: w.tenantId }),
    );
    await restore(w, exportId);
    await read(w.tenantId);
    expect(await state(w.tenantId)).toEqual({ [id]: 'complete' });
    await t.db.withTenant(w.tenantId, (tx) => stillThisRun(tx, older));
    expect(await state(w.tenantId)).toBeNull();
    expect(await codeOf(read(w.tenantId))).toBe('restore_unfinished');
  }, 60_000);

  it('visits from Unite at a Location that is not connected any more: not done, never "skipped"; a binding changed while Unite answers: refused', async () => {
    const w = await world('unbound');
    const { id, clinic } = w.locations[0] as Place;
    const a = appoint(clinic, 48);
    await arrive(w, a);
    await enter(w.tenantId);
    cancelInUnite(a);
    onList = async () => {
      onList = undefined;
      await root.query(
        "update platform.location_booking_connection set external_clinic_id = '999' where tenant_id = $1",
        [w.tenantId],
      );
    };
    expect((await read(w.tenantId)).locations[0]?.reason).toBe('connection_changed');
    expect((await visit(w.tenantId, a)).status).toBe('booked');
    await root.query(
      "update platform.location_booking_connection set state = 'disabled' where tenant_id = $1",
      [w.tenantId],
    );
    expect(await read(w.tenantId)).toMatchObject({
      skipped: false,
      locations: [{ locationId: id, outcome: 'not_done', reason: 'not_connected' }],
    });
    expect(await state(w.tenantId)).toEqual({ [id]: 'not_done' });
  }, 60_000);

  it('a crash after the first Location: not finished; the second run finishes, changes nothing twice, and its list holds both', async () => {
    const w = await world('crash', 2);
    const [one, two] = w.locations as [Place, Place];
    const a = appoint(one.clinic, 48);
    const b = appoint(two.clinic, 48);
    await arrive(w, a, b);
    await enter(w.tenantId);
    cancelInUnite(a);
    cancelInUnite(b);
    let dead = false;
    const dying = new Proxy(t.db, {
      get: (db, k: keyof Database) => {
        const f = db[k] as unknown;
        if (typeof f !== 'function') return f;
        return (...x: unknown[]) =>
          dead
            ? Promise.reject(new Error('the process died'))
            : (f as (...y: unknown[]) => unknown).apply(db, x);
      },
    });
    onList = (clinic) => {
      if (clinic === two.clinic) dead = true;
    };
    await expect(read(w.tenantId, { deps: deps({ db: dying }) })).rejects.toThrow('the process died');
    onList = undefined;
    const first = await visit(w.tenantId, a);
    expect(first.status).toBe('cancelled');
    expect((await visit(w.tenantId, b)).status).toBe('booked');
    expect(await state(w.tenantId)).toBeNull(); // the reminders step may not start
    clock.advance(5 * 60_000); // the dead process held the connection's turn: that ends by itself
    const r = await read(w.tenantId);
    expect(r.locations.map((l) => l.outcome)).toEqual(['complete', 'complete']);
    const second = await visit(w.tenantId, b);
    expect(second.status).toBe('cancelled');
    expect(r.changes.map((c) => c.bookingId).sort()).toEqual([first.id, second.id].sort());
    expect((await visit(w.tenantId, a)).version).toBe(first.version);
  }, 60_000);

  it('refused outside maintenance; reopened while Unite answers: nothing is applied; a newer answer applied meanwhile: the older one is not; a new restore or a new maintenance needs a new read', async () => {
    const w = await world('cross');
    const { id, clinic } = w.locations[0] as Place;
    const a = appoint(clinic, 48);
    await arrive(w, a);
    expect(await codeOf(read(w.tenantId))).toBe('not_in_maintenance');
    expect(await codeOf(read(uuidv7()))).toBe('unknown_tenant');
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    cancelInUnite(a);
    let once: (() => Promise<unknown>) | undefined = () => reopen(w.tenantId);
    onList = async () => {
      const f = once;
      once = undefined;
      await f?.();
    };
    expect(await codeOf(read(w.tenantId))).toBe('not_in_maintenance');
    expect((await visit(w.tenantId, a)).status).toBe('booked');
    await enter(w.tenantId);
    once = async () => {
      await reopen(w.tenantId);
      await enter(w.tenantId);
    };
    expect(await codeOf(read(w.tenantId))).toBe('changed_meanwhile');
    expect((await visit(w.tenantId, a)).status).toBe('booked');
    // another read, or a change of the connection, was applied since this one was asked
    once = () =>
      root.query('update platform.unite_connection set version = version + 1 where tenant_id = $1', [
        w.tenantId,
      ]);
    expect((await read(w.tenantId)).locations[0]).toMatchObject({ reason: 'connection_changed' });
    expect((await visit(w.tenantId, a)).status).toBe('booked');
    expect((await read(w.tenantId)).locations[0]?.outcome).toBe('complete');
    expect((await visit(w.tenantId, a)).status).toBe('cancelled');
    expect(await state(w.tenantId)).toEqual({ [id]: 'complete' });
    clock.advance(1000);
    await restore(w, exportId);
    expect(await state(w.tenantId)).toBeNull();
    await read(w.tenantId);
    expect(await state(w.tenantId)).toEqual({ [id]: 'complete' });
    await reopen(w.tenantId);
    await enter(w.tenantId);
    expect(await state(w.tenantId)).toBeNull();
  }, 60_000);

  it('while one Location is applied the clinic cannot be reopened: the reopening waits for the lifecycle lock', async () => {
    const w = await world('lock');
    const { clinic } = w.locations[0] as Place;
    const a = appoint(clinic, 48);
    await arrive(w, a);
    await enter(w.tenantId);
    cancelInUnite(a);
    // started outside the read's transaction, as another operator's command is
    let start = () => {};
    let opened = false;
    const opening = new Promise<void>((go) => {
      start = go;
    })
      .then(() => reopen(w.tenantId))
      .then(() => {
        opened = true;
      });
    let openedDuringApply = true;
    const r = await codeOf(
      read(w.tenantId, {
        deps: deps({}, async (tx, id, corr) => {
          start();
          await new Promise((done) => setTimeout(done, 300));
          openedDuringApply = opened;
          await toolRuntime.workflow.followBooking(tx, id, corr);
        }),
      }),
    );
    await opening;
    expect(openedDuringApply).toBe(false);
    expect(opened).toBe(true);
    // the run could not be closed as finished: it comes after the first half of the opening, or after both
    expect(['opening_begun', 'not_in_maintenance']).toContain(r);
    expect((await visit(w.tenantId, a)).status).toBe('cancelled');
  }, 60_000);

  it('a sandbox of a partner that has a connection all the same: refused, and Unite is not asked', async () => {
    const w = await world('sandbox');
    await arrive(w, appoint(w.locations[0]?.clinic as string, 48));
    await enter(w.tenantId);
    const force = await t.raw('postgres'); // past the triggers that keep this from ever being stored
    await force.query('set session_replication_role = replica');
    await force.query("update platform.tenant set kind = 'sandbox' where id = $1", [w.tenantId]);
    const calls = fake.calls.length;
    await expect(read(w.tenantId)).rejects.toBeInstanceOf(OutsideRefused);
    expect(fake.calls.length).toBe(calls);
  }, 60_000);

  it('a clinic without an active Unite connection: skipped and said, and that counts as done', async () => {
    const { tenantId } = await makeTenant(t.db, `Unite read none ${++seq}`, 'AE');
    await enter(tenantId);
    const calls = fake.calls.length;
    expect(await read(tenantId)).toMatchObject({ skipped: true, locations: [], changes: [] });
    expect(fake.calls.length).toBe(calls);
    expect(await state(tenantId)).toEqual({});
  });
});

describe('an erased person does not come back', () => {
  const erase = async (w: World, contactId: string) => {
    await t.db.withTenant(w.tenantId, (tx) =>
      eraseContact(sysCtx(tx), contactId, {
        keys: fpKeys,
        grants: new Grants(
          ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map(
            (permission) => ({
              permission,
              scope: { type: 'tenant' as const },
            }),
          ),
        ),
        messages: createMessageErasure(fpKeys),
      }),
    );
    await drain();
  };

  /** another key under the same version, and a host that lacks the version: refused, nobody asked, nothing written */
  const refusesUnfitKeys = async (tenantId: string) => {
    const before = [fake.calls.length, await picture(tenantId)];
    for (const dry of [true, false]) {
      const wrong = deps({ keys: fingerprintKeys(randomBytes(32)) });
      expect(await codeOf(read(tenantId, { deps: wrong, dry }))).toBe('fingerprint_key_wrong');
      const without = deps({ keys: fingerprintKeys(randomBytes(32), 2) });
      expect(await codeOf(read(tenantId, { deps: without, dry }))).toBe('fingerprint_key_missing');
    }
    expect([fake.calls.length, await picture(tenantId)]).toEqual(before);
  };

  it('a clinic that erased nobody is read with any key', async () => {
    const w = await world('nobody erased');
    await arrive(w, appoint(w.locations[0]?.clinic as string, 47));
    await enter(w.tenantId);
    const r = await read(w.tenantId, { deps: deps({ keys: fingerprintKeys(randomBytes(32), 2) }) });
    expect(r.locations[0]?.outcome).toBe('complete');
  }, 60_000);

  it('in place: erased after the export, still in Unite: no patient, no visit, staff are told; without the erasure key nothing is read', async () => {
    const w = await world('erased');
    const { id: locationId, clinic } = w.locations[0] as Place;
    const a = appoint(clinic, 48);
    const other = appoint(clinic, 49);
    await arrive(w, a, other);
    const exportId = await takeExport(w);
    await erase(w, (await visit(w.tenantId, a)).contact_id);
    await lose(w.tenantId);
    await enter(w.tenantId);
    await restore(w, exportId);
    expect(await visit(w.tenantId, a)).toBeUndefined();
    const contacts = await count('contact.contact', w.tenantId);
    const calls = fake.calls.length;
    expect(await codeOf(read(w.tenantId, { deps: deps({ keys: undefined }) }))).toBe('erasure_key_missing');
    await refusesUnfitKeys(w.tenantId);
    // switched on after the check at the start (the third transaction reads the Location): checked again before Unite is asked
    const connection = (to: string) =>
      root.query('update platform.unite_connection set state = $2 where tenant_id = $1', [w.tenantId, to]);
    for (const [keys, code] of [
      [undefined, 'erasure_key_missing'],
      [fingerprintKeys(randomBytes(32)), 'fingerprint_key_wrong'],
    ] as const) {
      await connection('disabled');
      let n = 0;
      const db: typeof t.db = Object.assign(Object.create(t.db), {
        withTenant: async (...a: Parameters<typeof t.db.withTenant>) => {
          if (++n === 3) await connection('active');
          return t.db.withTenant(...a);
        },
      });
      expect(await codeOf(read(w.tenantId, { deps: deps({ keys, db }) }))).toBe(code);
      expect(n).toBeGreaterThanOrEqual(3);
    }
    expect(fake.calls.length).toBe(calls);
    const r = await read(w.tenantId);
    expect(r.changes).toHaveLength(1);
    expect(r.changes[0]).toMatchObject({ locationId, bookingId: null, what: 'erased_patient', status: null });
    expect(await visit(w.tenantId, a)).toBeUndefined();
    expect((await visit(w.tenantId, other)).status).toBe('booked');
    expect(await count('contact.contact', w.tenantId)).toBe(contacts);
  }, 60_000);

  it('a move: not done until the new tenant is connected; refused for a Location whose visits have no link; after the same move again it is read, nothing is there twice, and a person erased in the old tenant stays away, also in the polls after the reopening', async () => {
    const other = await world('bystander');
    await arrive(other, appoint(other.locations[0]?.clinic as string, 60));
    const w = await world('move');
    const { id: locationId, clinic } = w.locations[0] as Place;
    const gone = appoint(clinic, 60);
    const kept = appoint(clinic, 61);
    const off = appoint(clinic, 62);
    await arrive(w, gone, kept, off);
    await erase(w, (await visit(w.tenantId, gone)).contact_id);
    // messages move too (M12-04): a thread with a STOP, and a message about a visit that was not sent yet
    await root.query(
      `with thread as (
         insert into conversation.conversation (tenant_id, channel, identity_state, location_id, created_at, updated_at)
         values ($1, 'whatsapp', 'held_for_staff', $2, $3, $3) returning id),
       sender as (
         insert into inbound.whatsapp_conversation
           (tenant_id, connection_id, contact_wa_id, conversation_id, last_inbound_at, window_expires_at, opted_out, opted_out_at)
         select $1, c.id, '971500066001', thread.id, $3, $3, true, $3 from thread, inbound.whatsapp_connection c
          where c.tenant_id = $1 returning id, connection_id)
       insert into inbound.message_attempt
         (id, tenant_id, connection_id, location_id, category, status, recipient_hash, wa_conversation_id, booking_id, created_at, updated_at)
       select $5, $1, connection_id, $2, 'transactional', 'queued', md5('synthetic'), id, $4, $3, $3 from sender`,
      [w.tenantId, locationId, clock.now(), (await visit(w.tenantId, off)).id, uuidv7()],
    );
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    // the erased person has a new appointment in Unite, not read yet
    const back = appoint(clinic, 63, { PatientMobile: gone.PatientMobile });
    cancelInUnite(off);
    const { tenantId: to } = await makeTenant(t.db, `Unite read target ${++seq}`, 'AE');
    await enter(to);
    const bystander = await picture(other.tenantId);
    const move = () =>
      moveTenant(
        { db: t.db, clock, registry, files },
        { fromTenantId: w.tenantId, exportId, toTenantId: to, confirm: true, ...OPS },
      );
    await move();
    expect(await codeOf(read(w.tenantId))).toBe('moved_out');
    // the old clinic had this Location on Unite: not skipped, not done
    expect(await read(to)).toMatchObject({
      skipped: false,
      locations: [{ locationId, outcome: 'not_done', reason: 'not_connected' }],
    });
    expect(await state(to)).toEqual({ [locationId]: 'not_done' });

    // connected as M12-02e will do it: under the connection id of the old tenant (one row per tenant), so the links fit
    // as a real move does (src/app/restore-connections.ts): the new business holds its own copy under its own reference
    const moved = await secrets.put(
      to,
      'unite_connection',
      JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
    );
    await root.query(
      `insert into platform.unite_connection (tenant_id, id, name, environment, credential_ref, fallback_service_id)
       select $1, c.id, c.name, c.environment, $3, c.fallback_service_id
         from platform.unite_connection c where c.tenant_id = $2`,
      [to, w.tenantId, moved],
    );
    await root.query(
      `insert into platform.location_booking_connection
         (tenant_id, location_id, provider, unite_connection_id, external_clinic_id)
       select $1, location_id, provider, unite_connection_id, external_clinic_id
         from platform.location_booking_connection where tenant_id = $2`,
      [to, w.tenantId],
    );
    expect(await state(to)).toEqual({ [locationId]: 'not_done' }); // connected after the skip
    const bookings = await count('platform.booking', to);
    expect((await read(to)).locations[0]?.reason).toBe('bookings_without_link');
    expect(await count('platform.booking', to)).toBe(bookings);

    clock.advance(1000);
    await move();
    // the claim of the target alone is not enough: the source itself must name this tenant
    const force = await t.raw('postgres');
    await force.query('set session_replication_role = replica');
    await force.query('update platform.tenant set moved_to = $1 where id = $2', [other.tenantId, w.tenantId]);
    expect(await codeOf(read(to))).toBe('not_the_source');
    await force.query('update platform.tenant set moved_to = $1 where id = $2', [to, w.tenantId]);
    const contacts = await count('contact.contact', to);
    // the move brought the erasure (M12-02f)
    expect(await count('platform.erasure_ledger', to)).toBe(1);
    // somebody erased in the old clinic since then, not known here: nothing is read, or they could come back from Unite
    const late = uuidv7();
    await t.db.withTenant(w.tenantId, (tx) =>
      recordErasure(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        fpKeys,
        {
          entityType: 'contact',
          recordId: late,
        },
      ),
    );
    const asked = fake.calls.length;
    expect(await codeOf(read(to))).toBe('erasures_not_copied');
    expect(fake.calls.length).toBe(asked);
    clock.advance(1000);
    await move();
    expect(await count('platform.erasure_ledger', to)).toBe(2);
    await refusesUnfitKeys(to);
    const r = await read(to);
    expect(r.locations[0]).toEqual({
      locationId,
      outcome: 'complete',
      reason: null,
      appointments: 4,
    });
    expect(await count('platform.booking', to)).toBe(bookings); // nothing twice
    expect(await count('contact.contact', to)).toBe(contacts);
    expect((await visit(to, off)).status).toBe('cancelled');
    // the messages are history: the read neither sends nor needs them, and the STOP is there before the clinic opens
    const history = await root.query(
      `select m.status, m.booking_id, s.opted_out, c.status as connection from inbound.message_attempt m
         join inbound.whatsapp_conversation s on s.id = m.wa_conversation_id and s.tenant_id = m.tenant_id
         join inbound.whatsapp_connection c on c.id = m.connection_id and c.tenant_id = m.tenant_id
        where m.tenant_id = $1`,
      [to],
    );
    expect(history.rows).toEqual([
      { status: 'failed', booking_id: (await visit(to, off)).id, opted_out: true, connection: 'removed' },
    ]);
    expect(r.changes.find((c) => c.what === 'changed')?.mayNotKnow).toBe(true);
    expect(await count('inbound.message_outbox', to)).toBe(0);
    expect((await visit(to, kept)).status).toBe('booked');
    expect(await visit(to, back)).toBeUndefined();
    expect(r.changes.map((c) => c.what)).toEqual(expect.arrayContaining(['changed', 'erased_patient']));
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count('platform.erasure_ledger', to)).toBe(2);
    expect(await picture(other.tenantId)).toBe(bystander); // a third clinic is as it was

    const calls = fake.count('/gateway/getallappointments');
    await nothingToRelease(t.db, clock, to);
    await reopen(to);
    // the read made the row of the widest window itself (nothing had): no window of the target calls its first poll a first load
    const window = await t.db.withTenant(to, (tx) =>
      tx.db
        .insertInto('platform.unite_window_state')
        .values({
          unite_connection_id: w.connectionId,
          location_id: locationId,
          window_kind: 'near',
          next_due_at: clock.now(),
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    await t.db.withTenant(to, (tx) =>
      enqueueWindowPoll(
        tx,
        registry,
        clock,
        { id: window.id, connectionId: w.connectionId, locationId, kind: 'near' },
        clock.now(),
      ),
    );
    cancelInUnite(kept); // a change after the reopening is news: not lost, and nothing else is said
    await poll();
    expect(fake.count('/gateway/getallappointments')).toBeGreaterThan(calls);
    expect(
      await rows('select type, entity_id from platform.business_event where tenant_id = $1', [to]),
    ).toEqual([{ type: 'booking.cancelled', entity_id: (await visit(to, kept)).id }]);
    expect(await visit(to, back)).toBeUndefined();
    expect(await count('contact.contact', to)).toBe(contacts);
  }, 120_000);

  it('M12-02e, the real order after a move: the Unite connection is made but a Location whose visits have no links is not bound; after the same move again it is bound, and the read finds every visit once', async () => {
    const w = await world('real order');
    const { id: locationId, clinic } = w.locations[0] as Place;
    const kept = appoint(clinic, 61);
    const off = appoint(clinic, 62);
    await arrive(w, kept, off);
    const exportId = await takeExport(w);
    await enter(w.tenantId);
    cancelInUnite(off);
    const { tenantId: to } = await makeTenant(t.db, `Unite read target ${++seq}`, 'AE');
    await enter(to);
    const move = () =>
      moveTenant(
        { db: t.db, clock, registry, files },
        { fromTenantId: w.tenantId, exportId, toTenantId: to, confirm: true, ...OPS },
      );
    const connect = () =>
      connectMovedUnite(
        { db: t.db, clock, registry, secrets, files },
        {
          from: w.tenantId,
          to,
          confirm: true,
          ...OPS,
          keys: [{ id: w.connectionId, app_id: 'test-app', app_key: 'test-key' }],
          newKeys: false,
        },
      );
    await move();
    const calls = fake.calls.length;
    expect(await connect()).toMatchObject([
      {
        id: w.connectionId,
        connection: 'connected',
        locations: [{ id: locationId, outcome: 'live_bookings_exist' }],
      },
    ]);
    clock.advance(1000);
    await move();
    expect(await connect()).toMatchObject([{ locations: [{ id: locationId, outcome: 'bound' }] }]);
    expect(fake.calls.length).toBe(calls); // Unite was not asked for any of it
    const bookings = await count('platform.booking', to);
    expect((await read(to)).locations).toMatchObject([{ locationId, outcome: 'complete', appointments: 2 }]);
    expect(await count('platform.booking', to)).toBe(bookings);
    expect((await visit(to, off)).status).toBe('cancelled');
    expect((await visit(to, kept)).status).toBe('booked');
  }, 120_000);

  it('the target of a move that has not finished is not read', async () => {
    const { tenantId: source } = await makeTenant(t.db, `Unite read half source ${++seq}`, 'AE');
    const { tenantId } = await makeTenant(t.db, `Unite read half ${++seq}`, 'AE');
    await enter(tenantId);
    await root.query('update platform.tenant set move_source = $1 where id = $2', [source, tenantId]);
    expect(await codeOf(read(tenantId))).toBe('move_unfinished');
    const run = { runId: uuidv7(), exportId: uuidv7(), sourceTenantId: source };
    await t.db.withTenant(tenantId, (tx) => beginRestoreRun(tx, run));
    expect(await codeOf(abandonRestore(t.db, { tenantId, runId: run.runId, confirm: true, ...OPS }))).toBe(
      'move_unfinished',
    );
    expect((await t.db.withTenant(tenantId, unfinishedRuns)).length).toBe(1);
  });
});
