// Proof A8 (claude/14 §2(a)): the double-booking constraint under concurrency (PADR-061, 05e §11.1, 027, 013).
// Criteria, each with its test below:
//   1. two concurrent overlapping bookings of one resource, buffers included: one wins, the other gets a clear conflict
//   2. group capacity holds under a row lock
//   3. overbooking only with `scheduling.overbook` and a reason
//   4. reservations count, expire through a pool (b) work item and free the slot
//   5. recurring hours are correct across daylight-saving changes for two packs
//   6. attendance actions move the funnel on Scheduling Locations; on external Locations: 422 field_owned_by_external_system
// Plus isolation: another tenant's booking, resource and reservation answer like unknown ones.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addAttendee,
  type BookingEvents,
  bookingSourceFor,
  cancelBooking,
  createBooking,
  createReservation,
  type LockedResources,
  lockResources,
  RESERVATION_EXPIRE_KIND,
  RESERVATION_HOLD_MS,
  recordAttendance,
  releaseReservation,
  rescheduleBooking,
  reservationExpireKind,
} from '../../src/platform/booking/index.ts';
import { moveOccupancy, occupy } from '../../src/platform/booking/occupancy.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { PROBLEMS, ProblemError, problemBody } from '../../src/platform/http/problems.ts';
import { addStaffMember } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { expandHours, PACK_AE, PACK_IN, zonedToUtc } from '../../src/platform/locale/index.ts';
import { createAccess, platformPermissions } from '../../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { grantPermissions } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testEvents } from '../support/events.ts';
import { testKeys } from '../support/identity.ts';
import { PACK_TEST_NORTH, PACK_TEST_SOUTH } from '../support/locale-packs.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-06-01T06:00:00Z');
const catalogue = platformPermissions();
const keys = testKeys();
const MIN = 60_000;
const at = (hhmm: string, day = '2026-06-02') => new Date(`${day}T${hhmm}:00Z`);

let t: TestDb;
let A: Tenant;
let B: Tenant;
let locA: string;
let seq = 0;
const registry = new WorkRegistry();

interface Fixture {
  resource: string;
  plain: string; // 30 min, no buffers, capacity 1
  buffered: string; // 30 min, 10 before, 15 after
  group: string; // 30 min, capacity 3
}
let fx: Fixture;

type Actor = { kind: 'membership'; id: string };
async function staff(tenant: Tenant, permissions: string[]): Promise<Actor> {
  const m = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `a8-${++seq}.example@example.invalid`,
  });
  const actor: Actor = { kind: 'membership', id: m.membershipId };
  await grantPermissions(t.db, tenant.tenantId, actor, permissions);
  return actor;
}

/** One unit of work in a tenant, with the real permission check available as `access`. */
function run<T>(
  tenant: Tenant,
  actor: Actor,
  fn: (
    tx: TenantTx,
    deps: { clock: TestClock; access: ReturnType<typeof createAccess>; events: BookingEvents },
  ) => Promise<T>,
): Promise<T> {
  return t.db.withTenant(tenant.tenantId, (tx) =>
    fn(tx, { clock, access: createAccess({ tx, catalogue, actor, clock }), events: testEvents() }),
  );
}

async function makeResource(tenant: Tenant, locationId: string, name: string): Promise<string> {
  return t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ location_id: locationId, name })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
}

async function makeService(
  tenant: Tenant,
  name: string,
  o: { before?: number; after?: number; capacity?: number } = {},
): Promise<string> {
  return t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const r = await db
      .insertInto('platform.booking_service')
      .values({
        name,
        duration_minutes: 30,
        buffer_before_min: o.before ?? 0,
        buffer_after_min: o.after ?? 0,
        group_capacity: o.capacity ?? 1,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
}

const locationOf = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const l = await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow();
    return l.id;
  });

async function expectProblem(p: Promise<unknown>, code: string): Promise<void> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e, `expected problem ${code}`).toBeInstanceOf(ProblemError);
  expect((e as ProblemError).code).toBe(code);
}

const outcomes = (results: PromiseSettledResult<unknown>[]) => ({
  won: results.filter((r) => r.status === 'fulfilled').length,
  // a database error (deadlock, timeout) shows as its SQLSTATE and message, so a failure names its cause
  codes: results.flatMap((r) =>
    r.status === 'rejected'
      ? [
          r.reason instanceof ProblemError
            ? r.reason.code
            : `${(r.reason as { code?: string }).code ?? 'error'}: ${(r.reason as Error).message}`,
        ]
      : [],
  ),
});

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 20 });
  A = await makeTenant(t.db, 'A8 A', 'AE');
  B = await makeTenant(t.db, 'A8 B', 'IN');
  locA = await locationOf(A);
  registry.register(reservationExpireKind(clock));
  fx = {
    resource: await makeResource(A, locA, 'Chair 1'),
    plain: await makeService(A, 'Check-up'),
    buffered: await makeService(A, 'Cleaning', { before: 10, after: 15 }),
    group: await makeService(A, 'Class', { capacity: 3 }),
  };
});
afterAll(async () => {
  await t?.dispose();
});

describe('A8.1 — overlapping bookings of one resource', () => {
  it('registers the expiry work kind with every PADR-049 field (pool b)', () => {
    const k = registry.get(RESERVATION_EXPIRE_KIND);
    expect(k.pool).toBe('b');
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
  });

  it('twenty concurrent identical requests: exactly one wins, the rest get 409 slot_conflict', async () => {
    for (let round = 0; round < 5; round++) {
      const resource = await makeResource(A, locA, `Race ${round}`);
      const admin = await staff(A, []);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () =>
          run(A, admin, (tx, deps) =>
            createBooking(tx, deps, {
              locationId: locA,
              serviceId: fx.plain,
              startsAt: at('09:00'),
              resourceIds: [resource],
            }),
          ),
        ),
      );
      const o = outcomes(results);
      expect({ won: o.won, codes: [...new Set(o.codes)] }, `round ${round}`).toEqual({
        won: 1,
        codes: ['slot_conflict'],
      });
      const rows = await t.db.withTenant(A.tenantId, async ({ db }) =>
        db.selectFrom('platform.booking_resource').select('id').where('resource_id', '=', resource).execute(),
      );
      expect(rows).toHaveLength(1); // the losers left nothing behind
    }
  });

  it('concurrent overlapping (not identical) starts: still exactly one winner', async () => {
    const resource = await makeResource(A, locA, 'Race offset');
    const admin = await staff(A, []);
    const starts = ['10:00', '10:10', '10:20', '10:29', '10:05', '10:15'];
    const results = await Promise.allSettled(
      starts.map((s) =>
        run(A, admin, (tx, deps) =>
          createBooking(tx, deps, {
            locationId: locA,
            serviceId: fx.plain,
            startsAt: at(s),
            resourceIds: [resource],
          }),
        ),
      ),
    );
    const o = outcomes(results);
    expect({ won: o.won, codes: [...new Set(o.codes)] }).toEqual({ won: 1, codes: ['slot_conflict'] });
  });

  it('buffers count: the occupied range includes buffer before and after', async () => {
    const resource = await makeResource(A, locA, 'Buffers');
    const admin = await staff(A, []);
    const book = (service: string, start: string) =>
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: service,
          startsAt: at(start),
          resourceIds: [resource],
        }),
      );
    // 10:00-10:30 with buffers occupies 09:50-10:45
    await book(fx.buffered, '10:00');
    await expectProblem(book(fx.plain, '10:40'), 'slot_conflict'); // inside the after-buffer
    await expectProblem(book(fx.plain, '09:30'), 'slot_conflict'); // 09:30-10:00 touches nothing but the before-buffer is 09:50
    await book(fx.plain, '10:45'); // starts exactly where the range ends: free
    await book(fx.plain, '09:20'); // 09:20-09:50 ends exactly where the range starts: free
  });

  it('a cancelled booking frees the slot; a booking in another tenant never collides', async () => {
    const resource = await makeResource(A, locA, 'Cancel');
    const admin = await staff(A, []);
    const first = await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('11:00'),
        resourceIds: [resource],
      }),
    );
    await run(A, admin, (tx, deps) =>
      cancelBooking(tx, deps, { bookingId: first.id, reason: 'patient asked' }),
    );
    await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('11:00'),
        resourceIds: [resource],
      }),
    );
    const locB = await locationOf(B);
    const resB = await makeResource(B, locB, 'Chair B');
    const svcB = await makeService(B, 'Check-up B');
    const adminB = await staff(B, []);
    await run(B, adminB, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locB,
        serviceId: svcB,
        startsAt: at('11:00'),
        resourceIds: [resB],
      }),
    );
  });

  it('a person with no fixed Location cannot be booked at two Locations at the same time', async () => {
    const locA2 = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const l = await db
        .insertInto('platform.location')
        .values({ name: `Second ${++seq}`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow();
      return l.id;
    });
    const doctor = await t.db.withTenant(A.tenantId, async ({ db }) => {
      const r = await db
        .insertInto('platform.bookable_resource')
        .values({ location_id: null, name: `Doctor ${++seq}` })
        .returning('id')
        .executeTakeFirstOrThrow();
      return r.id;
    });
    const admin = await staff(A, []);
    const book = (locationId: string, start: string) =>
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId,
          serviceId: fx.plain,
          startsAt: at(start),
          resourceIds: [doctor],
        }),
      );
    await book(locA, '08:00');
    await expectProblem(book(locA2, '08:10'), 'slot_conflict'); // same person, other Location, overlapping
    await book(locA2, '09:00'); // later the same day is fine
    // a chair fixed to Location A cannot be booked for a booking at Location B
    await expectProblem(
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA2,
          serviceId: fx.plain,
          startsAt: at('12:00'),
          resourceIds: [fx.resource],
        }),
      ),
      'not_found',
    );
  });

  it('reschedule: into a taken slot is a conflict and changes nothing; into a free slot frees the old one', async () => {
    const resource = await makeResource(A, locA, 'Reschedule');
    const admin = await staff(A, []);
    const book = (start: string) =>
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: fx.plain,
          startsAt: at(start),
          resourceIds: [resource],
        }),
      );
    const one = await book('13:00');
    await book('14:00');
    await expectProblem(
      run(A, admin, (tx, deps) =>
        rescheduleBooking(tx, deps, {
          bookingId: one.id,
          startsAt: at('14:10'),
        }),
      ),
      'slot_conflict',
    );
    const unchanged = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking')
        .select(['starts_at', 'version'])
        .where('id', '=', one.id)
        .executeTakeFirstOrThrow(),
    );
    expect(new Date(unchanged.starts_at).toISOString()).toBe(at('13:00').toISOString());
    expect(unchanged.version).toBe(1);
    await run(A, admin, (tx, deps) =>
      rescheduleBooking(tx, deps, { bookingId: one.id, startsAt: at('15:00') }),
    );
    await book('13:00'); // the old slot is free again
  });
});

describe('A8 — the proof can fail', () => {
  it('without the exclusion constraint the same race produces several winners (mutation check)', async () => {
    const t2 = await createTestDb({ appPoolSize: 12 });
    try {
      const T = await makeTenant(t2.db, 'A8 mutation', 'AE');
      const loc = await t2.db.withTenant(
        T.tenantId,
        async ({ db }) =>
          (await db.selectFrom('platform.location').select('id').executeTakeFirstOrThrow()).id,
      );
      const owner = await t2.raw('crm_owner');
      await owner.query(
        'alter table platform.resource_occupancy drop constraint resource_occupancy_no_overlap',
      );
      const resource = await t2.db.withTenant(
        T.tenantId,
        async ({ db }) =>
          (
            await db
              .insertInto('platform.bookable_resource')
              .values({ location_id: loc, name: 'Chair' })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id,
      );
      const service = await t2.db.withTenant(
        T.tenantId,
        async ({ db }) =>
          (
            await db
              .insertInto('platform.booking_service')
              .values({ name: 'Check-up', duration_minutes: 30 })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id,
      );
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          t2.db.withTenant(T.tenantId, (tx) =>
            createBooking(
              tx,
              {
                events: testEvents(),
                clock,
                access: createAccess({ tx, catalogue, actor: { kind: 'membership', id: uuidv7() }, clock }),
              },
              { locationId: loc, serviceId: service, startsAt: at('09:00'), resourceIds: [resource] },
            ),
          ),
        ),
      );
      expect(outcomes(results).won).toBeGreaterThan(1);
    } finally {
      await t2.dispose();
    }
  });
});

describe('A8 — a hold and its expiry item are one unit', () => {
  it('a rolled-back reservation leaves neither a hold nor a work item', async () => {
    const resource = await makeResource(A, locA, `Atomic ${++seq}`);
    const admin = await staff(A, []);
    const corr = uuidv7();
    await expect(
      run(A, admin, async (tx, deps) => {
        await createReservation(
          tx,
          { ...deps, registry, correlationId: corr },
          { resourceId: resource, startsAt: at('07:00', '2026-06-11'), endsAt: at('07:30', '2026-06-11') },
        );
        throw new Error('caller failed after the hold');
      }),
    ).rejects.toThrow('caller failed');
    const left = await t.db.withTenant(A.tenantId, async ({ db }) => ({
      holds: await db
        .selectFrom('platform.slot_reservation')
        .select('id')
        .where('resource_id', '=', resource)
        .execute(),
      items: await db
        .selectFrom('platform.work_item')
        .select('id')
        .where('correlation_id', '=', corr)
        .execute(),
    }));
    expect(left.holds).toHaveLength(0);
    expect(left.items).toHaveLength(0);
  });
});

describe('A8.1c — mixed concurrent work on the same resources never deadlocks', () => {
  it('multi-resource bookings in opposite orders: one winner, no leftovers', async () => {
    for (let round = 0; round < 3; round++) {
      const r1 = await makeResource(A, locA, `Multi ${round} a ${++seq}`);
      const r2 = await makeResource(A, locA, `Multi ${round} b ${++seq}`);
      const admin = await staff(A, []);
      const results = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) =>
          run(A, admin, (tx, deps) =>
            createBooking(tx, deps, {
              locationId: locA,
              serviceId: fx.plain,
              startsAt: at('08:00', '2026-06-13'),
              resourceIds: i % 2 === 0 ? [r1, r2] : [r2, r1],
            }),
          ),
        ),
      );
      const o = outcomes(results);
      expect({ won: o.won, codes: [...new Set(o.codes)] }, `round ${round}`).toEqual({
        won: 1,
        codes: ['slot_conflict'],
      });
      const links = await t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .selectFrom('platform.booking_resource')
          .select('id')
          .where('resource_id', 'in', [r1, r2])
          .execute(),
      );
      expect(links).toHaveLength(2); // the winner's two links; the losers left nothing
    }
  });

  it('reschedules, cancels and new bookings racing for one slot: only clean conflicts, one holder', async () => {
    for (let round = 0; round < 3; round++) {
      const resource = await makeResource(A, locA, `Mixed ${round} ${++seq}`);
      const admin = await staff(A, []);
      const book = (start: string) =>
        run(A, admin, (tx, deps) =>
          createBooking(tx, deps, {
            locationId: locA,
            serviceId: fx.plain,
            startsAt: at(start, '2026-06-14'),
            resourceIds: [resource],
          }),
        );
      const existing = await Promise.all(['06:00', '07:00', '08:00', '09:00', '10:00', '11:00'].map(book));
      const target = at('15:00', '2026-06-14');
      const ops: Promise<unknown>[] = [
        ...existing.map((b) =>
          run(A, admin, (tx, deps) => rescheduleBooking(tx, deps, { bookingId: b.id, startsAt: target })),
        ),
        ...existing
          .slice(0, 2)
          .map((b) =>
            run(A, admin, (tx, deps) => cancelBooking(tx, deps, { bookingId: b.id, reason: 'moved away' })),
          ),
        book('15:00'),
        book('15:10'),
      ];
      const results = await Promise.allSettled(ops);
      const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
      for (const f of failures) {
        // a reschedule of a booking that a racing cancel already took is a clean "cancelled", a lost race a clean conflict
        expect(['slot_conflict', 'booking_cancelled'], String(f)).toContain((f as ProblemError).code);
      }
      const holders = await t.db.withTenant(A.tenantId, ({ db }) =>
        sql<{ n: number }>`
          select count(*)::int as n from platform.resource_occupancy
          where resource_id = ${resource} and active and not overbooked and occupied && tstzrange(${target}, ${new Date(target.getTime() + 30 * MIN)}, '[)')`.execute(
          db,
        ),
      );
      expect(holders.rows[0]?.n).toBeLessThanOrEqual(1);
    }
  });
});

describe('A8.1b — a buffered newcomer against a plain booking', () => {
  it("the newcomer's own buffers are counted too", async () => {
    const resource = await makeResource(A, locA, `Buffers 2 ${++seq}`);
    const admin = await staff(A, []);
    const book = (service: string, start: string) =>
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: service,
          startsAt: at(start, '2026-06-12'),
          resourceIds: [resource],
        }),
      );
    await book(fx.plain, '10:00'); // occupies 10:00-10:30
    await expectProblem(book(fx.buffered, '10:35'), 'slot_conflict'); // its 10 min before-buffer starts at 10:25
    await expectProblem(book(fx.buffered, '09:20'), 'slot_conflict'); // ends 09:50, after-buffer runs to 10:05
    await book(fx.buffered, '10:40'); // before-buffer starts exactly at 10:30
  });
});

describe('A8.2 — group capacity under a row lock', () => {
  it('ten concurrent joins to a capacity-3 session: exactly three get in', async () => {
    for (let round = 0; round < 3; round++) {
      const resource = await makeResource(A, locA, `Group ${round}`);
      const admin = await staff(A, []);
      const booking = await run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: fx.group,
          startsAt: at('16:00'),
          resourceIds: [resource],
        }),
      );
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          run(A, admin, (tx, deps) =>
            addAttendee(tx, deps, {
              bookingId: booking.id,
              contactId: uuidv7(),
            }),
          ),
        ),
      );
      const o = outcomes(results);
      expect(o.won, `round ${round}`).toBe(3);
      expect(new Set(o.codes)).toEqual(new Set(['capacity_full']));
    }
  });

  it('the same contact twice is a clear 400, not a database error', async () => {
    const resource = await makeResource(A, locA, 'Group dup');
    const admin = await staff(A, []);
    const contactId = uuidv7();
    const b = await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.group,
        startsAt: at('18:00'),
        resourceIds: [resource],
        contactIds: [contactId],
      }),
    );
    await expectProblem(
      run(A, admin, (tx, deps) => addAttendee(tx, deps, { bookingId: b.id, contactId })),
      'bad_request',
    );
  });

  it('creating a booking with more people than the capacity is refused', async () => {
    const resource = await makeResource(A, locA, 'Group over');
    const admin = await staff(A, []);
    await expectProblem(
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: fx.group,
          startsAt: at('17:00'),
          resourceIds: [resource],
          contactIds: [uuidv7(), uuidv7(), uuidv7(), uuidv7()],
        }),
      ),
      'capacity_full',
    );
  });
});

describe('A8.3 — overbooking needs the permission and a reason', () => {
  it('without scheduling.overbook: 403, nothing written; with it but no reason: 400; with both: allowed and flagged', async () => {
    const resource = await makeResource(A, locA, 'Overbook');
    const admin = await staff(A, []);
    const boss = await staff(A, ['scheduling.overbook']);
    const base = {
      locationId: locA,
      serviceId: fx.plain,
      startsAt: at('09:00', '2026-06-03'),
      resourceIds: [resource],
    };
    await run(A, admin, (tx, deps) => createBooking(tx, deps, base));

    await expectProblem(
      run(A, admin, (tx, deps) => createBooking(tx, deps, { ...base, overbook: { reason: 'VIP' } })),
      'forbidden',
    );
    await expectProblem(
      run(A, boss, (tx, deps) => createBooking(tx, deps, { ...base, overbook: { reason: '  ' } })),
      'bad_request',
    );
    await expectProblem(
      run(A, boss, (tx, deps) => createBooking(tx, deps, base)),
      'slot_conflict',
    ); // the permission alone does not skip the rule
    const over = await run(A, boss, (tx, deps) =>
      createBooking(tx, deps, {
        ...base,
        overbook: { reason: 'emergency patient' },
      }),
    );
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      sql<{ overbooked: boolean; overbook_reason: string | null }>`
        select o.overbooked, o.overbook_reason from platform.resource_occupancy o
        join platform.booking_resource l on l.id = o.booking_resource_id
        where l.booking_id = ${over.id}`.execute(db),
    );
    expect(rows.rows).toEqual([{ overbooked: true, overbook_reason: 'emergency patient' }]); // the reason is recorded
    // a normal booking still cannot take the slot of the first, normal booking
    await expectProblem(
      run(A, admin, (tx, deps) => createBooking(tx, deps, base)),
      'slot_conflict',
    );
  });

  it('attendees past capacity need the permission and a reason too', async () => {
    const resource = await makeResource(A, locA, 'Overbook group');
    const admin = await staff(A, []);
    const boss = await staff(A, ['scheduling.overbook']);
    const b = await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.group,
        startsAt: at('09:00', '2026-06-04'),
        resourceIds: [resource],
        contactIds: [uuidv7(), uuidv7(), uuidv7()],
      }),
    );
    await expectProblem(
      run(A, admin, (tx, deps) => addAttendee(tx, deps, { bookingId: b.id, contactId: uuidv7() })),
      'capacity_full',
    );
    await expectProblem(
      run(A, admin, (tx, deps) =>
        addAttendee(tx, deps, {
          bookingId: b.id,
          contactId: uuidv7(),
          overbook: { reason: 'VIP' },
        }),
      ),
      'forbidden',
    );
    await run(A, boss, (tx, deps) =>
      addAttendee(tx, deps, {
        bookingId: b.id,
        contactId: uuidv7(),
        overbook: { reason: 'VIP' },
      }),
    );
  });
});

describe('A8.3 — overbooking only where something is really over', () => {
  it('asking to overbook a free slot or a session with room is an ordinary booking: the flag stays off', async () => {
    const boss = await staff(A, ['scheduling.overbook']);
    const admin = await staff(A, []);
    const resource = await makeResource(A, locA, `Overbook free ${++seq}`);
    const b = await run(A, boss, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.group,
        startsAt: at('09:00', '2026-06-10'),
        resourceIds: [resource],
        overbook: { reason: 'just in case' },
      }),
    );
    // the slot is not hidden from the rule: a normal booking still collides with it
    await expectProblem(
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: fx.plain,
          startsAt: at('09:10', '2026-06-10'),
          resourceIds: [resource],
        }),
      ),
      'slot_conflict',
    );
    const flags = await t.db.withTenant(A.tenantId, ({ db }) =>
      sql<{ overbooked: boolean }>`
        select o.overbooked from platform.resource_occupancy o
        join platform.booking_resource l on l.id = o.booking_resource_id
        where l.booking_id = ${b.id}`.execute(db),
    );
    expect(flags.rows.map((r) => r.overbooked)).toEqual([false]);

    await run(A, boss, (tx, deps) =>
      addAttendee(tx, deps, { bookingId: b.id, contactId: uuidv7(), overbook: { reason: 'extra chair' } }),
    );
    const att = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select('overbooked')
        .where('booking_id', '=', b.id)
        .execute(),
    );
    expect(att.map((a) => a.overbooked)).toEqual([false]); // room left, so not over
  });
});

describe('A8.4 — reservations count, expire through a pool (b) item and free the slot', () => {
  const pool = () =>
    new WorkerPool(t.db, registry, clock, {
      pool: 'b',
      workerId: 'a8',
      concurrency: 2,
    });
  // one round claims only a few items per tenant; keep going until nothing due is left
  const drain = async () => {
    const all: { kind: string }[] = [];
    for (;;) {
      const got = await pool().runOnce();
      if (got.length === 0) return all;
      all.push(...got);
    }
  };

  it('a reservation blocks a booking; the expiry item frees the slot', async () => {
    const resource = await makeResource(A, locA, 'Hold');
    const admin = await staff(A, []);
    const day = '2026-06-05';
    const hold = await run(A, admin, async (tx, deps) => {
      const r = await createReservation(
        tx,
        { ...deps, registry, correlationId: uuidv7() },
        {
          resourceId: resource,
          startsAt: at('09:00', day),
          endsAt: at('09:30', day),
        },
      );
      return r;
    });
    expect(hold.expiresAt.getTime() - clock.now().getTime()).toBe(RESERVATION_HOLD_MS);
    const book = () =>
      run(A, admin, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locA,
          serviceId: fx.plain,
          startsAt: at('09:00', day),
          resourceIds: [resource],
        }),
      );
    await expectProblem(book(), 'slot_conflict');
    // a second hold on the same slot collides in the same constraint
    await expectProblem(
      run(A, admin, (tx, deps) =>
        createReservation(
          tx,
          { ...deps, registry, correlationId: uuidv7() },
          {
            resourceId: resource,
            startsAt: at('09:10', day),
            endsAt: at('09:40', day),
          },
        ),
      ),
      'slot_conflict',
    );

    // before the hold ends the item is not due: nothing runs
    expect(await drain()).toHaveLength(0);
    clock.advance(RESERVATION_HOLD_MS + MIN);
    const ran = await drain();
    expect(ran.length).toBeGreaterThan(0);
    expect(new Set(ran.map((i) => i.kind))).toEqual(new Set([RESERVATION_EXPIRE_KIND]));

    const state = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.slot_reservation')
        .select('state')
        .where('id', '=', hold.id)
        .executeTakeFirstOrThrow(),
    );
    expect(state.state).toBe('expired');
    const item = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select('state')
        .where('ref_id', '=', hold.id)
        .executeTakeFirstOrThrow(),
    );
    expect(item.state).toBe('done');
    // the handler itself freed the slot (not the lazy drop inside a new booking, which has not run yet)
    const occ = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.resource_occupancy')
        .select('active')
        .where('reservation_id', '=', hold.id)
        .execute(),
    );
    expect(occ.map((o) => o.active)).toEqual([false]);
    await book(); // the slot is free
  });

  it('a lapsed hold stops blocking at once, even if the worker is behind', async () => {
    const resource = await makeResource(A, locA, 'Hold lag');
    const admin = await staff(A, []);
    await run(A, admin, (tx, deps) =>
      createReservation(
        tx,
        { ...deps, registry, correlationId: uuidv7() },
        {
          resourceId: resource,
          startsAt: at('10:00', '2026-06-06'),
          endsAt: at('10:30', '2026-06-06'),
        },
      ),
    );
    clock.advance(RESERVATION_HOLD_MS + MIN); // no work item ran
    await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('10:00', '2026-06-06'),
        resourceIds: [resource],
      }),
    );
  });

  it('release frees the slot; releasing twice is harmless; the item for a released hold finishes cleanly', async () => {
    const resource = await makeResource(A, locA, 'Hold release');
    const admin = await staff(A, []);
    const day = '2026-06-07';
    const hold = await run(A, admin, async (tx, deps) => {
      const r = await createReservation(
        tx,
        { ...deps, registry, correlationId: uuidv7() },
        {
          resourceId: resource,
          startsAt: at('08:00', day),
          endsAt: at('08:30', day),
        },
      );
      return r;
    });
    await run(A, admin, (tx) => releaseReservation(tx, hold.id));
    await run(A, admin, (tx) => releaseReservation(tx, hold.id));
    await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('08:00', day),
        resourceIds: [resource],
      }),
    );
    clock.advance(RESERVATION_HOLD_MS + MIN);
    await drain();
    const state = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.slot_reservation')
        .select('state')
        .where('id', '=', hold.id)
        .executeTakeFirstOrThrow(),
    );
    expect(state.state).toBe('released'); // the item did not turn it into "expired"
    const item = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select('state')
        .where('ref_id', '=', hold.id)
        .executeTakeFirstOrThrow(),
    );
    expect(item.state).toBe('done');
  });
});

describe('A8.5 — recurring hours across daylight saving, two packs', () => {
  // The Location's weekly rule is local wall-clock; the booked time is the UTC instant of the day's opening.
  const everyDay = [1, 2, 3, 4, 5, 6, 7].map((day) => ({
    day,
    open: '09:00',
    close: '12:00',
  }));

  const cases = [
    {
      pack: PACK_TEST_NORTH,
      changeDay: '2026-03-08',
      skipHour: 2,
      before: '2026-03-07',
      after: '2026-03-09',
      jump: 'forward',
      utcShiftHours: -1,
    },
    {
      pack: PACK_TEST_NORTH,
      changeDay: '2026-11-01',
      skipHour: 1,
      before: '2026-10-31',
      after: '2026-11-02',
      jump: 'back',
      utcShiftHours: 1,
    },
    {
      pack: PACK_TEST_SOUTH,
      changeDay: '2026-04-05',
      skipHour: 2,
      before: '2026-04-04',
      after: '2026-04-06',
      jump: 'back',
      utcShiftHours: 1,
    },
    {
      pack: PACK_TEST_SOUTH,
      changeDay: '2026-10-04',
      skipHour: 2,
      before: '2026-10-03',
      after: '2026-10-05',
      jump: 'forward',
      utcShiftHours: -1,
    },
  ];
  for (const c of cases) {
    it(`${c.pack.countryCode}: opening stays 09:00 local when the clocks go ${c.jump}; the UTC instant moves ${c.utcShiftHours}h`, async () => {
      const tz = c.pack.defaults.timeZone;
      const open = (d: string) => expandHours(d, everyDay, [], tz)[0]?.start;
      const a = open(c.before);
      const b = open(c.after);
      expect(a && b).toBeTruthy();
      const days = 2 * 24;
      const diffHours = ((b as Date).getTime() - (a as Date).getTime()) / 3_600_000 - days;
      expect(diffHours).toBe(c.utcShiftHours);

      // the opening is 09:00 on the Location's own clock on both days, whatever the UTC instant is
      const localHour = (d: Date) =>
        new Intl.DateTimeFormat('en-GB', {
          timeZone: tz,
          hour: '2-digit',
          minute: '2-digit',
          hourCycle: 'h23',
        }).format(d);
      expect(localHour(a as Date)).toBe('09:00');
      expect(localHour(b as Date)).toBe('09:00');

      // On the change day itself the booking rule meets the clock: the local time the clock skips moves forward
      // to the same instant as the local time after the jump (one slot, so the second booking conflicts); the
      // local time that happens twice means the first one, and the second occurrence is a different instant.
      const [y, m, d] = c.changeDay.split('-').map(Number) as [number, number, number];
      const resource = await makeResource(A, locA, `DST ${c.pack.countryCode} ${c.changeDay}`);
      const admin = await staff(A, []);
      const book = (start: Date) =>
        run(A, admin, (tx, deps) =>
          createBooking(tx, deps, {
            locationId: locA,
            serviceId: fx.plain,
            startsAt: start,
            resourceIds: [resource],
          }),
        );
      if (c.jump === 'forward') {
        const skipped = zonedToUtc(y, m, d, c.skipHour, 30, tz);
        const after = zonedToUtc(y, m, d, c.skipHour + 1, 30, tz);
        expect(skipped.getTime()).toBe(after.getTime());
        await book(skipped);
        await expectProblem(book(after), 'slot_conflict');
      } else {
        const first = zonedToUtc(y, m, d, c.skipHour, 30, tz);
        const second = new Date(first.getTime() + 3_600_000); // the same wall-clock time, an hour later
        expect(localHour(first)).toBe(localHour(second));
        await book(first);
        await book(second);
        await expectProblem(book(zonedToUtc(y, m, d, c.skipHour, 30, tz)), 'slot_conflict');
      }
    });
  }

  it('India and the UAE never change their clocks: the same local opening is the same UTC time all year', () => {
    for (const pack of [PACK_IN, PACK_AE]) {
      const tz = pack.defaults.timeZone;
      const times = ['2026-01-05', '2026-03-09', '2026-07-06', '2026-11-02'].map((d) =>
        expandHours(d, everyDay, [], tz)[0]?.start.toISOString().slice(11, 16),
      );
      expect(new Set(times).size, pack.countryCode).toBe(1);
    }
  });
});

describe('A8.6 — attendance actions and who owns the fields', () => {
  async function bookingWithAttendee() {
    const resource = await makeResource(A, locA, `Attend ${++seq}`);
    const admin = await staff(A, []);
    const b = await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('09:00', '2026-06-08'),
        resourceIds: [resource],
        contactIds: [uuidv7()],
      }),
    );
    const a = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select('id')
        .where('booking_id', '=', b.id)
        .executeTakeFirstOrThrow(),
    );
    return { admin, bookingId: b.id, attendeeId: a.id };
  }
  const statusOf = (attendeeId: string) =>
    t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.booking_attendee')
        .select(['status', 'attended_at'])
        .where('id', '=', attendeeId)
        .executeTakeFirstOrThrow(),
    );

  it('on a Scheduling Location: confirm, then attended sets the attended_at marker (the funnel is proved in funnel-attended-e2e.test.ts); no_show does not', async () => {
    const source = bookingSourceFor([]);
    const x = await bookingWithAttendee();
    const act = (action: 'confirm' | 'attended' | 'no_show') =>
      run(A, x.admin, (tx, deps) =>
        recordAttendance(
          tx,
          { events: testEvents(), clock: deps.clock, sourceOf: () => source },
          { bookingId: x.bookingId, attendeeId: x.attendeeId, action },
        ),
      );
    await act('confirm');
    expect((await statusOf(x.attendeeId)).status).toBe('confirmed');
    await act('attended');
    const done = await statusOf(x.attendeeId);
    expect(done.status).toBe('attended');
    expect(done.attended_at).not.toBeNull();
    await expectProblem(act('no_show'), 'bad_request'); // already attended

    const y = await bookingWithAttendee();
    await run(A, y.admin, (tx, deps) =>
      recordAttendance(
        tx,
        { events: testEvents(), clock: deps.clock, sourceOf: () => source },
        { bookingId: y.bookingId, attendeeId: y.attendeeId, action: 'no_show' },
      ),
    );
    const ns = await statusOf(y.attendeeId);
    expect(ns.status).toBe('no_show');
    expect(ns.attended_at).toBeNull();
  });

  it('on an external (Unite) Location: 422 field_owned_by_external_system and nothing changes', async () => {
    const source = bookingSourceFor(['connection-unite-1']);
    const x = await bookingWithAttendee();
    for (const action of ['confirm', 'attended', 'no_show'] as const) {
      await expectProblem(
        run(A, x.admin, (tx, deps) =>
          recordAttendance(
            tx,
            { events: testEvents(), clock: deps.clock, sourceOf: () => source },
            { bookingId: x.bookingId, attendeeId: x.attendeeId, action },
          ),
        ),
        'field_owned_by_external_system',
      );
    }
    const s = await statusOf(x.attendeeId);
    expect(s.status).toBe('booked');
    expect(s.attended_at).toBeNull();
  });

  it('a cancelled booking refuses attendance and cancels its attendees', async () => {
    const x = await bookingWithAttendee();
    await run(A, x.admin, (tx, deps) =>
      cancelBooking(tx, deps, { bookingId: x.bookingId, reason: 'closed' }),
    );
    expect((await statusOf(x.attendeeId)).status).toBe('cancelled');
    await expectProblem(
      run(A, x.admin, (tx, deps) =>
        recordAttendance(
          tx,
          { events: testEvents(), clock: deps.clock, sourceOf: () => bookingSourceFor([]) },
          {
            bookingId: x.bookingId,
            attendeeId: x.attendeeId,
            action: 'confirm',
          },
        ),
      ),
      'booking_cancelled',
    );
  });
});

describe('isolation — another tenant answers like an unknown record', () => {
  it("B cannot see, book on, cancel or attend A's records", async () => {
    const resource = await makeResource(A, locA, 'Iso');
    const adminA = await staff(A, []);
    const adminB = await staff(B, []);
    const bk = await run(A, adminA, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('09:00', '2026-06-09'),
        resourceIds: [resource],
        contactIds: [uuidv7()],
      }),
    );
    const hold = await run(A, adminA, (tx, deps) =>
      createReservation(
        tx,
        { ...deps, registry, correlationId: uuidv7() },
        {
          resourceId: resource,
          startsAt: at('12:00', '2026-06-09'),
          endsAt: at('12:30', '2026-06-09'),
        },
      ),
    );
    const seen = await t.db.withTenant(B.tenantId, async ({ db }) => ({
      bookings: await db.selectFrom('platform.booking').select('id').execute(),
      links: await db.selectFrom('platform.booking_resource').select('id').execute(),
      attendees: await db.selectFrom('platform.booking_attendee').select('id').execute(),
      holds: await db.selectFrom('platform.slot_reservation').select('id').execute(),
      occupancy: await db.selectFrom('platform.resource_occupancy').select('id').execute(),
    }));
    expect(seen.bookings.filter((r) => r.id === bk.id)).toHaveLength(0);
    const aOwn = await t.db.withTenant(A.tenantId, async ({ db }) => ({
      links: await db
        .selectFrom('platform.booking_resource')
        .select('id')
        .where('resource_id', '=', resource)
        .execute(),
      attendees: await db
        .selectFrom('platform.booking_attendee')
        .select('id')
        .where('booking_id', '=', bk.id)
        .execute(),
      occupancy: await db
        .selectFrom('platform.resource_occupancy')
        .select('id')
        .where('resource_id', '=', resource)
        .execute(),
    }));
    expect(aOwn.links.length + aOwn.attendees.length + aOwn.occupancy.length).toBeGreaterThan(0);
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    for (const row of aOwn.links) expect(ids(seen.links).has(row.id)).toBe(false);
    for (const row of aOwn.attendees) expect(ids(seen.attendees).has(row.id)).toBe(false);
    for (const row of aOwn.occupancy) expect(ids(seen.occupancy).has(row.id)).toBe(false);
    expect(seen.holds.filter((r) => r.id === hold.id)).toHaveLength(0);

    const locB = await locationOf(B);
    const resB = await makeResource(B, locB, `Iso chair ${++seq}`);
    const svcB = await makeService(B, `Iso svc ${++seq}`);
    await expectProblem(
      run(B, adminB, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locB,
          serviceId: svcB,
          startsAt: at('09:00', '2026-06-09'),
          resourceIds: [resource],
        }),
      ),
      'not_found',
    );
    await expectProblem(
      run(B, adminB, (tx, deps) => cancelBooking(tx, deps, { bookingId: bk.id, reason: 'x' })),
      'not_found',
    );
    await expectProblem(
      run(B, adminB, (tx, deps) =>
        rescheduleBooking(tx, deps, {
          bookingId: bk.id,
          startsAt: at('10:00', '2026-06-09'),
        }),
      ),
      'not_found',
    );
    await expectProblem(
      run(B, adminB, (tx, deps) => addAttendee(tx, deps, { bookingId: bk.id, contactId: uuidv7() })),
      'not_found',
    );
    // A's service id used with B's own Location and resource
    await expectProblem(
      run(B, adminB, (tx, deps) =>
        createBooking(tx, deps, {
          locationId: locB,
          serviceId: fx.plain,
          startsAt: at('09:00', '2026-06-09'),
          resourceIds: [resB],
        }),
      ),
      'not_found',
    );
    await expectProblem(
      run(B, adminB, (tx) => releaseReservation(tx, hold.id)),
      'not_found',
    );
    await expectProblem(
      run(B, adminB, (tx, deps) =>
        createReservation(
          tx,
          { ...deps, registry, correlationId: uuidv7() },
          {
            resourceId: resource,
            startsAt: at('12:00', '2026-06-09'),
            endsAt: at('12:30', '2026-06-09'),
          },
        ),
      ),
      'not_found',
    );
    await expectProblem(
      run(B, adminB, (tx, deps) =>
        recordAttendance(
          tx,
          { events: testEvents(), clock: deps.clock, sourceOf: () => bookingSourceFor([]) },
          { bookingId: bk.id, attendeeId: uuidv7(), action: 'confirm' },
        ),
      ),
      'not_found',
    );
  });

  it('the database itself refuses a drifting or self-promoted occupancy row', async () => {
    const r1 = await makeResource(A, locA, `Drift 1 ${++seq}`);
    const r2 = await makeResource(A, locA, `Drift 2 ${++seq}`);
    const admin = await staff(A, []);
    const b = await run(A, admin, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('19:00'),
        resourceIds: [r1],
      }),
    );
    // a second link (to r2) that has no occupancy row yet
    const link = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .insertInto('platform.booking_resource')
        .values({ booking_id: b.id, resource_id: r2 })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const app = await t.raw('crm_app');
    await app.query("select set_config('app.tenant_id', $1, false)", [A.tenantId]);
    // a row naming another resource than its link
    await expect(
      app.query(
        `insert into platform.resource_occupancy (resource_id, kind, booking_resource_id, occupied)
         values ($1, 'booking', $2, tstzrange('2026-06-02T20:00Z', '2026-06-02T20:30Z'))`,
        [r1, link.id], // the link belongs to r2, the row says r1
      ),
    ).rejects.toThrow(/foreign key/);
    // flipping the flag or moving the row to another resource is not something the application role may do
    await expect(app.query('update platform.resource_occupancy set overbooked = true')).rejects.toThrow(
      /permission denied/,
    );
    await expect(app.query('update platform.resource_occupancy set resource_id = $1', [r2])).rejects.toThrow(
      /permission denied/,
    );
    // M2 audit F2 (000033): crm_app may update the overbook reason only so the Contact erasure hook can put the marker
    // in; the guard trigger refuses any other text, and a row without a reason cannot get one
    const boss = await staff(A, ['scheduling.overbook']);
    const over = await run(A, boss, (tx, deps) =>
      createBooking(tx, deps, {
        locationId: locA,
        serviceId: fx.plain,
        startsAt: at('19:00'),
        resourceIds: [r1],
        overbook: { reason: 'squeezed in on purpose' },
      }),
    );
    const slotOf = `booking_resource_id in (select id from platform.booking_resource where booking_id = $1)`;
    await expect(
      app.query(`update platform.resource_occupancy set overbook_reason = 'rewritten' where ${slotOf}`, [
        over.id,
      ]),
    ).rejects.toThrow(/only ever replaced by the erasure marker/);
    await expect(
      app.query(`update platform.resource_occupancy set overbook_reason = 'erased' where ${slotOf}`, [b.id]),
    ).rejects.toThrow(/only ever replaced by the erasure marker/); // b is not overbooked: no reason to replace
    const scrubbed = await app.query(
      `update platform.resource_occupancy set overbook_reason = 'erased' where ${slotOf} returning overbooked, overbook_reason`,
      [over.id],
    );
    expect(scrubbed.rows).toEqual([{ overbooked: true, overbook_reason: 'erased' }]);
  });

  it('the application role cannot delete occupancy or change its tenant', async () => {
    const app = await t.raw('crm_app');
    await app.query("select set_config('app.tenant_id', $1, false)", [A.tenantId]);
    await expect(app.query('delete from platform.resource_occupancy')).rejects.toThrow(/permission denied/);
    await expect(app.query('delete from platform.booking')).rejects.toThrow(/permission denied/);
  });
});

// ── S17-24 gap: HTTP-level status codes for booking problems ──
// No booking routes exist yet (routes need the Location-to-booking-connection binding from the integrations
// milestone). The error handler maps ProblemError → HTTP response via PROBLEMS[code].status.
// These tests close the gap between "command throws ProblemError" and "the status code is correct".
describe('A8 HTTP-level status mapping for booking problems', () => {
  it('slot_conflict maps to HTTP 409', () => {
    expect(PROBLEMS.slot_conflict.status).toBe(409);
    const body = problemBody('slot_conflict');
    expect(body.status).toBe(409);
    expect(body.code).toBe('slot_conflict');
  });

  it('field_owned_by_external_system maps to HTTP 422', () => {
    expect(PROBLEMS.field_owned_by_external_system.status).toBe(422);
    const body = problemBody('field_owned_by_external_system');
    expect(body.status).toBe(422);
    expect(body.code).toBe('field_owned_by_external_system');
  });

  it('ProblemError carries the code through to the error handler', () => {
    const err409 = new ProblemError('slot_conflict');
    expect(err409.code).toBe('slot_conflict');
    expect(PROBLEMS[err409.code].status).toBe(409);

    const err422 = new ProblemError('field_owned_by_external_system', {
      errors: [{ field: 'attended_at', code: 'external_owned' }],
    });
    expect(err422.code).toBe('field_owned_by_external_system');
    expect(PROBLEMS[err422.code].status).toBe(422);
    expect(err422.extra?.errors?.[0]?.field).toBe('attended_at');
  });
});

// ---- the lock is not a convention any more (S17-39) ------------------------------------------------------------------

describe('A8 every write to resource_occupancy goes through one locking module', () => {
  it('no source file except booking/occupancy.ts inserts into, updates or deletes from the table', () => {
    const write = /(insert\s+into|update|delete\s+from)\s+platform\.resource_occupancy/i;
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, e.name);
        if (e.isDirectory()) walk(path);
        else if (e.name.endsWith('.ts') && write.test(readFileSync(path, 'utf8'))) offenders.push(path);
      }
    };
    walk('src');
    expect(offenders).toEqual([join('src', 'platform', 'booking', 'occupancy.ts')]);
  });

  it('occupy and moveOccupancy refuse a lock that is missing, forged, from another transaction or for other resources', async () => {
    const r1 = await makeResource(A, locA, `Lock 1 ${++seq}`);
    const r2 = await makeResource(A, locA, `Lock 2 ${++seq}`);
    const range = { from: at('08:00'), to: at('09:00') };
    const forged = { ids: [r1] } as unknown as LockedResources;
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        occupy(tx, forged, { resourceId: r1, reservationId: uuidv7(), ...range }),
      ),
    ).rejects.toThrow(/without the resource lock/);

    // a real lock taken in one transaction does not carry over to another
    const other = await t.db.withTenant(A.tenantId, (tx) => lockResources(tx, [r1]));
    await expect(
      t.db.withTenant(A.tenantId, (tx) =>
        occupy(tx, other, { resourceId: r1, reservationId: uuidv7(), ...range }),
      ),
    ).rejects.toThrow(/without the resource lock/);

    // a lock on r1 does not cover r2, for a new slot or for a move
    await expect(
      t.db.withTenant(A.tenantId, async (tx) =>
        occupy(tx, await lockResources(tx, [r1]), { resourceId: r2, reservationId: uuidv7(), ...range }),
      ),
    ).rejects.toThrow(/without the resource lock/);
    await expect(
      t.db.withTenant(A.tenantId, async (tx) =>
        moveOccupancy(
          tx,
          await lockResources(tx, [r1]),
          [{ id: uuidv7(), resource_id: r2 }],
          range.from,
          range.to,
        ),
      ),
    ).rejects.toThrow(/without the resource lock/);
  });

  it('with its own lock the same call goes through (and a clash is still slot_conflict)', async () => {
    const r = await makeResource(A, locA, `Lock ok ${++seq}`);
    const range = { from: at('10:00'), to: at('11:00') };
    await expect(
      t.db.withTenant(A.tenantId, async (tx) => {
        const locked = await lockResources(tx, [r]);
        const a = await tx.db
          .insertInto('platform.slot_reservation')
          .values({ resource_id: r, starts_at: range.from, ends_at: range.to, expires_at: at('12:00') })
          .returning('id')
          .executeTakeFirstOrThrow();
        await occupy(tx, locked, { resourceId: r, reservationId: a.id, ...range });
        const b = await tx.db
          .insertInto('platform.slot_reservation')
          .values({ resource_id: r, starts_at: range.from, ends_at: range.to, expires_at: at('12:00') })
          .returning('id')
          .executeTakeFirstOrThrow();
        await occupy(tx, locked, { resourceId: r, reservationId: b.id, ...range });
      }),
    ).rejects.toMatchObject({ code: 'slot_conflict' });
  });
});
