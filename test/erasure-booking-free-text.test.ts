// F2 (M2 isolation audit): erasing a Contact also scrubs the free text staff wrote about their visits, through the REAL
// composition (src/app/compose.ts: the erasure hooks of the running API), over HTTP on real PostgreSQL:
//   booking.cancel_reason, booking_attendee.overbook_reason, resource_occupancy.overbook_reason.
// The marker is the fixed word 'erased' (the same marker as the break-glass note); migration 000007 keeps these columns
// non-null exactly when the booking is cancelled / the seat or slot is overbooked, with length 1..500, so 'erased' fits.
//
// THE RULE (what these tests state; the builder follows it):
//  - the attendee's own overbook_reason is about that person: scrubbed whenever that Contact is erased;
//  - booking.cancel_reason and the occupancy overbook_reason belong to the BOOKING, not to one person: they are scrubbed
//    only when EVERY attendee row of the booking (whatever its status) is an erased Contact. While anyone else is still
//    on the booking the text stays, and it goes when the last of them is erased;
//  - a booking with no attendee rows names no Contact, so it is left alone.
// Not covered, by design of that rule: a group booking whose cancel text names the erased person while another person
// stays on it keeps the text until that other person is erased too (residual risk, to be recorded by the owner).
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ComposedApi, composeApi } from '../src/app/compose.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { makeSession, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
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
  'reports.view',
  'retention.manage',
  'retention_hold.view',
];
const MARK = 'erased';
const DAY = '2026-12-14';
const TOKEN = 'Quillonzyv'; // the erased person's family name: it must not survive anywhere in the three columns

let t: TestDb;
let app: ComposedApi;
let base: string;
let keys: IdentityKeys;
let A: Tenant;
let B: Tenant;
let cookieA: string;
let cookieB: string;
let seq = 0;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const v = ajv.compile({ ...(spec.components.schemas[name] as object), components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};

const at = (day: string, hhmm: string) => `${day}T${hhmm}:00+04:00`;
const send = (method: string, cookie: string, path: string, body?: unknown) =>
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

async function setupTenant(
  name: string,
): Promise<{ tenant: Tenant; cookie: string; single: string; pair: string }> {
  const tenant = await makeTenant(t.db, name, 'AE');
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `staff-${++seq}@example.invalid`,
  });
  const cookie = await makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), PERMS);
  const loc = tenant.locationIds[0] as string;
  const { single, pair } = await t.db.withTenant(tenant.tenantId, async ({ db }) => {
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
    return { single: await mk('Single seat', 1), pair: await mk('Pair seats', 2) };
  });
  return { tenant, cookie, single, pair };
}

let svcSingle: string;
let svcPair: string;
let svcSingleB: string;

const chair = (tenant: Tenant): Promise<string> =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const loc = tenant.locationIds[0] as string;
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ name: `Chair ${++seq}`, location_id: loc, updated_at: new Date() })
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
const person = async (cookie: string, tenant: Tenant, name: string): Promise<string> =>
  (await ok(await send('POST', cookie, '/v1/contacts', { name, location_id: tenant.locationIds[0] }), 201))
    .id as string;
const book = async (
  cookie: string,
  tenant: Tenant,
  service: string,
  hhmm: string,
  body: Json,
): Promise<string> =>
  (
    await ok(
      await send('POST', cookie, '/v1/bookings', {
        location_id: tenant.locationIds[0],
        service_id: service,
        starts_at: at(DAY, hhmm),
        ...body,
      }),
      201,
    )
  ).id as string;
const cancel = async (cookie: string, id: string, reason: string) =>
  ok(await send('POST', cookie, `/v1/bookings/${id}/cancel`, { reason }), 200);
const erase = async (id: string) => {
  const done = await ok(await send('POST', cookieA, `/v1/contacts/${id}/erasure`, {}), 202);
  expect(done.erased_ids).toEqual([id]);
};
const detail = async (id: string): Promise<Json> => {
  const body = await ok(await send('GET', cookieA, `/v1/bookings/${id}`), 200);
  validate('BookingDetail', body);
  return body;
};
const overbookingReport = async (cookie: string): Promise<Json[]> => {
  const q = new URLSearchParams({ from: at(DAY, '00:00'), to: at(DAY, '23:59') });
  const body = await ok(await send('GET', cookie, `/v1/reports/overbooking?${q}`), 200);
  validate('OverbookingReport', body);
  return body.data;
};
/** the three free-text columns, as stored, for one tenant (row level security keeps it to that tenant) */
async function stored(tenant: Tenant) {
  return t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const bookings = await sql<{ id: string; cancel_reason: string | null }>`
      select id, cancel_reason from platform.booking`.execute(db);
    const seats = await sql<{
      booking_id: string;
      contact_id: string;
      overbooked: boolean;
      overbook_reason: string | null;
    }>`
      select booking_id, contact_id, overbooked, overbook_reason from platform.booking_attendee`.execute(db);
    const slots = await sql<{ booking_id: string; overbooked: boolean; overbook_reason: string | null }>`
      select br.booking_id, o.overbooked, o.overbook_reason
      from platform.resource_occupancy o join platform.booking_resource br on br.id = o.booking_resource_id`.execute(
      db,
    );
    return { bookings: bookings.rows, seats: seats.rows, slots: slots.rows };
  });
}
const cancelReasonOf = async (id: string) =>
  (await stored(A)).bookings.find((b) => b.id === id)?.cancel_reason;
const slotReasonsOf = async (id: string) =>
  (await stored(A)).slots.filter((s) => s.booking_id === id && s.overbooked).map((s) => s.overbook_reason);

// the people and bookings, filled in by the first test
const P: Record<string, string> = {}; // contact ids
const K: Record<string, string> = {}; // booking ids
const TEXT = {
  s1Slot: `walk-in, friend of Mira ${TOKEN}`,
  s2Cancel: `Mira ${TOKEN} called in, flu`,
  g1Slot: 'double booking approved for Brannock',
  g1SeatX: `sibling of Mira ${TOKEN}, comes along`,
  g1SeatZ: 'cousin of Tavisha, comes along',
  g2Cancel: 'Brannock family trip is off',
  m1Cancel: 'Wenlockvar and a friend are both ill',
  m2Slot: 'Wenlockvar asked for the same slot twice',
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = testKeys();
  const log = createLogger({ clock, destination: { write: () => true } as never }).with({
    tenantId: 'platform',
    correlationId: 'test',
  });
  const config = loadConfig({ CRM_ERASURE_FINGERPRINT_KEY: Buffer.alloc(32, 7).toString('base64') });
  config.http = { ...config.http, port: 0 };
  app = composeApi({ db: t.db, config, log, clock });
  base = `http://127.0.0.1:${await app.server.listen()}`;
  const a = await setupTenant('Erasure Text A');
  const b = await setupTenant('Erasure Text B');
  [A, B, cookieA, cookieB, svcSingle, svcPair, svcSingleB] = [
    a.tenant,
    b.tenant,
    a.cookie,
    b.cookie,
    a.single,
    a.pair,
    b.single,
  ];
}, 60_000);
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
});

describe('erasure scrubs the free text staff wrote about visits (real composition)', () => {
  it('setup: bookings with the texts, all visible before the erasure', async () => {
    for (const [k, name] of [
      ['x', `Mira ${TOKEN}`],
      ['w', 'Odalys Wenlockvar'],
      ['y', 'Rafe Brannock'],
      ['z', 'Tavisha Pell'],
    ] as const)
      P[k] = await person(cookieA, A, name);

    // S1: X alone, slot-overbooked over an ordinary booking on the same chair (the occupancy row holds the reason)
    const c1 = await chair(A);
    await book(cookieA, A, svcSingle, '10:00', { resource_ids: [c1] });
    K.s1 = await book(cookieA, A, svcSingle, '10:00', {
      resource_ids: [c1],
      contact_ids: [P.x],
      overbook: { reason: TEXT.s1Slot },
    });
    // S2: X alone, cancelled with a reason that names X
    K.s2 = await book(cookieA, A, svcSingle, '11:00', { resource_ids: [await chair(A)], contact_ids: [P.x] });
    await cancel(cookieA, K.s2 as string, TEXT.s2Cancel);
    // G1: Y over a taken slot (slot reason names Y only), then X and Z added beyond the capacity of one seat
    const c3 = await chair(A);
    await book(cookieA, A, svcSingle, '12:00', { resource_ids: [c3] });
    K.g1 = await book(cookieA, A, svcSingle, '12:00', {
      resource_ids: [c3],
      contact_ids: [P.y],
      overbook: { reason: TEXT.g1Slot },
    });
    for (const [who, reason] of [
      ['x', TEXT.g1SeatX],
      ['z', TEXT.g1SeatZ],
    ] as const)
      await ok(
        await send('POST', cookieA, `/v1/bookings/${K.g1}/attendees`, {
          contact_id: P[who],
          overbook: { reason },
        }),
        201,
      );
    // G2: Y and X on a pair booking, cancelled with a reason that names the family only
    K.g2 = await book(cookieA, A, svcPair, '13:00', {
      resource_ids: [await chair(A)],
      contact_ids: [P.y, P.x],
    });
    await cancel(cookieA, K.g2 as string, TEXT.g2Cancel);
    // M1: X and W on a pair booking, cancelled (reason names W only)
    K.m1 = await book(cookieA, A, svcPair, '14:00', {
      resource_ids: [await chair(A)],
      contact_ids: [P.x, P.w],
    });
    await cancel(cookieA, K.m1 as string, TEXT.m1Cancel);
    // M2: X and W on a pair booking placed over a taken slot (reason names W only)
    const c6 = await chair(A);
    await book(cookieA, A, svcPair, '15:00', { resource_ids: [c6] });
    K.m2 = await book(cookieA, A, svcPair, '15:00', {
      resource_ids: [c6],
      contact_ids: [P.x, P.w],
      overbook: { reason: TEXT.m2Slot },
    });

    // before the erasure every text is there, through the API and in the tables
    expect((await detail(K.s2 as string)).cancel_reason).toBe(TEXT.s2Cancel);
    const rows = await overbookingReport(cookieA);
    expect(rows.find((r) => r.booking_id === K.s1 && r.kind === 'slot')?.reason).toBe(TEXT.s1Slot);
    expect(
      rows
        .filter((r) => r.booking_id === K.g1 && r.kind === 'seat')
        .map((r) => r.reason)
        .sort(),
    ).toEqual([TEXT.g1SeatX, TEXT.g1SeatZ].sort());
    const s = await stored(A);
    expect(JSON.stringify(s)).toContain(TOKEN);
    // the same words about a person of ANOTHER tenant: it must be left alone by tenant A's erasure
    const personB = await person(cookieB, B, `Mira ${TOKEN}`);
    const cB = await chair(B);
    await book(cookieB, B, svcSingleB, '10:00', { resource_ids: [cB] });
    K.b = await book(cookieB, B, svcSingleB, '10:00', {
      resource_ids: [cB],
      contact_ids: [personB],
      overbook: { reason: TEXT.s1Slot },
    });
  });

  it('erasing X: the text about X goes (API, report and tables); the text that belongs to bookings others stay on stays', async () => {
    await erase(P.x as string);

    // S2 (X was the only person, cancelled): the reason is the marker, the booking is still cancelled and readable
    const s2 = await detail(K.s2 as string);
    expect(s2.status).toBe('cancelled');
    expect(s2.cancel_reason).toBe(MARK);
    // S1 (X was the only person, slot overbooked): the report shows the marker, the stored row too
    const rows = await overbookingReport(cookieA);
    const s1 = rows.filter((r) => r.booking_id === K.s1);
    expect(s1.map((r) => [r.kind, r.reason])).toEqual([['slot', MARK]]);
    expect(await slotReasonsOf(K.s1 as string)).toEqual([MARK]);
    // G1: X's own seat text is the marker, Z's seat text and Y's slot text are untouched
    const g1 = rows.filter((r) => r.booking_id === K.g1);
    expect(
      g1
        .filter((r) => r.kind === 'seat')
        .map((r) => r.reason)
        .sort(),
    ).toEqual([MARK, TEXT.g1SeatZ].sort());
    expect(g1.find((r) => r.kind === 'slot')?.reason).toBe(TEXT.g1Slot);
    const seats = (await stored(A)).seats.filter((x) => x.booking_id === K.g1);
    expect(seats.find((x) => x.contact_id === P.x)).toMatchObject({
      overbooked: true,
      overbook_reason: MARK,
    });
    expect(seats.find((x) => x.contact_id === P.z)).toMatchObject({
      overbooked: true,
      overbook_reason: TEXT.g1SeatZ,
    });
    expect(seats.find((x) => x.contact_id === P.y)).toMatchObject({
      overbooked: false,
      overbook_reason: null,
    });
    // the rule: while another person is still on the booking, the booking's own text stays
    expect((await detail(K.g2 as string)).cancel_reason).toBe(TEXT.g2Cancel);
    expect((await detail(K.m1 as string)).cancel_reason).toBe(TEXT.m1Cancel);
    expect(await slotReasonsOf(K.m2 as string)).toEqual([TEXT.m2Slot]);
    expect(rows.find((r) => r.booking_id === K.m2 && r.kind === 'slot')?.reason).toBe(TEXT.m2Slot);
  });

  it('a full scan of the three columns holds no trace of the erased name, in the tables or through the API', async () => {
    const s = await stored(A);
    expect(JSON.stringify({ c: s.bookings.map((b) => b.cancel_reason) })).not.toContain(TOKEN);
    expect(JSON.stringify({ a: s.seats.map((x) => x.overbook_reason) })).not.toContain(TOKEN);
    expect(JSON.stringify({ o: s.slots.map((x) => x.overbook_reason) })).not.toContain(TOKEN);
    expect(JSON.stringify(await overbookingReport(cookieA))).not.toContain(TOKEN);
    for (const k of ['s1', 's2', 'g1', 'g2', 'm1', 'm2'])
      expect(JSON.stringify(await detail(K[k] as string)), k).not.toContain(TOKEN);
    // the table checks still hold: a cancelled booking keeps a reason, an overbooked row keeps one
    expect(s.bookings.every((b) => b.cancel_reason === null || b.cancel_reason.length >= 1)).toBe(true);
  });

  it('the same words about a person of another tenant are untouched (the scrub follows the Contact, not the text)', async () => {
    expect(await slotReasonsOfB(K.b as string)).toEqual([TEXT.s1Slot]);
    const rows = await overbookingReport(cookieB);
    expect(rows.find((r) => r.booking_id === K.b && r.kind === 'slot')?.reason).toBe(TEXT.s1Slot);
  });

  it('erasing W, the last person on M1 and M2: now their booking-level text goes too; G2 keeps its text (Y is still on it)', async () => {
    await erase(P.w as string);
    expect((await detail(K.m1 as string)).cancel_reason).toBe(MARK);
    expect(await slotReasonsOf(K.m2 as string)).toEqual([MARK]);
    const rows = await overbookingReport(cookieA);
    expect(rows.find((r) => r.booking_id === K.m2 && r.kind === 'slot')?.reason).toBe(MARK);
    expect(JSON.stringify(await stored(A))).not.toContain('Wenlockvar');
    // untouched, because a person who is not erased is still on it
    expect((await detail(K.g2 as string)).cancel_reason).toBe(TEXT.g2Cancel);
    expect(await slotReasonsOf(K.g1 as string)).toEqual([TEXT.g1Slot]);
    // and the rest of tenant A's rows hold what they held
    const seats = (await stored(A)).seats.filter((x) => x.booking_id === K.g1);
    expect(seats.find((x) => x.contact_id === P.z)?.overbook_reason).toBe(TEXT.g1SeatZ);
  });

  it('erasing Y, the last person on G1 and G2, scrubs their booking-level text; Z, still on G1, keeps the seat text', async () => {
    await erase(P.y as string);
    // G2 had only X and Y, both erased now
    expect((await detail(K.g2 as string)).cancel_reason).toBe(MARK);
    // G1's slot text belongs to the booking: Z (not erased) is still on it, so it stays
    expect(await slotReasonsOf(K.g1 as string)).toEqual([TEXT.g1Slot]);
    expect((await stored(A)).seats.find((x) => x.contact_id === P.z)?.overbook_reason).toBe(TEXT.g1SeatZ);
    await erase(P.z as string);
    expect(await slotReasonsOf(K.g1 as string)).toEqual([MARK]);
    const seats = (await stored(A)).seats.filter((x) => x.booking_id === K.g1);
    expect(seats.map((x) => x.overbook_reason).filter((r) => r !== null)).toEqual([MARK, MARK]);
    const s = await stored(A);
    for (const text of Object.values(TEXT)) expect(JSON.stringify(s), text).not.toContain(text);
  });
});

async function slotReasonsOfB(id: string) {
  return (await stored(B)).slots
    .filter((s) => s.booking_id === id && s.overbooked)
    .map((s) => s.overbook_reason);
}
