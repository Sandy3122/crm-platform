// F2 lock order (migration-reviewer finding on 000033): the erasure hook that scrubs booking free text must take its
// locks in the order the booking commands take theirs (Booking, then its rows, then the per-Contact relationship lock),
// or a cancel / attendance write racing an erasure deadlocks (40P01, a 500 to the client). And two erasures of people
// on one booking at the same time must not both miss that the booking's text is now about erased people only.
// The races are forced, not hoped for: a held-open tenant transaction takes the Booking lock first (as the command
// does), the erasure is started over HTTP through the REAL composition and is seen waiting in pg_locks, and only then
// does the held transaction run the command. Repeated a few rounds. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ComposedApi, composeApi } from '../src/app/compose.ts';
import { cancelBooking, recordAttendance } from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-11-13T08:00:00Z');
const PERMS = [
  'locations.view',
  'scheduling.view',
  'bookings.view',
  'bookings.manage',
  'scheduling.overbook',
  'contacts.view',
  'contacts.manage',
  'retention.manage',
  'retention_hold.view',
];
const MARK = 'erased';
const DAY = '2026-12-15';
const ROUNDS = 3;

let t: TestDb;
let app: ComposedApi;
let base: string;
let keys: IdentityKeys;
let A: Tenant;
let cookie: string;
let svcSingle: string;
let svcPair: string;
let seq = 0;

const at = (hhmm: string) => `${DAY}T${hhmm}:00+04:00`;
const send = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const ok = async (res: Response, status: number): Promise<Json> => {
  const text = await res.text();
  expect(res.status, text).toBe(status);
  return JSON.parse(text);
};
const person = async (name: string): Promise<string> =>
  (await ok(await send('POST', '/v1/contacts', { name, location_id: A.locationIds[0] }), 201)).id as string;
const book = async (service: string, body: Json): Promise<string> =>
  (
    await ok(
      await send('POST', '/v1/bookings', {
        location_id: A.locationIds[0],
        service_id: service,
        starts_at: at('10:00'),
        ...body,
      }),
      201,
    )
  ).id as string;
/** the erasure over HTTP; resolves to the status and the body text, never throws (so a race cannot go unhandled) */
const eraseCall = (id: string): Promise<{ status: number; text: string }> =>
  send('POST', `/v1/contacts/${id}/erasure`, {}).then(
    async (r) => ({ status: r.status, text: await r.text() }),
    (e) => ({ status: 0, text: String(e) }),
  );

const chair = (): Promise<string> =>
  t.db.withTenant(A.tenantId, async ({ db }) => {
    const loc = A.locationIds[0] as string;
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name: `Race chair ${++seq}`, location_id: loc, updated_at: new Date() })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('platform.resource_working_hours')
      .values(
        [1, 2, 3, 4, 5, 6, 7].map((d) => ({
          resource_id: r.id,
          location_id: loc,
          weekday: d,
          starts_at: '09:00',
          ends_at: '17:00',
        })),
      )
      .execute();
    return r.id;
  });

/** how many lock requests of this test database are waiting (another session holds what they want) */
async function waiters(): Promise<number> {
  const pgc = await t.raw('postgres');
  try {
    const r = await pgc.query<{ n: number }>(
      `select count(*)::int as n from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where not l.granted and a.datname = current_database()`,
    );
    return r.rows[0]?.n ?? 0;
  } finally {
    await pgc.end();
  }
}
async function untilWaiting(n: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if ((await waiters()) >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${n} waiting lock request(s) after 5 s`);
}

/**
 * A held-open tenant transaction that is in the MIDDLE of a booking write: it holds the Booking (as `lockBooking` does
 * first) and the attendee rows (as cancel and attendance update them), then the racers start, and once `waiting` of
 * them are seen blocked, `then` runs the real command in the same transaction. Returns the racers' results.
 */
async function race<R>(
  bookingId: string,
  racers: () => Promise<R>[],
  waiting: number,
  then: (tx: TenantTx) => Promise<void>,
): Promise<{ held: string; racers: R[] }> {
  let started: Promise<R>[] = [];
  const held = await t.db
    .withTenant(A.tenantId, async (tx) => {
      await sql`select id from platform.booking where id = ${bookingId} for update`.execute(tx.db);
      await sql`update platform.booking_attendee set updated_at = updated_at where booking_id = ${bookingId}`.execute(
        tx.db,
      );
      started = racers();
      await untilWaiting(waiting);
      await then(tx);
    })
    .then(
      () => 'ok',
      (e) => (e as { code?: string }).code ?? String(e),
    );
  return { held, racers: await Promise.all(started) };
}

async function stored(bookingId: string) {
  return t.db.withTenant(A.tenantId, async ({ db }) => {
    const b = await sql<{ status: string; cancel_reason: string | null }>`
      select status, cancel_reason from platform.booking where id = ${bookingId}`.execute(db);
    const seats = await sql<{
      id: string;
      contact_id: string;
      status: string;
      overbook_reason: string | null;
    }>`
      select id, contact_id, status, overbook_reason from platform.booking_attendee where booking_id = ${bookingId}`.execute(
      db,
    );
    const slots = await sql<{ overbooked: boolean; overbook_reason: string | null }>`
      select o.overbooked, o.overbook_reason from platform.resource_occupancy o
      join platform.booking_resource br on br.id = o.booking_resource_id where br.booking_id = ${bookingId}`.execute(
      db,
    );
    return { booking: b.rows[0], seats: seats.rows, slots: slots.rows };
  });
}

/**
 * One booking over a taken slot on a fresh chair: Q (erased beforehand) and X on a one-seat service, so the slot holds
 * a reason and X's seat (beyond the one seat) holds one too. Q is erased first, so X is the last person on it.
 */
async function bookingWithLastPerson(round: number) {
  const c = await chair();
  await book(svcSingle, { resource_ids: [c] });
  const q = await person(`Quessaly Ombrin ${round}`);
  const x = await person(`Xantelle Morrow ${round}`);
  const id = await book(svcSingle, {
    resource_ids: [c],
    contact_ids: [q, x],
    overbook: { reason: `Xantelle Morrow squeezed in, round ${round}` },
  });
  expect((await eraseCall(q)).status).toBe(202);
  const s = await stored(id);
  expect(s.seats.find((r) => r.contact_id === x)?.overbook_reason).not.toBe(MARK);
  expect(s.slots.map((r) => r.overbook_reason)).not.toContain(MARK);
  return { id, x, seatOfX: s.seats.find((r) => r.contact_id === x)?.id as string };
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  const log = createLogger({ clock, destination: { write: () => true } as never }).with({
    tenantId: 'platform',
    correlationId: 'test',
  });
  const config = loadConfig({ CRM_ERASURE_FINGERPRINT_KEY: Buffer.alloc(32, 7).toString('base64') });
  config.http = { ...config.http, port: 0 };
  app = composeApi({ db: t.db, config, log, clock });
  base = `http://127.0.0.1:${await app.server.listen()}`;
  A = await makeTenant(t.db, 'Erasure Races A', 'AE');
  const m = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: 'staff-races@example.invalid' });
  cookie = await makeSession(t.db, A.tenantId, m.membershipId, clock.now(), PERMS);
  const loc = A.locationIds[0] as string;
  [svcSingle, svcPair] = await t.db.withTenant(A.tenantId, async ({ db }) => {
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
    const mk = async (n: string, cap: number) =>
      (
        await db
          .insertInto('platform.booking_service')
          .values({ name: n, duration_minutes: 30, group_capacity: cap, updated_at: new Date() })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    return [await mk('Race single', 1), await mk('Race pair', 2)];
  });
}, 60_000);
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
});

describe('erasure vs booking writes: one lock order, no deadlock (forced races)', () => {
  it('(a) cancel vs erasure of the last person, whose seat and slot carry a reason: no 40P01, all text scrubbed', async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const { id, x } = await bookingWithLastPerson(round);
      const r = await race(
        id,
        () => [eraseCall(x)],
        1,
        (tx) =>
          cancelBooking(
            tx,
            { clock, events: testEvents() },
            { bookingId: id, reason: `Xantelle ill, round ${round}` },
          ),
      );
      expect(r.held, `round ${round}: the cancel`).toBe('ok');
      expect(
        r.racers.map((e) => e.status),
        `round ${round}: the erasure ${r.racers[0]?.text}`,
      ).toEqual([202]);
      const s = await stored(id);
      // the cancel committed first (it held the Booking), so the erasure scrubbed its reason too
      expect(s.booking).toEqual({ status: 'cancelled', cancel_reason: MARK });
      expect(s.seats.find((v) => v.contact_id === x)?.overbook_reason).toBe(MARK);
      expect(s.slots).toEqual([{ overbooked: true, overbook_reason: MARK }]);
      expect(JSON.stringify(s)).not.toContain('Xantelle');
    }
  });

  it('(b) attendance (attended) vs erasure of the last person: no 40P01, the visit stays attended, text scrubbed', async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const { id, x, seatOfX } = await bookingWithLastPerson(round + 10);
      const r = await race(
        id,
        () => [eraseCall(x)],
        1,
        (tx) =>
          recordAttendance(
            tx,
            { clock, events: testEvents(), sourceOf: () => ({ kind: 'scheduling' }) },
            { bookingId: id, attendeeId: seatOfX, action: 'attended' },
          ),
      );
      expect(r.held, `round ${round}: the attendance`).toBe('ok');
      expect(
        r.racers.map((e) => e.status),
        `round ${round}: the erasure ${r.racers[0]?.text}`,
      ).toEqual([202]);
      const s = await stored(id);
      expect(s.booking?.status).toBe('booked');
      expect(s.seats.find((v) => v.contact_id === x)).toMatchObject({
        status: 'attended',
        overbook_reason: MARK,
      });
      expect(s.slots).toEqual([{ overbooked: true, overbook_reason: MARK }]);
      expect(JSON.stringify(s)).not.toContain('Xantelle');
    }
  });

  it('(c) the two people of one booking erased at the same time: the booking text goes, whichever commits last', async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const c = await chair();
      await book(svcPair, { resource_ids: [c] });
      const x = await person(`Yorvane Castell ${round}`);
      const y = await person(`Ilsabet Castell ${round}`);
      const id = await book(svcPair, {
        resource_ids: [c],
        contact_ids: [x, y],
        overbook: { reason: `Castell twins share the slot, round ${round}` },
      });
      await ok(
        await send('POST', `/v1/bookings/${id}/cancel`, { reason: `Castell family away, round ${round}` }),
        200,
      );
      // both erasures start while the Booking is held, so both reach the booking text before either has committed
      const r = await race(
        id,
        () => [eraseCall(x), eraseCall(y)],
        2,
        async () => undefined,
      );
      expect(r.held).toBe('ok');
      expect(
        r.racers.map((e) => e.status),
        `round ${round}: ${r.racers.map((e) => e.text).join(' | ')}`,
      ).toEqual([202, 202]);
      const s = await stored(id);
      expect(s.booking).toEqual({ status: 'cancelled', cancel_reason: MARK });
      expect(s.slots).toEqual([{ overbooked: true, overbook_reason: MARK }]);
      expect(JSON.stringify(s)).not.toContain('Castell');
    }
  });
});
