// Proof A1, the two tables M16 C0 adds to the schema `adresult`: connection (a business's connection to Meta or Google: the account it
// sends to and the REFERENCE to its token, never the token) and google_sign_in (a Google sign-in in progress, ten minutes). Row level
// security forced with exactly the standard policy, a tenant id that defaults from the context, the tenant in every key; the rights of
// the application role (select, insert and delete; update by named columns only, never the platform, the purpose, the accounts or the
// creation of a connection); no other role of the process has any; each tenant reads only its own rows; another tenant's statements
// change nothing; a write that names another tenant is refused. Both tenants hold rows, so no check passes by seeing nothing.
// Real PostgreSQL 18, synthetic data. (The rules of the tables, the secret order and the life cycle are in test/ad-connection-*.test.ts.)
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  CONNECTION_TABLES,
  customerId,
  DENIED,
  datasetId,
  insertConnection,
  insertSignIn,
  pgCode,
} from '../support/ad-connection.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

let t: TestDb;
let pg: Client;
let A: { tenantId: string };
let B: { tenantId: string };
let connectionA: string;
let connectionB: string;
let signInA: string;
let signInB: string;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Ad connection proof A', 'AE');
  B = await makeTenant(t.db, 'Ad connection proof B', 'IN');
  connectionA = (await insertConnection(pg, A.tenantId, { platform: 'meta' })).id;
  connectionB = (await insertConnection(pg, B.tenantId, { platform: 'meta' })).id;
  await insertConnection(pg, A.tenantId, { platform: 'google', status: 'needs_token' });
  await insertConnection(pg, B.tenantId, { platform: 'google', status: 'needs_token' });
  signInA = await insertSignIn(pg, A.tenantId);
  signInB = await insertSignIn(pg, B.tenantId);
}, 120_000);
afterAll(async () => t?.dispose());

/** run as the application role in this tenant */
const app = <R = Record<string, unknown>>(who: { tenantId: string }, query: ReturnType<typeof sql>) =>
  t.db.withTenant(who.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const priv = async (role: string, table: string, p: string) =>
  (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, table, p])).rows[0]
    .ok as boolean;
const colPriv = async (table: string, col: string) =>
  (
    await pg.query('select has_column_privilege($1, $2::regclass, $3, $4) as ok', [
      'crm_app',
      table,
      col,
      'UPDATE',
    ])
  ).rows[0].ok as boolean;

describe('the new tables are tenant tables like the others', () => {
  it('row level security is on and forced, with the one standard policy, a tenant id that defaults from the context, and the tenant in every key', async () => {
    for (const table of CONNECTION_TABLES) {
      const [schema, name] = table.split('.');
      const flags = (
        await pg.query(
          'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
          [table],
        )
      ).rows[0];
      expect(flags, table).toEqual({ enabled: true, forced: true });
      const policies = (
        await pg.query('select qual from pg_policies where schemaname = $1 and tablename = $2', [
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
      ).rows[0].cols as string[];
      expect([...pk].sort(), table).toEqual(['id', 'tenant_id']);
      // every other unique key and unique index of the table names the tenant too
      const uniques = (
        await pg.query(
          `select i.indexrelid::regclass::text as name, bool_or(a.attname = 'tenant_id') as has_tenant
             from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
            where i.indrelid = $1::regclass and i.indisunique group by i.indexrelid`,
          [table],
        )
      ).rows as { name: string; has_tenant: boolean }[];
      expect(uniques.length, `${table} has keys`).toBeGreaterThan(1);
      for (const u of uniques) expect(u.has_tenant, `${table} ${u.name}`).toBe(true);
    }
  });

  it('the application role: select and insert on both, delete on the sign-ins only (a connection ends `removed`, it is never deleted), never truncate; no other role of the process has any right; the deletion role deletes', async () => {
    for (const table of CONNECTION_TABLES) {
      for (const p of ['SELECT', 'INSERT'])
        expect(await priv('crm_app', table, p), `${p} ${table}`).toBe(true);
      // a connection is never deleted by the application (it ends `removed`: its row is the record of who connected what); only the
      // sign-in in progress is cleaned up by deleting
      expect(await priv('crm_app', table, 'DELETE'), `DELETE ${table}`).toBe(
        table === 'adresult.google_sign_in',
      );
      expect(await priv('crm_app', table, 'TRUNCATE'), table).toBe(false);
      for (const role of ['crm_router', 'crm_dispatcher', 'crm_eraser', 'crm_connector'])
        for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
          expect(await priv(role, table, p), `${role} ${p} ${table}`).toBe(false);
      expect(await priv('crm_deleter', table, 'DELETE'), table).toBe(true);
    }
  });

  it('update is by named columns: the secret reference, status, health and their dates yes; the platform, the purpose, the accounts, the person, the tenant and the creation never', async () => {
    for (const c of [
      'secret_ref',
      'status',
      'health',
      'health_code',
      'health_changed_at',
      'checked_at',
      'version',
      'updated_at',
    ])
      expect(await colPriv('adresult.connection', c), `connection.${c}`).toBe(true);
    for (const c of [
      'tenant_id',
      'id',
      'platform',
      'purpose',
      'account_id',
      'login_account_id',
      'wa_account_id',
      'connected_by',
      'created_at',
    ])
      expect(await colPriv('adresult.connection', c), `connection.${c}`).toBe(false);
    expect(await colPriv('adresult.google_sign_in', 'used_at')).toBe(true);
    for (const c of ['tenant_id', 'id', 'state_hash', 'member_id', 'session_ref', 'account_id', 'expires_at'])
      expect(await colPriv('adresult.google_sign_in', c), `google_sign_in.${c}`).toBe(false);
    // the statements themselves: another account is another connection, so it is a new row
    expect(await pgCode(app(A, sql`update adresult.connection set account_id = ${datasetId()}`))).toBe(
      DENIED,
    );
    expect(await pgCode(app(A, sql`update adresult.connection set platform = 'google'`))).toBe(DENIED);
    expect(await pgCode(app(A, sql`update adresult.connection set purpose = 'test'`))).toBe(DENIED);
    expect(await pgCode(app(A, sql`update adresult.google_sign_in set expires_at = now()`))).toBe(DENIED);
    // and a connection is not deleted by the application, its own business's row either
    expect(await pgCode(app(A, sql`delete from adresult.connection where id = ${connectionA}`))).toBe(DENIED);
    expect((await pg.query('select 1 from adresult.connection where id = $1', [connectionA])).rowCount).toBe(
      1,
    );
    const spare = await insertSignIn(pg, A.tenantId);
    expect(
      await pgCode(app(A, sql`update adresult.google_sign_in set used_at = now() where id = ${spare}`)),
    ).toBe('ok');
  });
});

describe('isolation: the connections and the sign-ins of two businesses', () => {
  it("each business reads exactly its own rows in both tables; B's statements on A's rows change nothing", async () => {
    for (const table of CONNECTION_TABLES) {
      const a = await app<{ tenant_id: string }>(A, sql.raw(`select tenant_id from ${table}`));
      const b = await app<{ tenant_id: string }>(B, sql.raw(`select tenant_id from ${table}`));
      expect(a.length, `A ${table}`).toBeGreaterThan(0);
      expect(b.length, `B ${table}`).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.tenant_id)), `A ${table}`).toEqual(new Set([A.tenantId]));
      expect(new Set(b.map((r) => r.tenant_id)), `B ${table}`).toEqual(new Set([B.tenantId]));
    }
    expect((await app(B, sql`select 1 from adresult.connection where id = ${connectionA}`)).length).toBe(0);
    expect((await app(A, sql`select 1 from adresult.connection where id = ${connectionA}`)).length).toBe(1);
    expect((await app(B, sql`select 1 from adresult.google_sign_in where id = ${signInA}`)).length).toBe(0);
    // an unknown row, not a refusal that would tell B the row exists
    expect(
      (
        await app(
          B,
          sql`update adresult.connection set status = 'removed' where id = ${connectionA} returning 1`,
        )
      ).length,
    ).toBe(0);
    expect(
      (
        await app(
          B,
          sql`update adresult.connection set secret_ref = null where id = ${connectionA} returning 1`,
        )
      ).length,
    ).toBe(0);
    // B may not delete a connection at all: refused for the right, before any row is looked at
    expect(await pgCode(app(B, sql`delete from adresult.connection where id = ${connectionA}`))).toBe(DENIED);
    expect(
      (
        await app(
          B,
          sql`update adresult.google_sign_in set used_at = now() where id = ${signInA} returning 1`,
        )
      ).length,
    ).toBe(0);
    expect(
      (await app(B, sql`delete from adresult.google_sign_in where id = ${signInA} returning 1`)).length,
    ).toBe(0);
    const a = (
      await pg.query('select status, secret_ref from adresult.connection where id = $1', [connectionA])
    ).rows[0];
    expect(a.status).toBe('active');
    expect(a.secret_ref).not.toBeNull();
    expect(
      (await pg.query('select used_at from adresult.google_sign_in where id = $1', [signInA])).rows[0]
        .used_at,
    ).toBeNull();
    expect(connectionB).not.toBe(connectionA);
    expect(signInB).not.toBe(signInA);
    // and B's own rows change, so nothing above passed by B being unable to write at all
    expect(
      (
        await app(
          B,
          sql`update adresult.connection set health = 'blocked' where id = ${connectionB} returning 1`,
        )
      ).length,
    ).toBe(1);
  });

  it('a write that names another business is refused; the same numbers in two businesses are two rows', async () => {
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.connection (tenant_id, platform, purpose, account_id, secret_ref, status)
              values (${A.tenantId}, 'meta', 'test', ${datasetId()}, ${`sec_meta_events_token_${'a'.repeat(32)}`}, 'pending')`,
        ),
      ),
    ).toBe(DENIED);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.google_sign_in (tenant_id, state_hash, member_id, session_ref, expires_at)
              values (${A.tenantId}, ${Buffer.alloc(32, 1)}, gen_random_uuid(), ${Buffer.alloc(32, 2)}, now() + interval '5 minutes')`,
        ),
      ),
    ).toBe(DENIED);
    // the same account number and the same state hash in two businesses: an id means something only inside its business
    const account = datasetId();
    const customer = customerId();
    const state = Buffer.alloc(32, 9);
    for (const w of [A, B]) {
      expect(
        await pgCode(
          app(
            w,
            sql`insert into adresult.connection (platform, purpose, account_id, secret_ref, status)
                values ('meta', 'test', ${account}, ${`sec_meta_events_token_${'b'.repeat(32)}`}, 'pending')`,
          ),
        ),
      ).toBe('ok');
      expect(
        await pgCode(
          app(
            w,
            sql`insert into adresult.connection (platform, purpose, account_id, status)
                values ('google', 'results', ${customer}, 'needs_token')`,
          ),
        ),
      ).toBe('ok');
      expect(
        await pgCode(
          app(
            w,
            sql`insert into adresult.google_sign_in (state_hash, member_id, session_ref, expires_at)
                values (${state}, gen_random_uuid(), ${Buffer.alloc(32, 3)}, now() + interval '5 minutes')`,
          ),
        ),
      ).toBe('ok');
    }
  });

  it('an insert by the application is a connection being made or one waiting for a token: one that is already active or removed is refused', async () => {
    const ref = (n: string) => `sec_meta_events_token_${n.repeat(32)}`;
    for (const status of ['active', 'removed']) {
      const code = await pgCode(
        app(
          A,
          sql.raw(
            `insert into adresult.connection (platform, purpose, account_id, secret_ref, status) values ('meta', 'whatsapp', '${datasetId()}', '${ref('d')}', '${status}')`,
          ),
        ),
      );
      expect(code, status).not.toBe('ok');
    }
    // the same row as a pending one is accepted (so the refusal above is about the status), and it can then become active
    const id = uuidv7();
    expect(
      await pgCode(
        app(
          A,
          sql`insert into adresult.connection (id, platform, purpose, account_id, secret_ref, status, wa_account_id)
              values (${id}, 'meta', 'whatsapp', ${datasetId()}, ${ref('e')}, 'pending', ${datasetId()})`,
        ),
      ),
    ).toBe('ok');
    expect(await pgCode(app(A, sql`update adresult.connection set status = 'active' where id = ${id}`))).toBe(
      'ok',
    );
    expect(
      (await pg.query('select status from adresult.connection where id = $1', [id])).rows[0].status,
    ).toBe('active');
  });
});
