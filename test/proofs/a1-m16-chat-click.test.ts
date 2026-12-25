// Proof A1, the tables M16-06a adds: inbound.whatsapp_tap (the unused codes of a tap on the WhatsApp button, with the visit
// of that tap, at most 7 days) and conversation.conversation_visit (the visit joined to a chat). Row level security forced
// with exactly the standard policy, a tenant id that defaults from the context, the tenant in the key; the rights of the
// application role (what it may and may not do, and the other roles of the process); each tenant reads only its own rows;
// another tenant's statements change nothing; a write that names another tenant, another tenant's website or another
// tenant's thread is refused. Both tenants hold rows, so no check passes by seeing nothing. Real PostgreSQL 18, synthetic data.
// (The table rules, the deletions and the triggers are in test/chat-click-*.test.ts.)
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import {
  codeHash,
  DAY,
  newChat,
  newTap,
  newWebsite,
  type Tenant,
  tapCount,
  visitOf,
} from '../support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let A: Tenant;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Chat click proof A', 'AE');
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
const NOW = clock.now();

describe('the new tables are tenant tables like the others', () => {
  it('row level security is on and forced, with the one standard policy, a tenant id that defaults from the context, and the tenant in the key', async () => {
    for (const [table, key] of [
      ['inbound.whatsapp_tap', ['tenant_id', 'code_hash']],
      ['conversation.conversation_visit', ['tenant_id', 'conversation_id']],
    ] as const) {
      const [schema, name] = table.split('.');
      const flags = (
        await pg.query(
          'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
          [table],
        )
      ).rows[0];
      expect(flags, table).toEqual({ enabled: true, forced: true });
      const policies = (
        await pg.query('select qual, with_check from pg_policies where schemaname = $1 and tablename = $2', [
          schema,
          name,
        ])
      ).rows;
      expect(policies, table).toHaveLength(1);
      expect(String(policies[0].qual), table).toMatch(/tenant_id = platform\.current_tenant_id\(\)/);
      const col = (
        await pg.query(
          `select a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as def
             from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
            where a.attrelid = $1::regclass and a.attname = 'tenant_id'`,
          [table],
        )
      ).rows[0];
      expect(col.not_null, table).toBe(true);
      expect(col.def, table).toContain('current_tenant_id');
      const pk = (
        await pg.query(
          `select array_agg(a.attname::text order by a.attnum) as cols from pg_index i
             join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
            where i.indrelid = $1::regclass and i.indisprimary`,
          [table],
        )
      ).rows[0].cols;
      expect(pk, table).toEqual(key);
    }
  });

  it('the application role: select, insert and delete on the tap table and never update; no other role of the process reads it', async () => {
    const priv = async (role: string, table: string, p: string) =>
      (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, table, p])).rows[0]
        .ok as boolean;
    expect(await priv('crm_app', 'inbound.whatsapp_tap', 'SELECT')).toBe(true);
    expect(await priv('crm_app', 'inbound.whatsapp_tap', 'INSERT')).toBe(true);
    expect(await priv('crm_app', 'inbound.whatsapp_tap', 'DELETE')).toBe(true);
    expect(await priv('crm_app', 'inbound.whatsapp_tap', 'UPDATE')).toBe(false);
    for (const col of ['code_hash', 'website_id', 'visit', 'created_at', 'expires_at', 'tenant_id'])
      expect(
        (
          await pg.query(
            `select has_column_privilege('crm_app', 'inbound.whatsapp_tap', $1, 'UPDATE') as ok`,
            [col],
          )
        ).rows[0].ok,
        col,
      ).toBe(false);
    // the router finds a website by its key only; nothing else of the pipeline has a reason to read a tap
    for (const role of ['crm_router', 'crm_dispatcher', 'crm_eraser', 'crm_connector'])
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect(await priv(role, 'inbound.whatsapp_tap', p), `${role} ${p}`).toBe(false);
    // offboarding deletes every tenant table's rows: the deletion role may delete from it
    expect(await priv('crm_deleter', 'inbound.whatsapp_tap', 'DELETE')).toBe(true);
    // the app role cannot change a stored tap by a statement either
    const hold = await newTap(pg, A.tenantId, {
      websiteId: await newWebsite(pg, A.tenantId),
      createdAt: NOW,
    });
    expect(await pgCode(app(A, sql`update inbound.whatsapp_tap set visit = '{}'::jsonb`))).toBe(DENIED);
    expect(
      await pgCode(app(A, sql`update inbound.whatsapp_tap set expires_at = expires_at + interval '1 day'`)),
    ).toBe(DENIED);
    expect(
      (
        await pg.query('select count(*)::int as n from inbound.whatsapp_tap where code_hash = $1', [
          hold.hash,
        ])
      ).rows[0].n,
    ).toBe(1);
  });

  it('the visit of a chat: the app role may select, insert, delete and update the four data columns only', async () => {
    const col = async (c: string, p: 'UPDATE' | 'INSERT' | 'SELECT') =>
      (
        await pg.query(
          `select has_column_privilege('crm_app', 'conversation.conversation_visit', $1, $2) as ok`,
          [c, p],
        )
      ).rows[0].ok as boolean;
    const priv = async (p: string) =>
      (
        await pg.query("select has_table_privilege('crm_app', 'conversation.conversation_visit', $1) as ok", [
          p,
        ])
      ).rows[0].ok;
    expect([await priv('SELECT'), await priv('INSERT'), await priv('DELETE')]).toEqual([true, true, true]);
    for (const c of ['visit', 'click_ids', 'clicked_at', 'joined_at'])
      expect(await col(c, 'UPDATE'), c).toBe(true);
    for (const c of ['tenant_id', 'conversation_id']) expect(await col(c, 'UPDATE'), c).toBe(false);
    // the router and the others have no reason to read it
    for (const role of ['crm_router', 'crm_dispatcher', 'crm_eraser', 'crm_connector'])
      expect(
        (
          await pg.query(
            `select has_table_privilege($1, 'conversation.conversation_visit', 'SELECT') as ok`,
            [role],
          )
        ).rows[0].ok,
        role,
      ).toBe(false);
  });

  it('the new update rights on the identifier rows: the click id, time and ad columns yes; the Meta lead id, the raw value and the seed no', async () => {
    const can = async (table: string, c: string) =>
      (await pg.query("select has_column_privilege('crm_app', $1::regclass, $2, 'UPDATE') as ok", [table, c]))
        .rows[0].ok as boolean;
    for (const c of ['ctwa_clid', 'wa_source_url', 'wa_headline', 'clicked_at'])
      expect(await can('conversation.conversation_identifier', c), c).toBe(true);
    for (const c of ['meta_lead_id', 'raw_source_value', 'conversation_id', 'tenant_id'])
      expect(await can('conversation.conversation_identifier', c), c).toBe(false);
    for (const c of [
      'wa_source_url',
      'wa_headline',
      'wa_clicked_at',
      'wa_ad_id',
      'wa_ad_type',
      'ctwa_clid',
      'gclid',
      'clicked_at',
    ])
      expect(await can('inquiry.first_touch_identifier', c), c).toBe(true);
    for (const c of ['meta_lead_id', 'raw_source_value', 'result_seed', 'inquiry_id', 'tenant_id'])
      expect(await can('inquiry.first_touch_identifier', c), c).toBe(false);
    expect(await can('inbound.whatsapp_conversation', 'first_touch_referral')).toBe(true);
  });
});

describe('isolation: the unused codes and the visits of chats', () => {
  it("tenant B sees none of A's taps and visits and sees its own; B's statements on A's rows change nothing; a write naming A is refused", async () => {
    // two businesses of their own, so what the other tests plant is not counted
    const A = await makeTenant(t.db, 'Chat click isolation A', 'AE');
    const B = await makeTenant(t.db, 'Chat click isolation B', 'IN');
    const siteA = await newWebsite(pg, A.tenantId);
    const siteB = await newWebsite(pg, B.tenantId);
    const tapA = await newTap(pg, A.tenantId, { websiteId: siteA, createdAt: NOW });
    const tapB = await newTap(pg, B.tenantId, { websiteId: siteB, createdAt: NOW });
    const chatA = await newChat(pg, A, { createdAt: NOW, visit: {} });
    const chatB = await newChat(pg, B, { createdAt: NOW, visit: {} });

    // each tenant sees exactly its own (a test that saw nothing could not pass this)
    expect((await app(A, sql`select code_hash from inbound.whatsapp_tap`)).length).toBe(1);
    expect((await app(B, sql`select code_hash from inbound.whatsapp_tap`)).length).toBe(1);
    expect(
      (
        await app<{ code_hash: Buffer }>(B, sql`select code_hash from inbound.whatsapp_tap`)
      )[0]?.code_hash.equals(tapB.hash),
    ).toBe(true);
    expect(
      (await app(B, sql`select 1 from inbound.whatsapp_tap where code_hash = ${tapA.hash}`)).length,
    ).toBe(0);
    expect(
      (await app(A, sql`select 1 from inbound.whatsapp_tap where code_hash = ${tapA.hash}`)).length,
    ).toBe(1);
    expect(
      (await app(B, sql`select 1 from conversation.conversation_visit where conversation_id = ${chatA}`))
        .length,
    ).toBe(0);
    expect(
      (await app(B, sql`select 1 from conversation.conversation_visit where conversation_id = ${chatB}`))
        .length,
    ).toBe(1);
    expect(
      (await app(A, sql`select 1 from conversation.conversation_visit where conversation_id = ${chatA}`))
        .length,
    ).toBe(1);

    // B cannot delete or change what is A's: an unknown row, not a refusal that would tell it the row exists
    expect(
      (await app(B, sql`delete from inbound.whatsapp_tap where code_hash = ${tapA.hash} returning 1`)).length,
    ).toBe(0);
    expect(
      (
        await app(
          B,
          sql`update conversation.conversation_visit set clicked_at = null where conversation_id = ${chatA} returning 1`,
        )
      ).length,
    ).toBe(0);
    expect(
      (
        await app(
          B,
          sql`delete from conversation.conversation_visit where conversation_id = ${chatA} returning 1`,
        )
      ).length,
    ).toBe(0);
    expect(await tapCount(pg, A.tenantId)).toBe(1);
    expect(await visitOf(pg, chatA)).toBeDefined();

    // a write that names another tenant
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.whatsapp_tap (tenant_id, code_hash, website_id, visit, created_at, expires_at)
              values (${A.tenantId}, ${codeHash('NAMES-AAAAA')}, ${siteA}, '{}'::jsonb, ${NOW}, ${new Date(NOW.getTime() + DAY)})`,
        ),
      ),
    ).toBe(DENIED);
    // B's own tap that points at A's website, and B's visit that points at A's chat: the composite keys refuse both
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.whatsapp_tap (code_hash, website_id, visit, created_at, expires_at)
              values (${codeHash('POINTS-AAAAA')}, ${siteA}, '{}'::jsonb, ${NOW}, ${new Date(NOW.getTime() + DAY)})`,
        ),
      ),
    ).toBe(FOREIGN_KEY);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into conversation.conversation_visit (conversation_id, visit, joined_at) values (${chatA}, '{}'::jsonb, ${NOW})`,
        ),
      ),
    ).toBe(FOREIGN_KEY);
    // the same statement for B's own website and chat is accepted
    expect(
      await pgCode(
        app(
          B,
          sql`insert into inbound.whatsapp_tap (code_hash, website_id, visit, created_at, expires_at)
              values (${codeHash('OWN-BBBBB')}, ${siteB}, '{}'::jsonb, ${NOW}, ${new Date(NOW.getTime() + DAY)})`,
        ),
      ),
    ).toBe('ok');
    // the same code in two businesses is two rows: a code means something only inside the business that made it
    expect(
      await pgCode(
        app(
          A,
          sql`insert into inbound.whatsapp_tap (code_hash, website_id, visit, created_at, expires_at)
              values (${codeHash('OWN-BBBBB')}, ${siteA}, '{}'::jsonb, ${NOW}, ${new Date(NOW.getTime() + DAY)})`,
        ),
      ),
    ).toBe('ok');
    // and each takes only its own: delete ... returning is how a code is used once
    const takenByA = await app<{ visit: unknown }>(
      A,
      sql`delete from inbound.whatsapp_tap where code_hash = ${codeHash('OWN-BBBBB')} returning visit`,
    );
    expect(takenByA).toHaveLength(1);
    expect(await tapCount(pg, B.tenantId)).toBe(2);
  });

  it('websites are never deleted by the application role, so no tap can be left without its website', async () => {
    const site = await newWebsite(pg, A.tenantId);
    await newTap(pg, A.tenantId, { websiteId: site, createdAt: NOW });
    expect(await pgCode(app(A, sql`delete from inbound.website where id = ${site}`))).toBe(DENIED);
    // the owner's own delete cannot leave a tap behind either: it goes with the website, or the website stays
    const gone = await pgCode(
      pg.query('delete from inbound.website where tenant_id = $1 and id = $2', [A.tenantId, site]),
    );
    const left = (
      await pg.query('select count(*)::int as n from inbound.whatsapp_tap where website_id = $1', [site])
    ).rows[0].n;
    expect(gone === 'ok' ? left : 0).toBe(0);
  });
});
