// Proof A1, the tables M15-IX group C adds (AI in the inbox, PADR-110): ai.provider_key, ai.job_config, ai.settings and
// ai.reply_log, and the new column conversation.message_stub.sent_by_ai. Each: row level security forced with exactly the
// standard policy, a tenant id that defaults from the context and leads the primary key; each tenant reads only its own rows
// (both hold rows, so nothing passes by seeing nothing); a write naming another tenant is refused; a row of B cannot point at
// A's person or chat (composite foreign keys), next to the same statement accepted in B; the AI log is never changed or deleted
// by the application role. Real PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = ['ai.provider_key', 'ai.job_config', 'ai.settings', 'ai.reply_log'] as const;
const AT = new Date('2027-01-02T09:00:00Z');
/** the tables the application role may not delete from, with a column it may update (the AI log: neither) */
const NO_DELETE: Record<string, string | null> = {
  'ai.job_config': 'enabled',
  'ai.settings': 'ai_enabled',
  'ai.reply_log': null,
};

let t: TestDb;
let pg: Client;
type Tn = Awaited<ReturnType<typeof makeTenant>>;
let A: Tn;
let B: Tn;
interface Seed {
  conversation: string;
  membership: string;
}
let a: Seed;
let b: Seed;

const app = <R = Record<string, unknown>>(tn: Tn, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
async function pgCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}
const ref = () => `sec_ai_provider_key_${uuidv7().replaceAll('-', '')}`;

/** One row in every new table for the tenant, written as the application role. */
async function seed(tn: Tn): Promise<Seed> {
  const location = tn.locationIds[0] as string;
  const membership = (
    await app<{ id: string }>(tn, sql`select id from iam.membership where kind = 'staff' order by id limit 1`)
  )[0]?.id as string;
  const contact = uuidv7();
  const conversation = uuidv7();
  await app(
    tn,
    sql`insert into contact.contact (id, name, location_id, created_at, updated_at)
        values (${contact}, 'Sample Person', ${location}, ${AT}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.conversation (id, channel, contact_id, identity_state, location_id, created_at, updated_at)
        values (${conversation}, 'whatsapp', ${contact}, 'resolved', ${location}, ${AT}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into ai.provider_key (provider, secret_ref, key_last4, disclosure_accepted_by, disclosure_accepted_at, status,
                                     created_at, changed_at, changed_by)
        values ('openai', ${ref()}, 'wxyz', ${membership}, ${AT}, 'unchecked', ${AT}, ${AT}, ${membership})`,
  );
  await app(
    tn,
    sql`insert into ai.job_config (job, provider, model, enabled, changed_at, changed_by)
        values ('summary', 'openai', 'test-model-1', true, ${AT}, ${membership})`,
  );
  await app(tn, sql`insert into ai.settings (changed_at, changed_by) values (${AT}, ${membership})`);
  await app(
    tn,
    sql`insert into ai.reply_log (conversation_id, requested_by, job, outcome, at)
        values (${conversation}, ${membership}, 'summary', 'ok', ${AT})`,
  );
  return { conversation, membership };
}

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'AI proof A', 'AE');
  B = await makeTenant(t.db, 'AI proof B', 'IN');
  a = await seed(A);
  b = await seed(B);
}, 90_000);
afterAll(async () => {
  await pg?.end();
  await t?.dispose();
});

describe('the new tables are tenant tables like the others', () => {
  it.each(TABLES)(
    '%s: row level security on and forced, the one standard policy, the tenant id defaulted and first in the key',
    async (table) => {
      const [schema, name] = table.split('.') as [string, string];
      const flags = (
        await pg.query(
          'select relrowsecurity as enabled, relforcerowsecurity as forced from pg_class where oid = $1::regclass',
          [table],
        )
      ).rows[0];
      expect(flags).toEqual({ enabled: true, forced: true });
      const policies = (
        await pg.query('select qual from pg_policies where schemaname = $1 and tablename = $2', [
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
      const pk = (
        await pg.query(
          `select array_agg(a.attname::text order by array_position(i.indkey, a.attnum)) as cols from pg_index i
           join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and i.indisprimary`,
          [table],
        )
      ).rows[0].cols;
      expect(pk[0]).toBe('tenant_id');
    },
  );

  it('the AI log is never changed or deleted by the application role; a key keeps its reference', async () => {
    expect(await pgCode(app(A, sql`delete from ai.reply_log`))).toBe('42501');
    expect(await pgCode(app(A, sql`update ai.reply_log set outcome = 'sent'`))).toBe('42501');
    expect(await pgCode(app(A, sql`update ai.provider_key set secret_ref = ${ref()}`))).toBe('42501');
    expect(await pgCode(app(A, sql`update ai.provider_key set tenant_id = ${B.tenantId}`))).toBe('42501');
  });
});

describe('isolation between two businesses', () => {
  it.each(TABLES)(
    "%s: B sees none of A's rows and its own; B's update and delete of A's rows change nothing",
    async (table) => {
      const count = async (tn: Tn) =>
        ((await app<{ n: number }>(tn, sql`select count(*)::int as n from ${sql.table(table)}`))[0]?.n ??
          0) as number;
      const other = async (tn: Tn, o: Tn) =>
        (
          await app<{ n: number }>(
            tn,
            sql`select count(*)::int as n from ${sql.table(table)} where tenant_id = ${o.tenantId}`,
          )
        )[0]?.n;
      expect(await count(A)).toBeGreaterThan(0);
      expect(await count(B)).toBeGreaterThan(0);
      expect(await other(B, A)).toBe(0);
      expect(await other(A, B)).toBe(0);
      const column = table in NO_DELETE ? NO_DELETE[table] : undefined;
      if (column !== null) {
        const change = column
          ? sql`update ${sql.table(table)} set ${sql.ref(column)} = ${sql.ref(column)}
                 where tenant_id = ${A.tenantId} returning 1`
          : sql`delete from ${sql.table(table)} where tenant_id = ${A.tenantId} returning 1`;
        expect((await app(B, change)).length).toBe(0);
      }
      const total = (
        await pg.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [A.tenantId])
      ).rows[0].n;
      expect(total).toBeGreaterThan(0);
    },
  );

  it("B's rows cannot point at A's person or chat (composite keys); the same rows in B are accepted", async () => {
    const cases: [string, ReturnType<typeof sql>, ReturnType<typeof sql>][] = [
      [
        'provider_key -> membership',
        sql`insert into ai.provider_key (provider, secret_ref, key_last4, disclosure_accepted_by, disclosure_accepted_at, status,
                                         created_at, changed_at, changed_by)
            values ('gemini', ${ref()}, 'abcd', ${a.membership}, ${AT}, 'unchecked', ${AT}, ${AT}, ${b.membership})`,
        sql`insert into ai.provider_key (provider, secret_ref, key_last4, disclosure_accepted_by, disclosure_accepted_at, status,
                                         created_at, changed_at, changed_by)
            values ('gemini', ${ref()}, 'abcd', ${b.membership}, ${AT}, 'unchecked', ${AT}, ${AT}, ${b.membership})`,
      ],
      [
        'job_config -> membership',
        sql`update ai.job_config set changed_by = ${a.membership}`,
        sql`update ai.job_config set changed_by = ${b.membership}`,
      ],
      [
        'settings -> membership',
        sql`update ai.settings set changed_by = ${a.membership}`,
        sql`update ai.settings set changed_by = ${b.membership}`,
      ],
      [
        'reply_log -> conversation',
        sql`insert into ai.reply_log (conversation_id, job, outcome, at) values (${a.conversation}, 'auto_reply', 'sent', ${AT})`,
        sql`insert into ai.reply_log (conversation_id, job, outcome, at) values (${b.conversation}, 'auto_reply', 'sent', ${AT})`,
      ],
      [
        'reply_log -> membership',
        sql`insert into ai.reply_log (requested_by, job, outcome, at) values (${a.membership}, 'assist', 'ok', ${AT})`,
        sql`insert into ai.reply_log (requested_by, job, outcome, at) values (${b.membership}, 'assist', 'ok', ${AT})`,
      ],
    ];
    for (const [label, refused, accepted] of cases) {
      expect(await pgCode(app(B, refused)), label).toBe('23503');
      expect(await pgCode(app(B, accepted)), label).toBe('ok');
    }
  });

  it('a write that names another business is refused by the policy', async () => {
    for (const q of [
      sql`insert into ai.settings (tenant_id, changed_at, changed_by) values (${A.tenantId}, ${AT}, ${b.membership})`,
      sql`insert into ai.reply_log (tenant_id, job, outcome, at) values (${A.tenantId}, 'summary', 'ok', ${AT})`,
      sql`insert into ai.job_config (tenant_id, job, provider, model, changed_at, changed_by)
          values (${A.tenantId}, 'assist', 'openai', 'm', ${AT}, ${b.membership})`,
    ])
      expect(await pgCode(app(B, q))).toBe('42501');
  });

  it('conversation.message_stub.sent_by_ai: only an outbound message may carry it', async () => {
    expect(
      await pgCode(
        app(
          B,
          sql`insert into conversation.message_stub (conversation_id, direction, body, sent_at, sent_by_ai)
              values (${b.conversation}, 'inbound', 'x', ${AT}, true)`,
        ),
      ),
    ).toBe('23514');
  });
});
