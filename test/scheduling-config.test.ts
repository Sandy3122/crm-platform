// Scheduling configuration tables (M2-02; PADR-061 05e:173-177, PADR-003, 019, 020): the eight new tables keep the one
// standard isolation (RLS enabled and forced, the one policy, tenant_id with the context default, no access without a
// context); tenant B sees none of A's rows and sees its own; a write naming another tenant is refused by the policy;
// composite foreign keys refuse a pointer into another tenant, each next to the same statement accepted in its own
// tenant. The database guards (overlaps, ranges, whole minutes, exactly-one eligibility, bounds) each fail on purpose
// and have an accepted twin. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;

const TABLES = [
  'location_opening_hours',
  'location_closure',
  'resource_type',
  'resource_working_hours',
  'resource_break',
  'resource_time_off',
  'booking_service_eligibility',
  'location_booking_rule',
] as const;

interface Seed {
  loc: string;
  loc2: string;
  floating: string; // a person: no fixed Location
  chair: string; // fixed to the first Location
  type: string;
  service: string;
}
const seeds = new Map<string, Seed>();

const run = <R>(tenant: T, fn: (db: TenantTx['db']) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(tx.db));
const exec = (tenant: T, query: ReturnType<typeof sql>) =>
  t.db.withTenant(
    tenant.tenantId,
    async (tx) => (await query.execute(tx.db)).rows as Record<string, unknown>[],
  );
const seed = (tenant: T) => seeds.get(tenant.tenantId) as Seed;

/** the Postgres error code of a statement that must fail, or 'ok' */
const pgcode = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? `no-code: ${(e as Error).message}`;
  }
};

async function seedTenant(tenant: T, label: string): Promise<Seed> {
  const loc = tenant.locationIds[0] as string;
  return t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const loc2 = (
      await db
        .insertInto('platform.location')
        .values({
          name: `${label} second`,
          country_code: 'AE',
          time_zone: 'Asia/Dubai',
          phone_country: 'AE',
        } as never)
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    const type = (
      await db
        .insertInto('platform.resource_type')
        .values({ name: `${label} dentist` })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    const floating = (
      await db
        .insertInto('platform.bookable_resource')
        .values({ name: `${label} person`, location_id: null, resource_type_id: type })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    const chair = (
      await db
        .insertInto('platform.bookable_resource')
        .values({ name: `${label} chair`, location_id: loc })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    const service = (
      await db
        .insertInto('platform.booking_service')
        .values({ name: `${label} check-up`, duration_minutes: 30 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto('platform.location_opening_hours')
      .values({ location_id: loc, weekday: 1, opens_at: '09:00', closes_at: '17:00' })
      .execute();
    await db
      .insertInto('platform.location_closure')
      .values({ location_id: loc, first_day: '2026-12-02', last_day: '2026-12-03', category: 'holiday' })
      .execute();
    await db
      .insertInto('platform.resource_working_hours')
      .values({ resource_id: floating, location_id: loc, weekday: 1, starts_at: '09:00', ends_at: '13:00' })
      .execute();
    await db
      .insertInto('platform.resource_break')
      .values({ resource_id: floating, weekday: 1, starts_at: '11:00', ends_at: '11:15' })
      .execute();
    await db
      .insertInto('platform.resource_time_off')
      .values({ resource_id: floating, first_day: '2026-12-10', last_day: '2026-12-12', category: 'leave' })
      .execute();
    await db
      .insertInto('platform.booking_service_eligibility')
      .values({ service_id: service, resource_type_id: type })
      .execute();
    await db
      .insertInto('platform.location_booking_rule')
      .values({
        location_id: loc,
        slot_granularity_min: 15,
        min_notice_min: 60,
        max_days_ahead: 90,
        updated_at: new Date('2026-11-13T08:00:00Z'),
      })
      .execute();
    return { loc, loc2, floating, chair, type, service };
  });
}

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 2 });
  A = await makeTenant(t.db, 'Sched A', 'AE');
  B = await makeTenant(t.db, 'Sched B', 'IN');
  seeds.set(A.tenantId, await seedTenant(A, 'A'));
  seeds.set(B.tenantId, await seedTenant(B, 'B'));
});
afterAll(async () => t?.dispose());

describe('isolation of the scheduling configuration tables', () => {
  it('each table has row-level security enabled and forced, and the one standard policy', async () => {
    const rows = await t.db.withPlatform(
      async ({ db }) =>
        (
          await sql<{
            relname: string;
            relrowsecurity: boolean;
            relforcerowsecurity: boolean;
            policies: number;
            polname: string | null;
            expr: string | null;
          }>`
            select c.relname, c.relrowsecurity, c.relforcerowsecurity,
                   (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
                   (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
                   (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'platform' and c.relname = any(${sql.val([...TABLES])}::text[])`.execute(db)
        ).rows,
    );
    expect(rows.map((r) => r.relname).sort()).toEqual([...TABLES].sort());
    for (const r of rows) {
      expect(r.relrowsecurity, `${r.relname} RLS`).toBe(true);
      expect(r.relforcerowsecurity, `${r.relname} FORCE`).toBe(true);
      expect(r.policies, `${r.relname} policies`).toBe(1);
      expect(r.polname, `${r.relname} policy name`).toBe('tenant_isolation');
      expect(r.expr, `${r.relname} policy expression`).toBe('(tenant_id = platform.current_tenant_id())');
    }
  });

  it("B sees only its own rows in every table, and none of A's", async () => {
    for (const name of TABLES) {
      const tbl = sql.table(`platform.${name}`);
      const own = await exec(B, sql`select count(*)::int as n from ${tbl}`);
      const foreign = await exec(
        B,
        sql`select count(*)::int as n from ${tbl} where tenant_id <> ${B.tenantId}`,
      );
      expect(own[0]?.n, `B's own rows in ${name}`).toBeGreaterThan(0);
      expect(foreign[0]?.n, `A's rows visible to B in ${name}`).toBe(0);
    }
  });

  it('with no tenant context nothing is visible', async () => {
    const counts = await t.db.withPlatform(async ({ db }) => {
      const out: Record<string, number> = {};
      for (const name of TABLES) {
        out[name] = (
          await sql<{ n: number }>`select count(*)::int as n from ${sql.table(`platform.${name}`)}`.execute(
            db,
          )
        ).rows[0]?.n as number;
      }
      return out;
    });
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
  });

  it('a write naming another tenant is refused by the policy, in every table', async () => {
    const s = seed(A);
    const attempts: Record<(typeof TABLES)[number], () => Promise<unknown>> = {
      location_opening_hours: () =>
        run(B, (db) =>
          db
            .insertInto('platform.location_opening_hours' as never)
            .values({
              tenant_id: A.tenantId,
              location_id: s.loc,
              weekday: 2,
              opens_at: '09:00',
              closes_at: '10:00',
            } as never)
            .execute(),
        ),
      location_closure: () =>
        run(B, (db) =>
          db
            .insertInto('platform.location_closure' as never)
            .values({
              tenant_id: A.tenantId,
              location_id: s.loc,
              first_day: '2027-01-01',
              last_day: '2027-01-01',
              category: 'other',
            } as never)
            .execute(),
        ),
      resource_type: () =>
        run(B, (db) =>
          db
            .insertInto('platform.resource_type' as never)
            .values({ tenant_id: A.tenantId, name: 'smuggled' } as never)
            .execute(),
        ),
      resource_working_hours: () =>
        run(B, (db) =>
          db
            .insertInto('platform.resource_working_hours' as never)
            .values({
              tenant_id: A.tenantId,
              resource_id: s.floating,
              location_id: s.loc,
              weekday: 3,
              starts_at: '09:00',
              ends_at: '10:00',
            } as never)
            .execute(),
        ),
      resource_break: () =>
        run(B, (db) =>
          db
            .insertInto('platform.resource_break' as never)
            .values({
              tenant_id: A.tenantId,
              resource_id: s.floating,
              weekday: 3,
              starts_at: '09:00',
              ends_at: '10:00',
            } as never)
            .execute(),
        ),
      resource_time_off: () =>
        run(B, (db) =>
          db
            .insertInto('platform.resource_time_off' as never)
            .values({
              tenant_id: A.tenantId,
              resource_id: s.floating,
              first_day: '2027-02-01',
              last_day: '2027-02-01',
              category: 'other',
            } as never)
            .execute(),
        ),
      booking_service_eligibility: () =>
        run(B, (db) =>
          db
            .insertInto('platform.booking_service_eligibility' as never)
            .values({ tenant_id: A.tenantId, service_id: s.service, resource_id: s.chair } as never)
            .execute(),
        ),
      location_booking_rule: () =>
        run(B, (db) =>
          db
            .insertInto('platform.location_booking_rule' as never)
            .values({
              tenant_id: A.tenantId,
              location_id: s.loc2,
              slot_granularity_min: 30,
              min_notice_min: 0,
              max_days_ahead: 30,
              updated_at: new Date(),
            } as never)
            .execute(),
        ),
    };
    for (const name of TABLES) {
      await expect(attempts[name](), `${name}`).rejects.toThrow(/row-level security/);
    }
  });

  it("updates and deletes aimed at another tenant's rows find nothing, in every table", async () => {
    const before: Record<string, number> = {};
    for (const name of TABLES) {
      before[name] = (await exec(A, sql`select count(*)::int as n from ${sql.table(`platform.${name}`)}`))[0]
        ?.n as number;
      expect(before[name], `A has rows in ${name}`).toBeGreaterThan(0);
    }
    for (const name of TABLES) {
      const tbl = sql.table(`platform.${name}`);
      const del = await t.db.withTenant(B.tenantId, async (tx) =>
        sql`delete from ${tbl} where tenant_id = ${A.tenantId}`.execute(tx.db),
      );
      expect(Number(del.numAffectedRows ?? 0), `delete in ${name}`).toBe(0);
      // an update that changes nothing real (tenant_id to itself) still finds no row of A's to touch
      const upd = await t.db.withTenant(B.tenantId, async (tx) =>
        sql`update ${tbl} set tenant_id = tenant_id where tenant_id = ${A.tenantId}`.execute(tx.db),
      );
      expect(Number(upd.numAffectedRows ?? 0), `update in ${name}`).toBe(0);
    }
    for (const name of TABLES) {
      const n = (await exec(A, sql`select count(*)::int as n from ${sql.table(`platform.${name}`)}`))[0]?.n;
      expect(n, `A's rows in ${name} are untouched`).toBe(before[name]);
    }
  });

  it("a tenant cannot move its own row to another tenant (the policy's check refuses it)", async () => {
    for (const name of TABLES) {
      const tbl = sql.table(`platform.${name}`);
      await expect(
        t.db.withTenant(B.tenantId, async (tx) =>
          sql`update ${tbl} set tenant_id = ${A.tenantId} where tenant_id = ${B.tenantId}`.execute(tx.db),
        ),
        name,
      ).rejects.toThrow(/row-level security/);
    }
  });

  it('a foreign key cannot point into another tenant (each refused; the same row accepted in its own tenant)', async () => {
    const a = seed(A);
    const b = seed(B);
    // resource and Location of A named by B: refused (23503); B's own: accepted
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.resource_working_hours' as never)
            .values({
              resource_id: a.floating,
              location_id: b.loc,
              weekday: 2,
              starts_at: '09:00',
              ends_at: '10:00',
            } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.resource_working_hours' as never)
            .values({
              resource_id: b.floating,
              location_id: a.loc,
              weekday: 2,
              starts_at: '09:00',
              ends_at: '10:00',
            } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.resource_working_hours' as never)
            .values({
              resource_id: b.floating,
              location_id: b.loc,
              weekday: 2,
              starts_at: '09:00',
              ends_at: '10:00',
            } as never)
            .execute(),
        ),
      ),
    ).toBe('ok');
    // opening hours, closure, break, time off, rule: another tenant's Location or resource
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.location_opening_hours' as never)
            .values({ location_id: a.loc, weekday: 2, opens_at: '09:00', closes_at: '10:00' } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.location_closure' as never)
            .values({
              location_id: a.loc,
              first_day: '2027-03-01',
              last_day: '2027-03-01',
              category: 'other',
            } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.resource_break' as never)
            .values({ resource_id: a.floating, weekday: 2, starts_at: '09:00', ends_at: '10:00' } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.resource_time_off' as never)
            .values({
              resource_id: a.floating,
              first_day: '2027-04-01',
              last_day: '2027-04-01',
              category: 'leave',
            } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.location_booking_rule' as never)
            .values({
              location_id: a.loc2,
              slot_granularity_min: 30,
              min_notice_min: 0,
              max_days_ahead: 30,
              updated_at: new Date(),
            } as never)
            .execute(),
        ),
      ),
    ).toBe('23503');
    // eligibility: another tenant's service, type or resource; and a resource type on a resource
    for (const values of [
      { service_id: a.service, resource_type_id: b.type },
      { service_id: b.service, resource_id: a.chair },
      { service_id: b.service, resource_type_id: a.type },
    ]) {
      expect(
        await pgcode(
          run(B, (db) =>
            db
              .insertInto('platform.booking_service_eligibility' as never)
              .values(values as never)
              .execute(),
          ),
        ),
        JSON.stringify(values),
      ).toBe('23503');
    }
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.booking_service_eligibility' as never)
            .values({ service_id: b.service, resource_id: b.chair } as never)
            .execute(),
        ),
      ),
    ).toBe('ok');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .updateTable('platform.bookable_resource')
            .set({ resource_type_id: a.type } as never)
            .where('id', '=', b.chair)
            .execute(),
        ),
      ),
    ).toBe('23503');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .updateTable('platform.bookable_resource')
            .set({ resource_type_id: b.type } as never)
            .where('id', '=', b.chair)
            .execute(),
        ),
      ),
    ).toBe('ok');
  });
});

describe('database guards on the configuration', () => {
  const ins = (table: string, values: Record<string, unknown>) =>
    run(A, (db) =>
      db
        .insertInto(`platform.${table}` as never)
        .values(values as never)
        .execute(),
    );

  it('opening hours: ranges of one Location and weekday may not overlap, but may touch; other days and Locations are free', async () => {
    const s = seed(A);
    const base = { location_id: s.loc, weekday: 4 };
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '09:00', closes_at: '12:00' })),
    ).toBe('ok');
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '11:00', closes_at: '14:00' })),
    ).toBe('23P01');
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '12:00', closes_at: '16:00' })),
    ).toBe('ok');
    expect(
      await pgcode(
        ins('location_opening_hours', { ...base, weekday: 5, opens_at: '11:00', closes_at: '14:00' }),
      ),
    ).toBe('ok');
    expect(
      await pgcode(
        ins('location_opening_hours', {
          location_id: s.loc2,
          weekday: 4,
          opens_at: '11:00',
          closes_at: '14:00',
        }),
      ),
    ).toBe('ok');
  });

  it('ranges: the end is after the start, whole minutes only, weekday 1 to 7, and 24:00 closes the day', async () => {
    const s = seed(A);
    const base = { location_id: s.loc, weekday: 6 };
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '10:00', closes_at: '10:00' })),
    ).toBe('23514');
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '11:00', closes_at: '10:00' })),
    ).toBe('23514');
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '09:00:30', closes_at: '10:00' })),
    ).toBe('23514');
    expect(
      await pgcode(
        ins('location_opening_hours', { ...base, weekday: 0, opens_at: '09:00', closes_at: '10:00' }),
      ),
    ).toBe('23514');
    expect(
      await pgcode(
        ins('location_opening_hours', { ...base, weekday: 8, opens_at: '09:00', closes_at: '10:00' }),
      ),
    ).toBe('23514');
    expect(
      await pgcode(ins('location_opening_hours', { ...base, opens_at: '20:00', closes_at: '24:00' })),
    ).toBe('ok');
  });

  it('closures: first day not after last day; ranges of one Location may not overlap; a fixed category only', async () => {
    const s = seed(A);
    const day = (first: string, last: string, extra: Record<string, unknown> = {}) =>
      ins('location_closure', {
        location_id: s.loc,
        first_day: first,
        last_day: last,
        category: 'other',
        ...extra,
      });
    expect(await pgcode(day('2027-01-05', '2027-01-04'))).toBe('23514');
    expect(await pgcode(day('2027-01-05', '2027-01-07'))).toBe('ok');
    expect(await pgcode(day('2027-01-05', '2027-01-07'))).toBe('23P01');
    expect(await pgcode(day('2027-01-07', '2027-01-09'))).toBe('23P01'); // the last day is included
    expect(await pgcode(day('2027-01-06', '2027-01-06'))).toBe('23P01'); // inside the stored range
    expect(await pgcode(day('2027-01-08', '2027-01-09', { location_id: s.loc2 }))).toBe('ok'); // another Location
    expect(await pgcode(day('2027-01-10', '2027-01-10'))).toBe('ok');
    expect(await pgcode(day('2027-01-12', '2027-01-12', { category: 'Dr Rao bereavement' }))).toBe('23514');
    expect(await pgcode(day('2027-01-12', '2027-01-12', { category: undefined }))).toBe('23502');
  });

  it('working hours: one person cannot work two overlapping ranges, not even at two Locations; different days and touching ranges are fine', async () => {
    const s = seed(A);
    // the seed holds Monday 09:00-13:00 at the first Location
    expect(
      await pgcode(
        ins('resource_working_hours', {
          resource_id: s.floating,
          location_id: s.loc2,
          weekday: 1,
          starts_at: '12:00',
          ends_at: '15:00',
        }),
      ),
    ).toBe('23P01');
    expect(
      await pgcode(
        ins('resource_working_hours', {
          resource_id: s.floating,
          location_id: s.loc2,
          weekday: 1,
          starts_at: '13:00',
          ends_at: '17:00',
        }),
      ),
    ).toBe('ok');
    // the person works at the second Location on Tuesday: the Location link is per working day
    expect(
      await pgcode(
        ins('resource_working_hours', {
          resource_id: s.floating,
          location_id: s.loc2,
          weekday: 2,
          starts_at: '09:00',
          ends_at: '17:00',
        }),
      ),
    ).toBe('ok');
    const rows = await exec(
      A,
      sql`select weekday, location_id from platform.resource_working_hours where resource_id = ${s.floating} order by weekday, starts_at`,
    );
    expect(rows.map((r) => [r.weekday, r.location_id])).toEqual([
      [1, s.loc],
      [1, s.loc2],
      [2, s.loc2],
    ]);
    expect(
      await pgcode(
        ins('resource_working_hours', {
          resource_id: s.chair,
          location_id: s.loc,
          weekday: 1,
          starts_at: '09:00',
          ends_at: '09:00',
        }),
      ),
    ).toBe('23514');
  });

  it('breaks: no overlap on a weekday of one resource; a break needs a valid range', async () => {
    const s = seed(A);
    expect(
      await pgcode(
        ins('resource_break', { resource_id: s.floating, weekday: 1, starts_at: '11:10', ends_at: '11:30' }),
      ),
    ).toBe('23P01');
    expect(
      await pgcode(
        ins('resource_break', { resource_id: s.floating, weekday: 1, starts_at: '11:15', ends_at: '11:30' }),
      ),
    ).toBe('ok');
    expect(
      await pgcode(
        ins('resource_break', { resource_id: s.floating, weekday: 1, starts_at: '15:00', ends_at: '14:00' }),
      ),
    ).toBe('23514');
  });

  it('time off: no overlap for one resource, first day not after last day, only the fixed categories', async () => {
    const s = seed(A);
    // the seed holds 2026-12-10 to 2026-12-12
    expect(
      await pgcode(
        ins('resource_time_off', {
          resource_id: s.floating,
          first_day: '2026-12-12',
          last_day: '2026-12-14',
          category: 'leave',
        }),
      ),
    ).toBe('23P01');
    expect(
      await pgcode(
        ins('resource_time_off', {
          resource_id: s.floating,
          first_day: '2026-12-13',
          last_day: '2026-12-14',
          category: 'training',
        }),
      ),
    ).toBe('ok');
    expect(
      await pgcode(
        ins('resource_time_off', {
          resource_id: s.floating,
          first_day: '2026-12-20',
          last_day: '2026-12-19',
          category: 'leave',
        }),
      ),
    ).toBe('23514');
    expect(
      await pgcode(
        ins('resource_time_off', {
          resource_id: s.floating,
          first_day: '2026-12-20',
          last_day: '2026-12-20',
          category: 'sick',
        }),
      ),
    ).toBe('23514');
  });

  it('eligibility: exactly one of resource type or resource; each pair once', async () => {
    const s = seed(A);
    expect(await pgcode(ins('booking_service_eligibility', { service_id: s.service }))).toBe('23514');
    expect(
      await pgcode(
        ins('booking_service_eligibility', {
          service_id: s.service,
          resource_type_id: s.type,
          resource_id: s.chair,
        }),
      ),
    ).toBe('23514');
    // the seed already holds (service, type)
    expect(
      await pgcode(ins('booking_service_eligibility', { service_id: s.service, resource_type_id: s.type })),
    ).toBe('23505');
    expect(
      await pgcode(ins('booking_service_eligibility', { service_id: s.service, resource_id: s.chair })),
    ).toBe('ok');
    expect(
      await pgcode(ins('booking_service_eligibility', { service_id: s.service, resource_id: s.chair })),
    ).toBe('23505');
  });

  it('booking rules: one row per Location and the platform bounds', async () => {
    const s = seed(A);
    const row = {
      location_id: s.loc2,
      slot_granularity_min: 15,
      min_notice_min: 60,
      max_days_ahead: 90,
      updated_at: new Date('2026-11-13T08:00:00Z'),
    };
    expect(await pgcode(ins('location_booking_rule', { ...row, slot_granularity_min: 4 }))).toBe('23514');
    expect(await pgcode(ins('location_booking_rule', { ...row, slot_granularity_min: 121 }))).toBe('23514');
    expect(await pgcode(ins('location_booking_rule', { ...row, min_notice_min: -1 }))).toBe('23514');
    expect(await pgcode(ins('location_booking_rule', { ...row, max_days_ahead: 0 }))).toBe('23514');
    expect(await pgcode(ins('location_booking_rule', { ...row, max_days_ahead: 731 }))).toBe('23514');
    expect(await pgcode(ins('location_booking_rule', row))).toBe('ok');
    expect(await pgcode(ins('location_booking_rule', row))).toBe('23505');
  });

  it('resource types: one name once per tenant (another tenant may use it)', async () => {
    expect(await pgcode(ins('resource_type', { name: 'A dentist' }))).toBe('23505');
    expect(await pgcode(ins('resource_type', { name: 'hygienist' }))).toBe('ok');
    expect(
      await pgcode(
        run(B, (db) =>
          db
            .insertInto('platform.resource_type' as never)
            .values({ name: 'hygienist' } as never)
            .execute(),
        ),
      ),
    ).toBe('ok');
  });

  it('the application role can edit configuration by replacing rows (delete is granted), and cannot truncate or alter', async () => {
    const s = seed(A);
    expect(
      await pgcode(
        run(A, (db) =>
          db.deleteFrom('platform.location_booking_rule').where('location_id', '=', s.loc2).execute(),
        ),
      ),
    ).toBe('ok');
    const app = await t.raw('crm_app');
    expect(await pgcode(app.query('truncate platform.location_closure'))).toBe('42501');
    expect(await pgcode(app.query('alter table platform.location_closure add column x int'))).toBe('42501');
  });
});
