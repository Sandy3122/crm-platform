// Proof A1, the tables M16-02 adds: inquiry.touch and inquiry.touch_value (the visit of a Lead). Row level security forced
// with exactly the standard policy, tenant_id NOT NULL; each tenant reads only its own rows, nobody without a tenant context;
// a write that names another tenant, or another tenant's Lead, is refused; the application role can insert and delete but
// never update; another tenant's delete changes nothing. Both tenants hold rows, so no check passes by seeing nothing.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { feedSequencerKind } from '../../src/platform/feed/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = ['inquiry.touch', 'inquiry.touch_value'] as const;
const clock = new TestClock('2026-12-22T09:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
const A = { id: '', lead: '' };
const B = { id: '', lead: '' };

const run = (tenantId: string, text: string) =>
  t.db.withTenant(tenantId, (tx) => sql.raw<{ n: number }>(text).execute(tx.db));
const sqlstate = (tenantId: string, text: string) =>
  run(tenantId, text).then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );
const count = async (tenantId: string, table: string, where = 'true') =>
  (await run(tenantId, `select count(*)::int as n from ${table} where ${where}`)).rows[0]?.n;
const touch = (tenantId: string, lead: string, kind = 'first') =>
  `insert into inquiry.touch (tenant_id, inquiry_id, kind, visitor_id, page, referrer, touched_at, captured_at)
   values ('${tenantId}', '${lead}', '${kind}', 'v_a1', 'https://example.com/a', 'https://example.com/b', '2026-12-22T09:00:00Z', '2026-12-22T09:00:00Z')`;
const value = (tenantId: string, lead: string, kind = 'first', name = 'utm_source') =>
  `insert into inquiry.touch_value (tenant_id, inquiry_id, kind, name, value) values ('${tenantId}', '${lead}', '${kind}', '${name}', 'google')`;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  for (const [s, name, country] of [
    [A, 'A1M16 Visit One', 'AE'],
    [B, 'A1M16 Visit Two', 'IN'],
  ] as const) {
    const tenant = await makeTenant(t.db, name, country);
    s.id = tenant.tenantId;
    const loc = tenant.locationIds[0] as string;
    s.lead = await t.db.withTenant(tenant.tenantId, async (tx: TenantTx) => {
      const c = {
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
      } as unknown as ContactCtx as InquiryCtx;
      const p = await createContact(c as ContactCtx, { name: `A1 Visit Lead ${name}`, locationId: loc });
      return (await createInquiry(c, { contactId: p.id, locationId: loc })).id;
    });
    await root.query(touch(s.id, s.lead));
    await root.query(value(s.id, s.lead));
  }
}, 120_000);
afterAll(async () => t?.dispose());

describe.each(TABLES)('A1 coverage: %s', (table) => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(p.polname || ' ' || pg_get_expr(p.polqual, p.polrelid)) from pg_policy p
                where p.polrelid = c.oid) as policies,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = to_regclass($1)`,
      [table],
    );
    expect(r.rows[0]).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: ['tenant_isolation (tenant_id = platform.current_tenant_id())'],
      notnull: true,
    });
  });

  it('each tenant reads only its own rows, and nothing is visible without a tenant context', async () => {
    for (const s of [A, B]) {
      expect(await count(s.id, table), `own rows in ${table}`).toBe(1);
      expect(await count(s.id, table, `tenant_id <> '${s.id}'`)).toBe(0);
    }
    expect(await count(A.id, table, `inquiry_id = '${B.lead}'`)).toBe(0);
    const none = await t.db.withPlatform((tx) =>
      sql.raw<{ n: number }>(`select count(*)::int as n from ${table}`).execute(tx.db),
    );
    expect(none.rows[0]?.n).toBe(0);
  });

  it("the application role never updates; another tenant's delete changes nothing and its own delete works", async () => {
    const set = table === 'inquiry.touch' ? "page = 'https://example.com/z'" : "value = 'z'";
    expect(await sqlstate(A.id, `update ${table} set ${set}`)).toBe('42501');
    await run(A.id, `delete from ${table} where inquiry_id = '${B.lead}'`);
    expect(
      (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [B.id])).rows,
    ).toEqual([{ n: 1 }]);
    // the control: the own delete does work (a touch only after its values; both are put back for the next case)
    if (table === 'inquiry.touch') {
      expect(await sqlstate(A.id, `delete from ${table} where inquiry_id = '${A.lead}'`)).toBe('23503');
      await run(A.id, `delete from inquiry.touch_value where inquiry_id = '${A.lead}'`);
    }
    await run(A.id, `delete from ${table} where inquiry_id = '${A.lead}'`);
    expect(await count(A.id, table)).toBe(0);
    if (table === 'inquiry.touch') await root.query(touch(A.id, A.lead));
    await root.query(value(A.id, A.lead));
    expect(await count(A.id, table)).toBe(1);
  });
});

describe('A1 coverage: inquiry.touch and inquiry.touch_value, writes across tenants', () => {
  it("a row for another tenant, or for another tenant's Lead, is refused; the own one is accepted", async () => {
    expect(await sqlstate(A.id, touch(B.id, B.lead, 'latest'))).toBe('42501');
    expect(await sqlstate(A.id, touch(A.id, B.lead, 'latest'))).toBe('23503');
    expect(await sqlstate(A.id, touch(A.id, A.lead, 'latest'))).toBe('ok');
    expect(await sqlstate(A.id, value(B.id, B.lead, 'first', 'utm_term'))).toBe('42501');
    expect(await sqlstate(A.id, value(A.id, B.lead, 'first', 'utm_term'))).toBe('23503');
    // a value needs the touch of the same Lead and kind, in the same tenant
    expect(await sqlstate(B.id, value(B.id, B.lead, 'latest', 'utm_term'))).toBe('23503');
    expect(await sqlstate(A.id, value(A.id, A.lead, 'latest', 'utm_term'))).toBe('ok');
  });
});
