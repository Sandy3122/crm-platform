// Proof A1, the tables M16-03a adds (migration 000085): inbound.website, inquiry.url_value, inquiry.url_name_seen,
// inquiry.url_value_map, inquiry.source_rule and inquiry.touch_click_id, plus the new check on inquiry.touch_value. Row level
// security forced with exactly the standard policy, tenant_id NOT NULL; each tenant reads only its own rows and nobody
// without a tenant context reads any; a write that names another tenant, another tenant's lead, field or URL value is refused;
// the application role has exactly the rights the plan gives it (url_value is never deleted, a click id never updated, a
// website key never rewritten); the router role reads five columns of inbound.website across tenants and nothing more.
// Both tenants hold rows, so no check passes by seeing nothing. Written before the code, from the plan. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { type ContactCtx, createContact } from '../../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../../src/modules/inquiry/index.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../../src/platform/db/index.ts';
import { feedSequencerKind } from '../../src/platform/feed/index.ts';
import { createFieldDefinition } from '../../src/platform/fields/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = [
  'inbound.website',
  'inquiry.url_value',
  'inquiry.url_name_seen',
  'inquiry.url_value_map',
  'inquiry.source_rule',
  'inquiry.touch_click_id',
] as const;
const clock = new TestClock('2026-12-24T09:00:00Z');
const registry = new WorkRegistry();
registry.register(feedSequencerKind(clock, () => registry));
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
type S = { id: string; lead: string; field: string };
const A: S = { id: '', lead: '', field: '' };
const B: S = { id: '', lead: '', field: '' };

const run = (tenantId: string, text: string) =>
  t.db.withTenant(tenantId, (tx) => sql.raw<{ n: number }>(text).execute(tx.db));
const sqlstate = (tenantId: string, text: string) =>
  run(tenantId, text).then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );
const count = async (tenantId: string, table: string, where = 'true') =>
  (await run(tenantId, `select count(*)::int as n from ${table} where ${where}`)).rows[0]?.n as number;
/** the failure of an insert made as the owner role: its SQLSTATE and the name of the check or key that refused it */
const refused = (text: string) =>
  root.query(text).then(
    () => ({ code: 'ok', constraint: '' }),
    (e: { code?: string; constraint?: string }) => ({ code: e.code ?? '', constraint: e.constraint ?? '' }),
  );

const KEY = (tag: string) => `${tag}${'x'.repeat(32)}`.slice(0, 32).replace(/[^A-Za-z0-9_-]/g, 'x');
const website = (tid: string, tag: string, more = '') =>
  `insert into inbound.website (tenant_id, id, name, public_key, allowed_origins, consent_mode, status)
   values ('${tid}', '${uuidv7()}', 'Site ${tag}', '${KEY(tag)}', '{https://${tag}.example.com}', 'immediate', 'active') ${more}`;
const urlValue = (tid: string, name: string, state = 'kept') =>
  `insert into inquiry.url_value (tenant_id, name, label, state, standard) values ('${tid}', '${name}', null, '${state}', false)`;
const seen = (tid: string, name: string) =>
  `insert into inquiry.url_name_seen (tenant_id, name, first_seen_at, last_seen_at)
   values ('${tid}', '${name}', '2026-12-24T09:00:00Z', '2026-12-24T09:00:00Z')`;
const map = (tid: string, url: string, field: string, o: { match?: string; pattern?: string } = {}) =>
  `insert into inquiry.url_value_map (tenant_id, id, url_name, field_id, option_id, match, pattern, position)
   values ('${tid}', '${uuidv7()}', '${url}', '${field}', 'implants', '${o.match ?? 'exact'}', '${o.pattern ?? 'implants'}', 0)`;
const rule = (
  tid: string,
  url: string,
  o: { match?: string; pattern?: string | null; category?: string } = {},
) =>
  `insert into inquiry.source_rule (tenant_id, id, url_name, match, pattern, category, position, standard)
   values ('${tid}', '${uuidv7()}', '${url}', '${o.match ?? 'present'}', ${
     o.pattern === undefined || o.pattern === null ? 'null' : `'${o.pattern}'`
   }, '${o.category ?? 'google_ads'}', 0, false)`;
const click = (
  tid: string,
  lead: string,
  name = 'msclkid',
  value = 'ms-a1-click',
  at = '2026-12-24T09:00:00Z',
) =>
  `insert into inquiry.touch_click_id (tenant_id, inquiry_id, name, value, clicked_at)
   values ('${tid}', '${lead}', '${name}', '${value}', '${at}')`;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  for (const [s, name, country, tag] of [
    [A, 'A1M16 Tracking One', 'AE', 'tracka'],
    [B, 'A1M16 Tracking Two', 'IN', 'trackb'],
  ] as const) {
    const tenant = await makeTenant(t.db, name, country);
    s.id = tenant.tenantId;
    const loc = tenant.locationIds[0] as string;
    await t.db.withTenant(tenant.tenantId, async (tx: TenantTx) => {
      const c = {
        tx,
        clock,
        registry,
        actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
        origin: 'user',
      } as unknown as ContactCtx as InquiryCtx;
      const p = await createContact(c as ContactCtx, { name: `A1 Tracking Lead ${name}`, locationId: loc });
      s.lead = (
        await createInquiry(c, {
          contactId: p.id,
          locationId: loc,
          visit: { visitorId: 'v_a1_tracking', first: { at: clock.now(), page: 'https://example.com/a1' } },
        } as never)
      ).id;
      s.field = (
        await createFieldDefinition(tx, clock, buildPermissionCatalogue(), c.actor, {
          entityType: 'inquiry',
          key: 'treatment_interest',
          label: 'Treatment interest',
          type: 'choice',
          permission: null,
          filterable: true,
          options: [{ label: 'Implants' }],
        })
      ).id;
    });
    await root.query(website(s.id, tag));
    await root.query(urlValue(s.id, 'ad_group'));
    await root.query(seen(s.id, 'ad_group'));
    await root.query(map(s.id, 'ad_group', s.field));
    await root.query(rule(s.id, 'ad_group'));
    await root.query(click(s.id, s.lead));
  }
}, 120_000);
afterAll(async () => t?.dispose());

describe.each(TABLES)('A1 coverage: %s', (table) => {
  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(p.polname || ' ' || pg_get_expr(p.polqual, p.polrelid) order by p.polname) from pg_policy p
                where p.polrelid = c.oid and p.polname not like 'router%') as policies,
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

  it('each tenant reads exactly its own rows (and has some), and nothing is visible without a tenant context', async () => {
    for (const s of [A, B]) {
      const own = (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [s.id]))
        .rows[0].n;
      expect(own, `own rows in ${table}`).toBeGreaterThanOrEqual(1);
      expect(await count(s.id, table), `what the tenant sees in ${table}`).toBe(own);
      expect(await count(s.id, table, `tenant_id <> '${s.id}'`)).toBe(0);
    }
    const none = await t.db.withPlatform((tx) =>
      sql.raw<{ n: number }>(`select count(*)::int as n from ${table}`).execute(tx.db),
    );
    expect(none.rows[0]?.n).toBe(0);
  });
});

describe('A1 coverage: the rights of the application role, table by table', () => {
  // [table, a column it may update, a column it may not, may it delete, a throwaway row for the delete]
  it.each([
    ['inbound.website', 'name', 'public_key', false],
    ['inquiry.url_value', 'label', 'standard', false],
    ['inquiry.url_name_seen', 'last_seen_at', 'first_seen_at', true],
    ['inquiry.url_value_map', 'pattern', null, true],
    ['inquiry.source_rule', 'position', null, true],
    ['inquiry.touch_click_id', null, 'value', true],
  ] as const)(
    '%s: update of %s works, update of %s is refused (null: any column), delete allowed: %s',
    async (table, may, mayNot, del) => {
      if (may !== null)
        expect(await sqlstate(A.id, `update ${table} set ${may} = ${may}`), `${table}.${may}`).toBe('ok');
      if (mayNot !== null)
        expect(await sqlstate(A.id, `update ${table} set ${mayNot} = ${mayNot}`), `${table}.${mayNot}`).toBe(
          '42501',
        );
      expect(
        await sqlstate(A.id, `delete from ${table} where tenant_id = '${B.id}'`),
        `${table} delete`,
      ).toBe(del ? 'ok' : '42501');
      // another tenant's rows are untouched by tenant A's statements, allowed or not
      const rows = (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [B.id]))
        .rows[0].n;
      expect(rows).toBeGreaterThanOrEqual(1);
    },
  );

  it('the own delete works where it is allowed: a throwaway row of tenant A is gone, the fixture rows stay', async () => {
    await root.query(seen(A.id, 'throwaway_a'));
    await root.query(rule(A.id, 'ad_group', { match: 'exact', pattern: 'throwaway' }));
    await root.query(map(A.id, 'ad_group', A.field, { pattern: 'throwaway' }));
    await root.query(click(A.id, A.lead, 'ttclid', 'tt-throwaway'));
    for (const [table, where] of [
      ['inquiry.url_name_seen', `name = 'throwaway_a'`],
      ['inquiry.source_rule', `pattern = 'throwaway'`],
      ['inquiry.url_value_map', `pattern = 'throwaway'`],
      ['inquiry.touch_click_id', `name = 'ttclid'`],
    ] as const) {
      expect(await count(A.id, table, where), table).toBe(1);
      expect(await sqlstate(A.id, `delete from ${table} where ${where}`), table).toBe('ok');
      expect(await count(A.id, table, where), table).toBe(0);
      expect(await count(A.id, table), `${table} fixture`).toBeGreaterThanOrEqual(1);
    }
  });

  it('url_value is never deleted: a standard row and an ignored name stay for good', async () => {
    expect(await sqlstate(A.id, `delete from inquiry.url_value where name = 'ad_group'`)).toBe('42501');
    expect(await sqlstate(A.id, `delete from inquiry.url_value`)).toBe('42501');
    expect(await count(A.id, 'inquiry.url_value', `name = 'ad_group'`)).toBe(1);
    // the rows can be set to ignored instead (the way a name is dropped)
    expect(
      await sqlstate(A.id, `update inquiry.url_value set state = 'ignored' where name = 'ad_group'`),
    ).toBe('ok');
    await run(A.id, `update inquiry.url_value set state = 'kept' where name = 'ad_group'`);
  });
});

describe('A1 coverage: writes across tenants', () => {
  it('a row for another tenant is refused (42501) and the same row for the own tenant is accepted', async () => {
    for (const [name, other, own] of [
      ['website', website(B.id, 'tx1b'), website(A.id, 'tx1a')],
      ['url_value', urlValue(B.id, 'x_other'), urlValue(A.id, 'x_own')],
      ['url_name_seen', seen(B.id, 'x_other'), seen(A.id, 'x_own')],
      ['url_value_map', map(B.id, 'ad_group', B.field), map(A.id, 'ad_group', A.field, { pattern: 'own' })],
      ['source_rule', rule(B.id, 'ad_group'), rule(A.id, 'ad_group', { category: 'website' })],
      ['touch_click_id', click(B.id, B.lead, 'epik'), click(A.id, A.lead, 'epik')],
    ] as const) {
      expect(await sqlstate(A.id, other), `${name}: other tenant`).toBe('42501');
      expect(await sqlstate(A.id, own), `${name}: own tenant`).toBe('ok');
    }
  });

  it("a map to another tenant's field or URL value, a rule to another tenant's URL value and a click id of another tenant's lead are refused (23503)", async () => {
    await root.query(urlValue(B.id, 'only_b'));
    // controls: the same statements with the own field, URL value and lead work
    expect(await sqlstate(A.id, map(A.id, 'ad_group', A.field, { pattern: 'ctl' }))).toBe('ok');
    expect(await sqlstate(A.id, map(A.id, 'ad_group', B.field))).toBe('23503');
    expect(await sqlstate(A.id, map(A.id, 'only_b', A.field))).toBe('23503');
    expect(await sqlstate(A.id, rule(A.id, 'only_b'))).toBe('23503');
    expect(await sqlstate(A.id, rule(A.id, 'ad_group', { category: 'referral' }))).toBe('ok');
    expect(await sqlstate(A.id, click(A.id, B.lead, 'dclid'))).toBe('23503');
    expect(await sqlstate(A.id, click(A.id, A.lead, 'dclid'))).toBe('ok');
    // and the same URL value name in another tenant is a different row: the same name is fine in each tenant
    expect(await sqlstate(A.id, urlValue(A.id, 'only_b'))).toBe('ok');
  });

  it('a click id of a lead is one row per name (a second one for the same name is refused)', async () => {
    expect(await sqlstate(A.id, click(A.id, A.lead, 'yclid'))).toBe('ok');
    expect(await sqlstate(A.id, click(A.id, A.lead, 'yclid', 'again'))).toBe('23505');
    // another tenant's lead may carry the same name
    expect(await sqlstate(B.id, click(B.id, B.lead, 'yclid'))).toBe('ok');
  });

  it('a website key is unique inside a tenant, and may repeat across tenants (a key found by the router is checked by the route)', async () => {
    expect(await sqlstate(A.id, website(A.id, 'dup1'))).toBe('ok');
    expect(await sqlstate(A.id, website(A.id, 'dup1'))).toBe('23505');
    expect(await sqlstate(B.id, website(B.id, 'dup1'))).toBe('ok');
  });
});

describe('A1 coverage: the checks that refuse a wrong row, on purpose', () => {
  const bad = async (text: string, constraintPart?: string) => {
    const r = await refused(text);
    expect(r.code, text).toBe('23514');
    if (constraintPart !== undefined) expect(r.constraint, text).toContain(constraintPart);
  };
  it('website: a key that is not 32 URL-safe characters, a consent mode or status that is not on the list, 21 origins', async () => {
    await bad(website(A.id, 'c1').replace(`'${KEY('c1')}'`, `'${'k'.repeat(31)}'`));
    await bad(website(A.id, 'c2').replace(`'${KEY('c2')}'`, `'${'k'.repeat(31)}!'`));
    await bad(website(A.id, 'c3').replace(`'${KEY('c3')}'`, `'${'k'.repeat(33)}'`));
    await bad(website(A.id, 'c4').replace(`'immediate'`, `'sometimes'`));
    await bad(website(A.id, 'c5').replace(`'active'`, `'gone'`));
    await bad(
      website(A.id, 'c6').replace(
        `'{https://c6.example.com}'`,
        `'{${Array.from({ length: 21 }, (_, i) => `https://o${i}.example.com`).join(',')}}'`,
      ),
    );
    await bad(website(A.id, 'c7').replace(`'Site c7'`, `''`));
    await bad(website(A.id, 'c8').replace(`'Site c8'`, `'${'n'.repeat(121)}'`));
  });
  it('url_value: a name in capitals or starting with a digit or over 64 characters, a state that is not kept or ignored, a label of 121', async () => {
    await bad(urlValue(A.id, 'Upper'));
    await bad(urlValue(A.id, '1digit'));
    await bad(urlValue(A.id, `a${'b'.repeat(64)}`));
    await bad(urlValue(A.id, 'has-dash'));
    await bad(urlValue(A.id, 'okname', 'maybe'));
    await bad(urlValue(A.id, 'longlabel').replace('null', `'${'l'.repeat(121)}'`));
  });
  it('map: a match that is not exact or starts_with, an empty pattern, a pattern with a control character, an option over 100, a negative position', async () => {
    await bad(map(A.id, 'ad_group', A.field, { match: 'contains' }));
    await bad(map(A.id, 'ad_group', A.field, { pattern: '' }));
    await bad(map(A.id, 'ad_group', A.field, { pattern: 'a\tb' }));
    await bad(map(A.id, 'ad_group', A.field, { pattern: 'p'.repeat(501) }));
    await bad(map(A.id, 'ad_group', A.field).replace(`'implants'`, `'${'o'.repeat(101)}'`));
    await bad(map(A.id, 'ad_group', A.field).replace(/, 0\)$/, ', -1)'));
  });
  it('rule: present with a pattern, exact or starts_with without one, the category "unknown" or one not on the list', async () => {
    await bad(rule(A.id, 'ad_group', { match: 'present', pattern: 'x' }));
    await bad(rule(A.id, 'ad_group', { match: 'exact', pattern: null }));
    await bad(rule(A.id, 'ad_group', { match: 'starts_with', pattern: null }));
    await bad(rule(A.id, 'ad_group', { category: 'unknown' }));
    await bad(rule(A.id, 'ad_group', { category: 'carrier_pigeon' }));
    await bad(rule(A.id, 'ad_group', { match: 'contains', pattern: 'x' }));
  });
  it('touch_click_id: only the 11 other click ids, a value of 1 to 500 without control characters, a click time', async () => {
    for (const name of ['gclid', 'fbclid', 'utm_source', 'MSCLKID', ''])
      await bad(click(A.id, A.lead, name, 'v'), 'touch_click_id');
    await bad(click(A.id, A.lead, 'sccid', ''));
    await bad(click(A.id, A.lead, 'sccid', 'v'.repeat(501)));
    await bad(click(A.id, A.lead, 'sccid', 'a\nb'));
    const nullTime = click(A.id, A.lead, 'sccid').replace(`'2026-12-24T09:00:00Z'`, 'null');
    expect((await refused(nullTime)).code).toBe('23502');
    expect((await refused(click(A.id, A.lead, 'sccid', 'ok-value'))).code).toBe('ok');
  });
  it('touch_value: a click id of the other platforms is refused by the new check (touch_value_no_other_click_id); a UTM value is not', async () => {
    const v = (name: string) =>
      `insert into inquiry.touch_value (tenant_id, inquiry_id, kind, name, value) values ('${A.id}', '${A.lead}', 'first', '${name}', 'v')`;
    for (const name of ['msclkid', 'ttclid', 'rdt_cid', 'li_fat_id', 'epik'])
      expect(await refused(v(name)), name).toMatchObject({
        code: '23514',
        constraint: 'touch_value_no_other_click_id',
      });
    expect((await refused(v('utm_content'))).code).toBe('ok');
  });
});

describe('A1 coverage: the router role reads five columns of inbound.website, across tenants, and nothing more', () => {
  it("it sees the approved columns of both tenants' websites (control, so the refusals below do not pass by seeing nothing)", async () => {
    const c = await t.raw('crm_router');
    const rows = await c.query(
      'select id, tenant_id, public_key, status, allowed_origins from inbound.website where tenant_id = any($1)',
      [[A.id, B.id]],
    );
    expect(new Set(rows.rows.map((r: { tenant_id: string }) => r.tenant_id))).toEqual(new Set([A.id, B.id]));
    expect(rows.rows.find((r: { public_key: string }) => r.public_key === KEY('tracka'))).toMatchObject({
      tenant_id: A.id,
      status: 'active',
      allowed_origins: ['https://tracka.example.com'],
    });
  });

  it.each([
    ['name', 'select name from inbound.website'],
    ['consent_mode', 'select consent_mode from inbound.website'],
    ['last_seen_at', 'select last_seen_at from inbound.website'],
    ['created_at', 'select created_at from inbound.website'],
    ['version', 'select version from inbound.website'],
    ['every column', 'select * from inbound.website'],
    ['another tracking table: url values', 'select name from inquiry.url_value'],
    ['another tracking table: maps', 'select pattern from inquiry.url_value_map'],
    ['another tracking table: click ids', 'select value from inquiry.touch_click_id'],
  ])('cannot read %s (permission denied)', async (_n, text) => {
    const c = await t.raw('crm_router');
    await expect(c.query(text)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    [
      'insert',
      `insert into inbound.website (tenant_id, name, public_key, allowed_origins) values ('${uuidv7()}', 'n', '${KEY('r')}', '{}')`,
    ],
    ['update', `update inbound.website set status = 'paused'`],
    ['update of the key', `update inbound.website set public_key = 'hijack'`],
    ['delete', 'delete from inbound.website'],
  ])('cannot write: %s', async (_n, text) => {
    const c = await t.raw('crm_router');
    await expect(c.query(text)).rejects.toMatchObject({ code: '42501' });
  });

  it('what the failed attempts left behind: nothing changed', async () => {
    const st = await root.query(
      `select status, public_key from inbound.website where tenant_id = $1 and public_key = $2`,
      [A.id, KEY('tracka')],
    );
    expect(st.rows).toEqual([{ status: 'active', public_key: KEY('tracka') }]);
  });
});
