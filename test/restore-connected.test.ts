// M12-06b (PADR-030, 046, 047, 049): the Unite connection with its open items and unsent changes, the invoices and the closed months
// in the export, a restore and a move. Written from the task's criteria (docs/build/TASKS-M12.md). Real PostgreSQL 18, the real
// export, restore, move, worker pools and operator steps; Unite is the local fake. Every other outside address is refused and
// counted. Synthetic data only. The stops at every type and a second clinic with the same ids: test/restore-stopped.test.ts.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectUnite, moveConnectionDeps } from '../src/app/restore-connections.ts';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { uniteReadDeps } from '../src/app/restore-unite.ts';
import {
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { contactErasureKind, eraseContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { openAttention } from '../src/modules/integration/attention.ts';
import { bindLocation, createConnection, unbindLocation } from '../src/modules/integration/connections.ts';
import { registerUniteKinds } from '../src/modules/integration/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { closeReferralMonth } from '../src/platform/reporting/read.ts';
import {
  checkLines,
  checkSinks,
  type RestoreReport,
  readUniteBeforeReopen,
  restoreTenant,
  setUpReminders,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { requestExternalWrite, type UniteAppointment, UniteSimulator } from '../src/platform/unite/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { fakeUnite } from './support/fake-unite.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease } from './support/move.ts';
import { type RestoreRig, restoreWorlds } from './support/restore-world.ts';

const HOUR = 3_600_000;
const OPS = { operator: 'ops.handle', ticket: 'OPS-1206' };
const PERMISSIONS = [
  'export.run',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  'conversations.view',
];
const ALL = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
const ROOT_KEY = randomBytes(32);
const fpKeys = fingerprintKeys(ROOT_KEY);
const clock = new TestClock('2026-12-22T05:00:00Z'); // 09:00 in Dubai
const catalogue = registerConversationPermissions(platformPermissions());
const sim = new UniteSimulator();
const fake = fakeUnite(sim);
const secrets = new InMemorySecretStore();
const hosts = { sandboxUrl: 'https://unite.invalid', productionUrl: undefined };
const quietly = () => undefined;

// the worker of a deployment that SENDS changes to Unite: what stays unsent below is unsent because of the load
const runtime = buildRuntime(clock);
const { registry } = runtime;
registerUniteKinds(registry, {
  clock,
  bus: runtime.bus,
  secrets,
  hosts,
  keys: fpKeys,
  pacerGapMs: 0,
  writesEnabled: true,
  fetch: fake.fetch,
  alerts: {
    massAbsence: quietly,
    windowFailed: quietly,
    absenceOfSuccess: quietly,
    absenceCleared: quietly,
    contractCheck: quietly,
    quietTooLong: quietly,
  },
});
const toolRuntime = buildRuntime(clock);
registerRestoreRebuildKinds(toolRuntime.registry);

const rig = {} as RestoreRig;
const { world, everyEntity, ctxOf, maintenance, normal, drain, takeExport } = restoreWorlds(rig, {
  clock,
  registry,
  catalogue,
  keys: testKeys(),
  permissions: PERMISSIONS,
});

let t: TestDb;
let root: RestoreRig['root'];
/** triggers and foreign keys off: it plays the disaster */
let wipe: RestoreRig['root'];
let dir: string;
let realFetch: typeof fetch;
/** every request that would have left the machine */
const outside: string[] = [];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-connected-'));
  Object.assign(rig, { t, root, files: createFiles({ dir, encryptionKey: randomBytes(32) }) });
  registerTenantExport(registry, { db: t.db, clock, files: rig.files, fingerprintKeys: fpKeys });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    outside.push(new URL(url).host);
    return Promise.reject(new Error('blocked outside request'));
  }) as typeof fetch;
}, 90_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  outside.length = 0;
});
afterEach(async () => {
  await root.query("update platform.work_item set state = 'dropped' where state in ('ready', 'claimed')");
});

// ---- helpers ----------------------------------------------------------------------------------------------------------------------
type Row = Record<string, unknown>;
const rowsOf = async (table: string, tenantId: string, where = 'true'): Promise<Row[]> =>
  (
    await root.query<{ j: Row }>(
      `select to_jsonb(x) - 'tenant_id' as j from ${table} x where tenant_id = $1 and ${where} order by to_jsonb(x)::text`,
      [tenantId],
    )
  ).rows.map((r) => r.j);
const lose = (tenantId: string, table: string, where = 'true') =>
  wipe.query(`delete from ${table} where tenant_id = $1 and ${where}`, [tenantId]);
const ITEMS = 'platform.sync_attention_item';
const WRITES = 'platform.external_operation';
const restore = (tenantId: string, exportId: string) =>
  restoreTenant(
    { db: t.db, clock, registry, files: rig.files },
    { tenantId, exportId, confirm: true, ...OPS },
  );
const move = (from: string, exportId: string, to: string) =>
  moveTenant(
    { db: t.db, clock, registry, files: rig.files },
    { fromTenantId: from, exportId, toTenantId: to, confirm: true, ...OPS },
  );
const command = (tenantId: string) => ({ tenantId, reason: 'restore', ...OPS, clock, registry });
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
const read = (tenantId: string) =>
  readUniteBeforeReopen(
    uniteReadDeps({
      db: t.db,
      clock,
      runtime: toolRuntime,
      config: { unite: hosts, retention: { fingerprintRootKey: ROOT_KEY } } as never,
      secrets,
      fetch: fake.fetch,
      pacerGapMs: 0,
    }),
    { tenantId, confirm: true, ...OPS },
  );
const setUp = (tenantId: string) =>
  setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry: toolRuntime.registry }), {
    tenantId,
    confirm: true,
    ...OPS,
  });
const reasons = (lines: readonly { bookingId: string; reason: string }[], bookingId: string) =>
  lines.filter((l) => l.bookingId === bookingId).map((l) => l.reason);
/** ids of one group of the CHECK list; the group must have its sentence */
function told(report: RestoreReport, code: string): string[] {
  const group = report.attention[code];
  if (!group) return [];
  expect(group.count, code).toBe(group.ids.length);
  expect(checkLines({ [code]: group }).join('\n')).not.toBe('');
  return [...group.ids].sort();
}

// ---- a clinic on Unite ------------------------------------------------------------------------------------------------------------
interface Clinic {
  tenantId: string;
  membershipId: string;
  loc: string;
  clinic: string;
  connectionId: string;
}
const local = (inHours: number): string =>
  new Date(clock.now().getTime() + (4 + inHours) * HOUR).toISOString().slice(0, 16).replace('T', ' ');
let apptNo = 800_000;
async function clinicOnUnite(label: string): Promise<Clinic> {
  const tenant = await makeTenant(t.db, `Connected ${label} ${++seq}`, 'AE');
  const { tenantId } = tenant;
  const loc = tenant.locationIds[0] as string;
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `connected-${seq}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, PERMISSIONS);
  const credentialRef = await secrets.put(
    tenantId,
    'unite_connection',
    JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
  );
  const clinic = String(300 + ++seq);
  sim.seedClinics([{ ClinicId: clinic, Name: 'Clinic U' }]);
  sim.seedDoctors([{ DoctorId: '11', ClinicId: clinic, Name: 'Dr U' }]);
  const connectionId = await t.db.withTenant(tenantId, async (tx) => {
    const conn = await createConnection(ctxOf(tx), {
      name: `Unite ${seq}`,
      environment: 'sandbox',
      credentialRef,
    });
    await bindLocation(ctxOf(tx), conn.id, { locationId: loc, externalClinicId: clinic });
    return conn.id;
  });
  return { tenantId, membershipId: m.membershipId, loc, clinic, connectionId };
}
const linkOf = async (tenantId: string, a: UniteAppointment) =>
  (
    await root.query<{ booking_id: string }>(
      'select booking_id from platform.booking_external_link where tenant_id = $1 and appointment_id = $2',
      [tenantId, a.AppointmentId],
    )
  ).rows[0]?.booking_id;
/** twenty minutes of the clock */
async function poll(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    clock.advance(5 * 60_000);
    await drain();
  }
}
interface Visit {
  appointment: UniteAppointment;
  id: string;
}
/** coming appointments of Unite that the real poll has made visits of */
async function visits(c: Clinic, ...inHours: number[]): Promise<Visit[]> {
  const made = inHours.map((h): UniteAppointment => {
    const id = String(++apptNo);
    return {
      AppointmentId: id,
      ClinicId: c.clinic,
      DoctorId: '11',
      PatientPIN: `9${id}`,
      PatientName: `Synthetic ${id}`,
      PatientMobile: `+97150${id}1`,
      StartTime: local(h),
      EndTime: local(h + 0.5),
      StatusCode: 'AAC',
      VisitType: 'Check-up',
    };
  });
  sim.seed(c.clinic, made);
  for (let i = 0; i < 20; i++) {
    await poll();
    const ids = await Promise.all(made.map((a) => linkOf(c.tenantId, a)));
    if (ids.every((x) => x !== undefined))
      return made.map((appointment, n) => ({ appointment, id: ids[n] as string }));
  }
  throw new Error('an appointment did not arrive');
}
/** staff changed the visit here; its work item waits, so the export finds the change on its way */
async function changeOnItsWay(c: Clinic, v: Visit): Promise<string> {
  const { operationId } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExternalWrite(tx, registry, clock, {
      connectionId: c.connectionId,
      bookingId: v.id,
      appointmentKey: v.appointment.AppointmentId,
      kind: 'status_update',
      change: { status_code: 'ACF' },
    }),
  );
  await root.query("update platform.work_item set not_before = '2027-12-31' where ref_id = $1", [
    operationId,
  ]);
  return operationId;
}
/** the poll no longer finds the appointment in Unite: what it leaves behind */
async function gone(c: Clinic, v: Visit) {
  await root.query(
    "update platform.booking_external_link set sync_state = 'missing_in_external' where booking_id = $1",
    [v.id],
  );
  return t.db.withTenant(c.tenantId, (tx) =>
    openAttention(
      tx,
      { clock, registry },
      {
        connectionId: c.connectionId,
        locationId: c.loc,
        kind: 'missing',
        appointmentId: v.appointment.AppointmentId,
        bookingId: v.id,
      },
    ),
  );
}

// ====================================================================================================================
describe('changes that were on their way to Unite at the export', () => {
  it('in place: none is sent, whether the row was lost or is still open; each has one item and is on the CHECK list until a person closed it; one that finished since is left alone, and the poll goes on', async () => {
    const c = await clinicOnUnite('writes');
    const [open, lost, done] = (await visits(c, 40, 41, 42)) as [Visit, Visit, Visit];
    const [openId, lostId, doneId] = [
      await changeOnItsWay(c, open),
      await changeOnItsWay(c, lost),
      await changeOnItsWay(c, done),
    ];
    const { id: exportId } = await takeExport(c);
    await root.query(`update ${WRITES} set state = 'applied_in_external', version = 5 where id = $1`, [
      doneId,
    ]);
    const finished = await rowsOf(WRITES, c.tenantId, `id = '${doneId}'`);
    await lose(c.tenantId, WRITES, `id = '${lostId}'`);
    await enter(c.tenantId);
    clock.advance(60_000);

    const now = clock.now();
    const first = await restore(c.tenantId, exportId);
    expect(told(first, 'unite_writes_open')).toEqual([open.id, lost.id].sort());
    const settled = async () => rowsOf(WRITES, c.tenantId, `id in ('${openId}', '${lostId}')`);
    const after = await settled();
    expect(after).toHaveLength(2);
    for (const w of after) {
      expect(w).toMatchObject({ state: 'needs_attention', error_code: 'restored_open', version: 2 });
      expect(new Date(w.updated_at as string)).toEqual(now);
    }
    expect(await rowsOf(WRITES, c.tenantId, `id = '${doneId}'`)).toEqual(finished);
    const items = await rowsOf(ITEMS, c.tenantId);
    expect(items.map((i) => [i.booking_id, i.kind, i.state]).sort()).toEqual(
      [open.id, lost.id].sort().map((b) => [b, 'operation_unknown', 'open']),
    );

    clock.advance(60_000);
    const second = await restore(c.tenantId, exportId);
    expect(second.attention.unite_writes_open).toEqual(first.attention.unite_writes_open);
    expect(await settled()).toEqual(after);
    expect(await rowsOf(ITEMS, c.tenantId)).toEqual(items);

    // the clinic opens and everything that waited runs
    expect((await read(c.tenantId)).locations).toMatchObject([{ outcome: 'complete' }]);
    const lines = (await setUp(c.tenantId)).lines;
    expect(reasons(lines, open.id)).toEqual(['unite_item_open']);
    expect(reasons(lines, lost.id)).toEqual(['unite_item_open']);
    expect(reasons(lines, done.id)).not.toContain('unite_item_open');
    await endMaintenance(t.db, command(c.tenantId));
    // all three work items waited through the restore; now they are due, and they run
    const queued = async () =>
      (
        await root.query<{ ref_id: string; state: string }>(
          "select ref_id, state from platform.work_item where tenant_id = $1 and ref_type = 'external_operation' order by ref_id",
          [c.tenantId],
        )
      ).rows;
    const ids = [openId, lostId, doneId].sort();
    expect(await queued()).toEqual(ids.map((ref_id) => ({ ref_id, state: 'ready' })));
    const due = await root.query(
      "update platform.work_item set not_before = $2 where tenant_id = $1 and ref_type = 'external_operation' and state = 'ready'",
      [c.tenantId, clock.now()],
    );
    expect(due.rowCount).toBe(3);
    const complete = async () =>
      (
        await root.query<{ at: Date }>(
          'select max(last_complete_at) as at from platform.unite_window_state where tenant_id = $1',
          [c.tenantId],
        )
      ).rows[0]?.at as Date;
    const before = await complete();
    await poll();
    expect(sim.writes).toEqual([]);
    expect((await complete()).getTime()).toBeGreaterThan(before.getTime());
    expect((await queued()).filter((w) => w.state === 'ready' || w.state === 'claimed')).toEqual([]);
    expect(await settled()).toEqual(after);
    // not vacuous: this worker does send a change that staff make now
    await root.query('update platform.work_item set not_before = $2 where ref_id = $1', [
      await changeOnItsWay(c, open),
      clock.now(),
    ]);
    await drain();
    expect(sim.writes).toHaveLength(1);
    sim.writes.length = 0;
  }, 120_000);
});

describe('a change on its way to Unite, of a visit that no longer exists', () => {
  it('is not sent and is on the CHECK list, whether its row was lost or is still here', async () => {
    const c = await clinicOnUnite('no-visit');
    const [lost, live] = (await visits(c, 40, 41)) as [Visit, Visit];
    const [lostId, liveId] = [await changeOnItsWay(c, lost), await changeOnItsWay(c, live)];
    await lose(c.tenantId, 'platform.booking', `id in ('${lost.id}', '${live.id}')`);
    const { id: exportId } = await takeExport(c);
    await lose(c.tenantId, WRITES, `id = '${lostId}'`);
    await enter(c.tenantId);
    for (const run of [1, 2]) {
      const report = await restore(c.tenantId, exportId);
      expect(told(report, 'unite_writes_without_visit'), `run ${run}`).toEqual([lost.id, live.id].sort());
      expect(await rowsOf(WRITES, c.tenantId)).toMatchObject([{ id: liveId, state: 'needs_attention' }]);
    }
  }, 120_000);
});

describe('a change on its way to Unite, of a patient erased after the export', () => {
  it('still open here: it is settled as well, a person sees it, and Unite can be read before the reopening', async () => {
    const c = await clinicOnUnite('erased-write');
    const [visit] = (await visits(c, 40)) as [Visit];
    const writeId = await changeOnItsWay(c, visit);
    const { id: exportId } = await takeExport(c);
    const [seat] = await rowsOf('platform.booking_attendee', c.tenantId, `booking_id = '${visit.id}'`);
    await t.db.withTenant(c.tenantId, (tx) =>
      eraseContact(ctxOf(tx), seat?.contact_id as string, { keys: fpKeys, grants: ALL }),
    );
    await drain();
    expect(await rowsOf(WRITES, c.tenantId)).toMatchObject([{ id: writeId, state: 'pending' }]);
    await enter(c.tenantId);
    clock.advance(60_000);
    for (const run of [1, 2]) {
      const report = await restore(c.tenantId, exportId);
      expect(told(report, 'unite_writes_open'), `run ${run}`).toEqual([visit.id]);
      expect(report.leftOutErased.unite_writes).toBe(1);
      expect(await rowsOf(WRITES, c.tenantId)).toMatchObject([
        { id: writeId, state: 'needs_attention', error_code: 'restored_open', version: 2 },
      ]);
      expect(await rowsOf(ITEMS, c.tenantId, "state = 'open'")).toMatchObject([
        { booking_id: visit.id, kind: 'operation_unknown' },
      ]);
    }
    clock.advance(60_000);
    expect((await read(c.tenantId)).locations).toMatchObject([{ outcome: 'complete' }]);
    expect(sim.writes).toEqual([]);
  }, 120_000);
});

// ====================================================================================================================
describe('the open items of a clinic on Unite', () => {
  it('in place: a lost item of a visit that is gone in Unite is open again and holds its reminder; one that staff closed since stays closed', async () => {
    const c = await clinicOnUnite('items');
    const [missing, closed] = (await visits(c, 40, 41)) as [Visit, Visit];
    const [missingId, closedId] = [await gone(c, missing), await gone(c, closed)];
    const { id: exportId } = await takeExport(c);
    const was = await rowsOf(ITEMS, c.tenantId, `id = '${missingId}'`);
    expect(was).toMatchObject([{ kind: 'missing', state: 'open' }]);
    await root.query(
      `update ${ITEMS} set state = 'resolved', resolution = 'dismissed', resolved_at = $2, version = 2 where id = $1`,
      [closedId, clock.now()],
    );
    const decided = await rowsOf(ITEMS, c.tenantId, `id = '${closedId}'`);
    await lose(c.tenantId, ITEMS, `id = '${missingId}'`);
    sim.deleteAppointment(missing.appointment.AppointmentId);
    await enter(c.tenantId);
    await restore(c.tenantId, exportId);
    expect(await rowsOf(ITEMS, c.tenantId, `id = '${missingId}'`)).toEqual(was);
    expect(await rowsOf(ITEMS, c.tenantId, `id = '${closedId}'`)).toEqual(decided);
    await read(c.tenantId);
    const lines = (await setUp(c.tenantId)).lines;
    expect(reasons(lines, missing.id)).toEqual(['unite_item_open']);
    expect(reasons(lines, closed.id)).not.toContain('unite_item_open');
  }, 120_000);

  it('a move to a clinic that is not on Unite: nothing goes out to Unite, WhatsApp or Meta, the opening is refused until a person says so, and both visits are on the CHECK list and on the call list', async () => {
    const c = await clinicOnUnite('silent');
    const [missing, changed] = (await visits(c, 60, 61)) as [Visit, Visit];
    await gone(c, missing);
    await changeOnItsWay(c, changed);
    // a number and a Page: neither is in the new clinic
    const [wa, page] = [uuidv7(), uuidv7()];
    await root.query(
      `insert into inbound.route (id, tenant_id, system, external_id) values ($2, $1, 'whatsapp', $4), ($3, $1, 'meta_leadgen', $5)`,
      [c.tenantId, wa, page, `pn-connected-${seq}`, `17799${seq}`],
    );
    await root.query(
      `insert into inbound.whatsapp_connection (tenant_id, route_id, provider, phone_number_id, waba_id, display_phone, provider_account_id, provider_channel_id, webhook_token_digest, secret_ref) values ($1, $2, 'gallabox', $3, $3, '+971500000000', 'account', $3, repeat('d', 64), 'secret-of-the-number')`,
      [c.tenantId, wa, `pn-connected-${seq}`],
    );
    await root.query(
      `insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref) values ($1, $2, $3, 'Synthetic Page', 'secret-of-the-page')`,
      [c.tenantId, page, `17799${seq}`],
    );
    const { id: exportId } = await takeExport(c);
    await enter(c.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Connected target ${++seq}`, 'AE');
    await enter(to);
    const report = await move(c.tenantId, exportId, to);
    expect(told(report, 'unite_items_not_loaded')).toEqual([missing.id, changed.id].sort());
    expect(report.notRestored).toMatchObject({
      unite_connections: 'reconnect',
      unite_locations: 'reconnect',
      meta_page_connections: 'reconnect',
    });
    for (const table of [
      ITEMS,
      WRITES,
      'platform.unite_connection',
      'platform.location_booking_connection',
      'inbound.meta_page_connection',
    ])
      expect(await rowsOf(table, to), table).toEqual([]);

    await nothingToRelease(t.db, clock, to);
    await read(to);
    const lines = (await setUp(to)).lines;
    expect(reasons(lines, missing.id)).toEqual(['unite_item_open']);
    expect(reasons(lines, changed.id)).toEqual(['unite_item_open']);
    await expect(endMaintenance(t.db, command(to))).rejects.toMatchObject({
      code: 'location_not_on_unite',
      ids: [c.loc],
    });
    await endMaintenance(t.db, { ...command(to), acceptNotOnUnite: [c.loc] });

    // two days of the whole worker, with the real clients: only a request to another machine could be sent
    const whole = moveConnectionDeps({
      db: t.db,
      clock,
      logger: createLogger({ clock, destination: { write: () => true } as never }),
      config: {
        http: { publicBaseUrl: 'https://crm.example.test' },
        meta: { appId: '1', graphVersion: 'v24.0' },
        unite: hosts,
      } as never,
      secrets,
      files: rig.files,
    }).registry;
    registerTenantExport(whole, { db: t.db, clock, files: rig.files, fingerprintKeys: fpKeys });
    registerRestoreRebuildKinds(whole);
    const calls = fake.calls.length;
    let ran = 0;
    for (let i = 0; i < 24; i++) {
      for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
        for (let n = 1; n > 0; ran += n)
          n = (
            await new WorkerPool(t.db, whole, clock, {
              pool,
              workerId: `connected-${pool}`,
              concurrency: 4,
            }).runOnce()
          ).length;
      clock.advance(2 * HOUR);
    }
    expect(ran).toBeGreaterThan(0);
    expect(outside).toEqual([]);
    expect(fake.calls.length).toBe(calls);
    expect(sim.writes).toEqual([]);
  }, 180_000);

  it('a move with Unite connected again: the same move a second time brings the maps, the items and the settled change, and only then Unite can be read', async () => {
    const c = await clinicOnUnite('moved');
    const [missing, changed, old] = (await visits(c, 60, 61, 62)) as [Visit, Visit, Visit];
    await gone(c, missing);
    const oldId = await gone(c, old);
    await root.query(
      `update ${ITEMS} set state = 'resolved', resolution = 'confirmed_gone', resolved_at = $2, resolved_by = $3, version = 2 where id = $1`,
      [oldId, clock.now(), c.membershipId],
    );
    const writeId = await changeOnItsWay(c, changed);
    const { id: exportId } = await takeExport(c);
    await enter(c.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Connected target ${++seq}`, 'AE');
    await enter(to);
    const connect = () =>
      connectUnite(
        { db: t.db, clock, registry, secrets, files: rig.files },
        {
          from: c.tenantId,
          to,
          confirm: true,
          ...OPS,
          keys: [{ id: c.connectionId, app_id: 'test-app', app_key: 'test-key' }],
          newKeys: false,
        },
      );
    await move(c.tenantId, exportId, to);
    await connect();
    clock.advance(1000);
    const again = await move(c.tenantId, exportId, to);
    expect(again.attention).not.toHaveProperty('unite_items_not_loaded');
    expect(told(again, 'unite_writes_open')).toEqual([changed.id]);
    expect(await connect()).toMatchObject([{ locations: [{ id: c.loc, outcome: 'bound' }] }]);

    for (const table of ['platform.unite_doctor_map', 'platform.unite_visit_type_map']) {
      const theirs = await rowsOf(table, c.tenantId);
      expect(theirs.length, table).toBeGreaterThan(0);
      expect(await rowsOf(table, to), table).toEqual(theirs);
    }
    const theirs = await rowsOf(ITEMS, c.tenantId);
    expect(theirs.some((i) => i.resolved_by === c.membershipId)).toBe(true);
    expect(await rowsOf(ITEMS, to, "kind = 'missing'")).toEqual(
      theirs.map((i) => ({ ...i, resolved_by: null })),
    );
    expect(await rowsOf(ITEMS, to, "kind = 'operation_unknown'")).toMatchObject([
      { booking_id: changed.id, state: 'open' },
    ]);
    expect(await rowsOf(WRITES, to)).toMatchObject([
      { id: writeId, state: 'needs_attention', error_code: 'restored_open', fresh_fingerprint: null },
    ]);
    // the change in the old clinic is as it was: the move writes nothing about it there
    expect(await rowsOf(WRITES, c.tenantId)).toMatchObject([{ id: writeId, state: 'pending' }]);
    // it is due there, and never sent: that clinic stays in maintenance, and once its offboarding began only the export runs
    const stillHeld = async () => {
      await root.query(
        "update platform.work_item set not_before = $2 where ref_id = $1 and state = 'ready'",
        [writeId, clock.now()],
      );
      await drain();
      expect(sim.writes).toEqual([]);
      expect(await rowsOf(WRITES, c.tenantId)).toMatchObject([{ id: writeId, state: 'pending' }]);
      const item = await root.query(
        'select state from platform.work_item where ref_id = $1 and tenant_id = $2',
        [writeId, c.tenantId],
      );
      expect(item.rows).toEqual([{ state: 'ready' }]);
    };
    await stillHeld();
    // an open change would refuse this read
    clock.advance(60_000);
    expect((await read(to)).locations).toMatchObject([{ locationId: c.loc, outcome: 'complete' }]);
    expect(sim.writes).toEqual([]);
    // Unite still has the visit that was missing, so its item is closed here, whatever the old clinic says; the change waits for a person
    expect(await rowsOf(ITEMS, to, `booking_id = '${missing.id}' and state = 'open'`)).toEqual([]);
    await nothingToRelease(t.db, clock, to);
    const lines = (await setUp(to)).lines;
    expect(reasons(lines, missing.id)).not.toContain('unite_item_open');
    expect(reasons(lines, changed.id)).toEqual(['unite_item_open']);
    await endMaintenance(t.db, command(to));
    const offboarding = { tenantId: c.tenantId, ...OPS, clock };
    await requestOffboarding(t.db, offboarding);
    await stillHeld();
    await freezeTenant(t.db, offboarding);
    await stillHeld();
  }, 120_000);
});

// ====================================================================================================================
describe('a Unite connection that is lost in place', () => {
  const NAMES_IT = [
    'platform.booking_external_link',
    'platform.unite_window_state',
    'platform.unite_doctor_map',
    'platform.unite_visit_type_map',
    ITEMS,
    WRITES,
    'platform.location_booking_connection',
  ];
  const bookings = (c: Clinic) => rowsOf('platform.booking', c.tenantId);
  const reconnect = (c: Clinic, withKeys = true) =>
    connectUnite(
      { db: t.db, clock, registry, secrets, files: rig.files },
      {
        from: c.tenantId,
        to: c.tenantId,
        confirm: true,
        ...OPS,
        keys: withKeys ? [{ id: c.connectionId, app_id: 'test-app', app_key: 'test-key' }] : [],
        newKeys: false,
      },
    );
  /** a new connection made in the settings, and the Location bound to it */
  const connectAnew = async (c: Clinic) => {
    const credentialRef = await secrets.put(
      c.tenantId,
      'unite_connection',
      JSON.stringify({ app_id: 'test-app', app_key: 'test-key' }),
    );
    await t.db.withTenant(c.tenantId, async (tx) => {
      const conn = await createConnection(ctxOf(tx), {
        name: 'Unite made again',
        environment: 'sandbox',
        credentialRef,
      });
      await bindLocation(ctxOf(tx), conn.id, { locationId: c.loc, externalClinicId: c.clinic });
    });
  };
  const refusedAnew = async (c: Clinic) =>
    expect(await connectAnew(c).catch((e) => e.extra?.errors)).toEqual([
      expect.objectContaining({ code: 'live_bookings_exist' }),
    ]);

  it('the clinic does not open until a person decides, its coming visits are on the call list, and a new connection is refused while they are ahead', async () => {
    const c = await clinicOnUnite('lost-connection');
    const coming = (await visits(c, 40, 41)) as [Visit, Visit];
    const { id: exportId } = await takeExport(c);
    for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
    await enter(c.tenantId);
    clock.advance(60_000);
    for (const run of [1, 2]) {
      const report = await restore(c.tenantId, exportId);
      expect(told(report, 'unite_connection_missing'), `run ${run}`).toEqual([c.connectionId]);
    }
    expect((await read(c.tenantId)).locations).toMatchObject([
      { locationId: c.loc, outcome: 'not_done', reason: 'not_connected' },
    ]);
    const lines = (await setUp(c.tenantId)).lines;
    for (const v of coming) expect(reasons(lines, v.id)).toEqual(['unite_not_read']);
    await expect(endMaintenance(t.db, command(c.tenantId))).rejects.toMatchObject({
      code: 'location_not_on_unite',
      ids: [c.loc],
    });
    await refusedAnew(c);
    await endMaintenance(t.db, { ...command(c.tenantId), acceptNotOnUnite: [c.loc] });
    await refusedAnew(c);
    const before = await bookings(c);
    await poll();
    expect(await bookings(c)).toEqual(before);
  }, 120_000);

  it('a new connection made after the last coming visit: the visits of the last weeks come a second time, and nobody gets a message about them', async () => {
    const c = await clinicOnUnite('late-connection');
    // every status a visit can have when the new connection sees it for the first time, and one that nobody knows
    const FIRST_SIGHT = ['APH', 'NSW', 'AAC', 'YTC', 'CNR', 'ACF', 'CVI', 'ZZZ'];
    const old = await visits(c, ...FIRST_SIGHT.map((_, n) => 1 + n));
    const { id: exportId } = await takeExport(c);
    for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
    await enter(c.tenantId);
    clock.advance(60_000);
    await restore(c.tenantId, exportId);
    await read(c.tenantId);
    await setUp(c.tenantId);
    await endMaintenance(t.db, { ...command(c.tenantId), acceptNotOnUnite: [c.loc] });
    clock.advance(9 * HOUR);
    clock.advance(2 * HOUR);
    const seen = old.map((v, n) => ({ ...v.appointment, StatusCode: FIRST_SIGHT[n] as string }));
    sim.seed(c.clinic, seen);
    const missed = seen[1] as UniteAppointment;
    const before = new Set((await bookings(c)).map((b) => b.id));
    await connectAnew(c);
    await poll();
    const twice = (await bookings(c)).filter((b) => !before.has(b.id)).map((b) => b.id);
    // one that Unite has cancelled is never taken in at first sight, so it does not come twice
    expect(twice).toHaveLength(FIRST_SIGHT.filter((s) => s !== 'CVI').length);
    const events = async () =>
      (
        await root.query<{ type: string; entity_id: string }>(
          'select type, entity_id from platform.business_event where tenant_id = $1 and entity_id = any($2::uuid[])',
          [c.tenantId, [...twice, ...old.map((v) => v.id)]],
        )
      ).rows;
    expect((await events()).filter((e) => twice.includes(e.entity_id))).toEqual([]);
    expect((await events()).filter((e) => e.type.startsWith('attendance.'))).toEqual([]);
    expect(await rowsOf('platform.workflow_run', c.tenantId)).toEqual([]);
    expect(await rowsOf('inbound.message_attempt', c.tenantId)).toEqual([]);
    // the clinic corrects one later: that is said once, about the visit that is tied to Unite, never about both
    sim.seed(c.clinic, [{ ...missed, StatusCode: 'APH' }]);
    await poll();
    for (let i = 0; i < 8; i++) await poll();
    const said = (await events()).filter((e) => e.type === 'attendance.attended');
    expect(said).toHaveLength(1);
    expect(twice).toContain(said[0]?.entity_id);
  }, 120_000);

  it('an export that names no Location, only the links of its visits: the opening asks as well', async () => {
    const c = await clinicOnUnite('lost-links');
    await visits(c, 40);
    await lose(c.tenantId, 'platform.location_booking_connection');
    const { id: exportId } = await takeExport(c);
    for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
    await enter(c.tenantId);
    expect((await restore(c.tenantId, exportId)).attention).not.toHaveProperty('unite_location_missing');
    await expect(endMaintenance(t.db, command(c.tenantId))).rejects.toMatchObject({
      code: 'location_not_on_unite',
      ids: [c.loc],
    });
  }, 120_000);

  it('a Location without any visit: the opening asks too; one that the clinic took off Unite after the export stays off and is not asked about', async () => {
    const lost = await clinicOnUnite('lost-empty');
    const left = await clinicOnUnite('left-unite');
    for (const c of [lost, left]) {
      const { id: exportId } = await takeExport(c);
      if (c === lost)
        for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
      else await t.db.withTenant(c.tenantId, (tx) => unbindLocation(ctxOf(tx), c.connectionId, c.loc));
      await enter(c.tenantId);
      await restore(c.tenantId, exportId);
      await read(c.tenantId);
      await setUp(c.tenantId);
    }
    await expect(endMaintenance(t.db, command(lost.tenantId))).rejects.toMatchObject({
      code: 'location_not_on_unite',
      ids: [lost.loc],
    });
    expect(await reconnect(left, false)).toEqual([]);
    await endMaintenance(t.db, command(left.tenantId));
    // accepted once: a later restore, of an export that knows no Unite, does not ask again
    await endMaintenance(t.db, { ...command(lost.tenantId), acceptNotOnUnite: [lost.loc] });
    const { id: later } = await takeExport(lost);
    await enter(lost.tenantId);
    clock.advance(60_000);
    await restore(lost.tenantId, later);
    await read(lost.tenantId);
    await setUp(lost.tenantId);
    await endMaintenance(t.db, command(lost.tenantId));
  }, 120_000);

  it('connect-unite makes it again under its old id: the same restore ties each visit to its appointment, and Unite brings none a second time', async () => {
    const c = await clinicOnUnite('made-again');
    const coming = (await visits(c, 40, 41)) as [Visit, Visit];
    expect(await reconnect(c).catch((e) => e.code)).toBe('not_in_maintenance');
    const { id: exportId } = await takeExport(c);
    const links = await rowsOf('platform.booking_external_link', c.tenantId);
    const name = String((await rowsOf('platform.unite_connection', c.tenantId))[0]?.name);
    for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
    await enter(c.tenantId);
    expect(await reconnect(c).catch((e) => e.code)).toBe('not_restored');
    clock.advance(60_000);
    await restore(c.tenantId, exportId);
    expect(await reconnect(c, false)).toMatchObject([{ id: c.connectionId, connection: 'keys_needed' }]);
    // somebody made two others since, under its name and under the next free one
    for (const taken of [name, `${name} (2)`])
      await root.query(
        "insert into platform.unite_connection (tenant_id, name, environment, credential_ref) values ($1, $2, 'sandbox', $3)",
        [c.tenantId, taken, `ref-${uuidv7()}`],
      );
    expect(await reconnect(c)).toEqual([
      {
        id: c.connectionId,
        connection: 'connected',
        // by name, so an operator sees what holds it back
        locations: [{ id: c.loc, outcome: 'live_bookings_exist', visits: coming.map((v) => v.id).sort() }],
      },
    ]);
    expect(await rowsOf('platform.unite_connection', c.tenantId, `id = '${c.connectionId}'`)).toMatchObject([
      { name: `${name} (3)` },
    ]);
    clock.advance(1000);
    const again = await restore(c.tenantId, exportId);
    expect(again.attention).not.toHaveProperty('unite_connection_missing');
    expect(await rowsOf('platform.booking_external_link', c.tenantId)).toEqual(links);
    expect(await reconnect(c)).toMatchObject([{ locations: [{ id: c.loc, outcome: 'bound' }] }]);
    expect(await reconnect(c)).toMatchObject([{ locations: [{ id: c.loc, outcome: 'already_bound' }] }]);
    const before = (await bookings(c)).map((b) => b.id);
    clock.advance(60_000);
    expect((await read(c.tenantId)).locations).toMatchObject([{ locationId: c.loc, outcome: 'complete' }]);
    const lines = (await setUp(c.tenantId)).lines;
    for (const v of coming) expect(reasons(lines, v.id)).toEqual(['no_reminder_workflow']);
    await endMaintenance(t.db, command(c.tenantId));
    await poll();
    expect((await bookings(c)).map((b) => b.id)).toEqual(before);
    // a later maintenance: that restore is history, and the clinic may have changed its connection since
    await enter(c.tenantId);
    expect(await reconnect(c, false).catch((e) => e.code)).toBe('not_restored');
  }, 120_000);

  it('no visit is ahead: it is still not bound before the same restore has tied the visits of the last weeks, so none comes twice', async () => {
    const c = await clinicOnUnite('past-only');
    const past = await visits(c, 1, 2);
    const { id: exportId } = await takeExport(c);
    for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
    clock.advance(4 * HOUR);
    await enter(c.tenantId);
    await restore(c.tenantId, exportId);
    expect(await reconnect(c)).toMatchObject([
      {
        connection: 'connected',
        locations: [{ outcome: 'live_bookings_exist', visits: past.map((v) => v.id).sort() }],
      },
    ]);
    clock.advance(1000);
    await restore(c.tenantId, exportId);
    expect(await reconnect(c)).toMatchObject([{ locations: [{ id: c.loc, outcome: 'bound' }] }]);
    clock.advance(60_000);
    expect((await read(c.tenantId)).locations).toMatchObject([{ locationId: c.loc, outcome: 'complete' }]);
    await setUp(c.tenantId);
    await endMaintenance(t.db, command(c.tenantId));
    await poll();
    expect((await bookings(c)).map((b) => b.id).sort()).toEqual(past.map((v) => v.id).sort());
  }, 120_000);

  it('a move: a visit of two people, one of them erased after the export, can never be tied; it does not hold the Location back for good, and is listed', async () => {
    const c = await clinicOnUnite('two-people');
    const [visit] = (await visits(c, 6)) as [Visit];
    const companion = uuidv7();
    await root.query(
      "insert into contact.contact (tenant_id, id, name, created_at, updated_at) values ($1, $2, 'Synthetic Companion', $3, $3)",
      [c.tenantId, companion, clock.now()],
    );
    await root.query('update platform.booking set capacity = 2 where id = $1', [visit.id]);
    await root.query(
      "insert into platform.booking_attendee (tenant_id, booking_id, contact_id, status) values ($1, $2, $3, 'booked')",
      [c.tenantId, visit.id, companion],
    );
    const { id: exportId } = await takeExport(c);
    await t.db.withTenant(c.tenantId, (tx) =>
      eraseContact(ctxOf(tx), companion, { keys: fpKeys, grants: ALL }),
    );
    await drain();
    await enter(c.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Connected target ${++seq}`, 'AE');
    await enter(to);
    await move(c.tenantId, exportId, to);
    // the other person is there, so the visit looks like any other
    expect(await rowsOf('platform.booking_attendee', to)).toHaveLength(1);
    const connect = (withKeys: boolean) =>
      connectUnite(
        { db: t.db, clock, registry, secrets, files: rig.files },
        {
          from: c.tenantId,
          to,
          confirm: true,
          ...OPS,
          keys: withKeys ? [{ id: c.connectionId, app_id: 'test-app', app_key: 'test-key' }] : [],
          newKeys: false,
        },
      );
    // still ahead: the Location waits for it, by name, and the same move again does not change that
    const waits = [{ locations: [{ id: c.loc, outcome: 'live_bookings_exist', visits: [visit.id] }] }];
    expect(await connect(true)).toMatchObject(waits);
    clock.advance(1000);
    await move(c.tenantId, exportId, to);
    expect(await connect(false)).toMatchObject(waits);
    // over
    clock.advance(8 * HOUR);
    expect(await connect(false)).toMatchObject([
      { locations: [{ id: c.loc, outcome: 'bound', visits: [visit.id] }] },
    ]);
    expect(await rowsOf('platform.booking_external_link', to)).toEqual([]);
  }, 120_000);

  it('a move: a person erased in the old clinic while the load runs, after their visit was loaded: refused', async () => {
    const c = await clinicOnUnite('erased-meanwhile');
    await visits(c, 1);
    const { id: exportId } = await takeExport(c);
    clock.advance(4 * HOUR);
    await enter(c.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Connected target ${++seq}`, 'AE');
    await enter(to);
    const [seat] = await rowsOf('platform.booking_attendee', c.tenantId);
    // the audit log is the last group
    const sinks = checkSinks(RESTORE_SINKS).map((s) =>
      s.entity !== 'audit_entries'
        ? s
        : {
            ...s,
            before: async () => {
              expect(await rowsOf('platform.booking_attendee', to)).toHaveLength(1);
              await t.db.withTenant(c.tenantId, (tx) =>
                eraseContact(ctxOf(tx), seat?.contact_id as string, { keys: fpKeys, grants: ALL }),
              );
            },
          },
    );
    await expect(
      moveTenant(
        { db: t.db, clock, registry, files: rig.files, sinks },
        { fromTenantId: c.tenantId, exportId, toTenantId: to, confirm: true, ...OPS },
      ),
    ).rejects.toMatchObject({ code: 'source_erased_during_move' });
  }, 120_000);

  it('a lost connection whose Location is on another one now is not made again; the new clinic of a move is told to name the old one', async () => {
    const c = await clinicOnUnite('replaced');
    const { id: exportId } = await takeExport(c);
    for (const table of [...NAMES_IT, 'platform.unite_connection']) await lose(c.tenantId, table);
    await enter(c.tenantId);
    await restore(c.tenantId, exportId);
    await connectAnew(c);
    expect(await reconnect(c, false)).toEqual([
      { id: c.connectionId, connection: 'replaced', locations: [] },
    ]);
    expect(await reconnect(c).catch((e) => e.code)).toBe('unknown_connection');
    expect(await rowsOf('platform.unite_connection', c.tenantId, `id = '${c.connectionId}'`)).toEqual([]);

    const from = await clinicOnUnite('asked-twice');
    const { id: movedExport } = await takeExport(from);
    await enter(from.tenantId);
    const { tenantId: to } = await makeTenant(t.db, `Connected target ${++seq}`, 'AE');
    await enter(to);
    await move(from.tenantId, movedExport, to);
    expect(await reconnect({ ...from, tenantId: to }, false).catch((e) => e.code)).toBe('not_restored');
  }, 120_000);

  it('only the Location is lost: connect-unite binds it at once, without keys; the settings do not bind it to another connection', async () => {
    const c = await clinicOnUnite('lost-location');
    await visits(c, 40);
    const { id: exportId } = await takeExport(c);
    await lose(c.tenantId, 'platform.location_booking_connection');
    await enter(c.tenantId);
    await restore(c.tenantId, exportId);
    await refusedAnew(c);
    expect(await reconnect(c, false)).toEqual([
      { id: c.connectionId, connection: 'connected', locations: [{ id: c.loc, outcome: 'bound' }] },
    ]);
    expect(await rowsOf('platform.location_booking_connection', c.tenantId)).toMatchObject([
      {
        location_id: c.loc,
        unite_connection_id: c.connectionId,
        external_clinic_id: c.clinic,
        state: 'active',
      },
    ]);
  }, 120_000);
});

// ====================================================================================================================
describe('what a load does not make, and what no file holds', () => {
  it('a lost Unite connection and its Locations are listed on every run and not made; what names them is listed too', async () => {
    const s = await world('no-connection');
    await everyEntity(s);
    const [conn] = await rowsOf('platform.unite_connection', s.tenantId);
    const bound = await rowsOf('platform.location_booking_connection', s.tenantId, "state = 'active'");
    expect(bound).toHaveLength(2);
    const { id: exportId } = await takeExport(s);
    await maintenance(s.tenantId);
    const whole = await restore(s.tenantId, exportId);
    expect(Object.keys(whole.attention).filter((k) => /^unite_(conn|loc|items)/.test(k))).toEqual([]);
    // bound again since, under a new id: nothing is missing
    await wipe.query('update platform.location_booking_connection set id = $2 where id = $1', [
      bound[0]?.id,
      uuidv7(),
    ]);
    expect((await restore(s.tenantId, exportId)).attention).not.toHaveProperty('unite_location_missing');
    for (const table of [ITEMS, WRITES, 'platform.location_booking_connection', 'platform.unite_connection'])
      await lose(s.tenantId, table);
    for (const run of [1, 2]) {
      const report = await restore(s.tenantId, exportId);
      expect(told(report, 'unite_connection_missing'), `run ${run}`).toEqual([conn?.id]);
      expect(told(report, 'unite_location_missing')).toEqual(bound.map((b) => b.location_id).sort());
      expect(report.attention.unite_items_not_loaded?.ids).toContain(s.bookingId);
      for (const table of [ITEMS, WRITES, 'platform.unite_connection'])
        expect(await rowsOf(table, s.tenantId), table).toEqual([]);
    }
  }, 60_000);

  it('no file of an export holds a reference to a secret or the fingerprint of a change', async () => {
    const s = await world('files');
    await everyEntity(s);
    const { id, manifest } = await takeExport(s);
    const text = new Map<string, string>();
    for (const f of manifest.files)
      text.set(
        f.entity,
        (await rig.files.get(s.tenantId, await exportFileKey(rig.files, s.tenantId, id, f.name))).toString(
          'utf8',
        ),
      );
    // not vacuous: the rows that have them are there
    expect(text.get('unite_connections')).toContain('Unite test');
    expect(text.get('meta_page_connections')).toContain('Synthetic Page');
    expect(text.get('unite_writes')).toContain('outcome_unknown');
    for (const [entity, content] of text)
      for (const secret of ['secret-ref-test', `secret-page-${s.tag}`, `fresh-${s.tag}`])
        expect(content.includes(secret), `${entity} holds ${secret.split('-').slice(0, 2).join('-')}`).toBe(
          false,
        );
  }, 60_000);

  it('a person erased after the export: no item and no change of their visit comes back; its invoice does, without the visit, and is listed', async () => {
    const s = await world('erased');
    await everyEntity(s);
    const { id: exportId } = await takeExport(s);
    const [invoice] = await rowsOf('platform.invoice', s.tenantId, 'booking_id is not null');
    await t.db.withTenant(s.tenantId, (tx) =>
      eraseContact(ctxOf(tx), s.contactIds[0] as string, {
        keys: fpKeys,
        grants: ALL,
      }),
    );
    await drain();
    for (const table of [ITEMS, WRITES, 'platform.invoice']) await lose(s.tenantId, table);
    for (const table of ['booking_external_link', 'booking_resource', 'booking_attendee'])
      await lose(s.tenantId, `platform.${table}`, `booking_id = '${s.bookingId}'`);
    await lose(s.tenantId, 'platform.booking', `id = '${s.bookingId}'`);
    await maintenance(s.tenantId);
    const report = await restore(s.tenantId, exportId);
    expect(await rowsOf('platform.booking', s.tenantId, `id = '${s.bookingId}'`)).toEqual([]);
    expect(await rowsOf(WRITES, s.tenantId)).toEqual([]);
    // the one that names no visit
    expect((await rowsOf(ITEMS, s.tenantId)).map((i) => i.kind)).toEqual(['no_pin']);
    expect(report.leftOutErased).toMatchObject({ unite_writes: 3, unite_attention_items: 2 });
    expect(await rowsOf('platform.invoice', s.tenantId, `id = '${invoice?.id}'`)).toEqual([
      { ...invoice, booking_id: null },
    ]);
    expect(told(report, 'invoice_without_visit')).toEqual([invoice?.id]);
    expect(JSON.stringify(report)).not.toContain(s.contactIds[0]);
  }, 60_000);
});

// ====================================================================================================================
describe('the closed months of the referral report', () => {
  const CLOSES = 'platform.referral_close';
  const LINES = 'platform.referral_adjustment';
  const [OCT, NOV, DEC] = ['2026-10-01', '2026-11-01', '2026-12-01'];

  it('a month closed here keeps its numbers and is listed when the export has others; a lost close comes back with its lines, none of them in a month closed here; a rebuild changes neither', async () => {
    const s = await world('months');
    const leads = await rowsOf('inquiry.inquiry', s.tenantId);
    const [a, b] = leads.map((l) => l.id as string) as [string, string];
    await root.query('update inquiry.inquiry set created_at = $2 where id = $1', [a, '2026-10-10T08:00:00Z']);
    await root.query('update inquiry.inquiry set created_at = $2 where id = $1', [b, '2026-11-10T08:00:00Z']);
    for (const month of [OCT, NOV] as string[])
      await t.db.withTenant(s.tenantId, (tx) =>
        closeReferralMonth(tx, { clock }, { require: async () => undefined } as never, { month }),
      );
    const closes = await rowsOf(CLOSES, s.tenantId);
    expect(closes.map((c) => [c.month, (c.frozen as unknown[]).length > 0])).toEqual([
      [OCT, true],
      [NOV, true],
    ]);
    const line = (target: string | undefined, step: string, delta: number) =>
      root.query(
        `insert into ${LINES} (tenant_id, source_month, target_month, location_id, step, patient_kind, inquiry_id, delta, created_at) values ($1, $2, $3, $4, $5, 'new', $6, $7, $8)`,
        [s.tenantId, OCT, target, s.tenant.locationIds[0], step, a, delta, clock.now()],
      );
    await line(NOV, 'booked', 1);
    await line(DEC, 'attended', 1);
    const [inDec] = await rowsOf(LINES, s.tenantId, `target_month = '${DEC}'`);
    const { id: exportId } = await takeExport(s);

    // October and its lines are lost; November was closed again with other numbers, and October's report made another line
    await lose(s.tenantId, CLOSES);
    await lose(s.tenantId, LINES);
    await root.query(
      `insert into ${CLOSES} (tenant_id, month, closed_at, frozen) values ($1, $2, $3, '[]')`,
      [s.tenantId, NOV, clock.now()],
    );
    await line(DEC, 'attended', -1);
    const november = await rowsOf(CLOSES, s.tenantId);
    await maintenance(s.tenantId);
    const expected = [closes[0], november[0]];
    for (const run of [1, 2]) {
      const report = await restore(s.tenantId, exportId);
      expect(await rowsOf(CLOSES, s.tenantId), `run ${run}`).toEqual(expected);
      expect(await rowsOf(LINES, s.tenantId)).toEqual([inDec]);
      expect(told(report, 'month_close_kept')).toEqual([NOV]);
      expect(report.perEntity).toMatchObject({
        referral_month_closes: run === 1 ? 1 : 0,
        referral_corrections: run === 1 ? 1 : 0,
      });
      expect(report.leftOut.referral_corrections).toBe(1);
    }
    await normal(s.tenantId);
    await drain();
    expect(await rowsOf(CLOSES, s.tenantId)).toEqual(expected);
    expect(await rowsOf(LINES, s.tenantId, `target_month in ('${OCT}', '${NOV}')`)).toEqual([]);
  }, 60_000);

  it('a correction that a month closed here holds already stays as it is and is listed; the lines of a kept month are not touched', async () => {
    const s = await world('month-lines');
    const leads = await rowsOf('inquiry.inquiry', s.tenantId);
    const close = (month: string | undefined) =>
      root.query(`insert into ${CLOSES} (tenant_id, month, closed_at, frozen) values ($1, $2, $3, '[]')`, [
        s.tenantId,
        month,
        clock.now(),
      ]);
    const line = (target: string | undefined, lead: unknown, delta: number) =>
      root.query(
        `insert into ${LINES} (tenant_id, source_month, target_month, location_id, step, patient_kind, inquiry_id, delta, created_at) values ($1, $2, $3, $4, 'booked', 'new', $5, $6, $7)`,
        [s.tenantId, OCT, target, s.tenant.locationIds[0], lead, delta, clock.now()],
      );
    await close(OCT);
    await line(DEC, leads[0]?.id, 1);
    const [exported] = await rowsOf(LINES, s.tenantId);
    const { id: exportId } = await takeExport(s);
    // October is lost with its correction. November is closed here, and holds that same correction and another one
    await lose(s.tenantId, CLOSES);
    await lose(s.tenantId, LINES);
    await close(NOV);
    await line(NOV, leads[0]?.id, -1);
    await line(NOV, leads[1]?.id, 1);
    const kept = await rowsOf(LINES, s.tenantId);
    expect(kept).toHaveLength(2);
    await maintenance(s.tenantId);
    const report = await restore(s.tenantId, exportId);
    expect((await rowsOf(CLOSES, s.tenantId)).map((c) => c.month)).toEqual([OCT, NOV]);
    expect(await rowsOf(LINES, s.tenantId)).toEqual(kept);
    expect(told(report, 'month_line_kept')).toEqual([exported?.id]);
  }, 60_000);

  it('a month that is closed while the load writes keeps its numbers and its correction lines', async () => {
    const s = await world('month-race');
    const [lead] = await rowsOf('inquiry.inquiry', s.tenantId);
    const close = (by: RestoreRig['root'], frozen: string) =>
      by.query(`insert into ${CLOSES} (tenant_id, month, closed_at, frozen) values ($1, $2, $3, $4)`, [
        s.tenantId,
        OCT,
        clock.now(),
        frozen,
      ]);
    await close(root, '[]');
    const { id: exportId } = await takeExport(s);
    await lose(s.tenantId, CLOSES);
    await maintenance(s.tenantId);
    // somebody else closes October, with a line in it, and has not committed when the load comes to October
    const other = await t.raw('postgres');
    await other.query('begin');
    const frozen = [
      { locationId: s.tenant.locationIds[0], step: 'booked', patientKind: 'new', ids: [lead?.id] },
    ];
    await close(other, JSON.stringify(frozen));
    await other.query(
      `insert into ${LINES} (tenant_id, source_month, target_month, location_id, step, patient_kind, inquiry_id, delta, created_at) values ($1, $2, $2, $3, 'booked', 'new', $4, 1, $5)`,
      [s.tenantId, OCT, s.tenant.locationIds[0], lead?.id, clock.now()],
    );
    const { rows: me } = await other.query<{ pid: number }>('select pg_backend_pid() as pid');
    const running = restore(s.tenantId, exportId);
    await vi.waitFor(
      async () => {
        const waiting = await root.query(
          'select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))',
          [me[0]?.pid],
        );
        expect(waiting.rows).toHaveLength(1);
      },
      { timeout: 20_000, interval: 50 },
    );
    await other.query('commit');
    expect(told(await running, 'month_close_kept')).toEqual([OCT]);
    expect(await rowsOf(CLOSES, s.tenantId)).toMatchObject([{ month: OCT, frozen }]);
    expect(await rowsOf(LINES, s.tenantId)).toMatchObject([{ target_month: OCT, delta: 1 }]);
  }, 60_000);
});
