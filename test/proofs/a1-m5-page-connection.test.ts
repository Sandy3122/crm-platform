// Proof A1, M5-04 coverage (PADR-003, 019, 045; owner item 2a): `inbound.meta_page_connection` (pending migration 000040)
// has row level security enabled and forced with exactly the standard policy; each tenant sees only its own
// connection; crm_connector is the only role that inserts one and cannot name another tenant's route or Location;
// crm_app reads it and updates the three bookkeeping columns only; a removed connection stays removed. Synthetic data.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { connectRoute } from '../../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Side = { tenantId: string; routeId: string; locationId: string; connectionId: string };
let t: TestDb;
let A: Side;
let B: Side;
let seq = 0;

const insertConnection = (tenantId: string, routeId: string, pageId: string, extra = '') =>
  t.db.withConnector(tenantId, async (tx) => {
    const r = await sql<{ id: string }>`
      insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref)
      values (${routeId}, ${pageId}, 'Synthetic clinic page', ${`ref-${pageId}${extra}`})
      returning id`.execute(tx.db);
    return (r.rows[0] as { id: string }).id;
  });

async function seed(name: string): Promise<Side> {
  const tn = await makeTenant(t.db, name, 'AE');
  const n = ++seq;
  const pageId = `1620${n}`;
  const routeId = await t.db.withConnector(tn.tenantId, (tx) => connectRoute(tx, 'meta_leadgen', pageId));
  const connectionId = await insertConnection(tn.tenantId, routeId, pageId);
  return { tenantId: tn.tenantId, routeId, locationId: tn.locationIds[0] as string, connectionId };
}

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('M5 Page A');
  B = await seed('M5 Page B');
}, 60_000);
afterAll(async () => t?.dispose());

describe('A1 M5-04: inbound.meta_page_connection', () => {
  it('row level security is enabled and forced, with exactly the standard policy and tenant_id NOT NULL', async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = 'inbound.meta_page_connection'::regclass`,
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      polname: 'tenant_isolation',
      expr: '(tenant_id = platform.current_tenant_id())',
      notnull: true,
    });
  });

  it("each tenant sees only its own connection; B's id answers like an unknown one in A; no tenant, no rows", async () => {
    const rows = (s: Side) =>
      t.db.withTenant(
        s.tenantId,
        async ({ db }) =>
          (
            await sql<{
              id: string;
              tenant_id: string;
            }>`select id, tenant_id from inbound.meta_page_connection`.execute(db)
          ).rows,
      );
    expect((await rows(A)).map((r) => r.tenant_id)).toEqual([A.tenantId]);
    expect((await rows(B)).map((r) => r.tenant_id)).toEqual([B.tenantId]);
    const other = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (await sql`select id from inbound.meta_page_connection where id = ${B.connectionId}`.execute(db))
          .rows,
    );
    expect(other).toEqual([]);
    const none = await t.db.withPlatform(
      async ({ db }) =>
        (await sql`select count(*)::int as n from inbound.meta_page_connection`.execute(db)).rows[0],
    );
    expect(none).toMatchObject({ n: 0 });
  });

  it('crm_connector cannot name another tenant: its tenant_id, route or Location', async () => {
    // the standard policy has no separate check, so another tenant_id in the row is refused by it
    await expect(
      t.db.withConnector(A.tenantId, (tx) =>
        sql`insert into inbound.meta_page_connection (tenant_id, route_id, page_id, page_name, secret_ref)
            values (${B.tenantId}, ${B.routeId}, '999001', 'x', 'ref-x')`.execute(tx.db),
      ),
    ).rejects.toThrow(/row-level security|foreign key|violates/);
    // a second connection on A's own route is refused (one connection per route)
    await expect(insertConnection(A.tenantId, A.routeId, '999002')).rejects.toThrow(/unique|duplicate/);
    // another tenant's route id cannot be used from A
    await expect(insertConnection(A.tenantId, B.routeId, '999003')).rejects.toThrow(/foreign key/);
    // another tenant's Location cannot be a default Location
    await expect(
      t.db.withConnector(A.tenantId, async (tx) => {
        const r2 = await connectRoute(tx, 'meta_leadgen', '999004');
        await sql`insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref, default_location_id)
                  values (${r2}, '999004', 'x', 'ref-y', ${B.locationId})`.execute(tx.db);
      }),
    ).rejects.toThrow(/foreign key/);
  });

  it('crm_app reads and updates three bookkeeping columns of its own row, nothing else, and never inserts or deletes', async () => {
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update inbound.meta_page_connection
             set health = 'token_rejected', last_success_at = now(), default_location_id = ${A.locationId}
           where id = ${A.connectionId}`.execute(tx.db),
    );
    for (const stmt of [
      sql`update inbound.meta_page_connection set status = 'removed', removed_at = now() where id = ${A.connectionId}`,
      sql`update inbound.meta_page_connection set secret_ref = 'stolen' where id = ${A.connectionId}`,
      sql`update inbound.meta_page_connection set page_id = '1' where id = ${A.connectionId}`,
      sql`delete from inbound.meta_page_connection where id = ${A.connectionId}`,
      sql`insert into inbound.meta_page_connection (route_id, page_id, page_name, secret_ref)
          values (${A.routeId}, '999005', 'x', 'ref-z')`,
    ])
      await expect(t.db.withTenant(A.tenantId, (tx) => stmt.execute(tx.db))).rejects.toThrow(
        /permission denied/,
      );
    // B's session reaches none of A's row (the update matches zero rows)
    const touched = await t.db.withTenant(B.tenantId, async ({ db }) =>
      Number(
        (
          await sql`update inbound.meta_page_connection set health = 'ok' where id = ${A.connectionId}`.execute(
            db,
          )
        ).numAffectedRows ?? 0,
      ),
    );
    expect(touched).toBe(0);
    const a = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (
          await sql<{
            health: string;
          }>`select health from inbound.meta_page_connection where id = ${A.connectionId}`.execute(db)
        ).rows[0],
    );
    expect(a?.health).toBe('token_rejected');
  });

  it('a removed connection stays removed; removed_at follows the status; an unconfirmed unsubscribe may become removed', async () => {
    const side = await seed('M5 Page C');
    const setStatus = (status: string, removedAt: string | null) =>
      t.db.withConnector(side.tenantId, (tx) =>
        sql`update inbound.meta_page_connection set status = ${status}, removed_at = ${removedAt}::timestamptz
             where id = ${side.connectionId}`.execute(tx.db),
      );
    // the status and removed_at say the same thing
    await expect(setStatus('removed', null)).rejects.toThrow(/check constraint/);
    await expect(setStatus('paused', '2026-11-26T08:00:00Z')).rejects.toThrow(/check constraint/);
    await setStatus('paused', null);
    await setStatus('active', null);
    await setStatus('unsubscribe_unconfirmed', '2026-11-26T08:00:00Z');
    // never back to a live state, never from an end state to paused or active
    for (const live of ['active', 'paused'])
      await expect(setStatus(live, null)).rejects.toThrow(/cannot be changed back/);
    await setStatus('removed', '2026-11-26T08:05:00Z');
    await expect(setStatus('unsubscribe_unconfirmed', '2026-11-26T08:06:00Z')).rejects.toThrow(
      /cannot be changed back/,
    );
    await expect(setStatus('active', null)).rejects.toThrow(/cannot be changed back/);
  });

  it("inbound.meta_page_request: standard policy, own rows only, and a request cannot name another tenant's connection", async () => {
    const root = await t.raw('postgres');
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr
         from pg_class c where c.oid = 'inbound.meta_page_request'::regclass`,
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      expr: '(tenant_id = platform.current_tenant_id())',
    });
    const add = (s: Side, connectionId: string) =>
      t.db.withTenant(
        s.tenantId,
        async ({ db }) =>
          (
            await sql<{ id: string }>`
            insert into inbound.meta_page_request (kind, connection_id, idempotency_key, created_at, updated_at)
            values ('pause', ${connectionId}, ${`k-${Math.random()}`}, now(), now()) returning id`.execute(db)
          ).rows[0],
      );
    const reqA = await add(A, A.connectionId);
    await add(B, B.connectionId);
    const seen = await t.db.withTenant(
      A.tenantId,
      async ({ db }) =>
        (await sql<{ tenant_id: string }>`select tenant_id from inbound.meta_page_request`.execute(db)).rows,
    );
    expect(new Set(seen.map((x) => x.tenant_id))).toEqual(new Set([A.tenantId]));
    // B cannot read or change A's request, and cannot name A's connection in its own
    const touched = await t.db.withTenant(B.tenantId, async ({ db }) =>
      Number(
        (
          await sql`update inbound.meta_page_request set status = 'done', completed_at = now()
                     where id = ${reqA?.id}`.execute(db)
        ).numAffectedRows ?? 0,
      ),
    );
    expect(touched).toBe(0);
    await expect(add(B, A.connectionId)).rejects.toThrow(/foreign key/);
    // the app role cannot delete a request or change its kind, Page or token reference after the insert
    await expect(
      t.db.withTenant(A.tenantId, ({ db }) => sql`delete from inbound.meta_page_request`.execute(db)),
    ).rejects.toThrow(/permission denied/);
    await expect(
      t.db.withTenant(A.tenantId, ({ db }) =>
        sql`update inbound.meta_page_request set kind = 'remove'`.execute(db),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('a request that ended cannot be reopened, its token reference can only be cleared, its connection and work item are set once', async () => {
    const side = await seed('M5 Page D');
    const other = await seed('M5 Page E');
    const mk = (kind: string, extra = '') =>
      t.db.withTenant(
        side.tenantId,
        async ({ db }) =>
          (
            await sql<{ id: string }>`
            insert into inbound.meta_page_request (kind, connection_id, idempotency_key, secret_ref, created_at, updated_at)
            values (${kind}, ${side.connectionId}, ${`g-${Math.random()}${extra}`}, 'ref-live', now(), now()) returning id`.execute(
              db,
            )
          ).rows[0],
      );
    const upd = (id: string | undefined, set: ReturnType<typeof sql>) =>
      t.db.withTenant(side.tenantId, ({ db }) =>
        sql`update inbound.meta_page_request set ${set} where id = ${id}`.execute(db),
      );
    const r1 = await mk('reconnect');
    // a pending connect or reconnect without a token reference is refused at insert
    await expect(
      t.db.withTenant(side.tenantId, ({ db }) =>
        sql`insert into inbound.meta_page_request (kind, connection_id, idempotency_key, created_at, updated_at)
            values ('reconnect', ${side.connectionId}, 'no-ref', now(), now())`.execute(db),
      ),
    ).rejects.toThrow(/check constraint/);
    // the token reference cannot be pointed at another secret, only cleared
    await expect(upd(r1?.id, sql`secret_ref = 'ref-of-another-connection'`)).rejects.toThrow(
      /can only be cleared/,
    );
    // the connection (here: set already) cannot be moved
    await expect(upd(r1?.id, sql`connection_id = ${other.connectionId}`)).rejects.toThrow(
      /foreign key|cannot be changed/,
    );
    // the work item is set once
    await upd(r1?.id, sql`work_item_id = gen_random_uuid()`);
    await expect(upd(r1?.id, sql`work_item_id = gen_random_uuid()`)).rejects.toThrow(/cannot be changed/);
    // the end is final: done clears the reference, and then nothing can reopen it
    await upd(r1?.id, sql`status = 'done', secret_ref = null, completed_at = now(), updated_at = now()`);
    await expect(upd(r1?.id, sql`status = 'pending', completed_at = null`)).rejects.toThrow(
      /ended request cannot be changed/,
    );
    await expect(upd(r1?.id, sql`updated_at = now()`)).rejects.toThrow(/ended request cannot be changed/);
  });
});
