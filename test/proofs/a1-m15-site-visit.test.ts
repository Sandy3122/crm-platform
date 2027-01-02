// Proof A1, the table M15-S7 adds: inbound.whatsapp_site_visit (the visit of a click on a WhatsApp link of a website in
// `site_id` mode, under a keyed fingerprint of the website's own visitor id, at most 7 days). Row level security forced with
// exactly the standard policy, a tenant id that defaults from the context, the tenant in the key; the rights of the
// application role (select, insert and delete, never update) and of the other roles of the process (nothing, except the
// deletion role's delete); each tenant reads only its own rows; another tenant's statements change nothing; a write that
// names another tenant or another tenant's website is refused. Both tenants hold rows, so no check passes by seeing nothing.
// Real PostgreSQL 18, synthetic data. (The storing, the join and the deletions are in test/whatsapp-site-visit.test.ts.)
import { randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { DAY, newWebsite, type Tenant } from '../support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLE = 'inbound.whatsapp_site_visit';
const clock = new TestClock('2032-03-01T08:00:00Z');
const NOW = clock.now();
const LATER = new Date(NOW.getTime() + DAY);
let t: TestDb;
let pg: Client;
let A: Tenant;
let B: Tenant;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Site visit proof A', 'AE');
  B = await makeTenant(t.db, 'Site visit proof B', 'IN');
}, 90_000);
afterAll(async () => t?.dispose());

/** run as the application role in this tenant */
const app = <R = Record<string, unknown>>(tn: Tenant, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
/** the error code of the database (or 'ok') */
async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
const DENIED = '42501';
const FOREIGN_KEY = '23503';

/** a stored click, planted by the owner role (a made-up fingerprint) */
async function newSiteVisit(tenantId: string, websiteId: string): Promise<string> {
  const r = await pg.query(
    `insert into inbound.whatsapp_site_visit (tenant_id, website_id, id_hash, visit, created_at, expires_at)
     values ($1, $2, $3, $4::jsonb, $5, $6) returning id`,
    [
      tenantId,
      websiteId,
      randomBytes(32),
      JSON.stringify({ first: { page: 'https://shop.example.com/offer' } }),
      NOW,
      LATER,
    ],
  );
  return r.rows[0].id as string;
}

describe('the new table is a tenant table like the others', () => {
  it('row level security is on and forced, with the one standard policy, a tenant id that defaults from the context, and the tenant in the key', async () => {
    const flags = (
      await pg.query(
        'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
        [TABLE],
      )
    ).rows[0];
    expect(flags).toEqual({ enabled: true, forced: true });
    const policies = (
      await pg.query('select qual from pg_policies where schemaname = $1 and tablename = $2', [
        'inbound',
        'whatsapp_site_visit',
      ])
    ).rows;
    expect(policies).toHaveLength(1);
    expect(String(policies[0].qual)).toMatch(/tenant_id = platform\.current_tenant_id\(\)/);
    const col = (
      await pg.query(
        `select a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as def
           from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = $1::regclass and a.attname = 'tenant_id'`,
        [TABLE],
      )
    ).rows[0];
    expect(col.not_null).toBe(true);
    expect(col.def).toContain('current_tenant_id');
    const pk = (
      await pg.query(
        `select array_agg(a.attname::text order by a.attnum) as cols from pg_index i
           join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and i.indisprimary`,
        [TABLE],
      )
    ).rows[0].cols;
    expect(pk).toEqual(['tenant_id', 'id']);
  });

  it('the application role: select, insert and delete, never update; no other role of the process may touch it', async () => {
    const priv = async (role: string, p: string) =>
      (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, TABLE, p])).rows[0]
        .ok as boolean;
    expect(await priv('crm_app', 'SELECT')).toBe(true);
    expect(await priv('crm_app', 'INSERT')).toBe(true);
    expect(await priv('crm_app', 'DELETE')).toBe(true);
    expect(await priv('crm_app', 'UPDATE')).toBe(false);
    for (const c of ['id_hash', 'website_id', 'visit', 'created_at', 'expires_at', 'tenant_id', 'id'])
      expect(
        (await pg.query(`select has_column_privilege('crm_app', $1, $2, 'UPDATE') as ok`, [TABLE, c])).rows[0]
          .ok,
        c,
      ).toBe(false);
    for (const role of ['crm_router', 'crm_dispatcher', 'crm_eraser', 'crm_connector'])
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect(await priv(role, p), `${role} ${p}`).toBe(false);
    // offboarding deletes every tenant table's rows: the deletion role may delete, and nothing else
    expect(await priv('crm_deleter', 'DELETE')).toBe(true);
    for (const p of ['SELECT', 'INSERT', 'UPDATE']) expect(await priv('crm_deleter', p), p).toBe(false);
    // a statement of the app role cannot change a stored click either
    const site = await newWebsite(pg, A.tenantId);
    const id = await newSiteVisit(A.tenantId, site);
    expect(await pgCode(app(A, sql`update inbound.whatsapp_site_visit set visit = '{}'::jsonb`))).toBe(
      DENIED,
    );
    expect(
      await pgCode(
        app(A, sql`update inbound.whatsapp_site_visit set expires_at = expires_at + interval '1 day'`),
      ),
    ).toBe(DENIED);
    expect(
      (await pg.query('select count(*)::int as n from inbound.whatsapp_site_visit where id = $1', [id]))
        .rows[0].n,
    ).toBe(1);
  });
});

describe('isolation: the stored clicks of two businesses', () => {
  it("B sees none of A's clicks and sees its own; B's statements on A's rows change nothing; a write naming A is refused", async () => {
    const siteA = await newWebsite(pg, A.tenantId);
    const siteB = await newWebsite(pg, B.tenantId);
    const visitA = await newSiteVisit(A.tenantId, siteA);
    const visitB = await newSiteVisit(B.tenantId, siteB);
    const ids = async (tn: Tenant) =>
      (await app<{ id: string }>(tn, sql`select id from inbound.whatsapp_site_visit`)).map((r) => r.id);
    expect(await ids(A)).toContain(visitA);
    expect(await ids(A)).not.toContain(visitB);
    expect(await ids(B)).toContain(visitB);
    expect(await ids(B)).not.toContain(visitA);

    // B cannot take (delete ... returning, how a click is used once) or count what is A's: an unknown row
    expect(
      (await app(B, sql`delete from inbound.whatsapp_site_visit where id = ${visitA} returning 1`)).length,
    ).toBe(0);
    expect(
      (await app(B, sql`select 1 from inbound.whatsapp_site_visit where website_id = ${siteA}`)).length,
    ).toBe(0);
    expect(
      (await pg.query('select count(*)::int as n from inbound.whatsapp_site_visit where id = $1', [visitA]))
        .rows[0].n,
    ).toBe(1);

    // a write that names another tenant
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.whatsapp_site_visit (tenant_id, website_id, id_hash, visit, created_at, expires_at)
              values (${A.tenantId}, ${siteA}, ${randomBytes(32)}, '{}'::jsonb, ${NOW}, ${LATER})`,
        ),
      ),
    ).toBe(DENIED);
    // B's own click that points at A's website: the composite key refuses it
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.whatsapp_site_visit (website_id, id_hash, visit, created_at, expires_at)
              values (${siteA}, ${randomBytes(32)}, '{}'::jsonb, ${NOW}, ${LATER})`,
        ),
      ),
    ).toBe(FOREIGN_KEY);
    // the same statement for B's own website is accepted, and the same fingerprint in A is a row of A's alone
    const hash = randomBytes(32);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.whatsapp_site_visit (website_id, id_hash, visit, created_at, expires_at)
              values (${siteB}, ${hash}, '{}'::jsonb, ${NOW}, ${LATER})`,
        ),
      ),
    ).toBe('ok');
    expect(
      await pgCode(
        app(
          A,
          sql`insert into inbound.whatsapp_site_visit (website_id, id_hash, visit, created_at, expires_at)
              values (${siteA}, ${hash}, '{}'::jsonb, ${NOW}, ${LATER})`,
        ),
      ),
    ).toBe('ok');
    const takenByA = await app(
      A,
      sql`delete from inbound.whatsapp_site_visit where id_hash = ${hash} returning website_id`,
    );
    expect(takenByA).toEqual([{ website_id: siteA }]);
    expect(
      (await app(B, sql`select 1 from inbound.whatsapp_site_visit where id_hash = ${hash}`)).length,
    ).toBe(1);
  });
});
