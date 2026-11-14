// platform.location_booking_connection (M2-03; PADR-061, 05e:172): the one place that says a Location's bookings live in
// an external system. Standard isolation, at most one active row per Location, update limited to `state`, no delete,
// and bookingSourceOfLocation reads it (another tenant's Location reads as Scheduling: no visible row). Real PostgreSQL.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bookingSourceOfLocation } from '../src/platform/booking/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let locA: string;
let locB: string;

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Conn A', 'AE');
  B = await makeTenant(t.db, 'Conn B', 'IN');
  locA = A.locationIds[0] as string;
  locB = B.locationIds[0] as string;
  await t.db.withTenant(A.tenantId, ({ db }) =>
    db
      .insertInto('platform.location_booking_connection')
      .values({ location_id: locA, provider: 'unite' })
      .execute(),
  );
});
afterAll(async () => {
  await t.dispose();
});

const catalogRow = async () => {
  const c = await t.raw('postgres');
  const r = await c.query(
    `select c.relrowsecurity, c.relforcerowsecurity, p.polname, pg_get_expr(p.polqual, p.polrelid) as expr
     from pg_class c join pg_policy p on p.polrelid = c.oid
     where c.oid = 'platform.location_booking_connection'::regclass`,
  );
  return r.rows;
};

describe('location_booking_connection', () => {
  it('has row level security enabled and forced with exactly the standard policy', async () => {
    const rows = await catalogRow();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      polname: 'tenant_isolation',
    });
    expect(rows[0].expr).toContain('current_tenant_id');
  });
  it('the owning tenant sees its row; another tenant sees none; no context sees none', async () => {
    const mine = await t.db.withTenant(A.tenantId, ({ db }) =>
      db.selectFrom('platform.location_booking_connection').selectAll().execute(),
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ location_id: locA, provider: 'unite', state: 'active' });
    expect(
      await t.db.withTenant(B.tenantId, ({ db }) =>
        db.selectFrom('platform.location_booking_connection').selectAll().execute(),
      ),
    ).toEqual([]);
    const app = await t.raw('crm_app');
    expect((await app.query('select * from platform.location_booking_connection')).rows).toEqual([]);
  });
  it('the source of a Location: external for the owner, Scheduling for another tenant asking about it', async () => {
    expect(await t.db.withTenant(A.tenantId, (tx) => bookingSourceOfLocation(tx, locA))).toMatchObject({
      kind: 'external',
    });
    expect(
      await t.db.withTenant(A.tenantId, (tx) => bookingSourceOfLocation(tx, A.locationIds[0] as string)),
    ).toMatchObject({
      kind: 'external',
    });
    expect(await t.db.withTenant(B.tenantId, (tx) => bookingSourceOfLocation(tx, locA))).toEqual({
      kind: 'scheduling',
    });
    expect(await t.db.withTenant(B.tenantId, (tx) => bookingSourceOfLocation(tx, locB))).toEqual({
      kind: 'scheduling',
    });
  });
  it('a write naming another tenant is refused; a Location of another tenant cannot be pointed at', async () => {
    await expect(
      t.db.withTenant(A.tenantId, ({ db }) =>
        sql`insert into platform.location_booking_connection (tenant_id, location_id, provider)
            values (${B.tenantId}, ${locB}, 'unite')`.execute(db),
      ),
    ).rejects.toThrow();
    await expect(
      t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .insertInto('platform.location_booking_connection')
          .values({ location_id: locB, provider: 'unite' })
          .execute(),
      ),
    ).rejects.toThrow(); // the composite foreign key does not find B's Location in tenant A
  });
  it('at most one active connection per Location; a disabled one does not count', async () => {
    await expect(
      t.db.withTenant(A.tenantId, ({ db }) =>
        db
          .insertInto('platform.location_booking_connection')
          .values({ location_id: locA, provider: 'other' })
          .execute(),
      ),
    ).rejects.toThrow(/location_booking_connection_one_active|duplicate key/);
    // disable it, then another can be active (history stays)
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db.updateTable('platform.location_booking_connection').set({ state: 'disabled' }).execute();
      await db
        .insertInto('platform.location_booking_connection')
        .values({ location_id: locA, provider: 'other' })
        .execute();
    });
    const rows = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.location_booking_connection')
        .select(['provider', 'state'])
        .orderBy('created_at')
        .execute(),
    );
    expect(rows).toEqual([
      { provider: 'unite', state: 'disabled' },
      { provider: 'other', state: 'active' },
    ]);
    // back to a single active one for the rest of the file
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .updateTable('platform.location_booking_connection')
        .set({ state: 'disabled' })
        .where('provider', '=', 'other')
        .execute(),
    );
  });
  it('the application role can change only `state`, and cannot delete', async () => {
    for (const q of [
      `update platform.location_booking_connection set provider = 'x'`,
      `update platform.location_booking_connection set location_id = gen_random_uuid()`,
      `delete from platform.location_booking_connection`,
    ]) {
      await expect(
        t.db.withTenant(A.tenantId, ({ db }) => sql.raw(q).execute(db)),
        q,
      ).rejects.toThrow(/permission denied/);
    }
  });
  it('a provider code is a short code; a state is active or disabled', async () => {
    for (const bad of [{ provider: 'Not A Code' }, { provider: 'x' }]) {
      await expect(
        t.db.withTenant(B.tenantId, ({ db }) =>
          db
            .insertInto('platform.location_booking_connection')
            .values({ location_id: locB, ...bad })
            .execute(),
        ),
      ).rejects.toThrow();
    }
    await expect(
      t.db.withTenant(B.tenantId, ({ db }) =>
        sql`insert into platform.location_booking_connection (location_id, provider, state)
            values (${locB}, 'unite', 'paused')`.execute(db),
      ),
    ).rejects.toThrow();
  });
});
