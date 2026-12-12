// M9-04: attendee-level `rebooked` for one seat of a group session (A4 gap (i), part 1; PADR-051; owner decision 3).
// Staff link a seat that was given up in an ongoing group session to the seat the same person took instead:
//   PATCH /v1/bookings/:id/attendees/:attendeeId   { "rebooked_attendee_id": "<the new seat>" }
// The link is stored on the leaving seat (`booking_attendee.rebooked_attendee_id`) and stamps `rebooked` on that seat
// only. The engine's `not_rebooked` guard keeps reading the code on a cancelled seat (A4 proof, M9-06 rewrites its
// stand-in write to use this route), so this file proves the route, the stored state, the refusals and the isolation.
// Rights: the route sits with the other attendee routes (a booking is managed per Location). The task text names
// `scheduling.manage`; every caller allowed here holds both `bookings.manage` and `scheduling.manage`, every refused
// one holds neither, so these tests hold whichever of the two the builder checks.
// Real PostgreSQL 18 over HTTP. Synthetic data only. Clock reads Friday 2026-11-13; Asia/Dubai is UTC+4 all year.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { createExternalBooking, updateExternalBooking } from '../src/platform/booking/external.ts';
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

let t: TestDb;
let api: ApiHarness;
let A: Tenant;
let B: Tenant;
let keys: IdentityKeys;
let loc: string;
let loc2: string;
let locB: string;
let front: string; // bookings + scheduling manage, contacts, tenant-wide
let viewer: string; // bookings.view only
let scoped: string; // manage at loc2 only
let nobody: string;
let adminB: string;
let groupSvc: string; // capacity 3
let soloSvc: string; // capacity 1
let groupSvcB: string;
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

let seq = 0;
async function member(tenantId: string, perms: string[], label: string, locationId?: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tenantId, m.membershipId, api.clock.now(), perms);
}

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
  A = await makeTenant(t.db, 'Rebook A', 'AE');
  B = await makeTenant(t.db, 'Rebook B', 'AE');
  loc = A.locationIds[0] as string;
  locB = B.locationIds[0] as string;
  const hours = (db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db'], ids: string[]) =>
    db
      .insertInto('platform.location_opening_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].flatMap((d) =>
          ids.map((l) => ({ location_id: l, weekday: d, opens_at: '09:00', closes_at: '17:00' })),
        ),
      )
      .execute();
  const service = async (
    db: Parameters<Parameters<typeof t.db.withTenant>[1]>[0]['db'],
    name: string,
    cap: number,
  ) =>
    (
      await db
        .insertInto('platform.booking_service')
        .values({
          name,
          duration_minutes: 30,
          group_capacity: cap,
          buffer_before_min: 0,
          buffer_after_min: 0,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  await t.db.withTenant(A.tenantId, async ({ db }) => {
    loc2 = (
      await db
        .insertInto('platform.location')
        .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    await hours(db, [loc, loc2]);
    groupSvc = await service(db, 'Group', 3);
    soloSvc = await service(db, 'Solo', 1);
  });
  await t.db.withTenant(B.tenantId, async ({ db }) => {
    await hours(db, [locB]);
    groupSvcB = await service(db, 'Group B', 3);
  });
  front = await member(A.tenantId, FRONT, 'front');
  viewer = await member(A.tenantId, ['scheduling.view', 'bookings.view', 'contacts.view'], 'viewer');
  scoped = await member(A.tenantId, FRONT, 'scoped', loc2);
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
const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+04:00`;

const chair = (tenant: Tenant, locationId: string): Promise<string> =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name: `Chair ${++seq}`, location_id: locationId, updated_at: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.resource_working_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          resource_id: r.id,
          location_id: locationId,
          weekday: d,
          starts_at: '09:00',
          ends_at: '17:00',
        })),
      )
      .execute();
    return r.id;
  });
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

/** books a visit and returns its detail as a GET shows it (attendees in id order) */
async function visit(o: {
  cookie?: string;
  tenant?: Tenant;
  locationId?: string;
  serviceId?: string;
  contacts: string[];
  day?: string;
}): Promise<Json> {
  const cookie = o.cookie ?? front;
  const tenant = o.tenant ?? A;
  const locationId = o.locationId ?? loc;
  const w = await ok(
    await send('POST', cookie, '/v1/bookings', {
      location_id: locationId,
      service_id: o.serviceId ?? groupSvc,
      starts_at: at(o.day ?? '2026-12-09', '10:00'),
      resource_ids: [await chair(tenant, locationId)],
      contact_ids: o.contacts,
    }),
    201,
  );
  return ok(await get(cookie, `/v1/bookings/${w.id}`), 200);
}
const seatOfContact = (b: Json, contactId: string): string =>
  b.attendees.find((a: Json) => a.contact_id === contactId).id;

/** a group session of three people (x leaves, y and z stay) and x's new seat in another visit */
async function scene(day = '2026-12-09') {
  const [x, y, z] = [
    await contactOf(front, loc),
    await contactOf(front, loc),
    await contactOf(front, loc),
  ] as [string, string, string];
  const session = await visit({ contacts: [x, y, z], day });
  const moved = await visit({ contacts: [x], serviceId: soloSvc, day: '2026-12-16' });
  const seats = {
    x: seatOfContact(session, x),
    y: seatOfContact(session, y),
    z: seatOfContact(session, z),
    xNew: seatOfContact(moved, x),
  };
  return { x, y, z, session: session.id as string, moved: moved.id as string, seats };
}
const leave = async (bookingId: string, seatId: string) =>
  ok(await send('POST', front, `/v1/bookings/${bookingId}/attendees/${seatId}/cancel`), 200);
const link = (cookie: string, bookingId: string, seatId: string, body: unknown) =>
  send('PATCH', cookie, `/v1/bookings/${bookingId}/attendees/${seatId}`, body);

/** read straight from the table: the stored link and code, whatever the API shows */
const stored = (tenant: Tenant, seatId: string) =>
  t.db.withTenant(tenant.tenantId, async (tx) => {
    const r = await sql<{ status: string; code: string | null; link: string | null }>`
      select status, cancel_reason_code as code, rebooked_attendee_id as link
        from platform.booking_attendee where id = ${seatId}`.execute(tx.db);
    return r.rows[0] as { status: string; code: string | null; link: string | null };
  });
const auditCount = (tenant: Tenant, bookingId: string) =>
  t.db.withTenant(
    tenant.tenantId,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.audit_log')
          .select('action')
          .where('entity_id', '=', bookingId)
          .execute()
      ).length,
  );

describe('M9-04 link one seat to its replacement', () => {
  it('links the seat that left to the new seat: only that seat is stamped `rebooked`, the other seats of the session are untouched', async () => {
    const s = await scene();
    await leave(s.session, s.seats.x);
    const res = await link(front, s.session, s.seats.x, { rebooked_attendee_id: s.seats.xNew });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await stored(A, s.seats.x)).toEqual({ status: 'cancelled', code: 'rebooked', link: s.seats.xNew });
    // the others in the same session: still booked, no code, no link; the visit goes on
    expect(await stored(A, s.seats.y)).toEqual({ status: 'booked', code: null, link: null });
    expect(await stored(A, s.seats.z)).toEqual({ status: 'booked', code: null, link: null });
    // the new seat is not changed by being named
    expect(await stored(A, s.seats.xNew)).toEqual({ status: 'booked', code: null, link: null });
    const detail = await ok(await get(front, `/v1/bookings/${s.session}`), 200);
    expect(detail.status).toBe('booked');
    expect(detail.attendees.find((a: Json) => a.id === s.seats.x).cancel_reason_code).toBe('rebooked');
  });

  it('is audited once, as an update of the booking, naming the seat and holding no free text', async () => {
    const s = await scene('2026-12-10');
    await leave(s.session, s.seats.x);
    const before = await auditCount(A, s.session);
    await ok(await link(front, s.session, s.seats.x, { rebooked_attendee_id: s.seats.xNew }), 200);
    expect(await auditCount(A, s.session)).toBe(before + 1);
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('entity_id', '=', s.session)
        .orderBy('id', 'desc')
        .limit(1)
        .execute(),
    );
    const row = rows[0] as { action: string; data: Json };
    expect(row.action).toMatch(/rebook/);
    expect(row.data).toMatchObject({ attendee_id: s.seats.x });
    // like the other attendee audits: the seat id, never a person's id or a name
    expect(JSON.stringify(row.data)).not.toContain(s.x);
    expect(JSON.stringify(row.data)).not.toContain('Synthetic Person');
  });

  it('naming the same new seat again changes nothing; a link that lost its code is stamped again (audited); adding the person back clears code and link together', async () => {
    const s = await scene('2026-12-14');
    await leave(s.session, s.seats.x);
    const body = { rebooked_attendee_id: s.seats.xNew };
    const linked = { status: 'cancelled', code: 'rebooked', link: s.seats.xNew };
    const before = await auditCount(A, s.session);
    await ok(await link(front, s.session, s.seats.x, body), 200);
    expect(await auditCount(A, s.session)).toBe(before + 1);
    // 1. the same link again: 200, nothing written, nothing audited
    await ok(await link(front, s.session, s.seats.x, body), 200);
    expect(await auditCount(A, s.session)).toBe(before + 1);
    expect(await stored(A, s.seats.x)).toEqual(linked);
    // 2. a link left behind without its code (an older build cleared only the code): the same link stamps it again,
    // and that write is audited (the engine's not_rebooked guard reads the code, not the link)
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update platform.booking_attendee set cancel_reason_code = null where id = ${s.seats.x}`.execute(
        tx.db,
      ),
    );
    expect(await stored(A, s.seats.x)).toEqual({ status: 'cancelled', code: null, link: s.seats.xNew });
    await ok(await link(front, s.session, s.seats.x, body), 200);
    expect(await stored(A, s.seats.x)).toEqual(linked);
    expect(await auditCount(A, s.session)).toBe(before + 2);
    // 3. the person comes back to the session: the seat is live again, with neither the code nor the link
    await ok(await send('POST', front, `/v1/bookings/${s.session}/attendees`, { contact_id: s.x }), 201);
    expect(await stored(A, s.seats.x)).toEqual({ status: 'booked', code: null, link: null });
  });

  it("refuses a link that makes no sense, and stores nothing: itself, a seat still held, a cancelled new seat, someone else's seat, a body that sets the code directly", async () => {
    const s = await scene('2026-12-11');
    const url = (seat: string) => `/v1/bookings/${s.session}/attendees/${seat}`;
    const refused = async (res: Response, label: string) => {
      const text = await res.text();
      expect({ label, status: res.status, code: JSON.parse(text).code }).toEqual({
        label,
        status: 400,
        code: 'bad_request',
      });
    };
    // the seat has not been given up yet: nothing to link (the whole-booking link needs a cancelled booking too)
    await refused(
      await send('PATCH', front, url(s.seats.x), { rebooked_attendee_id: s.seats.xNew }),
      'still held',
    );
    await leave(s.session, s.seats.x);
    await refused(await send('PATCH', front, url(s.seats.x), { rebooked_attendee_id: s.seats.x }), 'itself');
    // y's seat is a different person's: moving x to y's seat would silence a message that y is owed
    await refused(
      await send('PATCH', front, url(s.seats.x), { rebooked_attendee_id: s.seats.y }),
      'other person',
    );
    // the new seat must be live: cancel its whole visit (the last person of a booking cannot leave alone), then it is no replacement
    await ok(
      await send('POST', front, `/v1/bookings/${s.moved}/cancel`, { reason: 'Synthetic: visit cancelled' }),
      200,
    );
    await refused(
      await send('PATCH', front, url(s.seats.x), { rebooked_attendee_id: s.seats.xNew }),
      'cancelled new seat',
    );
    // the code is not settable by hand (only the link sets it), and an empty or unknown body is no change
    await refused(
      await send('PATCH', front, url(s.seats.x), { cancel_reason_code: 'rebooked' }),
      'code by hand',
    );
    await refused(await send('PATCH', front, url(s.seats.x), {}), 'empty body');
    // nothing was stored by any of them
    expect(await stored(A, s.seats.x)).toEqual({ status: 'cancelled', code: null, link: null });
    expect(await stored(A, s.seats.y)).toEqual({ status: 'booked', code: null, link: null });
  });
});

describe('M9-04 isolation and rights', () => {
  it("another tenant's attendee can never be the replacement: it answers like an unknown seat, and the other tenant still has its own seats", async () => {
    const s = await scene('2026-12-12');
    await leave(s.session, s.seats.x);
    // tenant B has seats of its own, and links them itself (so the 404s below are not "B has no data")
    const [p, q] = [await contactOf(adminB, locB), await contactOf(adminB, locB)] as [string, string];
    const sessionB = await visit({
      cookie: adminB,
      tenant: B,
      locationId: locB,
      serviceId: groupSvcB,
      contacts: [p, q],
      day: '2026-12-12',
    });
    const [seatP, seatQ] = [seatOfContact(sessionB, p), seatOfContact(sessionB, q)] as [string, string];
    const movedB = await visit({
      cookie: adminB,
      tenant: B,
      locationId: locB,
      serviceId: groupSvcB,
      contacts: [p],
      day: '2026-12-17',
    });
    const seatPNew = seatOfContact(movedB, p);
    await ok(await send('POST', adminB, `/v1/bookings/${sessionB.id}/attendees/${seatP}/cancel`), 200);
    await ok(await link(adminB, sessionB.id, seatP, { rebooked_attendee_id: seatPNew }), 200);
    expect(await stored(B, seatP)).toMatchObject({ code: 'rebooked', link: seatPNew });

    // A names B's live seat q: 404, the same answer as an id that exists nowhere
    const foreign = await link(front, s.session, s.seats.x, { rebooked_attendee_id: seatQ });
    const nowhere = await link(front, s.session, s.seats.x, { rebooked_attendee_id: uuidv7() });
    const [fb, nb] = [await foreign.json(), await nowhere.json()] as [Json, Json];
    expect({ status: foreign.status, code: fb.code }).toEqual({ status: 404, code: 'not_found' });
    expect({ status: nowhere.status, code: nb.code }).toEqual({ status: 404, code: 'not_found' });
    expect(fb.title).toBe(nb.title);
    expect(fb.detail).toBe(nb.detail);
    expect(JSON.stringify(fb)).not.toContain(seatQ);
    expect(await stored(A, s.seats.x)).toEqual({ status: 'cancelled', code: null, link: null });
    expect(await stored(B, seatQ)).toEqual({ status: 'booked', code: null, link: null });

    // the database itself refuses it too, even for a write that skips the route: the key is (tenant_id, id), so B's
    // seat id is no seat in A (23503). A's own new seat in the same write is accepted (control), then put back.
    const direct = (target: string) =>
      t.db.withTenant(A.tenantId, async (tx) => {
        await sql`update platform.booking_attendee set rebooked_attendee_id = ${target} where id = ${s.seats.x}`.execute(
          tx.db,
        );
        await sql`update platform.booking_attendee set rebooked_attendee_id = null where id = ${s.seats.x}`.execute(
          tx.db,
        );
      });
    await expect(direct(seatQ)).rejects.toMatchObject({ code: '23503' });
    await direct(s.seats.xNew);
    expect(await stored(A, s.seats.x)).toEqual({ status: 'cancelled', code: null, link: null });

    // and the other way round: B cannot reach A's booking or seat by id
    for (const [bookingId, seatId] of [
      [s.session, s.seats.x],
      [sessionB.id, s.seats.x], // A's seat under B's own booking
    ] as const) {
      const res = await link(adminB, bookingId, seatId, { rebooked_attendee_id: seatPNew });
      expect(res.status).toBe(404);
    }
    expect(await stored(A, s.seats.x)).toMatchObject({ link: null, code: null });
    // a seat under a booking it does not belong to is unknown too, inside one tenant
    expect((await link(front, s.moved, s.seats.x, { rebooked_attendee_id: s.seats.xNew })).status).toBe(404);
  });

  it("needs the right to manage this booking: a viewer is refused, a caller with no booking rights is refused, a manager of another Location sees no such booking; a manager of the booking's own Location may", async () => {
    const s = await scene('2026-12-13');
    await leave(s.session, s.seats.x);
    const body = { rebooked_attendee_id: s.seats.xNew };
    expect((await link(viewer, s.session, s.seats.x, body)).status).toBe(403);
    expect((await link(nobody, s.session, s.seats.x, body)).status).toBe(403);
    // scoped manages loc2 only: loc's booking is not even visible to them (404, not a 403 that confirms it exists)
    expect((await link(scoped, s.session, s.seats.x, body)).status).toBe(404);
    expect(await stored(A, s.seats.x)).toEqual({ status: 'cancelled', code: null, link: null });
    // positive control at the Location the scoped manager does manage
    const [m, n] = [await contactOf(front, loc2), await contactOf(front, loc2)] as [string, string];
    const there = await visit({ locationId: loc2, contacts: [m, n], day: '2026-12-18' });
    const thereNew = await visit({ locationId: loc2, contacts: [m], serviceId: soloSvc, day: '2026-12-19' });
    const seatM = seatOfContact(there, m);
    await ok(await send('POST', scoped, `/v1/bookings/${there.id}/attendees/${seatM}/cancel`), 200);
    await ok(await link(scoped, there.id, seatM, { rebooked_attendee_id: seatOfContact(thereNew, m) }), 200);
    expect(await stored(A, seatM)).toMatchObject({ code: 'rebooked', link: seatOfContact(thereNew, m) });
  });

  it('a replacement seat at a Location the caller cannot see answers like an unknown seat (404, the same body), and the leaving seat is not changed', async () => {
    // the same person has a seat in a group session at loc2 (which `scoped` manages) and a live seat at loc (which not)
    const [m, n] = [await contactOf(front, loc2), await contactOf(front, loc2)] as [string, string];
    const there = await visit({ locationId: loc2, contacts: [m, n], day: '2026-12-20' });
    const hidden = await visit({ locationId: loc, contacts: [m], serviceId: soloSvc, day: '2026-12-21' });
    const seatM = seatOfContact(there, m);
    const seatAtLoc = seatOfContact(hidden, m);
    await ok(await send('POST', scoped, `/v1/bookings/${there.id}/attendees/${seatM}/cancel`), 200);
    const cantSee = await link(scoped, there.id, seatM, { rebooked_attendee_id: seatAtLoc });
    const unknown = await link(scoped, there.id, seatM, { rebooked_attendee_id: uuidv7() });
    const [cb, ub] = [await cantSee.json(), await unknown.json()] as [Json, Json];
    expect({ status: cantSee.status, code: cb.code }).toEqual({ status: 404, code: 'not_found' });
    expect({ status: unknown.status, code: ub.code }).toEqual({ status: 404, code: 'not_found' });
    expect(cb.title).toBe(ub.title);
    expect(cb.detail).toBe(ub.detail);
    expect(JSON.stringify(cb)).not.toContain(seatAtLoc);
    expect(await stored(A, seatM)).toEqual({ status: 'cancelled', code: null, link: null });
    expect(await stored(A, seatAtLoc)).toEqual({ status: 'booked', code: null, link: null });
    // the seat exists and is linkable by a caller who can see both Locations: the 404 above was about reach
    await ok(await link(front, there.id, seatM, { rebooked_attendee_id: seatAtLoc }), 200);
    expect(await stored(A, seatM)).toMatchObject({ code: 'rebooked', link: seatAtLoc });
  });

  it("still refuses the link on a Location bound to Unite (422 field_owned_by_external_system, nothing stored): M9-05's carve-out for cancel_reason_code does not open rebooked_attendee_id", async () => {
    // a Location whose bookings live in Unite, and two Unite appointments of one person: the first cancelled by Unite,
    // the second still booked. Everything the link checks holds (cancelled seat, same person, live new seat, the caller
    // sees both), so only the Unite ownership can refuse it: a carve-out that opened every body would answer 200 here.
    const locUnite = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const id = (
        await db
          .insertInto('platform.location')
          .values({ name: 'Unite clinic', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
      await db
        .insertInto('platform.location_booking_connection')
        .values({ location_id: id, provider: 'unite' })
        .execute();
      return id;
    });
    const x = await contactOf(front, locUnite);
    const uniteSeat = async (day: number, cancelled: boolean) => {
      const resourceId = await t.db.withTenant(A.tenantId, async ({ db }) =>
        db
          .insertInto('platform.bookable_resource')
          .values({ name: `Unite chair ${++seq}`, location_id: locUnite, updated_at: new Date() })
          .returning('id')
          .executeTakeFirstOrThrow()
          .then((r) => r.id),
      );
      const startsAt = new Date(Date.UTC(2026, 11, day, 6, 0, 0));
      const state = {
        locationId: locUnite,
        serviceId: groupSvc,
        resourceId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 30 * 60_000),
        bookingStatus: 'booked' as const,
        attendeeStatus: 'booked' as const,
      };
      const made = await t.db.withTenant(A.tenantId, (tx) => createExternalBooking(tx, { clock }, state, x));
      if (cancelled)
        await t.db.withTenant(A.tenantId, (tx) =>
          updateExternalBooking(tx, { clock }, made.bookingId, {
            ...state,
            bookingStatus: 'cancelled',
            attendeeStatus: 'cancelled',
          }),
        );
      return made;
    };
    const left = await uniteSeat(22, true);
    const taken = await uniteSeat(23, false);
    expect(await stored(A, left.attendeeId)).toEqual({ status: 'cancelled', code: null, link: null });
    const before = await auditCount(A, left.bookingId);

    const res = await link(front, left.bookingId, left.attendeeId, {
      rebooked_attendee_id: taken.attendeeId,
    });
    const text = await res.text();
    expect({ status: res.status, code: JSON.parse(text).code }, text).toEqual({
      status: 422,
      code: 'field_owned_by_external_system',
    });
    expect(await stored(A, left.attendeeId)).toEqual({ status: 'cancelled', code: null, link: null });
    expect(await stored(A, taken.attendeeId)).toEqual({ status: 'booked', code: null, link: null });
    expect(await auditCount(A, left.bookingId)).toBe(before);

    // control: on the same seat, M9-05's reason body is taken (200), so the 422 above was about the field, not the seat
    await ok(await link(front, left.bookingId, left.attendeeId, { cancel_reason_code: 'patient' }), 200);
    expect(await stored(A, left.attendeeId)).toEqual({ status: 'cancelled', code: 'patient', link: null });
  });
});

describe('M9-04 contract', () => {
  it('the OpenAPI document describes PATCH /v1/bookings/{id}/attendees/{attendeeId} (an added operation; no new Problem code is needed)', () => {
    const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
      paths: Record<string, Record<string, Json>>;
    };
    const op = spec.paths['/v1/bookings/{id}/attendees/{attendeeId}']?.patch;
    expect(op, 'PATCH operation missing from api/openapi.yaml').toBeDefined();
    expect(JSON.stringify(op)).toContain('rebooked_attendee_id');
    expect(Object.keys(op.responses)).toEqual(expect.arrayContaining(['200', '400', '404']));
  });
});
