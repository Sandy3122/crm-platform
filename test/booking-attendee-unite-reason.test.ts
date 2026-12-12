// M9-05: a reason on a seat Unite cancelled (A4 gap (i), part 2; owner decision 4). Unite sends no cancellation reason,
// so a seat it cancels has `cancel_reason_code` null. Staff add the reason afterwards, on the same attendee route
// M9-04 added:
//   PATCH /v1/bookings/:id/attendees/:attendeeId   { "cancel_reason_code": "patient" | "clinic" }
// Rules these tests hold the route to:
//   * only a cancelled seat, and only one whose code is still null: a reason already there (`patient`, `clinic`, or
//     `rebooked` from a link) is never replaced (400 bad_request, nothing stored);
//   * staff may set `patient` or `clinic` only, never `rebooked` (the platform stamps that from a link);
//   * it works on a Location bound to Unite: the reason is the clinic's own note, not a field Unite owns, so this write
//     is the one exception to the 422 `field_owned_by_external_system` every other booking write answers there;
//   * a later Unite sync of the same booking never clears or replaces it while the seat stays cancelled (a sync that
//     reinstates the seat drops the code: the M6-04a rule "a code on a cancelled seat only", proven in
//     booking-cancel-reason.test.ts, and not changed here);
//   * rights and isolation as M9-04: manage rights on the booking's Location; another tenant's seat, a seat under
//     another booking and a booking at a Location the caller cannot see all answer 404.
// The Unite side is driven through the sync door (`createExternalBooking` / `updateExternalBooking`), as
// booking-cancel-reason.test.ts does. Real PostgreSQL 18 over HTTP. Synthetic data only. Clock: Friday 2026-11-13.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import {
  createExternalBooking,
  type ExternalBookingState,
  updateExternalBooking,
} from '../src/platform/booking/external.ts';
import { reservationExpireKind } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
type Db = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]['db'];

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc: string; // a Scheduling Location of A
let locUnite: string; // a Location of A whose bookings live in Unite
let locUniteB: string; // the same for B
let front: string; // bookings + scheduling manage, contacts, tenant-wide
let viewer: string; // bookings.view only
let scoped: string; // manage at `loc` only (not the Unite Location)
let uniteDesk: string; // manage at `locUnite` only
let nobody: string;
let adminB: string;
let svc: string;
let svcB: string;
const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const permissions = registerSchedulingPermissions(registerContactPermissions(platformPermissions()));
const FRONT = [
  'scheduling.view',
  'scheduling.manage',
  'bookings.view',
  'bookings.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
];
const MIN = 60_000;

let seq = 0;
async function member(tenantId: string, perms: string[], label: string, locationId?: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms);
}

const newLocation = (db: Db, name: string) =>
  db
    .insertInto('platform.location')
    .values({ name, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
    .returning('id')
    .executeTakeFirstOrThrow()
    .then((r) => r.id);
const bindToUnite = (db: Db, locationId: string) =>
  db
    .insertInto('platform.location_booking_connection')
    .values({ location_id: locationId, provider: 'unite' })
    .execute();
const service = (db: Db, name: string) =>
  db
    .insertInto('platform.booking_service')
    .values({
      name,
      duration_minutes: 30,
      group_capacity: 3,
      buffer_before_min: 0,
      buffer_after_min: 0,
      updated_at: new Date(),
    })
    .returning('id')
    .executeTakeFirstOrThrow()
    .then((r) => r.id);

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (s) => {
      registerContactRoutes(s.app, s.pipeline, { clock, registry, permissions });
      registerSchedulingRoutes(s.app, s.pipeline, {
        clock,
        registry,
        permissions,
        bus: new EventBus(registry, clock),
      });
    },
  });
  A = await makeTenant(t.db, 'Unite Reason A', 'AE');
  B = await makeTenant(t.db, 'Unite Reason B', 'AE');
  loc = A.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    locUnite = await newLocation(db, 'Unite clinic');
    await bindToUnite(db, locUnite);
    await db
      .insertInto('platform.location_opening_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          location_id: loc,
          weekday: d,
          opens_at: '09:00',
          closes_at: '17:00',
        })),
      )
      .execute();
    svc = await service(db, 'Checkup');
  });
  await t.db.withTenant(B.tenantId, async ({ db }) => {
    locUniteB = await newLocation(db, 'Unite clinic B');
    await bindToUnite(db, locUniteB);
    svcB = await service(db, 'Checkup B');
  });
  front = await member(A.tenantId, FRONT, 'front');
  viewer = await member(A.tenantId, ['scheduling.view', 'bookings.view', 'contacts.view'], 'viewer');
  scoped = await member(A.tenantId, FRONT, 'scoped', loc);
  uniteDesk = await member(A.tenantId, FRONT, 'unitedesk', locUnite);
  nobody = await member(A.tenantId, ['locations.view'], 'nobody');
  adminB = await member(B.tenantId, FRONT, 'adminb');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const send = (method: string, cookie: string, path: string, body?: unknown) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(cookie), redirect: 'manual' });
const ok = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
};
const refused = async (res: Response, label: string) => {
  const text = await res.text();
  expect({ label, status: res.status, code: JSON.parse(text).code }).toEqual({
    label,
    status: 400,
    code: 'bad_request',
  });
};
const reason = (cookie: string, bookingId: string, seatId: string, body: unknown) =>
  send('PATCH', cookie, `/v1/bookings/${bookingId}/attendees/${seatId}`, body);

const contactOf = async (cookie: string, locationId: string) =>
  (
    await ok(
      await send('POST', cookie, '/v1/contacts', {
        name: `Synthetic Person ${++seq}`,
        location_id: locationId,
      }),
      201,
    )
  ).id as string;

type UniteSeat = { bookingId: string; seatId: string; contactId: string; state: ExternalBookingState };

/**
 * An appointment the Unite sync brought in, on its own chair and day. `cancelled` (the default) has Unite cancel it
 * in a later poll, as a real cancellation arrives: booked first, then cancelled with no reason.
 */
async function uniteSeat(
  o: { tenant?: Tenant; cookie?: string; locationId?: string; serviceId?: string; cancelled?: boolean } = {},
): Promise<UniteSeat> {
  const tenant = o.tenant ?? A;
  const locationId = o.locationId ?? locUnite;
  const contactId = await contactOf(o.cookie ?? front, locationId);
  const n = ++seq;
  const resourceId = await t.db.withTenant(tenant.tenantId, async ({ db }) =>
    db
      .insertInto('platform.bookable_resource')
      .values({ name: `Unite chair ${n}`, location_id: locationId, updated_at: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  const startsAt = new Date(Date.UTC(2026, 11, 1, 6, 0, 0) + n * 24 * 60 * MIN);
  const state: ExternalBookingState = {
    locationId,
    serviceId: o.serviceId ?? svc,
    resourceId,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 30 * MIN),
    bookingStatus: 'booked',
    attendeeStatus: 'booked',
  };
  const made = await t.db.withTenant(tenant.tenantId, (tx) =>
    createExternalBooking(tx, { clock }, state, contactId),
  );
  let now = state;
  if (o.cancelled !== false) {
    now = { ...state, bookingStatus: 'cancelled', attendeeStatus: 'cancelled' };
    await t.db.withTenant(tenant.tenantId, (tx) => updateExternalBooking(tx, { clock }, made.bookingId, now));
  }
  return { bookingId: made.bookingId, seatId: made.attendeeId, contactId, state: now };
}
/** the next Unite poll reports this state for the booking */
const sync = (tenant: Tenant, bookingId: string, want: ExternalBookingState) =>
  t.db.withTenant(tenant.tenantId, (tx) => updateExternalBooking(tx, { clock }, bookingId, want));

/** read straight from the table, whatever the API shows */
const stored = (tenant: Tenant, seatId: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = await sql<{ status: string; code: string | null }>`
      select status, cancel_reason_code as code from platform.booking_attendee where id = ${seatId}`.execute(
      tx.db,
    );
    return r.rows[0] as { status: string; code: string | null };
  });
const audits = (tenant: Tenant, bookingId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db
      .selectFrom('platform.audit_log')
      .select(['action', 'data'])
      .where('entity_id', '=', bookingId)
      .orderBy('id', 'desc')
      .execute(),
  );

describe('M9-05 staff add a reason to a seat Unite cancelled', () => {
  it('Staff can add a reason to a Unite-origin cancelled attendee: 200, the code is stored and shown, audited once without personal data', async () => {
    const u = await uniteSeat();
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: null });
    const before = (await audits(A, u.bookingId)).length;
    await ok(await reason(front, u.bookingId, u.seatId, { cancel_reason_code: 'patient' }), 200);
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'patient' });
    const detail = await ok(await get(front, `/v1/bookings/${u.bookingId}`), 200);
    expect(detail.status).toBe('cancelled');
    expect(detail.attendees.find((a: Json) => a.id === u.seatId).cancel_reason_code).toBe('patient');
    // audited once, on the booking, naming the seat; never the person or a name
    const after = await audits(A, u.bookingId);
    expect(after.length).toBe(before + 1);
    const row = after[0] as { action: string; data: Json };
    expect(row.data).toMatchObject({ attendee_id: u.seatId });
    expect(JSON.stringify(row.data)).not.toContain(u.contactId);
    expect(JSON.stringify(row.data)).not.toContain('Synthetic Person');
    // and `clinic` is the other value staff may record
    const v = await uniteSeat();
    await ok(await reason(front, v.bookingId, v.seatId, { cancel_reason_code: 'clinic' }), 200);
    expect(await stored(A, v.seatId)).toEqual({ status: 'cancelled', code: 'clinic' });
  });

  it('a second Unite sync of the same booking does not erase it: the same cancelled state again, and a cancelled booking Unite moves, both keep the staff reason', async () => {
    const u = await uniteSeat();
    await ok(await reason(front, u.bookingId, u.seatId, { cancel_reason_code: 'clinic' }), 200);
    // 1. the next poll reports the same cancellation: a no-op
    await sync(A, u.bookingId, u.state);
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'clinic' });
    // 2. Unite changes the cancelled appointment's time (a real write on the booking, the seat stays cancelled)
    const moved = {
      ...u.state,
      startsAt: new Date(u.state.startsAt.getTime() + 60 * MIN),
      endsAt: new Date(u.state.endsAt.getTime() + 60 * MIN),
    };
    expect((await sync(A, u.bookingId, moved)).changed).toBe(true);
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'clinic' });
    // 3. and the route still refuses to replace it afterwards
    await refused(
      await reason(front, u.bookingId, u.seatId, { cancel_reason_code: 'patient' }),
      'after sync',
    );
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'clinic' });
  });

  it('the sync half on its own: a reason on a Unite-cancelled seat survives repeat polls (written directly, so this holds whatever the route does)', async () => {
    const u = await uniteSeat();
    const owner = await t.raw('postgres');
    await owner.query(`update platform.booking_attendee set cancel_reason_code = 'patient' where id = $1`, [
      u.seatId,
    ]);
    for (let i = 0; i < 3; i++) await sync(A, u.bookingId, u.state);
    await sync(A, u.bookingId, { ...u.state, endsAt: new Date(u.state.endsAt.getTime() + 15 * MIN) });
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'patient' });
  });

  it('The route refuses to change a reason that is not a Unite-origin cancel (no silent overwrite of a clinic-set one): 400 and the reason already there stays', async () => {
    // a. a seat the clinic itself cancelled with a reason, in its own calendar (Scheduling, not Unite)
    const [p, q] = [await contactOf(front, loc), await contactOf(front, loc)] as [string, string];
    const chair = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const c = await db
        .insertInto('platform.bookable_resource')
        .values({ name: `Chair ${++seq}`, location_id: loc, updated_at: new Date() })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('platform.resource_working_hours')
        .values(
          [1, 2, 3, 4, 5, 6, 7].map((d) => ({
            resource_id: c.id,
            location_id: loc,
            weekday: d,
            starts_at: '09:00',
            ends_at: '17:00',
          })),
        )
        .execute();
      return c.id;
    });
    const w = await ok(
      await send('POST', front, '/v1/bookings', {
        location_id: loc,
        service_id: svc,
        starts_at: '2026-12-09T10:00:00+04:00',
        resource_ids: [chair],
        contact_ids: [p, q],
      }),
      201,
    );
    const visit = await ok(await get(front, `/v1/bookings/${w.id}`), 200);
    const seatP = visit.attendees.find((a: Json) => a.contact_id === p).id as string;
    await ok(
      await send('POST', front, `/v1/bookings/${w.id}/attendees/${seatP}/cancel`, { reason_code: 'clinic' }),
      200,
    );
    await refused(await reason(front, w.id, seatP, { cancel_reason_code: 'patient' }), 'clinic-set reason');
    expect(await stored(A, seatP)).toEqual({ status: 'cancelled', code: 'clinic' });
    // b. `rebooked` (the platform's own stamp from a link) on a Unite seat is never replaced by a staff reason
    const r = await uniteSeat();
    const owner = await t.raw('postgres');
    await owner.query(`update platform.booking_attendee set cancel_reason_code = 'rebooked' where id = $1`, [
      r.seatId,
    ]);
    await refused(
      await reason(front, r.bookingId, r.seatId, { cancel_reason_code: 'patient' }),
      'rebooked stamp',
    );
    expect(await stored(A, r.seatId)).toEqual({ status: 'cancelled', code: 'rebooked' });
    // c. a reason staff already added to a Unite seat
    const u = await uniteSeat();
    await ok(await reason(front, u.bookingId, u.seatId, { cancel_reason_code: 'patient' }), 200);
    const auditsBefore = (await audits(A, u.bookingId)).length;
    await refused(
      await reason(front, u.bookingId, u.seatId, { cancel_reason_code: 'clinic' }),
      'staff reason',
    );
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'patient' });
    expect((await audits(A, u.bookingId)).length).toBe(auditsBefore);
  });

  it('refuses a reason on a seat that is not cancelled (booked, attended), and stores nothing; once Unite cancels it, the same body is taken', async () => {
    const live = await uniteSeat({ cancelled: false });
    // the refusal names the seat state (as M9-04's `not_cancelled`), not a body the route does not know
    const notCancelled = async (res: Response, label: string) => {
      const text = await res.text();
      const b = JSON.parse(text);
      expect({ label, status: res.status, code: b.code }, text).toEqual({
        label,
        status: 400,
        code: 'bad_request',
      });
      expect(JSON.stringify(b.errors ?? []), text).toContain('not_cancelled');
    };
    await notCancelled(
      await reason(front, live.bookingId, live.seatId, { cancel_reason_code: 'patient' }),
      'booked seat',
    );
    expect(await stored(A, live.seatId)).toEqual({ status: 'booked', code: null });
    // Unite reports the visit took place
    await sync(A, live.bookingId, { ...live.state, attendeeStatus: 'attended' });
    await notCancelled(
      await reason(front, live.bookingId, live.seatId, { cancel_reason_code: 'clinic' }),
      'attended seat',
    );
    expect(await stored(A, live.seatId)).toEqual({ status: 'attended', code: null });
    // the control: Unite then cancels it, and the same request is accepted
    await sync(A, live.bookingId, { ...live.state, bookingStatus: 'cancelled', attendeeStatus: 'cancelled' });
    await ok(await reason(front, live.bookingId, live.seatId, { cancel_reason_code: 'clinic' }), 200);
    expect(await stored(A, live.seatId)).toEqual({ status: 'cancelled', code: 'clinic' });
  });

  it('staff may set `patient` or `clinic` only: `rebooked` and any other value are refused, and the seat keeps no code', async () => {
    const u = await uniteSeat();
    for (const bad of ['rebooked', 'whim', '', null])
      await refused(
        await reason(front, u.bookingId, u.seatId, { cancel_reason_code: bad }),
        `code ${String(bad)}`,
      );
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: null });
    // the control: the same seat takes a staff value (so the refusals above were about the value)
    await ok(await reason(front, u.bookingId, u.seatId, { cancel_reason_code: 'clinic' }), 200);
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'clinic' });
  });
});

describe('M9-05 isolation and rights', () => {
  it("another tenant's attendee answers like an unknown one (404, the same body), and that tenant can set a reason on its own seat", async () => {
    const mine = await uniteSeat();
    const theirs = await uniteSeat({ tenant: B, cookie: adminB, locationId: locUniteB, serviceId: svcB });
    // B has data and the route works for B (so the 404s below are not "nothing to see")
    await ok(await reason(adminB, theirs.bookingId, theirs.seatId, { cancel_reason_code: 'patient' }), 200);
    expect(await stored(B, theirs.seatId)).toEqual({ status: 'cancelled', code: 'patient' });
    const other = await uniteSeat({ tenant: B, cookie: adminB, locationId: locUniteB, serviceId: svcB });

    // A names B's booking and seat, B's seat under A's own booking, and ids that exist nowhere
    const cross = await reason(front, other.bookingId, other.seatId, { cancel_reason_code: 'clinic' });
    const crossSeat = await reason(front, mine.bookingId, other.seatId, { cancel_reason_code: 'clinic' });
    const unknown = await reason(front, uuidv7(), uuidv7(), { cancel_reason_code: 'clinic' });
    const unknownSeat = await reason(front, mine.bookingId, uuidv7(), { cancel_reason_code: 'clinic' });
    const bodies = [] as Json[];
    for (const res of [cross, crossSeat, unknown, unknownSeat]) {
      const b = await res.json();
      expect({ status: res.status, code: b.code }).toEqual({ status: 404, code: 'not_found' });
      bodies.push(b);
    }
    for (const b of bodies.slice(1)) {
      expect(b.title).toBe(bodies[0].title);
      expect(b.detail).toBe(bodies[0].detail);
    }
    expect(JSON.stringify(bodies)).not.toContain(other.seatId);
    expect(await stored(B, other.seatId)).toEqual({ status: 'cancelled', code: null });
    expect(await stored(A, mine.seatId)).toEqual({ status: 'cancelled', code: null });
    // B cannot reach A's seat either
    expect(
      (await reason(adminB, mine.bookingId, mine.seatId, { cancel_reason_code: 'patient' })).status,
    ).toBe(404);
    // inside one tenant, a seat under a booking it does not belong to is unknown too
    const second = await uniteSeat();
    expect(
      (await reason(front, second.bookingId, mine.seatId, { cancel_reason_code: 'patient' })).status,
    ).toBe(404);
    expect(await stored(A, mine.seatId)).toEqual({ status: 'cancelled', code: null });
  });

  it("needs the right to manage this booking's Location: a viewer and a caller with no booking rights are refused (403), a manager of another Location sees no such booking (404); the Unite Location's own manager may", async () => {
    const u = await uniteSeat();
    const body = { cancel_reason_code: 'patient' };
    expect((await reason(viewer, u.bookingId, u.seatId, body)).status).toBe(403);
    expect((await reason(nobody, u.bookingId, u.seatId, body)).status).toBe(403);
    expect((await reason(scoped, u.bookingId, u.seatId, body)).status).toBe(404);
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: null });
    // positive control: a manager of the Unite Location only
    await ok(await reason(uniteDesk, u.bookingId, u.seatId, body), 200);
    expect(await stored(A, u.seatId)).toEqual({ status: 'cancelled', code: 'patient' });
  });
});

describe('M9-05 contract', () => {
  it('the OpenAPI PATCH /v1/bookings/{id}/attendees/{attendeeId} request body accepts cancel_reason_code (patient, clinic; not rebooked) next to rebooked_attendee_id', () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Json;
    const op = spec.paths['/v1/bookings/{id}/attendees/{attendeeId}']?.patch;
    expect(op, 'PATCH operation missing from api/openapi.yaml').toBeDefined();
    // the body schema with every local $ref resolved, so a named component counts as well as an inline one
    const resolve = (node: Json, depth = 0): Json => {
      if (depth > 8 || node === null || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map((n) => resolve(n, depth + 1));
      if (typeof node.$ref === 'string') {
        const target = node.$ref
          .replace(/^#\//, '')
          .split('/')
          .reduce((o: Json, k: string) => o?.[k], spec);
        return resolve(target, depth + 1);
      }
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, resolve(v, depth + 1)]));
    };
    const body = resolve(op.requestBody?.content?.['application/json']?.schema);
    const props = (s: Json): Record<string, Json> =>
      Object.assign(
        {},
        s?.properties ?? {},
        ...[...(s?.oneOf ?? []), ...(s?.anyOf ?? []), ...(s?.allOf ?? [])].map(props),
      );
    const fields = props(body);
    expect(Object.keys(fields)).toEqual(
      expect.arrayContaining(['rebooked_attendee_id', 'cancel_reason_code']),
    );
    const codes = JSON.stringify(fields.cancel_reason_code);
    expect(codes).toContain('"patient"');
    expect(codes).toContain('"clinic"');
    expect(codes).not.toContain('"rebooked"');
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '404']));
  });
});
