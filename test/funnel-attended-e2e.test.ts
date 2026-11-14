// "Attended" moves the funnel, end to end over HTTP (M2 review finding): a Lead's Inquiry, a booking made for the same
// Contact over POST /v1/bookings, the link POST /v1/inquiries/{id}/attendee-links, then the attendance routes
// (.../attendees/{id}/attended and /no-show). After the worker pools have run (events and rollup recomputes are
// processed by the workers, not in the request) the published read view `platform.rv_funnel_inquiry` and the stored
// `funnel_activity` rollup must show the step. The real wiring is used: the scheduling route emits `attendance.changed`
// on the one bus, reporting's consumer marks the keys dirty, the recompute rebuilds from the read views.
// Closed here: booked/attended counted once per Inquiry, from the platform clock, per Location and month, never for
// a no-show, never twice, never in another tenant. Not covered here: the multi-month split (A6 covers it), revenue,
// the referral_counts rollup, an external (Unite) Location (which refuses attendance, see booking-api).
// Synthetic data only. Dates: the clock reads Friday 2026-11-13 08:00Z; 2026-11-16 is a Monday; Asia/Dubai is UTC+4.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions, registerContactRoutes } from '../src/modules/contact/index.ts';
import { registerInquiryPermissions, registerInquiryRoutes } from '../src/modules/inquiry/index.ts';
import { registerSchedulingPermissions, registerSchedulingRoutes } from '../src/modules/scheduling/index.ts';
import { reservationExpireKind } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  REPORTING_POOL,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-11-13T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(
  registerSchedulingPermissions(registerContactPermissions(platformPermissions())),
);
const PERMS = [
  'scheduling.view',
  'bookings.view',
  'bookings.manage',
  'contacts.view',
  'contacts.manage',
  'locations.view',
  'inquiries.view',
  'inquiries.manage',
  'inquiry_settings.manage',
  'reports.view',
];
const NOV = '2026-11-01';

let t: TestDb;
let api: ApiHarness;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(reservationExpireKind(clock));
  const reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (s) => {
      registerContactRoutes(s.app, s.pipeline, { clock, registry, permissions });
      registerSchedulingRoutes(s.app, s.pipeline, { clock, registry, permissions, bus });
      registerInquiryRoutes(s.app, s.pipeline, { clock, registry, permissions, bus, reporting } as never);
    },
  });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- HTTP helpers -------------------------------------------------------------------------------------------------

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
const post = (cookie: string, path: string, body?: unknown) => send('POST', cookie, path, body);
const get = (cookie: string, path: string) =>
  fetch(`${api.base}${path}`, { ...withSession(cookie), redirect: 'manual' });
const ok = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
};
const notAllowedNow = async (res: Response) => {
  const b = await res.json();
  expect(res.status).toBe(400);
  expect(b.code).toBe('bad_request');
  expect((b.errors ?? []).map((e: { code: string }) => e.code)).toContain('not_allowed_now');
};
/** The test clock only moves forward: each step moves it a few minutes (all inside 2026-11-13, one month). */
const tick = (minutes: number) => clock.advance(minutes * 60_000);
const dubai = (day: string, hhmm: string) => `${day}T${hhmm}:00+04:00`;

// ---- the workers (events and rollup recomputes run here, not in the request) --------------------------------------

const poolB = () => new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'fe2e-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'fe2e-d' });
async function drainPool(p: () => WorkerPool): Promise<number> {
  let n = 0;
  for (let i = 0; i < 2000; i++) {
    const got = await p().runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('queue did not drain');
}
async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const n = (await drainPool(poolB)) + (await drainPool(poolD));
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
}

// ---- a tenant with a Scheduling-owned Location, one chair and one service -----------------------------------------

interface World {
  tenant: Tenant;
  location: string;
  cookie: string;
  service: string;
  chairs: string[];
}

async function world(label: string): Promise<World> {
  const tenant = await makeTenant(t.db, `Funnel E2E ${label}`, 'AE');
  const location = tenant.locationIds[0] as string;
  const { service } = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
    await db
      .insertInto('platform.location_opening_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          location_id: location,
          weekday: d,
          opens_at: '09:00',
          closes_at: '17:00',
        })),
      )
      .execute();
    const s = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${label}`, duration_minutes: 30, group_capacity: 1, updated_at: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { service: s.id };
  });
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    tenant.adminMembershipId as string,
    clock.now(),
    PERMS,
  );
  return { tenant, location, cookie, service, chairs: [] };
}

async function chair(w: World): Promise<string> {
  const id = await t.db.withTenant(w.tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name: `Chair ${++seq}`, location_id: w.location, updated_at: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.resource_working_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          resource_id: r.id,
          location_id: w.location,
          weekday: d,
          starts_at: '09:00',
          ends_at: '17:00',
        })),
      )
      .execute();
    return r.id;
  });
  w.chairs.push(id);
  return id;
}

/** A Lead: a Contact and an Inquiry for it, both over HTTP. */
async function lead(w: World): Promise<{ contactId: string; inquiryId: string }> {
  const c = await ok(
    await post(w.cookie, '/v1/contacts', { name: `Synthetic Lead ${++seq}`, location_id: w.location }),
    201,
  );
  const i = await ok(
    await post(w.cookie, '/v1/inquiries', { contact_id: c.id, location_id: w.location }),
    201,
  );
  return { contactId: c.id, inquiryId: i.id };
}

/** Books the Contact on a fresh chair over POST /v1/bookings; returns the booking and its attendee id. */
async function book(w: World, contactId: string, day: string, hhmm = '10:00') {
  const c = await chair(w);
  const made = await ok(
    await post(w.cookie, '/v1/bookings', {
      location_id: w.location,
      service_id: w.service,
      starts_at: dubai(day, hhmm),
      resource_ids: [c],
      contact_ids: [contactId],
    }),
    201,
  );
  const detail = await ok(await get(w.cookie, `/v1/bookings/${made.id}`), 200);
  expect(detail.attendees).toHaveLength(1);
  return { bookingId: made.id as string, attendeeId: detail.attendees[0].id as string };
}

const link = async (w: World, inquiryId: string, attendeeId: string) =>
  ok(
    await post(w.cookie, `/v1/inquiries/${inquiryId}/attendee-links`, {
      booking_attendee_id: attendeeId,
      method: 'exact',
    }),
    201,
  );
const attendance = (w: World, bookingId: string, attendeeId: string, step: 'attended' | 'no-show') =>
  post(w.cookie, `/v1/bookings/${bookingId}/attendees/${attendeeId}/${step}`);

// ---- what the funnel says ------------------------------------------------------------------------------------------

/** The published read view for one Inquiry (the live truth the rollup is rebuilt from). */
const viewOf = async (w: World, inquiryId: string) =>
  (
    await t.db.withTenant(
      w.tenant.tenantId,
      async (tx) =>
        (
          await sql<{
            booked_month: string | null;
            attended_month: string | null;
            first_booked_at: Date | null;
            first_attended_at: Date | null;
          }>`select booked_month::text as booked_month, attended_month::text as attended_month,
                  first_booked_at, first_attended_at
           from platform.rv_funnel_inquiry where inquiry_id = ${inquiryId}`.execute(tx.db)
        ).rows,
    )
  )[0];
/** The stored funnel_activity rollup of the tenant's Location and month: what dashboards read. */
const rollupOf = async (w: World, period = NOV) =>
  (
    await t.db.withTenant(
      w.tenant.tenantId,
      async (tx) =>
        (
          await sql<{ location_id: string; values: { inquiries: number; booked: number; attended: number } }>`
        select location_id, "values" from platform.rollup
        where kind = 'funnel_activity' and period = ${period}::date and location_id = ${w.location}`.execute(
            tx.db,
          )
        ).rows,
    )
  )[0]?.values;
const allRollupLocations = (w: World) =>
  t.db.withTenant(w.tenant.tenantId, async (tx) =>
    (
      await sql<{ location_id: string }>`
        select distinct location_id from platform.rollup where kind = 'funnel_activity'`.execute(tx.db)
    ).rows.map((r) => r.location_id),
  );

describe('funnel moves on attended', () => {
  it('a Lead is booked and linked: booked = 1, attended = 0; marking attended makes attended = 1, once, from the platform clock', async () => {
    tick(1);
    const w = await world('main');
    const l = await lead(w);
    const bk = await book(w, l.contactId, '2026-11-16');
    tick(5);
    await link(w, l.inquiryId, bk.attendeeId);
    await drain();

    // (1) booked, not attended: in the view and in the stored rollup
    const linkedAt = clock.now();
    expect(await viewOf(w, l.inquiryId)).toMatchObject({
      booked_month: NOV,
      attended_month: null,
      first_attended_at: null,
    });
    expect((await viewOf(w, l.inquiryId))?.first_booked_at?.toISOString()).toBe(linkedAt.toISOString());
    expect(await rollupOf(w)).toMatchObject({ inquiries: 1, booked: 1, attended: 0 });

    // (2) attended: the request answers at once; the stored rollup is rebuilt by the worker
    tick(5);
    const attendedAt = clock.now();
    const res = await ok(await attendance(w, bk.bookingId, bk.attendeeId, 'attended'), 200);
    expect(res.status).toBe('attended');
    expect(await viewOf(w, l.inquiryId)).toMatchObject({ attended_month: NOV });
    // before the worker has run, the stored rollup has not moved (so only the event path can move it)
    expect(await rollupOf(w)).toMatchObject({ booked: 1, attended: 0 });
    await drain();
    const after = await viewOf(w, l.inquiryId);
    expect(after).toMatchObject({ booked_month: NOV, attended_month: NOV });
    expect(after?.first_attended_at?.toISOString()).toBe(attendedAt.toISOString());
    expect(after?.first_booked_at?.toISOString()).toBe(linkedAt.toISOString());
    expect(await rollupOf(w)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 });
  });

  it('a no-show leaves attended unchanged while the attendance of the other Lead counts exactly once', async () => {
    tick(1);
    const w = await world('noshow');
    const came = await lead(w);
    const cameBk = await book(w, came.contactId, '2026-11-16');
    const missed = await lead(w);
    const missedBk = await book(w, missed.contactId, '2026-11-17');
    await link(w, came.inquiryId, cameBk.attendeeId);
    await link(w, missed.inquiryId, missedBk.attendeeId);
    await drain();
    expect(await rollupOf(w)).toMatchObject({ inquiries: 2, booked: 2, attended: 0 });

    tick(5);
    await ok(await attendance(w, cameBk.bookingId, cameBk.attendeeId, 'attended'), 200);
    await drain();
    expect(await rollupOf(w)).toMatchObject({ booked: 2, attended: 1 });

    // the other Lead does not come: attended stays at 1, the view for that Inquiry has no attended step
    const ns = await ok(await attendance(w, missedBk.bookingId, missedBk.attendeeId, 'no-show'), 200);
    expect(ns.status).toBe('no_show');
    await drain();
    expect(await rollupOf(w)).toMatchObject({ inquiries: 2, booked: 2, attended: 1 });
    expect(await viewOf(w, missed.inquiryId)).toMatchObject({
      booked_month: NOV,
      attended_month: null,
      first_attended_at: null,
    });
    expect(await viewOf(w, came.inquiryId)).toMatchObject({ attended_month: NOV });

    // negative: a no-show cannot be turned into attended afterwards (refused), and the count does not move
    await notAllowedNow(await attendance(w, missedBk.bookingId, missedBk.attendeeId, 'attended'));
    await drain();
    expect(await rollupOf(w)).toMatchObject({ booked: 2, attended: 1 });
    expect(await viewOf(w, missed.inquiryId)).toMatchObject({ attended_month: null });
  });

  it('marking attended twice: the second is refused (not_allowed_now) and nothing is counted twice or moved', async () => {
    tick(1);
    const w = await world('twice');
    const l = await lead(w);
    const bk = await book(w, l.contactId, '2026-11-16');
    await link(w, l.inquiryId, bk.attendeeId);
    await drain(); // the link is settled first, so only the attendance event can move attended
    tick(5);
    const firstAt = clock.now();
    await ok(await attendance(w, bk.bookingId, bk.attendeeId, 'attended'), 200);
    await drain();
    expect(await rollupOf(w)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 });

    tick(5);
    await notAllowedNow(await attendance(w, bk.bookingId, bk.attendeeId, 'attended'));
    await drain();
    expect(await rollupOf(w)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 });
    // the first attended_at is kept: the refused second call did not overwrite it with the later clock reading
    expect((await viewOf(w, l.inquiryId))?.first_attended_at?.toISOString()).toBe(firstAt.toISOString());
  });

  it('a second attended booking of the same Inquiry counts the Inquiry once (first attended)', async () => {
    tick(1);
    const w = await world('repeat-visit');
    const l = await lead(w);
    const one = await book(w, l.contactId, '2026-11-16');
    const two = await book(w, l.contactId, '2026-11-17');
    await link(w, l.inquiryId, one.attendeeId);
    await link(w, l.inquiryId, two.attendeeId);
    await drain();
    tick(5);
    const firstVisitAt = clock.now();
    await ok(await attendance(w, one.bookingId, one.attendeeId, 'attended'), 200);
    tick(5);
    await ok(await attendance(w, two.bookingId, two.attendeeId, 'attended'), 200);
    await drain();
    expect(await rollupOf(w)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 });
    expect((await viewOf(w, l.inquiryId))?.first_attended_at?.toISOString()).toBe(firstVisitAt.toISOString());
  });

  it('an attendee who is not linked to any Inquiry moves no funnel row', async () => {
    tick(1);
    const w = await world('unlinked');
    const l = await lead(w); // an Inquiry exists, but this booking is never linked to it
    const bk = await book(w, l.contactId, '2026-11-16');
    await drain();
    await ok(await attendance(w, bk.bookingId, bk.attendeeId, 'attended'), 200);
    await drain();
    expect(await viewOf(w, l.inquiryId)).toMatchObject({ booked_month: null, attended_month: null });
    expect(await rollupOf(w)).toMatchObject({ inquiries: 1, booked: 0, attended: 0 });
  });

  it('isolation: tenant B attending its own Lead changes only B; A’s rows and rollups stay as they were, and each sees its own', async () => {
    tick(1);
    const A = await world('iso-a');
    const B = await world('iso-b');
    const la = await lead(A);
    const ba = await book(A, la.contactId, '2026-11-16');
    await link(A, la.inquiryId, ba.attendeeId);
    const lb = await lead(B);
    const bb = await book(B, lb.contactId, '2026-11-16');
    await link(B, lb.inquiryId, bb.attendeeId);
    await drain();
    const aBefore = await rollupOf(A);
    expect(aBefore).toMatchObject({ inquiries: 1, booked: 1, attended: 0 });
    expect(await rollupOf(B)).toMatchObject({ inquiries: 1, booked: 1, attended: 0 });

    // B's staff attend B's Lead
    tick(5);
    await ok(await attendance(B, bb.bookingId, bb.attendeeId, 'attended'), 200);
    await drain();
    expect(await rollupOf(B)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 }); // B sees its own movement
    expect(await rollupOf(A)).toEqual(aBefore); // A did not move
    expect(await viewOf(A, la.inquiryId)).toMatchObject({ attended_month: null });
    expect(await allRollupLocations(B)).toEqual([B.location]);
    expect(await allRollupLocations(A)).toEqual([A.location]);

    // B cannot see or move A's booking or Inquiry: 404 as for an unknown one, and A does not move
    for (const step of ['attended', 'no-show'] as const)
      expect((await attendance(B, ba.bookingId, ba.attendeeId, step)).status).toBe(404);
    expect((await get(B.cookie, `/v1/inquiries/${la.inquiryId}`)).status).toBe(404);
    expect(
      (
        await post(B.cookie, `/v1/inquiries/${la.inquiryId}/attendee-links`, {
          booking_attendee_id: ba.attendeeId,
          method: 'exact',
        })
      ).status,
    ).toBe(404);
    await drain();
    expect(await rollupOf(A)).toEqual(aBefore);
    expect(await viewOf(A, la.inquiryId)).toMatchObject({ attended_month: null });

    // and A's own staff can still attend A's Lead afterwards (the run above did not leave A stuck)
    tick(5);
    await ok(await attendance(A, ba.bookingId, ba.attendeeId, 'attended'), 200);
    await drain();
    expect(await rollupOf(A)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 });
    expect(await rollupOf(B)).toMatchObject({ inquiries: 1, booked: 1, attended: 1 });
  });
});
