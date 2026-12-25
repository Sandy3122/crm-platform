// Proof A1, what M16-05 part 05a adds (migration 000086): the table inbound.lead_source and the new owner column lead_source_id on
// platform.webhook_key, inbound.inbox, inbound.form_field_map and inbound.unmapped_answer. Row level security forced with exactly
// the standard policy (plus the one router policy), tenant_id NOT NULL; each tenant reads only its own rows and nobody without a
// tenant context reads any; every new foreign key is two-column, so a row cannot name another tenant's Location, source or key
// (M1 of "changes after the plan check"); the application role has exactly the rights of the plan; the router role reads exactly
// four columns of inbound.lead_source across tenants (id, tenant_id, public_id, status) and nothing more. Both tenants hold rows,
// so no check passes by seeing nothing. Written before the code, from the plan. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import {
  addSource,
  insertText,
  keyText,
  outcome,
  publicId,
  SOURCE_TABLE,
  sourceText,
} from '../support/lead-source.ts';

const FAR = new Date('2026-12-25T09:00:00Z');
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
interface Side {
  id: string;
  loc: string;
  /** has the current key */
  keyed: string;
  /** has none yet: the one a test binds a key to */
  bare: string;
  inbox: string;
}
const A: Side = { id: '', loc: '', keyed: '', bare: '', inbox: '' };
const B: Side = { id: '', loc: '', keyed: '', bare: '', inbox: '' };

const run = (tenantId: string, text: string) =>
  t.db.withTenant(tenantId, (tx) => sql.raw<{ n: number }>(text).execute(tx.db));
const sqlstate = (tenantId: string, text: string) =>
  run(tenantId, text).then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );
const count = async (tenantId: string, table: string, where = 'true') =>
  (await run(tenantId, `select count(*)::int as n from ${table} where ${where}`)).rows[0]?.n as number;

const inboxText = (tid: string, source: string, vendorId = uuidv7()) =>
  insertText('inbound.inbox', {
    tenant_id: tid,
    id: uuidv7(),
    lead_source_id: source,
    system: 'lead_webhook',
    vendor_event_id: vendorId,
    event_type: 'lead',
    source: 'webhook',
  });
const mapText = (tid: string, source: string, field = 'email') =>
  insertText('inbound.form_field_map', {
    tenant_id: tid,
    id: uuidv7(),
    lead_source_id: source,
    form_id: source,
    field_key: field,
    kind: 'contact',
    target: { field: 'email' },
  });
const unmappedText = (tid: string, source: string, inbox: string, field = 'note') =>
  insertText('inbound.unmapped_answer', {
    tenant_id: tid,
    id: uuidv7(),
    lead_source_id: source,
    form_id: source,
    field_key: field,
    reason: 'no_mapping',
    inbox_id: inbox,
  });

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  for (const [s, name, country, tag] of [
    [A, 'A1M16 Lead Source One', 'AE', 'leada'],
    [B, 'A1M16 Lead Source Two', 'IN', 'leadb'],
  ] as const) {
    const tenant = await makeTenant(t.db, name, country);
    s.id = tenant.tenantId;
    s.loc = tenant.locationIds[0] as string;
    s.keyed = (await addSource(root, s.id, s.loc, { tag: `${tag}1` })).id;
    s.bare = (await addSource(root, s.id, s.loc, { tag: `${tag}2` })).id;
    await root.query(keyText(s.id, { source: s.keyed }));
    const entry = inboxText(s.id, s.keyed, 'fixture-entry');
    await root.query(entry);
    s.inbox = (
      await root.query('select id from inbound.inbox where tenant_id = $1 and lead_source_id is not null', [
        s.id,
      ])
    ).rows[0].id;
    await root.query(mapText(s.id, s.keyed));
    await root.query(unmappedText(s.id, s.keyed, s.inbox));
  }
}, 120_000);
afterAll(async () => t?.dispose());

describe('A1 coverage: inbound.lead_source', () => {
  it('row security forced, the standard policy and the one router policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select array_agg(p.polname || ' ' || pg_get_expr(p.polqual, p.polrelid) order by p.polname)
                 from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_isolation') as standard,
              (select array_agg(p.polname::text order by p.polname) from pg_policy p where p.polrelid = c.oid) as names,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c where c.oid = to_regclass($1)`,
      [SOURCE_TABLE],
    );
    expect(r.rows[0]).toEqual({
      relrowsecurity: true,
      relforcerowsecurity: true,
      standard: ['tenant_isolation (tenant_id = platform.current_tenant_id())'],
      names: ['router_read', 'tenant_isolation'],
      notnull: true,
    });
  });

  it('each tenant reads exactly its own sources (and has some), and nothing is visible without a tenant context', async () => {
    for (const s of [A, B]) {
      expect(await count(s.id, SOURCE_TABLE)).toBe(2);
      expect(await count(s.id, SOURCE_TABLE, `tenant_id <> '${s.id}'`)).toBe(0);
    }
    const none = await t.db.withPlatform((tx) =>
      sql.raw<{ n: number }>(`select count(*)::int as n from ${SOURCE_TABLE}`).execute(tx.db),
    );
    expect(none.rows[0]?.n).toBe(0);
  });

  it.each([
    ['platform.webhook_key', 'source key'],
    ['inbound.inbox', 'entry'],
    ['inbound.form_field_map', 'field map'],
    ['inbound.unmapped_answer', 'unmapped answer'],
  ])('%s: the rows that name a source are only the own tenant\u2019s (both have some)', async (table) => {
    for (const [mine, other] of [
      [A, B],
      [B, A],
    ] as const) {
      expect(await count(mine.id, table, 'lead_source_id is not null'), table).toBe(1);
      expect(await count(mine.id, table, `lead_source_id = '${other.keyed}'`), table).toBe(0);
    }
  });

  it('the application role: reads, inserts, and updates name and status; never public_id, id, tenant_id; never deletes', async () => {
    expect(await sqlstate(A.id, `update ${SOURCE_TABLE} set name = name`)).toBe('ok');
    expect(await sqlstate(A.id, `update ${SOURCE_TABLE} set status = status`)).toBe('ok');
    for (const c of ['public_id', 'id', 'tenant_id', 'id_salt'])
      expect(await sqlstate(A.id, `update ${SOURCE_TABLE} set ${c} = ${c}`), c).toBe('42501');
    // the salt of the duplicate key is made by the database only: the application role cannot write its own (INSERT grant leaves it out)
    expect(
      await sqlstate(
        A.id,
        await sourceText(root, A.id, A.loc, { tag: 'salt1', over: { id_salt: Buffer.alloc(32, 7) } }),
      ),
      'insert with an own id_salt',
    ).toBe('42501');
    expect(
      await sqlstate(A.id, await sourceText(root, A.id, A.loc, { tag: 'salt2' })),
      'control: without',
    ).toBe('ok');
    expect(await sqlstate(A.id, `delete from ${SOURCE_TABLE}`)).toBe('42501');
    expect(await sqlstate(A.id, `delete from ${SOURCE_TABLE} where tenant_id = '${B.id}'`)).toBe('42501');
    expect(await count(B.id, SOURCE_TABLE)).toBe(2);
  });

  it('what an old worker or a tool may change on an entry: the body hash (the purge clears it after 24 hours), and nothing that names its source', async () => {
    expect(await sqlstate(A.id, `update inbound.inbox set body_hash = body_hash`)).toBe('ok');
    expect(await sqlstate(A.id, `update inbound.inbox set lead_source_id = lead_source_id`)).toBe('42501');
  });
});

describe('A1 coverage: writes across tenants (every foreign key names the tenant too)', () => {
  it('a source for another tenant is refused (42501); a source on another tenant\u2019s Location is refused (23503); the same rows on the own tenant and Location work', async () => {
    expect(await sqlstate(A.id, await sourceText(root, B.id, B.loc, { tag: 'x1' }))).toBe('42501');
    expect(await sqlstate(A.id, await sourceText(root, A.id, B.loc, { tag: 'x2' }))).toBe('23503');
    expect(await sqlstate(A.id, await sourceText(root, A.id, A.loc, { tag: 'x3' }))).toBe('ok');
    expect(await count(B.id, SOURCE_TABLE)).toBe(2);
  });

  it('an entry, a map and an unmapped answer for another tenant, or naming another tenant\u2019s source, are refused; the own ones work', async () => {
    expect(await sqlstate(A.id, inboxText(B.id, B.keyed))).toBe('42501');
    expect(await sqlstate(A.id, inboxText(A.id, B.keyed))).toBe('23503');
    expect(await sqlstate(A.id, inboxText(A.id, A.keyed))).toBe('ok');
    expect(await sqlstate(A.id, mapText(B.id, B.keyed, 'phone'))).toBe('42501');
    expect(await sqlstate(A.id, mapText(A.id, B.keyed, 'phone'))).toBe('23503');
    expect(await sqlstate(A.id, mapText(A.id, A.keyed, 'phone'))).toBe('ok');
    expect(await sqlstate(A.id, unmappedText(A.id, B.keyed, A.inbox, 'a'))).toBe('23503');
    expect(await sqlstate(A.id, unmappedText(A.id, A.keyed, A.inbox, 'a'))).toBe('ok');
    // an unmapped answer of the own source on another tenant's entry names a missing entry
    expect(await sqlstate(A.id, unmappedText(A.id, A.keyed, B.inbox, 'b'))).toBe('23503');
  });

  it('a key is bound to a source by the application role (the grant), never to another tenant\u2019s source; a reserved row for another tenant is refused', async () => {
    const mine = uuidv7();
    const other = uuidv7();
    expect(await sqlstate(A.id, keyText(B.id, { retireAt: FAR }))).toBe('42501');
    expect(await sqlstate(A.id, keyText(A.id, { id: mine, retireAt: FAR, scheme: 'v1' }))).toBe('ok');
    expect(await sqlstate(A.id, keyText(A.id, { id: other, retireAt: FAR, scheme: 'v1' }))).toBe('ok');
    expect(
      await sqlstate(
        A.id,
        `update platform.webhook_key set lead_source_id = '${B.bare}', retire_at = null where id = '${mine}'`,
      ),
    ).toBe('23503');
    expect(
      await sqlstate(
        A.id,
        `update platform.webhook_key set lead_source_id = '${A.bare}', retire_at = null where id = '${mine}'`,
      ),
    ).toBe('ok');
    // the other tenant's source is free for its own tenant: the refusal above was about the tenant
    expect(await count(B.id, 'platform.webhook_key', `lead_source_id = '${B.bare}'`)).toBe(0);
    // what the application role may not change on a key stays so (the grant adds one column only)
    for (const c of ['tenant_id', 'id', 'signature_scheme', 'secret_ref', 'public_key', 'created_at'])
      expect(await sqlstate(A.id, `update platform.webhook_key set ${c} = ${c}`), c).toBe('42501');
  });

  it('a public id may repeat across tenants and never inside one (the router finds the tenant, the route checks it)', async () => {
    const dup = (tid: string, loc: string, tag: string) =>
      sourceText(root, tid, loc, { tag: 'dup', over: { name: `Dup ${tag}`, public_id: publicId('dup') } });
    expect(await sqlstate(A.id, await dup(A.id, A.loc, 'one'))).toBe('ok');
    expect(await sqlstate(A.id, await dup(A.id, A.loc, 'two'))).toBe('23505');
    expect(await sqlstate(B.id, await dup(B.id, B.loc, 'three'))).toBe('ok');
  });
});

describe('A1 coverage: the checks that refuse a wrong source, on purpose', () => {
  const bad = async (text: string) => expect((await outcome(root, text)).code, text).toBe('23514');
  it('a public id that is not 32 URL-safe characters, a status or name that is not allowed, a limit out of range', async () => {
    const src = (over: Record<string, unknown>) => sourceText(root, A.id, A.loc, { tag: 'chk', over });
    await bad(await src({ public_id: 'k'.repeat(31) }));
    await bad(await src({ public_id: 'k'.repeat(33) }));
    await bad(await src({ public_id: `${'k'.repeat(31)}!` }));
    await bad(await src({ public_id: `${'k'.repeat(31)}=` }));
    await bad(await src({ status: 'gone' }));
    await bad(await src({ name: '' }));
    await bad(await src({ name: 'n'.repeat(121) }));
    await bad(await src({ rate_limit_per_minute: 0 }));
    await bad(await src({ rate_limit_per_minute: 6001 }));
    // controls: the same statement with allowed values is accepted, so the refusals above are about the value
    for (const [i, over] of [
      { status: 'testing' },
      { status: 'paused' },
      { status: 'removed' },
      { rate_limit_per_minute: 6000 },
      { rate_limit_per_minute: 1 },
    ].entries())
      expect(
        (await outcome(root, await src({ public_id: publicId(`ok${i}`), ...over }))).code,
        JSON.stringify(over),
      ).toBe('ok');
  });

  it('a new source without a limit or category has the limit 600 and the category website', async () => {
    const id = uuidv7();
    await root.query(await sourceText(root, A.id, A.loc, { tag: 'dflt', over: { id } }));
    const row = (
      await root.query(
        'select rate_limit_per_minute, source_category from inbound.lead_source where tenant_id = $1 and id = $2',
        [A.id, id],
      )
    ).rows[0];
    expect(row).toEqual({ rate_limit_per_minute: 600, source_category: 'website' });
  });
});

describe('A1 coverage: the router role reads four columns of inbound.lead_source, across tenants, and nothing more', () => {
  it('exactly id, tenant_id, public_id and status are readable (every column of the table is looked at)', async () => {
    const cols = (
      await root.query(
        `select a.attname as name, has_column_privilege('crm_router', 'inbound.lead_source', a.attname, 'select') as can
           from pg_attribute a where a.attrelid = 'inbound.lead_source'::regclass and a.attnum > 0 and not a.attisdropped`,
      )
    ).rows as { name: string; can: boolean }[];
    expect(cols.length).toBeGreaterThan(10);
    expect(
      cols
        .filter((c) => c.can)
        .map((c) => c.name)
        .sort(),
    ).toEqual(['id', 'public_id', 'status', 'tenant_id']);
  });

  it("it sees the approved columns of both tenants' sources (control, so the refusals below do not pass by seeing nothing)", async () => {
    const c = await t.raw('crm_router');
    const rows = await c.query(
      'select id, tenant_id, public_id, status from inbound.lead_source where tenant_id = any($1)',
      [[A.id, B.id]],
    );
    expect(new Set(rows.rows.map((r: { tenant_id: string }) => r.tenant_id))).toEqual(new Set([A.id, B.id]));
    expect(rows.rows.find((r: { public_id: string }) => r.public_id === publicId('leada1'))).toMatchObject({
      tenant_id: A.id,
      id: A.keyed,
      status: 'active',
    });
  });

  it.each([
    ['name', 'select name from inbound.lead_source'],
    ['location_id', 'select location_id from inbound.lead_source'],
    ['rate_limit_per_minute', 'select rate_limit_per_minute from inbound.lead_source'],
    ['test_values', 'select test_values from inbound.lead_source'],
    ['test_fields', 'select test_fields from inbound.lead_source'],
    ['id_path', 'select id_path from inbound.lead_source'],
    ['version', 'select version from inbound.lead_source'],
    ['every column', 'select * from inbound.lead_source'],
    ['the keys of the sources', 'select lead_source_id from platform.webhook_key'],
    ['the entries of a source', 'select lead_source_id from inbound.inbox'],
    ['the field map of a source', 'select lead_source_id from inbound.form_field_map'],
  ])('cannot read %s (permission denied)', async (_n, text) => {
    const c = await t.raw('crm_router');
    await expect(c.query(text)).rejects.toMatchObject({ code: '42501' });
  });

  it.each([
    [
      'insert',
      `insert into inbound.lead_source (tenant_id, name, public_id, location_id, status) values ('${uuidv7()}', 'n', '${publicId('r')}', '${uuidv7()}', 'active')`,
    ],
    ['update', `update inbound.lead_source set status = 'paused'`],
    ['update of the public id', `update inbound.lead_source set public_id = 'hijack'`],
    ['delete', 'delete from inbound.lead_source'],
  ])('cannot write: %s', async (_n, text) => {
    const c = await t.raw('crm_router');
    await expect(c.query(text)).rejects.toMatchObject({ code: '42501' });
  });

  it('what the failed attempts left behind: nothing changed', async () => {
    const st = await root.query(
      `select status, public_id from inbound.lead_source where tenant_id = $1 and id = $2`,
      [A.id, A.keyed],
    );
    expect(st.rows).toEqual([{ status: 'active', public_id: publicId('leada1') }]);
  });
});
