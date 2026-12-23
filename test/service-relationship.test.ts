// Service relationship projection (M2-08; PADR-033, 040): "this doctor (a Resource) treats this Contact", derived from
// bookings inside the booking write's own transaction. The rule over time (a TestClock), merge, rebuild equals
// incremental, erasure, and tenant isolation of the projection. Synthetic data only.
// Dates: the clock reads 2026-11-02 08:00Z; bookings are placed with explicit instants. A booking's `created_at` is the
// database's real time (never the clock), which is why access never compares valid_from.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  confirmMerge,
  contactErasureKind,
  createContact,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import {
  addAttendee,
  cancelBooking,
  createBooking,
  recordAttendance,
  rescheduleBooking,
} from '../src/platform/booking/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  deleteServiceRelationshipsOfContacts,
  RELATIONSHIP_MONTHS,
  rebuildServiceRelationships,
  refreshServiceRelationships,
  treatedContactIds,
  treats,
} from '../src/platform/relationship/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testEvents } from './support/events.ts';
import { testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const clock = new TestClock('2026-11-02T08:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
const catalogue = platformPermissions();
const idKeys = testKeys();
const fpKeys = fingerprintKeys(randomBytes(32));
const staffId = uuidv7();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ALL = new Grants(
  ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage'].map((permission) => ({
    permission,
    scope: { type: 'tenant' as const },
  })),
);

let t: TestDb;
let A: Tenant;
let B: Tenant;
let locA: string;
let svcA: string;
let svcB: string;
let seq = 0;

const ctx = (tx: TenantTx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'membership', actorId: staffId, correlationId: uuidv7() },
  origin: 'user',
});
const inTenant = <R>(tenant: Tenant, fn: (tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, fn);
const deps = (tx: TenantTx) => ({
  clock,
  access: createAccess({ tx, catalogue, actor: { kind: 'membership', id: staffId }, clock }),
  events: testEvents(),
});

const person = (tenant: Tenant, name: string) =>
  inTenant(tenant, (tx) =>
    createContact(ctx(tx), { name, locationId: tenant.locationIds[0] as string }),
  ).then((c) => c.id);

async function doctor(tenant: Tenant, locationId: string, name: string, membershipId?: string) {
  return inTenant(tenant, async ({ db }) => {
    const r = await db
      .insertInto('platform.bookable_resource')
      .values({ location_id: locationId, name, ...(membershipId ? { membership_id: membershipId } : {}) })
      .returning('id')
      .executeTakeFirstOrThrow();
    return r.id;
  });
}
async function member(tenant: Tenant): Promise<string> {
  return (
    await addStaffMember(t.db, idKeys, { tenantId: tenant.tenantId, email: `rel-${++seq}@example.invalid` })
  ).membershipId;
}

const book = (tenant: Tenant, resourceId: string, contactIds: string[], startsAt: Date, service = svcA) =>
  inTenant(tenant, (tx) =>
    createBooking(tx, deps(tx), {
      locationId: tenant.locationIds[0] as string,
      serviceId: service,
      startsAt,
      resourceIds: [resourceId],
      contactIds,
    }),
  ).then((b) => b.id);

const attendeeOf = (tenant: Tenant, bookingId: string, contactId: string) =>
  inTenant(tenant, async ({ db }) => {
    const r = await db
      .selectFrom('platform.booking_attendee')
      .select('id')
      .where('booking_id', '=', bookingId)
      .where('contact_id', '=', contactId)
      .executeTakeFirstOrThrow();
    return r.id;
  });
const attend = async (
  tenant: Tenant,
  bookingId: string,
  contactId: string,
  action: 'confirm' | 'attended' | 'no_show',
) => {
  const attendeeId = await attendeeOf(tenant, bookingId, contactId);
  await inTenant(tenant, (tx) =>
    recordAttendance(
      tx,
      { clock, sourceOf: () => ({ kind: 'scheduling' }) as never, events: testEvents() },
      { bookingId, attendeeId, action },
    ),
  );
};
const cancel = (tenant: Tenant, bookingId: string) =>
  inTenant(tenant, (tx) => cancelBooking(tx, deps(tx), { bookingId, reason: 'patient asked' }));

interface Row {
  resource_id: string;
  contact_id: string;
  source: string;
  valid_from: Date;
  valid_until: Date | null;
}
const rowsOf = (tenant: Tenant, contactId?: string): Promise<Row[]> =>
  inTenant(tenant, async ({ db }) => {
    let q = db
      .selectFrom('iam.service_relationship')
      .select(['resource_id', 'contact_id', 'source', 'valid_from', 'valid_until'])
      .orderBy('resource_id')
      .orderBy('contact_id')
      .orderBy('source');
    if (contactId) q = q.where('contact_id', '=', contactId);
    return (await q.execute()) as Row[];
  });
const untilOf = async (tenant: Tenant, contactId: string, resourceId: string) =>
  (await rowsOf(tenant, contactId)).find((r) => r.resource_id === resourceId)?.valid_until ?? null;
const addMonths = (d: Date, n: number) => {
  const x = new Date(d);
  x.setUTCMonth(x.getUTCMonth() + n);
  return x;
};
const plain = (rows: Row[]) =>
  rows.map((r) => ({
    resource_id: r.resource_id,
    contact_id: r.contact_id,
    source: r.source,
    valid_from: r.valid_from.toISOString(),
    valid_until: r.valid_until?.toISOString() ?? null,
  }));

beforeAll(async () => {
  t = await createTestDb();
  registry.register(contactErasureKind(t.db));
  A = await makeTenant(t.db, 'Rel A', 'AE');
  B = await makeTenant(t.db, 'Rel B', 'IN');
  locA = A.locationIds[0] as string;
  const mk = (tenant: Tenant) =>
    inTenant(tenant, async ({ db }) => {
      const s = await db
        .insertInto('platform.booking_service')
        .values({ name: 'Checkup', duration_minutes: 30, group_capacity: 3 })
        .returning('id')
        .executeTakeFirstOrThrow();
      return s.id;
    });
  svcA = await mk(A);
  svcB = await mk(B);
});
afterAll(async () => t?.dispose());

describe('the rule over time', () => {
  it('a future booking makes a relationship that lasts until the booking ends', async () => {
    const dr = await doctor(A, locA, 'Dr Future');
    const c = await person(A, 'Future Patient');
    const start = new Date('2027-01-10T09:00:00Z');
    await book(A, dr, [c], start);
    const rows = await rowsOf(A, c);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ resource_id: dr, source: 'booking_derived' });
    expect(rows[0]?.valid_until?.toISOString()).toBe(new Date(start.getTime() + 30 * MIN).toISOString());
    expect(rows[0]?.valid_from).toBeInstanceOf(Date);
  });

  it('moving the booking moves the end of the relationship', async () => {
    const dr = await doctor(A, locA, 'Dr Move');
    const c = await person(A, 'Move Patient');
    const id = await book(A, dr, [c], new Date('2027-02-01T09:00:00Z'));
    await inTenant(A, (tx) =>
      rescheduleBooking(tx, deps(tx), { bookingId: id, startsAt: new Date('2027-02-03T10:00:00Z') }),
    );
    expect((await untilOf(A, c, dr))?.toISOString()).toBe('2027-02-03T10:30:00.000Z');
  });

  it('cancelling the only booking ends it: the row goes', async () => {
    const dr = await doctor(A, locA, 'Dr Cancel');
    const c = await person(A, 'Cancel Patient');
    const id = await book(A, dr, [c], new Date('2027-01-12T09:00:00Z'));
    expect(await rowsOf(A, c)).toHaveLength(1);
    await cancel(A, id);
    expect(await rowsOf(A, c)).toHaveLength(0);
  });

  it('a no-show with no other history ends it', async () => {
    const dr = await doctor(A, locA, 'Dr NoShow');
    const c = await person(A, 'NoShow Patient');
    const id = await book(A, dr, [c], new Date('2026-11-03T09:00:00Z'));
    await attend(A, id, c, 'no_show');
    expect(await rowsOf(A, c)).toHaveLength(0);
  });

  it('attended: valid for N months after the visit; the boundary is compared at access time', async () => {
    expect(RELATIONSHIP_MONTHS).toBe(12);
    const m = await member(A);
    const dr = await doctor(A, locA, 'Dr Attended', m);
    const c = await person(A, 'Attended Patient');
    const id = await book(A, dr, [c], new Date('2026-11-02T09:00:00Z'));
    clock.advance(45 * MIN);
    const visit = clock.now();
    await attend(A, id, c, 'attended');
    const until = await untilOf(A, c, dr);
    expect(until?.toISOString()).toBe(addMonths(visit, 12).toISOString());
    // access: one millisecond before the boundary yes, at the boundary no (valid_until > now)
    const probe = (now: Date) => inTenant(A, (tx) => treats(tx, m, c, now));
    expect(await probe(new Date((until as Date).getTime() - 1))).toBe(true);
    expect(await probe(until as Date)).toBe(false);
    expect(await probe(new Date((until as Date).getTime() + DAY))).toBe(false);
  });

  it('a later booking extends it past the attended window; a cancelled later booking does not shorten it', async () => {
    const dr = await doctor(A, locA, 'Dr Later');
    const c = await person(A, 'Later Patient');
    const first = await book(A, dr, [c], new Date('2026-11-02T10:00:00Z'));
    clock.advance(40 * MIN);
    await attend(A, first, c, 'attended');
    const attendedUntil = await untilOf(A, c, dr);
    const far = new Date('2028-06-01T09:00:00Z'); // beyond attended + 12 months
    const second = await book(A, dr, [c], far);
    expect((await untilOf(A, c, dr))?.toISOString()).toBe(new Date(far.getTime() + 30 * MIN).toISOString());
    await cancel(A, second);
    expect((await untilOf(A, c, dr))?.toISOString()).toBe(attendedUntil?.toISOString());
    // cancelling the booking that was attended leaves the visit: it happened
    await cancel(A, first);
    expect((await untilOf(A, c, dr))?.toISOString()).toBe(attendedUntil?.toISOString());
  });

  it('a no-show after an earlier attended visit keeps the attended relationship', async () => {
    const dr = await doctor(A, locA, 'Dr Mixed');
    const c = await person(A, 'Mixed Patient');
    const first = await book(A, dr, [c], new Date('2026-11-02T11:00:00Z'));
    clock.advance(40 * MIN);
    const visit = clock.now();
    await attend(A, first, c, 'attended');
    const second = await book(A, dr, [c], new Date('2026-11-04T11:00:00Z'));
    clock.advance(2 * DAY);
    await attend(A, second, c, 'no_show');
    expect((await untilOf(A, c, dr))?.toISOString()).toBe(addMonths(visit, 12).toISOString());
  });

  it('is per doctor: two doctors give two rows, and one doctor leaving history leaves the other', async () => {
    const d1 = await doctor(A, locA, 'Dr One');
    const d2 = await doctor(A, locA, 'Dr Two');
    const c = await person(A, 'Two Doctors');
    const b1 = await book(A, d1, [c], new Date('2027-03-01T09:00:00Z'));
    await book(A, d2, [c], new Date('2027-03-02T09:00:00Z'));
    expect((await rowsOf(A, c)).map((r) => r.resource_id).sort()).toEqual([d1, d2].sort());
    await cancel(A, b1);
    expect((await rowsOf(A, c)).map((r) => r.resource_id)).toEqual([d2]);
  });

  it('adding an attendee to a booking gives that Contact a relationship', async () => {
    const dr = await doctor(A, locA, 'Dr Group');
    const c1 = await person(A, 'Group One');
    const c2 = await person(A, 'Group Two');
    const b = await book(A, dr, [c1], new Date('2027-04-01T09:00:00Z'));
    expect(await rowsOf(A, c2)).toHaveLength(0);
    await inTenant(A, (tx) => addAttendee(tx, deps(tx), { bookingId: b, contactId: c2 }));
    expect(await rowsOf(A, c2)).toHaveLength(1);
  });

  it('a confirmed attendee still counts (booked or confirmed, not cancelled)', async () => {
    const dr = await doctor(A, locA, 'Dr Confirm');
    const c = await person(A, 'Confirm Patient');
    const b = await book(A, dr, [c], new Date('2027-05-01T09:00:00Z'));
    await attend(A, b, c, 'confirm');
    expect(await rowsOf(A, c)).toHaveLength(1);
  });
});

describe('contact merge: the survivor inherits', () => {
  it('moves the loser history to the survivor and the loser keeps no relationship', async () => {
    const dr = await doctor(A, locA, 'Dr Merge');
    const loser = await person(A, 'Merge Loser');
    const survivor = await person(A, 'Merge Survivor');
    await book(A, dr, [loser], new Date('2027-06-01T09:00:00Z'));
    expect(await rowsOf(A, survivor)).toHaveLength(0);
    const p = await inTenant(A, (tx) => proposeMerge(ctx(tx), { loserId: loser, survivorId: survivor }));
    await inTenant(A, (tx) => confirmMerge(ctx(tx), p.id, {}));
    expect(await rowsOf(A, loser)).toHaveLength(0);
    const rows = await rowsOf(A, survivor);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.resource_id).toBe(dr);
  });
});

describe('rebuild equals incremental', () => {
  it('a full rebuild reproduces the incremental rows, repairs a lost row, drops a stray one, keeps staff_assigned', async () => {
    const dr = await doctor(A, locA, 'Dr Rebuild');
    const c1 = await person(A, 'Rebuild One');
    const c2 = await person(A, 'Rebuild Two');
    const c3 = await person(A, 'Rebuild Three');
    await book(A, dr, [c1], new Date('2027-07-01T09:00:00Z'));
    const b2 = await book(A, dr, [c2], new Date('2026-11-02T12:00:00Z'));
    clock.advance(40 * MIN);
    await attend(A, b2, c2, 'attended');
    const b3 = await book(A, dr, [c3], new Date('2027-07-02T09:00:00Z'));
    await cancel(A, b3);
    // a staff-assigned row, written the way a later route would
    await inTenant(A, async ({ db }) => {
      await db
        .insertInto('iam.service_relationship')
        .values({
          resource_id: dr,
          contact_id: c3,
          source: 'staff_assigned',
          valid_from: new Date('2026-11-01T00:00:00Z'),
          valid_until: null,
        })
        .execute();
    });
    const before = plain(await rowsOf(A));
    const derivedBefore = before.filter((r) => r.source === 'booking_derived');
    // damage: lose one derived row and add a stray one for a pair with no history
    await inTenant(A, async ({ db }) => {
      await db.deleteFrom('iam.service_relationship').where('contact_id', '=', c1).execute();
      await db
        .insertInto('iam.service_relationship')
        .values({
          resource_id: dr,
          contact_id: uuidv7(),
          source: 'booking_derived',
          valid_from: new Date('2026-01-01T00:00:00Z'),
          valid_until: new Date('2099-01-01T00:00:00Z'),
        })
        .execute();
    });
    await inTenant(A, (tx) => rebuildServiceRelationships(tx, clock));
    const after = plain(await rowsOf(A));
    expect(after).toEqual(before);
    expect(after.filter((r) => r.source === 'booking_derived')).toEqual(derivedBefore);
    expect(after.filter((r) => r.source === 'staff_assigned')).toHaveLength(1);
  });

  it('a full rebuild reads each visit a fixed number of times, not once for every patient of the doctor (M12-06a)', async () => {
    const dr = await doctor(A, locA, 'Dr Busy');
    const VISITS = 400;
    const undo = new Error('undo');
    let read = 0;
    let made = 0;
    await expect(
      inTenant(A, async (tx) => {
        // each visit has its own patient: through the pairs that would be 400 times 400 rows
        await sql`
          with n as (select uuidv7() as id, i from generate_series(1, ${VISITS}::int) i),
               b as (insert into platform.booking (id, location_id, service_id, starts_at, ends_at, capacity, status, created_at, updated_at)
                     select id, ${locA}, ${svcA}, ${clock.now()}::timestamptz + i * interval '1 hour',
                            ${clock.now()}::timestamptz + i * interval '1 hour' + interval '30 minutes', 1, 'booked', ${clock.now()}, ${clock.now()} from n),
               l as (insert into platform.booking_resource (booking_id, resource_id) select id, ${dr} from n)
          insert into platform.booking_attendee (booking_id, contact_id) select id, uuidv7() from n`.execute(
          tx.db,
        );
        const rowsRead = async () =>
          Number(
            (
              await sql<{ n: string }>`
                select sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)) as n from pg_stat_xact_user_tables
                 where schemaname = 'platform' and relname in ('booking_resource', 'booking_attendee')`.execute(
                tx.db,
              )
            ).rows[0]?.n,
          );
        // the joins as they are written: with this few rows the planner would hide the slow order it chose at 60,000 visits
        await sql`set local join_collapse_limit = 1`.execute(tx.db);
        const before = await rowsRead();
        await rebuildServiceRelationships(tx, clock);
        read = (await rowsRead()) - before;
        made = (
          await tx.db
            .selectFrom('iam.service_relationship')
            .select('contact_id')
            .where('resource_id', '=', dr)
            .execute()
        ).length;
        throw undo;
      }),
    ).rejects.toBe(undo);
    expect(made).toBe(VISITS);
    expect(read).toBeGreaterThan(0);
    expect(read).toBeLessThan(VISITS * 20);
  });

  it('a second full rebuild of a clinic just loaded reads each visit a fixed number of times per batch and changes no row (M12-06a-F1)', async () => {
    const VISITS = 3000;
    const ERASED = 500;
    const BATCHES = 10;
    const fill = (tx: TenantTx, resourceId: string, locationId: string, serviceId: string) =>
      sql`
        with n as (select uuidv7() as id, i from generate_series(1, ${VISITS}::int) i),
             b as (insert into platform.booking (id, location_id, service_id, starts_at, ends_at, capacity, status, created_at, updated_at)
                   select id, ${locationId}, ${serviceId}, ${clock.now()}::timestamptz + i * interval '1 hour',
                          ${clock.now()}::timestamptz + i * interval '1 hour' + interval '30 minutes', 1, 'booked', ${clock.now()}, ${clock.now()} from n),
             l as (insert into platform.booking_resource (booking_id, resource_id) select id, ${resourceId} from n)
        insert into platform.booking_attendee (booking_id, contact_id) select id, uuidv7() from n`.execute(
        tx.db,
      );
    // what a move finds: the database knows the clinics that were there, and expects one row of the clinic just loaded
    const drB = await doctor(B, B.locationIds[0] as string, 'Dr Known');
    await inTenant(B, (tx) => fill(tx, drB, B.locationIds[0] as string, svcB));
    const pg = await t.raw('postgres');
    const tables = 'platform.booking, platform.booking_attendee, platform.booking_resource';
    await pg.query(`analyze ${tables}, iam.service_relationship, platform.erasure_ledger`);
    const C = await makeTenant(t.db, 'Relationship loaded');
    const locC = C.locationIds[0] as string;
    const drC = await doctor(C, locC, 'Dr Loaded');
    const svcC = await inTenant(C, async ({ db }) => {
      const r = await db
        .insertInto('platform.booking_service')
        .values({ name: 'Check-up', duration_minutes: 30 })
        .returning('id')
        .executeTakeFirstOrThrow();
      return r.id;
    });
    const undo = new Error('undo');
    let [read, written, made, own, visits] = [-1, -1, -1, -1, -1];
    await expect(
      t.db.withTenant(
        C.tenantId,
        async (tx) => {
          await fill(tx, drC, locC, svcC);
          await sql`
            insert into platform.erasure_ledger (entity_type, record_id, related_ids, erased_at, keep_until)
            select 'contact', uuidv7(), array[uuidv7()], ${clock.now()}, ${clock.now()}::timestamptz + interval '1 year'
              from generate_series(1, ${ERASED}::int)`.execute(tx.db);
          const counts = async () =>
            (
              await sql<{ read: string; own: string; visits: string; written: string }>`
                select sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)) as read,
                       sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)) filter (where relname = 'service_relationship') as own,
                       sum(coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0)) filter (where relname like 'booking%') as visits,
                       sum(n_tup_ins + n_tup_upd + n_tup_del) filter (where relname = 'service_relationship') as written
                  from pg_stat_xact_user_tables
                 where (schemaname, relname) in (('platform', 'booking'), ('platform', 'booking_attendee'),
                       ('platform', 'booking_resource'), ('platform', 'erasure_ledger'), ('iam', 'service_relationship'))`.execute(
                tx.db,
              )
            ).rows[0];
          await rebuildServiceRelationships(tx, clock);
          const before = await counts();
          await rebuildServiceRelationships(tx, clock);
          const after = await counts();
          read = Number(after?.read) - Number(before?.read);
          written = Number(after?.written) - Number(before?.written);
          // in batches: each reads the relationships of its own people only, but all visits, once per statement
          await rebuildServiceRelationships(tx, clock, VISITS / BATCHES);
          const inBatches = await counts();
          own = Number(inBatches?.own) - Number(after?.own);
          visits = Number(inBatches?.visits) - Number(after?.visits);
          made = (
            await tx.db
              .selectFrom('iam.service_relationship')
              .select('contact_id')
              .where('resource_id', '=', drC)
              .execute()
          ).length;
          throw undo;
        },
        { statementTimeoutMs: 60_000 }, // the reads are the measure here, not the time of this machine
      ),
    ).rejects.toBe(undo);
    expect(made).toBe(VISITS);
    expect(read).toBeGreaterThan(0);
    expect.soft(read).toBeLessThan((VISITS + ERASED) * 40);
    expect(written).toBe(0);
    expect(own).toBeGreaterThan(0);
    expect(own).toBeLessThan(VISITS * 5);
    // two statements per batch over the three booking tables, and one batch more for finding where each batch ends
    expect(visits).toBeGreaterThan(0);
    expect(visits).toBeLessThanOrEqual((BATCHES + 1) * 2 * 3 * VISITS);
  }, 60_000);

  // The derivation as it was before M12-06a-F1: the measure of "the same answer" after its check for erased people was rewritten
  const derivedBefore = (tx: TenantTx) =>
    sql<{ resource_id: string; contact_id: string; valid_from: Date; valid_until: Date }>`
      select br.resource_id, a.contact_id, min(b.created_at) as valid_from,
             greatest(
               max(b.ends_at) filter (where b.status <> 'cancelled' and a.status in ('booked', 'confirmed')),
               (max(a.attended_at) filter (where a.status = 'attended') at time zone 'UTC'
                  + make_interval(months => ${RELATIONSHIP_MONTHS}::int)) at time zone 'UTC'
             ) as valid_until
        from platform.booking_resource br
        join platform.booking_attendee a on a.tenant_id = br.tenant_id and a.booking_id = br.booking_id
        join platform.booking b on b.tenant_id = br.tenant_id and b.id = br.booking_id
       where (a.status = 'attended' or (b.status <> 'cancelled' and a.status in ('booked', 'confirmed')))
         and not exists (select 1 from platform.erasure_ledger l
                          where l.entity_type = 'contact' and (l.record_id = a.contact_id or a.contact_id = any(l.related_ids)))
       group by br.resource_id, a.contact_id
       order by br.resource_id, a.contact_id`
      .execute(tx.db)
      .then((r) => r.rows);
  const derivedNow = (tx: TenantTx) =>
    tx.db
      .selectFrom('iam.service_relationship')
      .select(['resource_id', 'contact_id', 'valid_from', 'valid_until'])
      .where('source', '=', 'booking_derived')
      .orderBy('resource_id')
      .orderBy('contact_id')
      .execute();
  const erase = (tenant: Tenant, entityType: string, recordId: string, relatedIds: string[]) =>
    inTenant(tenant, (tx) =>
      sql`insert into platform.erasure_ledger (entity_type, record_id, related_ids, erased_at, keep_until)
          values (${entityType}, ${recordId}, ${relatedIds}::uuid[], ${clock.now()}, ${clock.now()}::timestamptz + interval '1 year')`.execute(
        tx.db,
      ),
    );
  const nestedLoops = async (tx: TenantTx) =>
    (await sql<{ v: string }>`select current_setting('enable_nestloop') as v`.execute(tx.db)).rows[0]?.v;

  it('the batches give the same answer as the statement before them, on mixed data and at every batch edge (M12-06a-F1)', async () => {
    const d1 = await doctor(A, locA, 'Dr Batch One');
    const d2 = await doctor(A, locA, 'Dr Batch Two');
    const p: string[] = [];
    for (let i = 0; i < 9; i++) p.push(await person(A, `Batch ${i}`));
    const [plain1, plain2, plain3, erasedRoot, erasedRelated, otherTenants, otherEntity, loser, survivor] =
      p as [string, string, string, string, string, string, string, string, string];
    const day = (n: number) => new Date(Date.UTC(2028, 0, n, 9));
    // several people on one visit, two doctors, one person with several visits
    const shared = await book(A, d1, [plain1], day(1));
    for (const contactId of [plain2, erasedRoot, erasedRelated])
      await inTenant(A, (tx) =>
        tx.db
          .insertInto('platform.booking_attendee')
          .values({ booking_id: shared, contact_id: contactId, updated_at: clock.now() })
          .execute(),
      );
    await book(A, d1, [plain1], day(2));
    await book(A, d2, [plain1], day(3));
    await book(A, d2, [erasedRoot], day(4));
    await book(A, d2, [otherTenants], day(5));
    await book(A, d2, [otherEntity], day(6));
    await cancel(A, await book(A, d2, [plain3], day(7)));
    await book(A, d1, [loser], day(8));
    const merge = await inTenant(A, (tx) => proposeMerge(ctx(tx), { loserId: loser, survivorId: survivor }));
    await inTenant(A, (tx) => confirmMerge(ctx(tx), merge.id, {}));
    // erased as the entry itself, and as one of the ids erased with another entry
    await erase(A, 'contact', erasedRoot, []);
    await erase(A, 'contact', uuidv7(), [uuidv7(), erasedRelated]);
    // these two say nothing about our people: another tenant's entry, and an entry of another kind
    await erase(B, 'contact', otherTenants, [plain1]);
    await erase(A, 'inquiry', otherEntity, [plain2]);
    const stray = uuidv7();
    const addStray = (tx: TenantTx, source: 'booking_derived' | 'staff_assigned') =>
      tx.db
        .insertInto('iam.service_relationship')
        .values({ resource_id: d1, contact_id: stray, source, valid_from: clock.now(), valid_until: null })
        .execute();
    await inTenant(A, (tx) => addStray(tx, 'staff_assigned'));
    const staffRows = async () => (await rowsOf(A)).filter((r) => r.source === 'staff_assigned');
    const staffBefore = plain(await staffRows());
    const seen = await inTenant(A, derivedBefore);
    const people = new Set(seen.map((r) => r.contact_id));
    for (const id of [plain1, plain2, otherTenants, otherEntity, survivor]) expect(people.has(id)).toBe(true);
    for (const id of [erasedRoot, erasedRelated, plain3, loser]) expect(people.has(id)).toBe(false);
    const otherBefore = plain(await rowsOf(B));

    for (const batch of [1, 2, 3, 5000]) {
      await inTenant(A, async (tx) => {
        // damage at the edges of a batch: the first and the last person lose their row, one row has wrong dates, one is stray
        const ids = [...people].sort();
        await tx.db
          .deleteFrom('iam.service_relationship')
          .where('source', '=', 'booking_derived')
          .where('contact_id', 'in', [ids[0] as string, ids[1] as string, ids.at(-1) as string])
          .execute();
        await sql`update iam.service_relationship set valid_until = ${clock.now()}
                   where source = 'booking_derived' and contact_id = ${survivor}`.execute(tx.db);
        await addStray(tx, 'booking_derived');
      });
      await inTenant(A, (tx) => rebuildServiceRelationships(tx, clock, batch));
      expect(await inTenant(A, derivedNow), `batches of ${batch}`).toEqual(seen);
      expect(plain(await staffRows())).toEqual(staffBefore);
    }
    // The refresh asks who is erased in a text of its own (faster for a few visits), so it is compared too: from wrong rows,
    // the erased people among them, it reaches the same answer, for these people and for the four people of the shared visit
    const wrongRows = (contactIds: string[]) =>
      inTenant(A, async (tx) => {
        await tx.db
          .deleteFrom('iam.service_relationship')
          .where('source', '=', 'booking_derived')
          .where('contact_id', 'in', contactIds)
          .execute();
        for (const contact_id of contactIds)
          await tx.db
            .insertInto('iam.service_relationship')
            .values({
              resource_id: d1,
              contact_id,
              source: 'booking_derived',
              valid_from: clock.now(),
              valid_until: null,
            })
            .execute();
      });
    await wrongRows(p);
    await inTenant(A, (tx) => refreshServiceRelationships(tx, clock, { contactIds: p }));
    expect(await inTenant(A, derivedNow)).toEqual(seen);
    await wrongRows([erasedRoot, erasedRelated]);
    await inTenant(A, (tx) => refreshServiceRelationships(tx, clock, { bookingId: shared }));
    expect(await inTenant(A, derivedNow)).toEqual(seen);
    expect(plain(await rowsOf(B))).toEqual(otherBefore);
  });

  it('a batch of no people is refused, not a rebuild that does nothing (M12-06a-F1)', async () => {
    for (const batch of [0, -1, 1.5, Number.NaN])
      await expect(inTenant(A, (tx) => rebuildServiceRelationships(tx, clock, batch))).rejects.toThrow(
        'at least one person',
      );
  });

  it('nested loops are off for the rebuild only: put back after success and after a failure (M12-06a-F1)', async () => {
    await inTenant(A, async (tx) => {
      expect(await nestedLoops(tx)).toBe('on');
      await rebuildServiceRelationships(tx, clock);
      expect(await nestedLoops(tx)).toBe('on');
      type QueryNode = Parameters<Parameters<typeof tx.db.withPlugin>[0]['transformQuery']>[0]['node'];
      // the fourth statement fails, after the setting was changed; the ones after it still go through
      let statements = 0;
      const failingAtFour = (fail: () => QueryNode): TenantTx => {
        statements = 0;
        const db = tx.db.withPlugin({
          transformQuery: (a) => (++statements === 4 ? fail() : a.node),
          transformResult: (a) => Promise.resolve(a.result),
        });
        return { ...tx, db } as TenantTx;
      };
      // an error of the database (no long number in it: the privacy scan reads the database's log)
      await sql`savepoint before_rebuild`.execute(tx.db);
      const divided = failingAtFour(() => sql`select 1 / 0`.toOperationNode() as QueryNode);
      await expect(rebuildServiceRelationships(divided, clock)).rejects.toMatchObject({ code: '22012' });
      expect(statements).toBeGreaterThan(4);
      await sql`rollback to savepoint before_rebuild`.execute(tx.db);
      expect(await nestedLoops(tx)).toBe('on');
      // an error that is not the database's, in the middle: the transaction goes on, and without the setting
      const broken = failingAtFour(() => {
        throw new Error('not the database');
      });
      await expect(rebuildServiceRelationships(broken, clock)).rejects.toThrow('not the database');
      expect(statements).toBeGreaterThan(4);
      expect(await nestedLoops(tx)).toBe('on');
      // a caller's own value is kept, not replaced by the usual one
      await sql`set local enable_nestloop = off`.execute(tx.db);
      await rebuildServiceRelationships(tx, clock);
      expect(await nestedLoops(tx)).toBe('off');
    });
    // a later transaction, on whichever connection it gets
    expect(await inTenant(A, nestedLoops)).toBe('on');
  });

  it('refreshing twice changes nothing (idempotent)', async () => {
    const dr = await doctor(A, locA, 'Dr Idem');
    const c = await person(A, 'Idem Patient');
    const b = await book(A, dr, [c], new Date('2027-08-01T09:00:00Z'));
    const once = plain(await rowsOf(A, c));
    await inTenant(A, (tx) => refreshServiceRelationships(tx, clock, { bookingId: b }));
    await inTenant(A, (tx) => refreshServiceRelationships(tx, clock, { contactIds: [c] }));
    expect(plain(await rowsOf(A, c))).toEqual(once);
  });

  it('two bookings of one Contact written at once end with the later end (no lost update)', async () => {
    const dr = await doctor(A, locA, 'Dr Race');
    const c = await person(A, 'Race Patient');
    const early = new Date('2027-09-01T09:00:00Z');
    const late = new Date('2027-09-20T09:00:00Z');
    for (let i = 0; i < 3; i++) {
      const day = (n: number) => new Date(late.getTime() + (n + i * 3) * DAY);
      await Promise.all([book(A, dr, [c], day(0)), book(A, dr, [c], new Date(early.getTime() + i * DAY))]);
      const expectedEnd = new Date(day(0).getTime() + 30 * MIN);
      expect((await untilOf(A, c, dr))?.getTime()).toBeGreaterThanOrEqual(expectedEnd.getTime());
    }
  });
});

describe('reading who a Membership treats', () => {
  it('a Membership sees the Contacts of its linked Resources only; no link means nothing', async () => {
    const m1 = await member(A);
    const m2 = await member(A);
    const mNone = await member(A);
    const d1 = await doctor(A, locA, 'Dr Read One', m1);
    const d2 = await doctor(A, locA, 'Dr Read Two', m2);
    const c1 = await person(A, 'Read Patient One');
    const c2 = await person(A, 'Read Patient Two');
    await book(A, d1, [c1], new Date('2027-10-01T09:00:00Z'));
    await book(A, d2, [c2], new Date('2027-10-01T10:00:00Z'));
    const ids = (m: string) =>
      inTenant(A, async (tx) =>
        (await treatedContactIds(tx, m, clock.now()).execute()).map((r) => r.contact_id),
      );
    expect(await ids(m1)).toEqual([c1]);
    expect(await ids(m2)).toEqual([c2]);
    expect(await ids(mNone)).toEqual([]);
    expect(await inTenant(A, (tx) => treats(tx, m1, c2, clock.now()))).toBe(false);
  });

  it('a Membership of another tenant, or a Resource of another tenant, gives nothing', async () => {
    const mB = await member(B);
    const dB = await doctor(B, B.locationIds[0] as string, 'Dr Other Tenant', mB);
    const cB = await person(B, 'Other Tenant Patient');
    await inTenant(B, (tx) =>
      createBooking(tx, deps(tx), {
        locationId: B.locationIds[0] as string,
        serviceId: svcB,
        startsAt: new Date('2027-10-05T09:00:00Z'),
        resourceIds: [dB],
        contactIds: [cB],
      }),
    );
    expect(await rowsOf(B)).toHaveLength(1);
    // tenant A cannot see tenant B's rows and a Membership id of B finds nothing in A
    expect((await rowsOf(A)).some((r) => r.contact_id === cB)).toBe(false);
    expect(await inTenant(A, (tx) => treats(tx, mB, cB, clock.now()))).toBe(false);
    expect(await inTenant(B, (tx) => treats(tx, mB, cB, clock.now()))).toBe(true);
  });
});

describe('erasure', () => {
  it('the erasure hook removes the rows, and a later booking write does not bring them back', async () => {
    const dr = await doctor(A, locA, 'Dr Erase');
    const c = await person(A, 'Erase Patient');
    const b = await book(A, dr, [c], new Date('2027-11-01T09:00:00Z'));
    expect(await rowsOf(A, c)).toHaveLength(1);
    const hook = async (cx: ContactCtx, e: { erasedIds: string[] }) => ({
      service_relationships: await deleteServiceRelationshipsOfContacts(cx.tx, e.erasedIds),
    });
    await inTenant(A, (tx) => eraseContact(ctx(tx), c, { keys: fpKeys, grants: ALL, hooks: [hook] }));
    expect(await rowsOf(A, c)).toHaveLength(0);
    // the booking and its attendee row still exist; a write on that booking must not recreate the relationship
    await inTenant(A, (tx) => refreshServiceRelationships(tx, clock, { bookingId: b }));
    await inTenant(A, (tx) => rebuildServiceRelationships(tx, clock));
    expect(await rowsOf(A, c)).toHaveLength(0);
  });
});

describe('isolation of the projection', () => {
  it('tenant B sees none of tenant A rows and a row cannot name another tenant Resource', async () => {
    const dr = await doctor(A, locA, 'Dr Iso');
    const c = await person(A, 'Iso Patient');
    await book(A, dr, [c], new Date('2027-12-01T09:00:00Z'));
    expect((await rowsOf(B)).some((r) => r.resource_id === dr)).toBe(false);
    // a write naming A's Resource while working as B is refused by the composite foreign key
    await expect(
      inTenant(B, async ({ db }) => {
        await db
          .insertInto('iam.service_relationship')
          .values({
            resource_id: dr,
            contact_id: uuidv7(),
            source: 'booking_derived',
            valid_from: new Date(),
            valid_until: null,
          })
          .execute();
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('the application role may change only the two instants of a row, not whom it names', async () => {
    const dr = await doctor(A, locA, 'Dr Grant');
    const c = await person(A, 'Grant Patient');
    await book(A, dr, [c], new Date('2027-12-02T09:00:00Z'));
    await expect(
      inTenant(A, async ({ db }) => {
        await db.updateTable('iam.service_relationship').set({ contact_id: uuidv7() }).execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      inTenant(A, async ({ db }) => {
        await db.updateTable('iam.service_relationship').set({ source: 'staff_assigned' }).execute();
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
