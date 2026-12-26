// Proof A1, the tables M17-22 adds (PADR-102, notices to businesses):
//   - platform.ops_notice: platform-scoped (no tenant_id, approved in tools/checks/db-catalog.ts). The application role reads,
//     adds and changes the listed columns only; it never deletes a notice; the other application roles have no right. What a
//     row may hold: a window that ends after it starts, exactly the list its audience names, plain text (no control
//     character except a new line in the text), code-shaped plan and country codes.
//   - platform.ops_notice_dismissal and platform.ops_notice_mail: tenant tables. Row level security forced with exactly the
//     standard policy, a tenant id that defaults from the context, the tenant in every key; the application role selects and
//     inserts only (a dismissal or a mail claim is never changed); each tenant reads only its own rows; another tenant's
//     statements change nothing; a write that names another tenant is refused; a mail claim is once per business.
// Both tenants hold rows, so no check passes by seeing nothing. Real PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { testKeys } from '../support/identity.ts';
import { makeOperator } from '../support/ops.ts';

const NOTICE = 'platform.ops_notice';
const TENANT_TABLES = ['platform.ops_notice_dismissal', 'platform.ops_notice_mail'] as const;
const UPDATABLE = [
  'audience',
  'body',
  'business_ids',
  'country_codes',
  'email_admins',
  'ended_at',
  'ended_by',
  'ends_at',
  'plan_codes',
  'starts_at',
  'title',
  'updated_at',
  'updated_by',
];
const OTHER_ROLES = [
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_identity_remover',
] as const;
const DENIED = '42501';
const CHECK = '23514';
const UNIQUE = '23505';

let t: TestDb;
let pg: Client;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let operatorId = '';
let noticeId = '';
const identityA = uuidv7();
const identityB = uuidv7();

async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
}
const app = <R = Record<string, unknown>>(tn: typeof A, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const priv = async (role: string, table: string, p: string) =>
  (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, table, p])).rows[0]
    .ok as boolean;

/** a notice row as root writes it, with one value changed */
const insertNotice = (over: Record<string, string> = {}) => {
  const v: Record<string, string> = {
    title: `'Planned work'`,
    body: `'Line one' || chr(10) || 'line two'`,
    starts_at: `now()`,
    ends_at: `now() + interval '1 day'`,
    audience: `'all'`,
    plan_codes: `'{}'`,
    country_codes: `'{}'`,
    business_ids: `'{}'`,
    ...over,
  };
  return pg.query(
    `insert into ${NOTICE} (title, body, starts_at, ends_at, audience, plan_codes, country_codes, business_ids,
                            created_at, created_by, updated_at, updated_by)
     values (${v.title}, ${v.body}, ${v.starts_at}, ${v.ends_at}, ${v.audience}, ${v.plan_codes}, ${v.country_codes},
             ${v.business_ids}, now(), $1, now(), $1) returning id`,
    [operatorId],
  );
};

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Notice proof A', 'AE');
  B = await makeTenant(t.db, 'Notice proof B', 'IN');
  operatorId = (
    await makeOperator(t.db, testKeys(), {
      email: 'owner.notice-proof@ops.example.invalid',
      role: 'owner',
      at: new Date(),
    })
  ).operatorId;
  noticeId = (await insertNotice()).rows[0].id as string;
  for (const [tn, identity] of [
    [A, identityA],
    [B, identityB],
  ] as const) {
    await pg.query(
      'insert into platform.ops_notice_dismissal (tenant_id, notice_id, identity_id, dismissed_at) values ($1, $2, $3, now())',
      [tn.tenantId, noticeId, identity],
    );
    await pg.query(
      'insert into platform.ops_notice_mail (tenant_id, notice_id, enqueued_at) values ($1, $2, now())',
      [tn.tenantId, noticeId],
    );
  }
}, 90_000);
afterAll(async () => t?.dispose());

describe('platform.ops_notice: a platform table', () => {
  it('has no tenant_id; the application role selects, inserts and updates the listed columns only, never deletes; the others have no right', async () => {
    const cols = (
      await pg.query(
        `select column_name from information_schema.columns where table_schema = 'platform' and table_name = 'ops_notice'`,
      )
    ).rows.map((r) => r.column_name as string);
    expect(cols.length).toBeGreaterThan(0);
    expect(cols).not.toContain('tenant_id');
    for (const p of ['SELECT', 'INSERT']) expect(await priv('crm_app', NOTICE, p), p).toBe(true);
    for (const p of ['DELETE', 'TRUNCATE']) expect(await priv('crm_app', NOTICE, p), p).toBe(false);
    const updatable = (
      await pg.query(
        `select array(select a.attname::text from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0
                        and not a.attisdropped and has_column_privilege('crm_app', a.attrelid, a.attnum, 'UPDATE')
                        order by a.attname) as cols`,
        [NOTICE],
      )
    ).rows[0].cols;
    expect(updatable).toEqual(UPDATABLE);
    expect(await pgCode(t.db.withPlatform((tx) => sql`delete from platform.ops_notice`.execute(tx.db)))).toBe(
      DENIED,
    );
    expect(
      await pgCode(
        t.db.withPlatform((tx) =>
          sql`update platform.ops_notice set created_by = ${operatorId}`.execute(tx.db),
        ),
      ),
    ).toBe(DENIED);
    for (const role of OTHER_ROLES)
      for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect(await priv(role, NOTICE, p), `${role} ${p}`).toBe(false);
  });

  it('a row holds a real window, exactly the list its audience names, plain text and code-shaped codes', async () => {
    const bad: Record<string, string>[] = [
      { ends_at: "now() - interval '1 hour'" }, // ends before it starts
      { audience: `'plan'` }, // a plan audience with no plan
      { audience: `'all'`, plan_codes: `'{plan2}'` }, // a list the audience does not name
      { audience: `'plan'`, plan_codes: `'{"Plan Two"}'` }, // not a code
      { audience: `'country'`, country_codes: `'{ae}'` }, // not a country code
      { title: `'Two' || chr(10) || 'lines'` }, // a title is one line
      { title: `' padded '` }, // trimmed
      { body: `'bell' || chr(7)` }, // a control character in the text
      { audience: `'everyone'` },
      // a NULL element in a list is refused (array_to_string alone would skip it)
      { audience: `'plan'`, plan_codes: `array['plan2', null]::text[]` },
      { audience: `'country'`, country_codes: `array[null, 'AE']::text[]` },
      { audience: `'businesses'`, business_ids: `array[null]::uuid[]` },
    ];
    for (const over of bad) expect(await pgCode(insertNotice(over)), JSON.stringify(over)).toBe(CHECK);
    expect(
      await pgCode(
        insertNotice({ audience: `'businesses'`, business_ids: `array['${A.tenantId}']::uuid[]` }),
      ),
    ).toBe('ok');
    expect(await pgCode(insertNotice({ audience: `'country'`, country_codes: `'{AE,IN}'` }))).toBe('ok');
  });
});

describe('the two tenant tables', () => {
  it.each(TENANT_TABLES)(
    '%s: row level security forced with the one standard policy, the tenant id from the context and in every key; select and insert only',
    async (table) => {
      const [schema, name] = table.split('.');
      const flags = (
        await pg.query(
          'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
          [table],
        )
      ).rows[0];
      expect(flags).toEqual({ enabled: true, forced: true });
      const policies = (
        await pg.query('select qual, with_check from pg_policies where schemaname = $1 and tablename = $2', [
          schema,
          name,
        ])
      ).rows;
      expect(policies).toHaveLength(1);
      expect(String(policies[0].qual)).toMatch(/tenant_id = platform\.current_tenant_id\(\)/);
      const col = (
        await pg.query(
          `select a.attnotnull as not_null, pg_get_expr(d.adbin, d.adrelid) as def
           from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = $1::regclass and a.attname = 'tenant_id'`,
          [table],
        )
      ).rows[0];
      expect(col.not_null).toBe(true);
      expect(col.def).toContain('current_tenant_id');
      const keys = (
        await pg.query(
          `select array_agg(a.attname::text) as cols
           from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and (i.indisunique or i.indisprimary) group by i.indexrelid`,
          [table],
        )
      ).rows;
      expect(keys.length).toBeGreaterThan(0);
      for (const k of keys) expect(k.cols).toContain('tenant_id');
      for (const p of ['SELECT', 'INSERT']) expect(await priv('crm_app', table, p), p).toBe(true);
      for (const p of ['UPDATE', 'DELETE', 'TRUNCATE'])
        expect(await priv('crm_app', table, p), p).toBe(false);
      expect(await priv('crm_deleter', table, 'DELETE')).toBe(true);
      for (const role of ['crm_router', 'crm_dispatcher', 'crm_connector', 'crm_eraser'])
        for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
          expect(await priv(role, table, p), `${role} ${p}`).toBe(false);
    },
  );

  it('each business reads only its own dismissals and mail claims; B cannot write one for A; a mail claim is once per business', async () => {
    const dismissals = async (tn: typeof A) =>
      (
        await app<{ identity_id: string }>(tn, sql`select identity_id from platform.ops_notice_dismissal`)
      ).map((r) => r.identity_id);
    expect(await dismissals(A)).toEqual([identityA]);
    expect(await dismissals(B)).toEqual([identityB]);
    const claims = async (tn: typeof A) =>
      (await app<{ tenant_id: string }>(tn, sql`select tenant_id from platform.ops_notice_mail`)).map(
        (r) => r.tenant_id,
      );
    expect(await claims(A)).toEqual([A.tenantId]);
    expect(await claims(B)).toEqual([B.tenantId]);
    // B names A: refused by the policy's check
    expect(
      await pgCode(
        app(
          B,
          sql`insert into platform.ops_notice_dismissal (tenant_id, notice_id, identity_id, dismissed_at)
              values (${A.tenantId}, ${noticeId}, ${uuidv7()}, now())`,
        ),
      ),
    ).toBe(DENIED);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into platform.ops_notice_mail (tenant_id, notice_id, enqueued_at) values (${A.tenantId}, ${noticeId}, now())`,
        ),
      ),
    ).toBe(DENIED);
    // the claim is once per business per notice
    expect(
      await pgCode(
        app(
          B,
          sql`insert into platform.ops_notice_mail (notice_id, enqueued_at) values (${noticeId}, now())`,
        ),
      ),
    ).toBe(UNIQUE);
    // B's own new dismissal is accepted (so the refusals above are not a role without rights), and A still sees only its own
    expect(
      await pgCode(
        app(
          B,
          sql`insert into platform.ops_notice_dismissal (notice_id, identity_id, dismissed_at) values (${noticeId}, ${uuidv7()}, now())`,
        ),
      ),
    ).toBe('ok');
    expect(await dismissals(A)).toEqual([identityA]);
    // a dismissal never changes and is never deleted by the application role
    expect(await pgCode(app(A, sql`update platform.ops_notice_dismissal set dismissed_at = now()`))).toBe(
      DENIED,
    );
    expect(await pgCode(app(A, sql`delete from platform.ops_notice_dismissal`))).toBe(DENIED);
  });
});
