// M2 exit demo: the seeded bookings start at the next open slot, so "today" in the calendar has bookings when the
// Location is still open for two hours or more. A fresh dev database seeded on a weekday morning (TestClock), real
// PostgreSQL 18; the day rule itself is checked on its own for the evening and closed-day cases. A database seeded by
// the earlier seed (its demo on a Location that is not listed first) is topped up onto the first-listed one. Synthetic
// data only.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import type { IdentityKeys } from '../src/platform/identity/index.ts';
import { type DemoResult, MARKET_AE, seedAllDemos, seedDemo } from '../tools/dev/seed.ts';
import {
  addDays,
  bookingDays,
  DEMO_BOOKING_RULES,
  localDay,
  SCHEDULING_AE,
  SCHEDULING_IN,
  seedSchedulingDemo,
  zonedInstant,
} from '../tools/dev/seed-scheduling.ts';
import { createTestDb, type TestDb } from './support/db.ts';

let t: TestDb;
let keys: IdentityKeys;
// Thursday 08:00 in Dubai, 09:30 in India: both Locations open later today
const clock = new TestClock('2026-11-12T04:00:00Z');

beforeAll(async () => {
  t = await createTestDb();
  keys = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
});
afterAll(async () => {
  await t?.dispose();
});

describe('the seeded bookings start from the next open slot (M2 exit demo)', () => {
  let results: DemoResult[];

  it('a morning seed puts bookings on today, none before the notice period, still ten per tenant', async () => {
    results = await seedAllDemos({ db: t.db, clock, keys });
    for (const r of results) {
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
      expect(starts, r.market).toHaveLength(10);
      const days = starts.map((b) => localDay(zone, new Date(b.starts_at)));
      expect(days.filter((d) => d === today).length, r.market).toBeGreaterThan(0);
      const earliest = clock.now().getTime() + DEMO_BOOKING_RULES.minNoticeMin * 60_000;
      for (const b of starts) expect(new Date(b.starts_at).getTime()).toBeGreaterThanOrEqual(earliest);
    }
  });

  it('a second run on the same morning changes nothing', async () => {
    const again = await seedAllDemos({ db: t.db, clock, keys });
    expect(again.map((r) => [r.seeded, r.scheduling.seeded, r.scheduling.counts, r.doctor.counts])).toEqual([
      [false, false, {}, {}],
      [false, false, {}, {}],
    ]);
  });

  it('the day rule: today only while the Location is open for two hours or more', () => {
    const at = (iso: string) => new Date(iso);
    // Dubai closes 18:00 on a Thursday: at 15:59 and 16:00 local it is open for two hours or more, at 16:01 it is not
    expect(bookingDays('Asia/Dubai', at('2026-11-12T11:59:00Z'), SCHEDULING_AE.hours)[0]).toBe('2026-11-12');
    expect(bookingDays('Asia/Dubai', at('2026-11-12T12:00:00Z'), SCHEDULING_AE.hours)[0]).toBe('2026-11-12');
    expect(bookingDays('Asia/Dubai', at('2026-11-12T12:01:00Z'), SCHEDULING_AE.hours)[0]).toBe('2026-11-13');
    // a Sunday (closed): the next day
    expect(bookingDays('Asia/Dubai', at('2026-11-15T05:00:00Z'), SCHEDULING_AE.hours)[0]).toBe('2026-11-16');
    // India closes 19:00: 18:30 local is too late
    expect(bookingDays('Asia/Kolkata', at('2026-11-12T13:00:00Z'), SCHEDULING_IN.hours)[0]).toBe(
      '2026-11-13',
    );
    const week = bookingDays('Asia/Kolkata', at('2026-11-12T04:00:00Z'), SCHEDULING_IN.hours);
    expect(week).toEqual(Array.from({ length: 7 }, (_, i) => addDays('2026-11-12', i)));
  });

  it('local wall-clock times turn into the right instants', () => {
    expect(zonedInstant('2026-11-12', '10:00', 'Asia/Dubai').toISOString()).toBe('2026-11-12T06:00:00.000Z');
    expect(zonedInstant('2026-11-12', '10:00', 'Asia/Kolkata').toISOString()).toBe(
      '2026-11-12T04:30:00.000Z',
    );
  });

  it('a database seeded earlier with the demo on another Location gets it on the first-listed one, once', async () => {
    const old = await createTestDb();
    try {
      const base = await seedDemo({ db: old.db, clock, keys }, MARKET_AE);
      const ids = await old.db.withTenant(base.tenantId, async ({ db }) =>
        (await db.selectFrom('platform.location').select('id').orderBy('id').execute()).map((l) => l.id),
      );
      const staff = await old.db.withTenant(
        base.tenantId,
        async ({ db }) =>
          (
            await db
              .selectFrom('iam.role_assignment')
              .select('membership_id')
              .where('membership_id', 'is not', null)
              .executeTakeFirstOrThrow()
          ).membership_id as string,
      );
      // the earlier seed's placement: the demo on the last Location by id, Unite on the middle one
      await seedSchedulingDemo(
        { db: old.db, clock },
        {
          tenantId: base.tenantId,
          places: { locationId: ids[2] as string, externalLocationId: ids[1] as string, firstListed: false },
          membershipId: staff,
          demo: SCHEDULING_AE,
        },
      );
      const [ae] = await seedAllDemos({ db: old.db, clock, keys });
      expect(ae?.scheduling).toMatchObject({
        seeded: true,
        locationId: ids[0],
        externalLocationId: ids[1],
        firstListed: true,
      });
      // types and services are tenant-wide: the earlier ones are used again, none twice
      expect(ae?.scheduling.counts.services).toBeUndefined();
      expect(ae?.scheduling.counts.bookings).toBe(10);
      expect(ae?.doctor.counts['resource links']).toBe(1);
      const names = await old.db.withTenant(base.tenantId, async ({ db }) =>
        (await db.selectFrom('platform.booking_service').select('name').execute()).map((x) => x.name).sort(),
      );
      expect(names).toEqual(['Check-up', 'Cleaning', 'Group workshop']);
      const again = await seedAllDemos({ db: old.db, clock, keys });
      expect(again.map((r) => [r.scheduling.counts, r.doctor.counts])).toEqual([
        [{}, {}],
        [{}, {}],
      ]);
    } finally {
      await old.dispose();
    }
  });
});
