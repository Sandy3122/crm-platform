// M12-06a: the booking details, the settings and the access history in an export, a restore and a move. Written from the
// task's criteria (docs/build/TASKS-M12.md). Real PostgreSQL 18, the real export, load, booking commands and HTTP; synthetic
// data only. That a load may stop at each of these types is proven in test/restore-stopped.test.ts, which takes every type.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EXPORT_SOURCES,
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import {
  contactErasureKind,
  eraseContact,
  registerBreakGlassRoutes,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { cancelBooking, createBooking, rescheduleBooking } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { EXPORTED_SINCE } from '../src/platform/export/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { createSession } from '../src/platform/http/session.ts';
import {
  addStaffMember,
  createOperatorIdentity,
  joinOperator,
  OperatorAccessInputError,
  requestOperatorAccess,
} from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import { breakGlassAlert, createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  checkLines,
  type RestoreReport,
  type RestoreSink,
  restoreTenant,
} from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import {
  type ApiHarness,
  grantTreatingPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';
import { type RestoreRig, restoreWorlds, type World } from './support/restore-world.ts';
import { makeCookieSecondFactorFresh } from './support/second-factor.ts';

const clock = new TestClock('2026-12-23T06:00:00Z');
const registry = buildRuntime(clock).registry;
const catalogue = registerSchedulingPermissions(
  registerConversationPermissions(registerContactPermissions(platformPermissions())),
);
const keys = testKeys();
const KEYS = fingerprintKeys(Buffer.alloc(32, 6));
const OPS = { operator: 'ops.handle', ticket: 'OPS-1206' };
const ISSUER = 'https://ops.example.invalid/realms/support';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const rig = {} as RestoreRig;
const { world, everyEntity, ctxOf, emptyTarget, maintenance, normal, takeExport, resignManifest } =
  restoreWorlds(rig, {
    clock,
    registry,
    catalogue,
    keys,
    permissions: [
      'export.run',
      'health_data.view',
      'sensitive_data.view',
      'revenue.view',
      'conversations.view',
      'scheduling.overbook',
    ],
  });
const NEW = EXPORT_SOURCES.filter((s) =>
  EXPORTED_SINCE.some((c) => c.since === 5 && c.tables.includes(s.table ?? '')),
).map((s) => s.entity);
const tableOf = (entity: string) => EXPORT_SOURCES.find((s) => s.entity === entity)?.table as string;

let t: TestDb;
let api: ApiHarness;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it plays the disaster that deletes rows */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let dir: string;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-settings-test-'));
  Object.assign(rig, { t, root, files: createFiles({ dir, encryptionKey: randomBytes(32) }) });
  registerTenantExport(registry, { db: t.db, clock, files: rig.files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  if (!registry.all().some((k) => k.name === 'contact.erasure')) registry.register(contactErasureKind(t.db));
  const log = createLogger({ clock, destination: { write: () => true } as never });
  const alert = breakGlassAlert(log, new MetricsRegistry());
  api = await startApi(t.db, clock, {
    registry,
    permissions: catalogue,
    configure: (server) => {
      const deps = { clock, registry, permissions: catalogue, breakGlassAlert: alert };
      registerContactRoutes(server.app, server.pipeline, deps);
      registerBreakGlassRoutes(server.app, server.pipeline, { clock, alert });
      registerSchedulingRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions: catalogue,
        bus: new EventBus(registry, clock),
      });
    },
  });
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- the clinic and the load --------------------------------------------------------------------------------------------
type Taken = Awaited<ReturnType<typeof takeExport>>;
const deps = (sinks?: readonly RestoreSink[]) => ({
  db: t.db,
  clock,
  registry,
  files: rig.files,
  batchSize: 2,
  ...(sinks ? { sinks } : {}),
});
const restore = (s: World, e: Taken, sinks?: readonly RestoreSink[]) =>
  restoreTenant(deps(sinks), { tenantId: s.tenantId, exportId: e.id, confirm: true, ...OPS });
const move = (s: World, e: Taken, toTenantId: string) =>
  moveTenant(deps(), { fromTenantId: s.tenantId, exportId: e.id, toTenantId, confirm: true, ...OPS });
/** closes both, moves, and opens the new clinic */
async function moved(s: World, e: Taken, label: string) {
  await maintenance(s.tenantId);
  const to = (await emptyTarget(label)).tenantId;
  await maintenance(to);
  /** what the new clinic has of its own before the move */
  const own = Object.fromEntries(
    await Promise.all(NEW.map(async (x) => [tableOf(x), await rows(tableOf(x), to)] as const)),
  );
  const report = await move(s, e, to);
  await normal(to);
  return { to, report, own };
}
async function asFormat4(s: World): Promise<Taken> {
  const e = await takeExport(s);
  await resignManifest(s.tenantId, e.id, (m) => ({
    ...m,
    format_version: 4,
    files: m.files.filter((f) => !NEW.includes(f.entity)),
  }));
  return e;
}
const rows = async (table: string, tenantId: string, without: string[] = []) =>
  (
    await root.query(
      `select to_jsonb(x) - 'tenant_id' - $2::text[] as r from ${table} x where tenant_id = $1 order by 1`,
      [tenantId, without],
    )
  ).rows.map((x) => x.r as Record<string, unknown>);
const lose = (tenantId: string, table: string, where = 'true') =>
  wipe.query(`delete from ${table} where tenant_id = $1 and ${where}`, [tenantId]);
/** what the clinic's own commands leave in the audit log when staff change something */
const audited = (
  s: World,
  action: string,
  entityType: string,
  entityId: string | null,
  data: Record<string, unknown> = {},
) =>
  root.query(
    `insert into platform.audit_log (tenant_id, at, actor_type, actor_id, action, entity_type, entity_id, correlation_id, data)
     values ($1, $2, 'membership', $3, $4, $5, $6, $7, $8)`,
    [s.tenantId, clock.now(), s.membershipId, action, entityType, entityId, uuidv7(), JSON.stringify(data)],
  );
const idOf = async (table: string, tenantId: string, where = 'true') =>
  (
    await root.query(`select id from ${table} where tenant_id = $1 and ${where} order by id limit 1`, [
      tenantId,
    ])
  ).rows[0]?.id as string;

const inTenant = <R>(tenantId: string, f: (tx: TenantTx) => Promise<R>) => t.db.withTenant(tenantId, f);
/** a visit through the real command */
async function book(
  tenantId: string,
  resourceId: string,
  startsAt: Date,
  o: { contactIds?: string[]; overbook?: string; by?: string } = {},
): Promise<string> {
  const serviceId = await idOf('platform.booking_service', tenantId);
  const locationId = (
    await root.query('select location_id from platform.bookable_resource where tenant_id = $1 and id = $2', [
      tenantId,
      resourceId,
    ])
  ).rows[0].location_id as string;
  const made = await inTenant(tenantId, (tx) =>
    createBooking(
      tx,
      {
        clock,
        access: createAccess({ tx, catalogue, actor: { kind: 'membership', id: o.by ?? uuidv7() }, clock }),
        events: testEvents(),
      },
      {
        locationId,
        serviceId,
        startsAt,
        resourceIds: [resourceId],
        ...(o.contactIds ? { contactIds: o.contactIds } : {}),
        ...(o.overbook ? { overbook: { reason: o.overbook } } : {}),
      },
    ),
  );
  return made.id;
}
const slotOf = async (tenantId: string, bookingId: string) =>
  (
    await root.query(
      `select o.active, o.overbooked, o.overbook_reason as reason from platform.booking_resource l
         left join platform.resource_occupancy o on o.tenant_id = l.tenant_id and o.booking_resource_id = l.id
        where l.tenant_id = $1 and l.booking_id = $2`,
      [tenantId, bookingId],
    )
  ).rows;
const loseVisit = async (tenantId: string, bookingId: string) => {
  await lose(
    tenantId,
    'platform.resource_occupancy',
    `booking_resource_id in (select id from platform.booking_resource where booking_id = '${bookingId}')`,
  );
  await lose(tenantId, 'platform.booking_resource', `booking_id = '${bookingId}'`);
  await lose(tenantId, 'platform.booking_attendee', `booking_id = '${bookingId}'`);
  await lose(tenantId, 'platform.booking', `id = '${bookingId}'`);
};
const loseSlot = (tenantId: string, bookingId: string) =>
  lose(
    tenantId,
    'platform.resource_occupancy',
    `booking_resource_id in (select id from platform.booking_resource where booking_id = '${bookingId}')`,
  );
const typedDoctor = (s: World) =>
  idOf('platform.bookable_resource', s.tenantId, 'resource_type_id is not null');
const inDays = (n: number, hours = 0) => new Date(clock.now().getTime() + n * DAY + hours * HOUR);
const SLOT_CONFLICT = expect.objectContaining({ code: 'slot_conflict' });

// ==========================================================================================================================
describe('booking details', () => {
  it('a move: the doctor, room, slot, hours and rules of every visit are equal, and a time that is taken stays taken', async () => {
    const s = await world('equal');
    await everyEntity(s);
    const doctor = await typedDoctor(s);
    await root.query(
      'update platform.booking_service set group_capacity = 2, buffer_after_min = 10 where tenant_id = $1',
      [s.tenantId],
    );
    const group = await book(s.tenantId, doctor, inDays(2), { contactIds: s.contactIds.slice(0, 2) });
    const over = await book(s.tenantId, doctor, inDays(2), {
      contactIds: s.contactIds.slice(2, 3),
      overbook: 'synthetic urgent case',
      by: s.membershipId,
    });
    const cancelled = await book(s.tenantId, doctor, inDays(3), { contactIds: s.contactIds.slice(0, 1) });
    await inTenant(s.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: testEvents() }, { bookingId: cancelled, reason: 'synthetic' }),
    );
    // a hold of some minutes while somebody books is no visit
    const hold = uuidv7();
    await root.query(
      `insert into platform.slot_reservation (tenant_id, id, resource_id, starts_at, ends_at, expires_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [s.tenantId, hold, doctor, inDays(5), inDays(5, 1), inDays(1)],
    );
    await root.query(
      `insert into platform.resource_occupancy (tenant_id, resource_id, kind, reservation_id, occupied)
       values ($1, $2, 'reservation', $3, tstzrange($4, $5, '[)'))`,
      [s.tenantId, doctor, hold, inDays(5), inDays(5, 1)],
    );
    const e = await takeExport(s);
    const { to, report, own } = await moved(s, e, 'equal');
    const inOrder = (x: Record<string, unknown>[]) => x.map((v) => JSON.stringify(v)).sort();

    const changed: Record<string, string[]> = { 'platform.parameter_version': ['set_by_membership'] };
    for (const entity of NEW) {
      if (report.notRestored[entity]) continue;
      expect(report.missingReferences[entity], entity).toBe(0);
      const table = tableOf(entity);
      const then = (await rows(table, s.tenantId, changed[table])).filter((r) => r.kind !== 'reservation');
      const now = await rows(table, to, changed[table]);
      if (entity === 'field_settings') expect(now, entity).toHaveLength(1);
      else if (entity === 'sign_in_policy')
        expect(now, entity).toEqual(then.map((r) => ({ ...r, updated_by_membership_id: null })));
      // exactly these, next to what the new clinic had for its own first Location
      else expect(inOrder(now), entity).toEqual(inOrder([...then, ...(own[table] ?? [])]));
      expect(then.length, entity).toBeGreaterThan(0);
    }
    expect(await slotOf(to, over)).toEqual([
      { active: true, overbooked: true, reason: 'synthetic urgent case' },
    ]);
    expect(await slotOf(to, group)).toEqual([{ active: true, overbooked: false, reason: null }]);
    expect(await slotOf(to, cancelled)).toEqual([{ active: false, overbooked: false, reason: null }]);
    expect(report.attention).not.toHaveProperty('booking_slot_taken');
    expect(report.attention).not.toHaveProperty('booking_slot_not_restored');
    expect(report.notRestored).toMatchObject({
      saved_views: 'invite_again',
      emergency_access_grants: 'history_only',
      operator_access_requests: 'history_only',
    });

    await expect(book(to, doctor, inDays(2))).rejects.toEqual(SLOT_CONFLICT);
    // the ten minutes after the visit are part of its slot
    await expect(book(to, doctor, new Date(inDays(2).getTime() + 30 * 60_000))).rejects.toEqual(
      SLOT_CONFLICT,
    );
    await expect(book(to, doctor, inDays(3))).resolves.toBeTruthy();
  }, 60_000);

  it('in place: a visit whose time was given away comes back marked and is listed on every run; a slot of a visit changed since does not come back', async () => {
    const s = await world('taken');
    await everyEntity(s);
    const doctor = await typedDoctor(s);
    const [lost, movedSince, sameSince] = [
      await book(s.tenantId, doctor, inDays(2), { contactIds: s.contactIds.slice(0, 1) }),
      await book(s.tenantId, doctor, inDays(3), { contactIds: s.contactIds.slice(1, 2) }),
      await book(s.tenantId, doctor, inDays(4), { contactIds: s.contactIds.slice(2, 3) }),
    ];
    const e = await takeExport(s);
    await loseVisit(s.tenantId, lost);
    const other = await book(s.tenantId, doctor, inDays(2));
    await inTenant(s.tenantId, (tx) =>
      rescheduleBooking(tx, { clock, events: testEvents() }, { bookingId: movedSince, startsAt: inDays(6) }),
    );
    await loseSlot(s.tenantId, movedSince);
    await loseSlot(s.tenantId, sameSince);
    await maintenance(s.tenantId);
    for (const run of [1, 2]) {
      const report = await restore(s, e);
      expect(report.attention.booking_slot_taken, `run ${run}`).toEqual({ count: 1, ids: [lost] });
      expect(report.attention.booking_slot_not_restored, `run ${run}`).toEqual({
        count: 1,
        ids: [movedSince],
      });
      expect(checkLines(report.attention).join('\n')).toContain('cancel it and book it again at a free time');
    }
    expect(await slotOf(s.tenantId, lost)).toEqual([
      { active: true, overbooked: true, reason: 'restored_slot_taken' },
    ]);
    // proof A8: no staff member acted, so each load leaves its own row in the audit log
    expect(
      (
        await root.query(
          "select actor_type from platform.audit_log where tenant_id = $1 and action = 'tenant.restored'",
          [s.tenantId],
        )
      ).rows,
    ).toHaveLength(2);
    expect(await slotOf(s.tenantId, other)).toEqual([{ active: true, overbooked: false, reason: null }]);
    expect(await slotOf(s.tenantId, sameSince)).toEqual([{ active: true, overbooked: false, reason: null }]);
    expect(await slotOf(s.tenantId, movedSince)).toEqual([{ active: null, overbooked: null, reason: null }]);
    await normal(s.tenantId);
    await expect(book(s.tenantId, doctor, inDays(4))).rejects.toEqual(SLOT_CONFLICT);
    // the old time of the visit that was moved is free, as it was before the load
    await expect(book(s.tenantId, doctor, inDays(3))).resolves.toBeTruthy();
    // the way out the CHECK text names; a cancelled one is no longer listed
    await expect(
      inTenant(s.tenantId, (tx) =>
        rescheduleBooking(tx, { clock, events: testEvents() }, { bookingId: lost, startsAt: inDays(8) }),
      ),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await inTenant(s.tenantId, (tx) =>
      cancelBooking(tx, { clock, events: testEvents() }, { bookingId: lost, reason: 'synthetic' }),
    );
    await maintenance(s.tenantId);
    expect((await restore(s, e)).attention).not.toHaveProperty('booking_slot_taken');
  }, 60_000);

  it('a load that stopped right after the visits left them with their slots: the time cannot be booked twice', async () => {
    const s = await world('stopped');
    await everyEntity(s);
    const doctor = await typedDoctor(s);
    const visit = await book(s.tenantId, doctor, inDays(2), { contactIds: s.contactIds.slice(0, 1) });
    const e = await takeExport(s);
    await loseVisit(s.tenantId, visit);
    await maintenance(s.tenantId);
    const dying = RESTORE_SINKS.map((x) =>
      x.stage === 3 ? { ...x, load: () => Promise.reject(new Error('stopped')) } : x,
    );
    await expect(restore(s, e, dying)).rejects.toThrow('stopped');
    await normal(s.tenantId);
    expect(await slotOf(s.tenantId, visit)).toEqual([{ active: true, overbooked: false, reason: null }]);
    await expect(book(s.tenantId, doctor, inDays(2))).rejects.toEqual(SLOT_CONFLICT);
  }, 60_000);

  it('the reason text of a slot does not come back when everybody of the visit was erased', async () => {
    const s = await world('erased');
    await everyEntity(s);
    const doctor = await typedDoctor(s);
    const person = s.contactIds[3] as string;
    await book(s.tenantId, doctor, inDays(2));
    const visit = await book(s.tenantId, doctor, inDays(2), {
      contactIds: [person],
      overbook: 'synthetic text about the person',
      by: s.membershipId,
    });
    const e = await takeExport(s);
    await inTenant(s.tenantId, (tx) =>
      eraseContact(ctxOf(tx), person, {
        keys: KEYS,
        hooks: [],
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
    await loseSlot(s.tenantId, visit);
    await maintenance(s.tenantId);
    await restore(s, e);
    expect(await slotOf(s.tenantId, visit)).toEqual([{ active: true, overbooked: true, reason: 'erased' }]);
  }, 60_000);

  it('hours and choices the clinic changed since the export stay as they are and are listed; those it did not change come back', async () => {
    const s = await world('hours');
    await everyEntity(s);
    // its IP list would refuse this test's own requests
    await lose(s.tenantId, 'platform.tenant_ip_allowlist');
    const cookie = await makeSession(t.db, s.tenantId, s.membershipId, clock.now(), [
      'scheduling.view',
      'scheduling.manage',
    ]);
    /** the clinic's own screens: they write the audit rows this is about */
    const call = async (method: string, path: string, body?: object) => {
      const r = await fetch(`${api.base}/v1/scheduling${path}`, {
        method,
        ...withSession(cookie, {
          'idempotency-key': uuidv7(),
          ...(body ? { 'content-type': 'application/json' } : {}),
        }),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect([200, 201], `${method} ${path}`).toContain(r.status);
    };
    const doctor = await typedDoctor(s);
    const chair = await idOf('platform.bookable_resource', s.tenantId, 'resource_type_id is null');
    const loc = await idOf('platform.location', s.tenantId);
    const service = await idOf('platform.booking_service', s.tenantId);
    await call('POST', `/resources/${chair}/breaks`, { weekday: 5, from: '12:00', to: '12:30' });
    const e = await takeExport(s);
    // staff close on day 3, the doctor works on day 3 no longer, and one kind of doctor gives the service no longer
    const day3 = (table: string) => idOf(table, s.tenantId, 'weekday = 3');
    await call('DELETE', `/locations/${loc}/opening-hours/${await day3('platform.location_opening_hours')}`);
    await call(
      'DELETE',
      `/resources/${doctor}/working-hours/${await day3('platform.resource_working_hours')}`,
    );
    const choice = await idOf('platform.booking_service_eligibility', s.tenantId);
    await call('DELETE', `/services/${service}/eligibility/${choice}`);
    // these are lost, not changed
    await lose(s.tenantId, 'platform.resource_break', `resource_id = '${chair}'`);
    const live = async () => ({
      open: (await rows('platform.location_opening_hours', s.tenantId)).map((x) => x.weekday).sort(),
      works: (await rows('platform.resource_working_hours', s.tenantId)).map((x) => x.weekday).sort(),
      choices: (await rows('platform.booking_service_eligibility', s.tenantId)).map((x) => x.id),
      chair: (await rows('platform.resource_break', s.tenantId)).filter((x) => x.resource_id === chair)
        .length,
    });
    const before = await live();
    expect(before).toMatchObject({ open: [1, 2], works: [1, 2], chair: 0 });
    expect(before.choices).toHaveLength(2);
    await maintenance(s.tenantId);
    for (const run of [1, 2]) {
      const report = await restore(s, e);
      const list = report.attention.schedule_changed_since;
      expect(list?.count, `run ${run}`).toBe(3);
      expect([...(list?.ids ?? [])].sort(), `run ${run}`).toEqual([loc, doctor, service].sort());
      expect(report.leftOut).toMatchObject({
        location_opening_hours: 1,
        resource_working_hours: 1,
        service_eligibility: 1,
      });
      expect(await live(), `run ${run}`).toEqual({ ...before, chair: 1 });
    }
  }, 60_000);
});

// ==========================================================================================================================
describe('the access history opens nothing', () => {
  /** a doctor who sees only their own patients, and an open emergency grant for somebody else's */
  async function openGrant(s: World, contactId: string) {
    // its IP list would refuse this test's own requests
    await lose(s.tenantId, 'platform.tenant_ip_allowlist');
    const m = await addStaffMember(t.db, keys, {
      tenantId: s.tenantId,
      email: `doc-${s.tag}@example.invalid`,
    });
    await grantTreatingPermissions(t.db, s.tenantId, { kind: 'membership', id: m.membershipId }, [
      'contacts.view',
    ]);
    const cookie = await makeSession(t.db, s.tenantId, m.membershipId, clock.now(), ['break_glass.use']);
    const read = () => fetch(`${api.base}/v1/contacts/${contactId}`, withSession(cookie));
    expect((await read()).status).toBe(404);
    const opened = await fetch(`${api.base}/v1/break-glass`, {
      method: 'POST',
      ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify({ contact_id: contactId, reason_code: 'emergency', note: 'planted-note-text' }),
    });
    expect(opened.status).toBe(201);
    expect((await read()).status).toBe(200);
    return { membershipId: m.membershipId, read };
  }
  /** an operator with an approved request and a live Membership */
  async function approvedOperator(s: World) {
    const { id: identityId } = await createOperatorIdentity(t.db, {
      issuer: ISSUER,
      handle: `ops-${s.tag}`,
      ticketCode: 'OPS-1',
      reasonCode: 'support_ticket',
      issuers: [ISSUER],
    });
    const until = new Date(clock.now().getTime() + 2 * HOUR);
    const membershipId = await inTenant(s.tenantId, (tx) => joinOperator(tx, identityId, until, clock.now()));
    await root.query(
      `insert into iam.operator_access_request (tenant_id, requested_by, reason_code, ticket_code, status, membership_id, decided_by, decided_at, expires_at)
       values ($1, $2, 'support_ticket', 'OPS-1', 'approved', $3, $4, $5, $6)`,
      [s.tenantId, identityId, membershipId, s.membershipId, clock.now(), until],
    );
    const cookie = await makeSession(t.db, s.tenantId, membershipId, clock.now());
    await makeCookieSecondFactorFresh(t, cookie, clock.now());
    const call = () => fetch(`${api.base}/v1/locations`, withSession(cookie));
    expect((await call()).status).toBe(200);
    return { identityId, membershipId, call };
  }
  const signIn = (tenantId: string, identityId: string) =>
    inTenant(tenantId, (tx) => createSession(tx, { identityId, now: clock.now(), correlationId: uuidv7() }));
  const ask = (tenantId: string, identityId: string, requestedLocation: string) =>
    requestOperatorAccess(t.db, {
      tenantId,
      identityId,
      reasonCode: 'support_ticket',
      ticketCode: 'OPS-2',
      requestedLocation,
      operatorIssuers: [ISSUER],
    });
  const HISTORY = ['iam.break_glass_grant', 'iam.operator_access_request'];

  it('in place: a grant, a request and an operator that were ended or lost since stay so, and a place taken off the list is refused', async () => {
    const s = await world('history');
    await everyEntity(s);
    const target = s.contactIds[2] as string;
    const doc = await openGrant(s, target);
    const op = await approvedOperator(s);
    expect(await signIn(s.tenantId, op.identityId)).toBeTruthy();
    const e = await takeExport(s);
    // the clinic ends all of it
    await root.query('update iam.break_glass_grant set revoked_at = $2 where tenant_id = $1', [
      s.tenantId,
      clock.now(),
    ]);
    await root.query(
      "update iam.operator_access_request set status = 'revoked', revoked_at = $2 where tenant_id = $1",
      [s.tenantId, clock.now()],
    );
    await root.query("update iam.membership set status = 'removed', removed_at = $2 where id = $1", [
      op.membershipId,
      clock.now(),
    ]);
    await lose(s.tenantId, 'platform.tenant_operator_access_location', "label = 'office_3'");
    const ended = await Promise.all(HISTORY.map((x) => rows(x, s.tenantId)));

    const nothingOpen = async () => {
      expect((await doc.read()).status).toBe(404);
      expect(await signIn(s.tenantId, op.identityId)).toBeNull();
      expect((await op.call()).status).toBe(401);
      await expect(ask(s.tenantId, op.identityId, 'office_3')).rejects.toThrow(OperatorAccessInputError);
    };
    await maintenance(s.tenantId);
    const report = await restore(s, e);
    expect(report.attention.operator_locations_differs?.count).toBe(1);
    await normal(s.tenantId);
    await nothingOpen();
    expect(await Promise.all(HISTORY.map((x) => rows(x, s.tenantId)))).toEqual(ended);

    // even when the rows are gone altogether, nothing writes the open ones back
    for (const x of HISTORY) await lose(s.tenantId, x);
    await maintenance(s.tenantId);
    await restore(s, e);
    await normal(s.tenantId);
    await nothingOpen();
    for (const x of HISTORY) expect(await rows(x, s.tenantId), x).toEqual([]);
  }, 60_000);

  it('a move: no grant, no request and no operator comes along; the limit on places does, and another place is refused', async () => {
    const s = await world('history-move');
    await everyEntity(s);
    const target = s.contactIds[2] as string;
    await openGrant(s, target);
    const op = await approvedOperator(s);
    const { to } = await moved(s, await takeExport(s), 'history');
    for (const x of HISTORY) expect(await rows(x, to), x).toEqual([]);
    const m = await addStaffMember(t.db, keys, { tenantId: to, email: `doc-${s.tag}@example.invalid` });
    await grantTreatingPermissions(t.db, to, { kind: 'membership', id: m.membershipId }, ['contacts.view']);
    const cookie = await makeSession(t.db, to, m.membershipId, clock.now(), ['break_glass.use']);
    expect((await fetch(`${api.base}/v1/contacts/${target}`, withSession(cookie))).status).toBe(404);
    expect(await signIn(to, op.identityId)).toBeNull();
    expect(await rows('iam.membership', to).then((x) => x.filter((r) => r.kind === 'operator'))).toEqual([]);
    await expect(ask(to, op.identityId, 'elsewhere')).rejects.toThrow(OperatorAccessInputError);
    // from a place on the list the operator may ask, and that is all: nobody is in until the new clinic says yes
    await expect(ask(to, op.identityId, 'office_1')).resolves.toBeTruthy();
    expect(await signIn(to, op.identityId)).toBeNull();
  }, 60_000);

  it('the files hold no note, no sign-in identity and no hold: neither as a column nor as a value', async () => {
    const s = await world('scan');
    await everyEntity(s);
    await openGrant(s, s.contactIds[2] as string);
    const op = await approvedOperator(s);
    const e = await takeExport(s);
    for (const entity of NEW) {
      const columns = EXPORT_SOURCES.find((x) => x.entity === entity)?.columns ?? [];
      expect(
        columns.filter((c) =>
          /note|identity|requested_by|secret|token|hash|session|e_?mail|reservation/.test(c),
        ),
      ).toEqual([]);
    }
    for (const f of e.manifest.files) {
      // the audit history names an operator by the id of the sign-in since format 1 (an id, never a name)
      if (f.entity === 'audit_entries') continue;
      const key = await exportFileKey(rig.files, s.tenantId, e.id, f.name);
      const text = (await rig.files.get(s.tenantId, key)).toString('utf8');
      for (const planted of ['planted-note-text', 'synthetic note', op.identityId])
        expect(text.includes(planted), `${f.entity}: ${planted}`).toBe(false);
    }
  }, 60_000);
});

// ==========================================================================================================================
describe('settings: what is live wins, and nothing gets looser', () => {
  const IP = 'platform.tenant_ip_allowlist';
  const POLICY = 'platform.tenant_sign_in_policy';
  const methods = async (s: World) => (await rows(POLICY, s.tenantId)).map((r) => r.required_methods);

  it('sign-in rule and IP list in place: a different one is kept, a lost one comes back whole, one emptied on purpose stays empty', async () => {
    const s = await world('rules');
    await everyEntity(s);
    const e = await takeExport(s);
    const all = await rows(IP, s.tenantId);
    const load = async (): Promise<RestoreReport> => {
      await maintenance(s.tenantId);
      return restore(s, e);
    };
    const same = await load();
    for (const code of [
      'sign_in_policy_differs',
      'ip_list_differs',
      'operator_locations_differs',
      'parameter_differs',
    ])
      expect(same.attention).not.toHaveProperty(code);

    // the live rule is another one, and one address was taken off the list
    await root.query(`update ${POLICY} set required_methods = '{passkey}' where tenant_id = $1`, [
      s.tenantId,
    ]);
    const gone = all[0]?.id as string;
    await lose(s.tenantId, IP, `id = '${gone}'`);
    for (const _ of [1, 2]) {
      const report = await load();
      expect(await methods(s)).toEqual([['passkey']]);
      expect(await rows(IP, s.tenantId)).toEqual(all.slice(1));
      expect(report.attention.sign_in_policy_differs).toEqual({ count: 1, ids: [] });
      expect(report.attention.ip_list_differs).toEqual({ count: 1, ids: [gone] });
      expect(checkLines(report.attention).join('\n')).not.toMatch(/192\.0\.2|Front desk/);
    }

    // both lost: an empty list would let everybody in
    await lose(s.tenantId, IP);
    await lose(s.tenantId, POLICY);
    const back = await load();
    expect(await methods(s)).toEqual([['totp']]);
    expect(await rows(IP, s.tenantId)).toEqual(all);
    expect(back.perEntity).toMatchObject({ ip_allowlist: 3, sign_in_policy: 1 });

    // the clinic switched the list off
    await lose(s.tenantId, IP);
    await audited(s, 'security.ip_allowlist.removed', 'ip_allowlist_entry', gone, { entries_after: 0 });
    const off = await load();
    expect(await rows(IP, s.tenantId)).toEqual([]);
    expect(off.attention.ip_list_empty?.count).toBe(3);
    expect(off.attention).not.toHaveProperty('ip_list_differs');
    expect(checkLines(off.attention).join('\n')).toMatch(/list is EMPTY.*from any address/);
  }, 60_000);

  const LISTS = [
    {
      table: IP,
      entity: 'ip_allowlist',
      type: 'ip_allowlist_entry',
      added: 'security.ip_allowlist.added',
      removed: 'security.ip_allowlist.removed',
      cleared: 'security.ip_allowlist.cleared_by_operator',
      code: 'ip_list',
      insert:
        "insert into platform.tenant_ip_allowlist (tenant_id, cidr, label, created_at) values ($1, '192.0.2.9/32', 'Front desk', $2)",
    },
    {
      table: 'platform.tenant_operator_access_location',
      entity: 'operator_access_locations',
      type: 'operator_access_location',
      added: 'operator_access.location_added',
      removed: 'operator_access.location_removed',
      cleared: null,
      code: 'operator_locations',
      insert:
        "insert into platform.tenant_operator_access_location (tenant_id, label, created_at) values ($1, 'office_9', $2)",
    },
  ];
  it.each(LISTS)(
    '$entity: a list that was changed after the export and then lost comes back without what the clinic took off; only one that was emptied stays empty, and the operator is told which',
    async (l) => {
      const s = await world(`lost-${l.code.slice(0, 2)}`);
      await everyEntity(s);
      const e = await takeExport(s);
      const all = await rows(l.table, s.tenantId);
      const ids = all.map((r) => r.id as string);
      const first = ids[0] as string;
      const load = async () => {
        await maintenance(s.tenantId);
        return restore(s, e);
      };
      // one more entry, one entry less (a branch that closed), then everything is lost
      const later = uuidv7();
      await audited(s, l.added, l.type, later, { entries_after: 4 });
      await audited(s, l.removed, l.type, first, { entries_after: 3 });
      await lose(s.tenantId, l.table);
      for (const run of [1, 2]) {
        const report = await load();
        expect(await rows(l.table, s.tenantId), `run ${run}`).toEqual(all.filter((r) => r.id !== first));
        expect(report.leftOut[l.entity], `run ${run}`).toBe(1);
        expect(report.attention[`${l.code}_added_missing`], `run ${run}`).toEqual({ count: 1, ids: [later] });
        for (const what of ['removed_back', 'empty', 'differs', 'lost'])
          expect(report.attention).not.toHaveProperty(`${l.code}_${what}`);
      }
      // taken off and added again: the newest change decides
      await audited(s, l.added, l.type, first, { entries_after: 4 });
      await lose(s.tenantId, l.table);
      const added = await load();
      expect(await rows(l.table, s.tenantId)).toEqual(all);
      expect(added.attention[`${l.code}_added_missing`]).toEqual({ count: 1, ids: [later] });
      expect(added.attention).not.toHaveProperty(`${l.code}_removed_back`);

      // emptied, filled again, lost: not empty on purpose, but the clinic had taken off every entry of the export
      if (l.cleared) await audited(s, l.cleared, 'tenant', s.tenantId, { entries_removed: 4 });
      else
        for (const [n, id] of [...ids, later].entries())
          await audited(s, l.removed, l.type, id, { entries_after: 3 - n });
      const last = uuidv7();
      await audited(s, l.added, l.type, last, { entries_after: 1 });
      await lose(s.tenantId, l.table);
      for (const run of [1, 2]) {
        const again = await load();
        expect(await rows(l.table, s.tenantId), `run ${run}`).toEqual(all);
        expect(again.attention[`${l.code}_added_missing`], `run ${run}`).toEqual({ count: 1, ids: [last] });
        expect([...(again.attention[`${l.code}_removed_back`]?.ids ?? [])].sort(), `run ${run}`).toEqual(
          [...ids].sort(),
        );
      }
      // emptied and left so
      if (l.cleared) await audited(s, l.cleared, 'tenant', s.tenantId, { entries_removed: 1 });
      else await audited(s, l.removed, l.type, last, { entries_after: 0 });
      await lose(s.tenantId, l.table);
      const off = await load();
      expect(await rows(l.table, s.tenantId)).toEqual([]);
      expect(off.attention[`${l.code}_empty`]?.count).toBe(3);
      expect(checkLines(off.attention).join('\n')).toMatch(/EMPTY.*from any (address|place)/);
    },
    60_000,
  );

  it.each(LISTS)(
    '$entity: a list made after an export that held none, and then lost, is named on every run, in place and in a move',
    async (l) => {
      const s = await world(`none-${l.code.slice(0, 2)}`);
      await everyEntity(s);
      await lose(s.tenantId, l.table);
      const e = await takeExport(s);
      const code = `${l.code}_lost`;
      const load = async () => {
        await maintenance(s.tenantId);
        return restore(s, e);
      };
      const none = (report: RestoreReport) =>
        expect(Object.keys(report.attention).filter((k) => k.startsWith(l.code))).toEqual([]);
      none(await load());

      const later = uuidv7();
      await audited(s, l.added, l.type, later, { entries_after: 1 });
      for (const run of [1, 2]) {
        const report = await load();
        expect(report.attention[code], `run ${run}`).toEqual({ count: 1, ids: [later] });
        expect(checkLines(report.attention).join('\n')).toMatch(/EMPTY.*Enter it again before the reopening/);
      }
      // the audit log of the old clinic knows it, the one of the new clinic does not
      const to = (await emptyTarget(`none-${l.code.slice(0, 2)}`)).tenantId;
      await maintenance(to);
      for (const run of [1, 2])
        expect((await move(s, e, to)).attention[code], `move, run ${run}`).toEqual({
          count: 1,
          ids: [later],
        });
      expect(await rows(l.table, to)).toEqual([]);
    },
    60_000,
  );

  it.each(LISTS)(
    '$entity: made after an export that held none: no line while the list is there, and none when the clinic emptied it itself',
    async (l) => {
      const s = await world(`kept-${l.code.slice(0, 2)}`);
      await everyEntity(s);
      await lose(s.tenantId, l.table);
      const e = await takeExport(s);
      await root.query(l.insert, [s.tenantId, clock.now()]);
      const id = await idOf(l.table, s.tenantId);
      await audited(s, l.added, l.type, id, { entries_after: 1 });
      const codes = async () => {
        await maintenance(s.tenantId);
        return Object.keys((await restore(s, e)).attention).filter((k) => k.startsWith(l.code));
      };
      expect(await codes()).toEqual([]);
      expect(await rows(l.table, s.tenantId)).toHaveLength(1);
      await lose(s.tenantId, l.table);
      await audited(s, l.removed, l.type, id, { entries_after: 0 });
      expect(await codes()).toEqual([]);
    },
    60_000,
  );

  it('a sign-in rule chosen after the export and then lost is named on every run, in place and in a move; nothing writes it', async () => {
    const s = await world('rule-lost');
    await everyEntity(s);
    await lose(s.tenantId, POLICY);
    const without = await takeExport(s);
    const load = async (e: Taken) => {
      await maintenance(s.tenantId);
      return restore(s, e);
    };
    expect(Object.keys((await load(without)).attention).filter((k) => k.startsWith('sign_in'))).toEqual([]);

    await audited(s, 'sign_in_policy.changed', 'sign_in_policy', null, {
      previous: [],
      selected: ['passkey'],
    });
    for (const run of [1, 2]) {
      const report = await load(without);
      expect(report.attention.sign_in_policy_lost, `run ${run}`).toEqual({ count: 1, ids: [] });
      expect(await methods(s)).toEqual([]);
      expect(checkLines(report.attention).join('\n')).toMatch(/NO sign-in rule here/);
    }
    const to = (await emptyTarget('rule-lost')).tenantId;
    await maintenance(to);
    for (const run of [1, 2])
      expect((await move(s, without, to)).attention.sign_in_policy_lost, `move, run ${run}`).toEqual({
        count: 1,
        ids: [],
      });
    expect(await rows(POLICY, to)).toEqual([]);
  }, 60_000);

  it('the clinic went back to the code by e-mail, which needs no row: nothing is lost and nothing is said (M12-06b)', async () => {
    const s = await world('rule-email');
    await everyEntity(s);
    await lose(s.tenantId, POLICY);
    const without = await takeExport(s);
    await audited(s, 'sign_in_policy.changed', 'sign_in_policy', null, {
      previous: ['totp'],
      selected: ['email_otp'],
    });
    await maintenance(s.tenantId);
    const report = await restore(s, without);
    expect(Object.keys(report.attention).filter((k) => k.startsWith('sign_in'))).toEqual([]);
    expect(await methods(s)).toEqual([]);
  }, 60_000);

  it('an export with an older sign-in rule brings that one back and says that the clinic chose another one since', async () => {
    const s = await world('rule-older');
    await everyEntity(s);
    const e = await takeExport(s);
    await audited(s, 'sign_in_policy.changed', 'sign_in_policy', null, {
      previous: ['totp'],
      selected: ['passkey'],
    });
    await lose(s.tenantId, POLICY);
    await maintenance(s.tenantId);
    for (const run of [1, 2]) {
      const report = await restore(s, e);
      expect(await methods(s)).toEqual([['totp']]);
      expect(report.attention.sign_in_policy_older, `run ${run}`).toEqual({ count: 1, ids: [] });
      expect(report.attention).not.toHaveProperty('sign_in_policy_lost');
    }
    // the rule that is live is the one the clinic chose last
    await root.query(`update ${POLICY} set required_methods = '{passkey}' where tenant_id = $1`, [
      s.tenantId,
    ]);
    const live = await restore(s, e);
    expect(live.attention).not.toHaveProperty('sign_in_policy_older');
    expect(live.attention.sign_in_policy_differs?.count).toBe(1);
  }, 60_000);

  it("a Location's own language, holidays and hours win over those of its country, in place and in a move; an export without them gets those of the country", async () => {
    const LOCALE = 'platform.location_locale';
    const s = await world('locale');
    await everyEntity(s);
    const loc = await idOf('platform.location', s.tenantId);
    // what the clinic chose; the country has another value
    await root.query(
      `update ${LOCALE} set settings = settings || '{"synthetic_choice": "own"}'::jsonb, pack_version = 77 where tenant_id = $1 and location_id = $2`,
      [s.tenantId, loc],
    );
    const own = await rows(LOCALE, s.tenantId);
    const e = await takeExport(s);
    const older = await asFormat4(s);
    await maintenance(s.tenantId);
    const versions = async (tenantId: string) =>
      (await rows(LOCALE, tenantId)).filter((r) => r.location_id === loc).map((r) => r.pack_version);

    // lost with its Location, as in a disaster
    for (const table of [LOCALE, 'platform.location']) await lose(s.tenantId, table);
    for (const run of [1, 2]) {
      await restore(s, e);
      expect(await rows(LOCALE, s.tenantId), `in place, run ${run}`).toEqual(own);
    }
    // an export that does not hold them
    for (const table of [LOCALE, 'platform.location']) await lose(s.tenantId, table);
    await restore(s, older);
    expect(await rows(LOCALE, s.tenantId)).toHaveLength(own.length);
    expect(await versions(s.tenantId)).not.toEqual(['77']);

    const to = (await emptyTarget('locale')).tenantId;
    await maintenance(to);
    const before = await rows(LOCALE, to);
    for (const run of [1, 2]) {
      await move(s, e, to);
      const there = (await rows(LOCALE, to)).filter(
        (r) => !before.some((b) => b.location_id === r.location_id),
      );
      expect(there, `move, run ${run}`).toEqual(own);
    }
  }, 60_000);

  it('a parameter value outside the limits of today is listed and not loaded; one inside them is', async () => {
    const s = await world('limits');
    await everyEntity(s);
    const KEY = 'inquiry.inactivity_days';
    // allowed when it was set; the limits of today are 30 to 180. And a key no code knows any more
    await root.query(
      `insert into platform.parameter_version (tenant_id, key, version, value, min_value, max_value, effective_from, mode, set_by_membership, set_at)
       values ($1, $4, 4, 300, 7, 365, $2, 'forward', $3, $2), ($1, 'synthetic.gone', 1, 5, 1, 90, $2, 'forward', $3, $2)`,
      [s.tenantId, clock.now(), s.membershipId, KEY],
    );
    const e = await takeExport(s);
    await lose(s.tenantId, 'platform.parameter_version');
    await maintenance(s.tenantId);
    for (const run of [1, 2]) {
      const report = await restore(s, e);
      const held = await rows('platform.parameter_version', s.tenantId);
      expect(
        held.map((r) => [r.key, r.value]),
        `run ${run}`,
      ).toEqual([40, 50, 60].map((v) => [KEY, v]));
      const listed = report.attention.parameter_out_of_bounds;
      expect({ ...listed, ids: [...(listed?.ids ?? [])].sort() }, `run ${run}`).toEqual({
        count: 2,
        ids: [KEY, 'synthetic.gone'],
      });
      expect(report.attention).not.toHaveProperty('parameter_differs');
      expect(report.leftOut.parameter_versions).toBe(2);
    }
  }, 60_000);

  it('a move into a clinic whose new text fields count as health data keeps that, and says that the old clinic had chosen otherwise', async () => {
    const s = await world('fields');
    await everyEntity(s);
    const DEFAULT = 'platform.field_settings';
    await root.query(`update ${DEFAULT} set free_text_default = 'normal' where tenant_id = $1`, [s.tenantId]);
    const e = await takeExport(s);
    await maintenance(s.tenantId);
    const to = (await emptyTarget('fields')).tenantId;
    await root.query(`update ${DEFAULT} set free_text_default = 'health' where tenant_id = $1`, [to]);
    await maintenance(to);
    const report = await move(s, e, to);
    expect((await rows(DEFAULT, to))[0]?.free_text_default).toBe('health');
    expect(report.attention.field_default_stricter).toEqual({ count: 1, ids: [] });
    expect(report.attention).not.toHaveProperty('field_default_differs');
  }, 60_000);

  it('a parameter, a saved view and the default of new fields: a newer choice stays, what was lost comes back', async () => {
    const s = await world('choices');
    await everyEntity(s);
    await root.query("update platform.field_settings set free_text_default = 'health' where tenant_id = $1", [
      s.tenantId,
    ]);
    const e = await takeExport(s);
    const PARAMETER = 'platform.parameter_version';
    const highest = async () =>
      (
        await root.query(
          `select version, value from ${PARAMETER} where tenant_id = $1 and key = 'inquiry.inactivity_days' order by version desc limit 1`,
          [s.tenantId],
        )
      ).rows[0];
    const load = async () => {
      await maintenance(s.tenantId);
      return restore(s, e);
    };
    await lose(s.tenantId, PARAMETER, "key = 'inquiry.inactivity_days' and version > 1");
    await lose(s.tenantId, 'platform.saved_view');
    await root.query("update platform.field_settings set free_text_default = 'normal' where tenant_id = $1", [
      s.tenantId,
    ]);
    const first = await load();
    expect(await highest()).toEqual({ version: 3, value: 60 });
    expect(await rows('platform.saved_view', s.tenantId)).toHaveLength(3);
    expect(first.attention).not.toHaveProperty('parameter_differs');
    expect(first.attention.field_default_differs?.count).toBe(1);
    expect((await rows('platform.field_settings', s.tenantId))[0]?.free_text_default).toBe('normal');

    // after a loss somebody chose 77 days: the export's higher version must not overrule it
    await lose(s.tenantId, PARAMETER, "key = 'inquiry.inactivity_days' and version > 1");
    await root.query(
      `insert into ${PARAMETER} (tenant_id, key, version, value, min_value, max_value, effective_from, mode, set_by_membership, set_at)
       values ($1, 'inquiry.inactivity_days', 2, 77, 30, 180, $2, 'forward', $3, $2)`,
      [s.tenantId, inDays(0, 1), s.membershipId],
    );
    const view = await idOf('platform.saved_view', s.tenantId);
    await lose(s.tenantId, 'platform.saved_view');
    await audited(s, 'saved_view.deleted', 'saved_view', view);
    for (const _ of [1, 2]) {
      const report = await load();
      expect(await highest()).toEqual({ version: 2, value: 77 });
      expect(report.attention.parameter_differs).toEqual({ count: 1, ids: ['inquiry.inactivity_days'] });
      // the two that were only lost come back, the deleted one does not
      const views = (await rows('platform.saved_view', s.tenantId)).map((x) => x.id);
      expect(views).toHaveLength(2);
      expect(views).not.toContain(view);
    }
  }, 60_000);
});

// ==========================================================================================================================
describe('an export of format 4', () => {
  /** a new export without what format 5 added */
  it('still loads and names what it does not hold; a doctor with a type stays behind, as the runbook says', async () => {
    const s = await world('older');
    await everyEntity(s);
    const doctor = await typedDoctor(s);
    const coming = await book(s.tenantId, doctor, inDays(2));
    const e = await asFormat4(s);
    const { to, report } = await moved(s, e, 'older');
    const loaded = NEW.filter((x) => RESTORE_SINKS.some((k) => k.entity === x));
    expect([...report.notInExport].sort()).toEqual([...loaded].sort());
    expect(await rows('platform.booking', to)).toHaveLength(4);
    expect(await rows('platform.booking_resource', to)).toEqual([]);
    expect(await idOf('platform.bookable_resource', to, `id = '${doctor}'`)).toBeUndefined();
    expect(report.missingReferences.bookable_resources).toBe(1);
    expect(report.attention.resource_type_missing).toEqual({ count: 1, ids: [doctor] });
    expect(report.attention.visit_without_slot).toEqual({ count: 1, ids: [coming] });
    const lines = checkLines(report.attention).join('\n');
    expect(lines).toMatch(/does not hold their type.*: 1\n/);
    expect(lines).toMatch(/coming visits without a time slot.*: 1\n/);
  }, 60_000);

  it('a move: the sign-in rule and the lists it does not hold are named from its own audit entries, on every run', async () => {
    const s = await world('older-rules');
    await everyEntity(s);
    const [ip, place] = [uuidv7(), uuidv7()];
    await audited(s, 'security.ip_allowlist.added', 'ip_allowlist_entry', ip, { entries_after: 1 });
    await audited(s, 'operator_access.location_added', 'operator_access_location', place, {
      entries_after: 1,
    });
    await audited(s, 'sign_in_policy.changed', 'sign_in_policy', null, { previous: [], selected: ['totp'] });
    const e = await asFormat4(s);
    await maintenance(s.tenantId);
    const to = (await emptyTarget('older-rules')).tenantId;
    await maintenance(to);
    for (const run of [1, 2]) {
      const { attention } = await move(s, e, to);
      expect(attention.ip_list_lost, `run ${run}`).toEqual({ count: 1, ids: [ip] });
      expect(attention.operator_locations_lost, `run ${run}`).toEqual({ count: 1, ids: [place] });
      expect(attention.sign_in_policy_lost, `run ${run}`).toEqual({ count: 1, ids: [] });
    }
  }, 60_000);

  it('in place: a lost visit comes back without its slot and is listed on every run; one that was not lost keeps its slot and is not', async () => {
    const s = await world('older-place');
    await everyEntity(s);
    const doctor = await typedDoctor(s);
    const [lost, kept] = [
      await book(s.tenantId, doctor, inDays(2), { contactIds: s.contactIds.slice(0, 1) }),
      await book(s.tenantId, doctor, inDays(3), { contactIds: s.contactIds.slice(1, 2) }),
    ];
    const e = await asFormat4(s);
    await loseVisit(s.tenantId, lost);
    await maintenance(s.tenantId);
    for (const run of [1, 2]) {
      const report = await restore(s, e);
      expect(report.attention.visit_without_slot, `run ${run}`).toEqual({ count: 1, ids: [lost] });
      expect(report.attention).not.toHaveProperty('resource_type_missing');
    }
    expect(await slotOf(s.tenantId, lost)).toEqual([]);
    expect(await slotOf(s.tenantId, kept)).toEqual([{ active: true, overbooked: false, reason: null }]);
  }, 60_000);
});
