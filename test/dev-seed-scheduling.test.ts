// M2 exit demo: the dev seed's Scheduling part, on real PostgreSQL through the API composition. A dev database seeded in
// M1 (seedDemo only) is topped up by seedAllDemos: the seeded front-desk person gains the Scheduling permissions, the
// Location the API lists first gets hours, a made-up holiday, rules, resources, services and ten bookings, the UAE
// tenant's second Location keeps its bookings in Unite (one chair, two imported bookings, every write 422), and a doctor
// persona sees only the patients they treat plus one audited break-glass read. A second run changes nothing.
// Synthetic data only.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ComposedApi, composeApi } from '../src/app/compose.ts';
import { createDevFileMailer } from '../src/app/dev-mail.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { CSRF_HEADER } from '../src/platform/http/auth.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import {
  type DemoResult,
  MARKET_AE,
  MARKET_IN,
  SEED_DOCTOR_EMAIL,
  SEED_DOCTOR_EMAIL_IN,
  SEED_STAFF_EMAIL,
  SEED_STAFF_EMAIL_IN,
  seedAllDemos,
  seedDemo,
} from '../tools/dev/seed.ts';
import { addDays, DEMO_CANCEL_REASON, localDay, weekdayOf } from '../tools/dev/seed-scheduling.ts';
import { csrfOf } from './support/api.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { cookieFrom, post } from './support/identity.ts';

let t: TestDb;
let app: ComposedApi;
let base: string;
let dir: string;
let mailFile: string;
let keys: IdentityKeys;
const BREAK_GLASS_NOTE = 'Synthetic: covering a colleague';
const clock = new TestClock('2026-11-12T09:00:00Z'); // a Thursday
const logged: string[] = [];

async function codeFor(email: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    try {
      const text = readFileSync(mailFile, 'utf8');
      const code = /^code: (\d{6})$/m.exec(text)?.[1];
      if (code && text.includes(`to: ${email}`)) return code;
    } catch {
      // not written yet
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('no code reached the dev mail file');
}
async function signIn(email: string): Promise<string> {
  expect((await post(base, '/v1/auth/code', { email })).status).toBe(202);
  const res = await post(base, '/v1/auth/session', { email, code: await codeFor(email) });
  expect(res.status).toBe(201);
  return cookieFrom(res);
}
const get = (cookie: string, path: string) =>
  fetch(`${base}${path}`, { headers: { cookie } }).then(async (r) => ({
    status: r.status,
    body: (await r.json()) as Record<string, unknown>,
  }));
const write = (cookie: string, path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: {
      cookie,
      [CSRF_HEADER]: csrfOf(cookie),
      'idempotency-key': uuidv7(),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));

const M2_KEYS = [
  'scheduling.view',
  'bookings.view',
  'bookings.manage',
  'scheduling.overbook',
  'reports.view',
] as const;

const TABLES = [
  'platform.location_opening_hours',
  'platform.location_closure',
  'platform.location_booking_rule',
  'platform.location_booking_connection',
  'platform.resource_type',
  'platform.bookable_resource',
  'platform.resource_working_hours',
  'platform.resource_break',
  'platform.booking_service',
  'platform.booking_service_eligibility',
  'platform.booking',
  'platform.booking_resource',
  'platform.booking_attendee',
  'platform.resource_occupancy',
  'iam.role',
  'iam.role_permission',
  'iam.role_assignment',
  'iam.service_relationship',
  'platform.change_entry',
  'platform.audit_log',
  'contact.contact',
] as const;

/** row counts of every table the seed writes, per tenant (row level security keeps each count to that tenant) */
async function snapshot(tenantId: string): Promise<Record<string, number>> {
  return t.db.withTenant(tenantId, async ({ db }) => {
    const out: Record<string, number> = {};
    for (const name of TABLES) {
      const r = await sql<{ n: number }>`select count(*)::int as n from ${sql.table(name)}`.execute(db);
      out[name] = r.rows[0]?.n ?? -1;
    }
    return out;
  });
}

const serviceId = (tenantId: string, name: string) =>
  t.db.withTenant(
    tenantId,
    async ({ db }) =>
      (
        await db
          .selectFrom('platform.booking_service')
          .select('id')
          .where('name', '=', name)
          .executeTakeFirstOrThrow()
      ).id,
  );

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  keys = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
  dir = mkdtempSync(join(tmpdir(), 'crm-dev-mail-'));
  mailFile = join(dir, 'dev-mail.txt');
  const log = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logged.push(line);
        return true;
      },
    } as never,
  }).with({ tenantId: 'platform', correlationId: 'test' });
  const identity = createEmailCodeProvider({ db: t.db, clock, keys, mailer: createDevFileMailer(mailFile) });
  const config = { ...loadConfig({}), identity: keys, devMailFile: mailFile };
  config.http = { ...config.http, port: 0 };
  app = composeApi({ db: t.db, config, log, clock, identity });
  base = `http://127.0.0.1:${await app.server.listen()}`;
});
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('the Scheduling demo of the dev seed (M2 exit)', () => {
  let first: DemoResult[];
  const ae = () => first[0] as DemoResult;
  const inn = () => first[1] as DemoResult;
  let cookieAe: string;
  let cookieIn: string;

  it('tops up a database seeded in M1, then a second run changes nothing (identical counts)', async () => {
    // the M1 state: both tenants, no Scheduling, the front-desk role without the Scheduling permissions
    const m1Ae = await seedDemo({ db: t.db, clock, keys }, MARKET_AE);
    const m1In = await seedDemo({ db: t.db, clock, keys }, MARKET_IN);
    expect([m1Ae.seeded, m1In.seeded]).toEqual([true, true]);
    expect((await snapshot(m1Ae.tenantId))['platform.bookable_resource']).toBe(0);
    // the M1 front-desk role did not hold the Scheduling and report keys yet
    for (const id of [m1Ae.tenantId, m1In.tenantId])
      await t.db.withTenant(id, async ({ db }) => {
        await db
          .deleteFrom('iam.role_permission')
          .where('permission', 'in', [...M2_KEYS])
          .where('role_id', 'in', db.selectFrom('iam.role').select('id').where('is_system', '=', false))
          .execute();
      });

    first = await seedAllDemos({ db: t.db, clock, keys });
    expect(first.map((r) => [r.market, r.seeded, r.scheduling.seeded])).toEqual([
      ['ae', false, true],
      ['in', false, true],
    ]);
    expect(first.map((r) => r.permissionsAdded)).toEqual([5, 5]);
    expect(ae().scheduling.counts).toEqual({
      'external booking connections': 1,
      'external resources': 1,
      'imported bookings': 2,
      'opening hours': 6,
      closures: 1,
      resources: 3,
      services: 3,
      bookings: 10,
      attendees: 12,
      'confirmed bookings': 1,
      'cancelled bookings': 1,
    });
    expect(inn().scheduling.counts).toEqual({
      'opening hours': 6,
      closures: 1,
      resources: 2,
      services: 3,
      bookings: 10,
      attendees: 12,
      'confirmed bookings': 1,
      'cancelled bookings': 1,
    });
    expect(inn().scheduling.externalLocationId).toBeNull();
    for (const r of first)
      expect(r.doctor.counts, r.market).toEqual({
        roles: 2,
        'role assignments': 2,
        'resource links': 1,
        'attended visits': 1,
      });

    const before = [await snapshot(ae().tenantId), await snapshot(inn().tenantId)];
    const again = await seedAllDemos({ db: t.db, clock, keys });
    expect(again.map((r) => [r.seeded, r.scheduling.seeded, r.permissionsAdded])).toEqual([
      [false, false, 0],
      [false, false, 0],
    ]);
    expect(again.map((r) => r.scheduling.counts)).toEqual([{}, {}]);
    expect(again.map((r) => r.doctor.counts)).toEqual([{}, {}]);
    expect([await snapshot(ae().tenantId), await snapshot(inn().tenantId)]).toEqual(before);
    expect(before[0]?.['platform.location_booking_connection']).toBe(1);
    expect(before[1]?.['platform.location_booking_connection']).toBe(0);
  });

  it('the bookings have the states the demo needs, every one with a feed entry and an audit row', async () => {
    for (const r of first) {
      const s = await t.db.withTenant(r.tenantId, async ({ db }) => {
        // the ten demo bookings: the Scheduling Location, from now on (the doctor's attended visit is in the past)
        const bookings = await db
          .selectFrom('platform.booking')
          .select(['id', 'status', 'cancel_reason'])
          .where('location_id', '=', r.scheduling.locationId)
          .where('starts_at', '>', clock.now())
          .execute();
        const attendees = await db
          .selectFrom('platform.booking_attendee')
          .select(['booking_id', 'status'])
          .execute();
        const feed = await db
          .selectFrom('platform.change_entry')
          .select('entity_id')
          .where('entity_type', '=', 'booking')
          .execute();
        const audits = await db
          .selectFrom('platform.audit_log')
          .select('entity_id')
          .where('action', '=', 'booking.created')
          .execute();
        return { bookings, attendees, feed, audits };
      });
      expect(s.bookings).toHaveLength(10);
      const cancelled = s.bookings.filter((b) => b.status === 'cancelled');
      expect(cancelled.map((b) => b.cancel_reason)).toEqual([DEMO_CANCEL_REASON]);
      expect(s.attendees.filter((a) => a.status === 'confirmed')).toHaveLength(1);
      const sizes = s.bookings.map((b) => s.attendees.filter((a) => a.booking_id === b.id).length);
      expect(sizes.filter((n) => n === 3)).toHaveLength(1); // the group workshop
      expect(sizes.filter((n) => n === 1)).toHaveLength(9);
      for (const b of s.bookings) {
        expect(s.feed.some((f) => f.entity_id === b.id)).toBe(true);
        expect(s.audits.some((a) => a.entity_id === b.id)).toBe(true);
      }
    }
  });

  it('every demo booking is from today on, inside the next seven local days of the Location', async () => {
    for (const r of first) {
      const zone = r.market === 'ae' ? 'Asia/Dubai' : 'Asia/Kolkata';
      const today = localDay(zone, clock.now());
      const starts = await t.db.withTenant(r.tenantId, async ({ db }) =>
        db
          .selectFrom('platform.booking')
          .select('starts_at')
          .where('location_id', '=', r.scheduling.locationId)
          .where('starts_at', '>', clock.now())
          .execute(),
      );
      expect(starts).toHaveLength(10);
      for (const b of starts) {
        const day = localDay(zone, new Date(b.starts_at));
        expect(day >= today && day <= addDays(today, 7), day).toBe(true);
      }
    }
  });

  it('the Scheduling demo is on the Location the API lists first (the one the calendar opens)', async () => {
    cookieAe = await signIn(SEED_STAFF_EMAIL);
    cookieIn = await signIn(SEED_STAFF_EMAIL_IN);
    for (const [r, cookie] of [
      [ae(), cookieAe],
      [inn(), cookieIn],
    ] as const) {
      expect(r.scheduling.firstListed, r.market).toBe(true);
      const list = (await get(cookie, '/v1/locations')).body.data as { id: string }[];
      expect(list[0]?.id, r.market).toBe(r.scheduling.locationId);
    }
    expect(ae().scheduling.externalLocationId).not.toBe(ae().scheduling.locationId);
  });

  it('no two active bookings overlap on a resource (the occupancy rows, buffers included)', async () => {
    for (const r of first) {
      const n = await t.db.withTenant(r.tenantId, async ({ db }) => {
        const q = await sql<{ n: number }>`
          select count(*)::int as n
          from platform.resource_occupancy a
          join platform.resource_occupancy b
            on a.resource_id = b.resource_id and a.id < b.id and a.occupied && b.occupied
          where a.active and b.active and not a.overbooked and not b.overbooked`.execute(db);
        const live = await sql<{ n: number }>`
          select count(*)::int as n from platform.resource_occupancy where active and not overbooked`.execute(
          db,
        );
        return { overlaps: q.rows[0]?.n, live: live.rows[0]?.n };
      });
      // ten demo bookings, one cancelled (its slot is free again), the doctor's past visit, and in the UAE tenant the two
      // imported bookings of the Unite Location
      expect(n, r.market).toEqual({ overlaps: 0, live: r.market === 'ae' ? 12 : 10 });
    }
  });

  it('the seeded front-desk person gets slots for the next weekday at each tenant’s Location', async () => {
    for (const [r, cookie, zone] of [
      [ae(), cookieAe, 'Asia/Dubai'],
      [inn(), cookieIn, 'Asia/Kolkata'],
    ] as const) {
      let day = addDays(localDay(zone, clock.now()), 1);
      while (weekdayOf(day) > 5) day = addDays(day, 1);
      const svc = await serviceId(r.tenantId, 'Check-up');
      const res = await get(
        cookie,
        `/v1/scheduling/availability?location_id=${r.scheduling.locationId}&service_id=${svc}&from=${day}&to=${day}`,
      );
      expect(res.status, r.market).toBe(200);
      expect((res.body.data as unknown[]).length, r.market).toBeGreaterThan(0);
    }
  });

  it('the made-up holiday has no slots, and the day after it does', async () => {
    for (const [r, cookie] of [
      [ae(), cookieAe],
      [inn(), cookieIn],
    ] as const) {
      const day = r.scheduling.closureDay as string;
      expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(weekdayOf(day)).toBeLessThanOrEqual(5);
      const svc = await serviceId(r.tenantId, 'Cleaning');
      const slots = async (d: string) => {
        const res = await get(
          cookie,
          `/v1/scheduling/availability?location_id=${r.scheduling.locationId}&service_id=${svc}&from=${d}&to=${d}`,
        );
        expect(res.status).toBe(200);
        return (res.body.data as unknown[]).length;
      };
      expect(await slots(day), r.market).toBe(0);
      expect(await slots(addDays(day, 1)), r.market).toBeGreaterThan(0);
    }
  });

  it('the UAE Location kept in Unite refuses a booking (422 field_owned_by_external_system) and offers no slots', async () => {
    const r = ae();
    const ext = r.scheduling.externalLocationId as string;
    expect(ext).toBeTruthy();
    const svc = await serviceId(r.tenantId, 'Check-up');
    const chair = await t.db.withTenant(
      r.tenantId,
      async ({ db }) =>
        (
          await db
            .selectFrom('platform.bookable_resource')
            .select('id')
            .where('location_id', '=', r.scheduling.locationId)
            .executeTakeFirstOrThrow()
        ).id,
    );
    const res = await write(cookieAe, '/v1/bookings', {
      location_id: ext,
      service_id: svc,
      starts_at: '2026-11-16T07:00:00Z',
      resource_ids: [chair],
    });
    expect({ status: res.status, code: res.body.code }).toEqual({
      status: 422,
      code: 'field_owned_by_external_system',
    });
    const slots = await get(
      cookieAe,
      `/v1/scheduling/availability?location_id=${ext}&service_id=${svc}&from=2026-11-16&to=2026-11-16`,
    );
    expect({ status: slots.status, code: slots.body.code }).toEqual({
      status: 422,
      code: 'field_owned_by_external_system',
    });
  });

  it('the UAE Location kept in Unite has a chair and two imported bookings, and its writes still answer 422', async () => {
    const r = ae();
    const ext = r.scheduling.externalLocationId as string;
    const s = await t.db.withTenant(r.tenantId, async ({ db }) => ({
      resources: await db
        .selectFrom('platform.bookable_resource')
        .select(['id', 'name'])
        .where('location_id', '=', ext)
        .execute(),
      bookings: await db
        .selectFrom('platform.booking')
        .select(['id', 'starts_at'])
        .where('location_id', '=', ext)
        .execute(),
    }));
    expect(s.resources).toHaveLength(1);
    expect(s.resources[0]?.name).toMatch(/^Chair 1 \(.+\)$/);
    expect(s.bookings).toHaveLength(2);
    const svc = await serviceId(r.tenantId, 'Check-up');
    const refused = { status: 422, code: 'field_owned_by_external_system' };
    const made = await write(cookieAe, '/v1/bookings', {
      location_id: ext,
      service_id: svc,
      starts_at: '2026-11-16T07:00:00Z',
      resource_ids: [s.resources[0]?.id],
    });
    expect({ status: made.status, code: made.body.code }).toEqual(refused);
    const cancel = await write(cookieAe, `/v1/bookings/${s.bookings[0]?.id}/cancel`, {
      reason: 'Synthetic: test',
    });
    expect({ status: cancel.status, code: cancel.body.code }).toEqual(refused);
    // the calendar can show them
    const from = clock.now().toISOString();
    const to = new Date(clock.now().getTime() + 14 * 86_400_000).toISOString();
    const listed = await get(cookieAe, `/v1/bookings?location_id=${ext}&from=${from}&to=${to}`);
    expect(listed.status).toBe(200);
    expect((listed.body.data as unknown[]).length).toBe(2);
  });

  it('the doctor sees only the Contacts they treat; another answers 404 until an audited break-glass grant opens it', async () => {
    for (const [r, email] of [
      [ae(), SEED_DOCTOR_EMAIL],
      [inn(), SEED_DOCTOR_EMAIL_IN],
    ] as const) {
      const { treated, all, doctor } = await t.db.withTenant(r.tenantId, async ({ db }) => {
        const doctor = await db
          .selectFrom('platform.bookable_resource')
          .select(['membership_id', 'location_id', 'name'])
          .where('id', '=', r.doctor.resourceId as string)
          .executeTakeFirstOrThrow();
        const rows = await db
          .selectFrom('iam.service_relationship as s')
          .innerJoin('platform.bookable_resource as res', 'res.id', 's.resource_id')
          .select('s.contact_id')
          .where('res.membership_id', '=', doctor.membership_id as string)
          .where('s.valid_until', '>', clock.now())
          .execute();
        const all = await db.selectFrom('contact.contact').select('id').execute();
        return { treated: new Set(rows.map((x) => x.contact_id)), all: all.map((x) => x.id), doctor };
      });
      expect(doctor).toMatchObject({ location_id: r.scheduling.locationId, name: 'Chair 1' });
      // one attended visit: a relationship that outlives the future bookings
      const attended = await t.db.withTenant(r.tenantId, ({ db }) =>
        db
          .selectFrom('platform.booking_attendee as a')
          .innerJoin('platform.booking_resource as br', 'br.booking_id', 'a.booking_id')
          .select('a.contact_id')
          .where('br.resource_id', '=', r.doctor.resourceId as string)
          .where('a.status', '=', 'attended')
          .execute(),
      );
      expect(attended).toHaveLength(1);
      expect(treated.has(attended[0]?.contact_id as string)).toBe(true);
      expect(treated.size).toBeGreaterThan(0);
      const other = all.find((id) => !treated.has(id)) as string;
      expect(other, r.market).toBeTruthy();

      const cookie = await signIn(email);
      // the doctor can list Locations (names only), so the web shell shows them; no patient data comes with it
      expect((await get(cookie, '/v1/locations')).status).toBe(200);
      const list = await get(cookie, '/v1/contacts');
      expect(list.status, r.market).toBe(200);
      expect(new Set((list.body.data as { id: string }[]).map((c) => c.id))).toEqual(treated);
      const one = [...treated][0] as string;
      expect((await get(cookie, `/v1/contacts/${one}`)).status).toBe(200);
      expect((await get(cookie, `/v1/contacts/${other}`)).status).toBe(404);

      const opened = await write(cookie, '/v1/break-glass', {
        contact_id: other,
        reason_code: 'covering_colleague',
        note: BREAK_GLASS_NOTE,
      });
      expect(opened.status, r.market).toBe(201);
      const read = await get(cookie, `/v1/contacts/${other}`);
      expect(read.status, r.market).toBe(200);
      expect(read.body.id).toBe(other);
      const audits = await t.db.withTenant(r.tenantId, ({ db }) =>
        db
          .selectFrom('platform.audit_log')
          .select('action')
          .where('entity_id', '=', other)
          .where('action', 'in', ['break_glass.granted', 'contact.break_glass_read'])
          .execute(),
      );
      expect(audits.map((a) => a.action).sort()).toEqual(['break_glass.granted', 'contact.break_glass_read']);
      // still not in the list: a grant opens the one record only
      const after = (await get(cookie, '/v1/contacts')).body.data as { id: string }[];
      expect(after.some((c) => c.id === other)).toBe(false);
    }
  });

  it('a later run on a demo someone changed (renamed Location, an extra role) changes nothing and does not stop', async () => {
    const r = ae();
    await t.db.withTenant(r.tenantId, async ({ db }) => {
      await db
        .updateTable('platform.location')
        .set({ name: 'Renamed clinic (synthetic)' })
        .where('id', '=', r.scheduling.locationId)
        .execute();
      const staff = await db
        .selectFrom('iam.role_assignment as a')
        .innerJoin('iam.role as ro', 'ro.id', 'a.role_id')
        .select('a.membership_id')
        .where('ro.name', '=', 'Front desk (dev seed)')
        .executeTakeFirstOrThrow();
      const extra = await db
        .insertInto('iam.role')
        .values({ name: 'Extra role (test)' })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('iam.role_permission')
        .values({ role_id: extra.id, permission: 'tasks.view' })
        .execute();
      await db
        .insertInto('iam.role_assignment')
        .values({
          role_id: extra.id,
          membership_id: staff.membership_id,
          scope_type: 'tenant',
          location_id: null,
        })
        .execute();
    });
    const before = [await snapshot(ae().tenantId), await snapshot(inn().tenantId)];
    const again = await seedAllDemos({ db: t.db, clock, keys });
    expect(again.map((x) => [x.scheduling.seeded, x.permissionsAdded, x.staffRoleFound])).toEqual([
      [false, 0, true],
      [false, 0, true],
    ]);
    expect(again[0]?.scheduling.locationId).toBe(r.scheduling.locationId);
    expect(again[0]?.scheduling.externalLocationId).toBe(r.scheduling.externalLocationId);
    expect([await snapshot(ae().tenantId), await snapshot(inn().tenantId)]).toEqual(before);
  });

  it('no name, address or reason reached the log', () => {
    const all = logged.join('\n');
    expect(all).not.toContain('example.invalid');
    expect(all).not.toContain(DEMO_CANCEL_REASON);
    expect(all).not.toContain('Chair 1');
    expect(all).not.toContain(BREAK_GLASS_NOTE);
  });
});
