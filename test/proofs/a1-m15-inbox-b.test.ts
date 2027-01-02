// Proof A1, the tables M15-IX group B adds (PADR-111: internal notes, quick replies, staff files): conversation.note,
// conversation.note_mention, conversation.quick_reply, conversation.attachment and inbound.media_link. Each: row level
// security forced with exactly the standard policy, a tenant id that defaults from the context and leads the primary key; each
// tenant reads only its own rows (both hold rows, so nothing passes by seeing nothing) and another tenant's row answers like an
// unknown one; a change or delete of another tenant's rows changes nothing; a write naming another tenant is refused; a row of
// B cannot point at A's chat, person or note (composite foreign keys), next to the same statement accepted in B. Real
// PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = [
  'conversation.note',
  'conversation.note_mention',
  'conversation.quick_reply',
  'conversation.attachment',
  'inbound.media_link',
] as const;
const AT = new Date('2027-01-02T09:00:00Z');
const LATER = new Date('2027-01-03T09:00:00Z');
/** the tables the application role may not delete from, with a column it may update */
const NO_DELETE: Record<string, string> = {
  'conversation.note': 'edited_at',
};

let t: TestDb;
let pg: Client;
type Tn = Awaited<ReturnType<typeof makeTenant>>;
let A: Tn;
let B: Tn;
interface Seed {
  conversation: string;
  membership: string;
  note: string;
  ids: Record<(typeof TABLES)[number], string>;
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
const digest = () => (uuidv7() + uuidv7()).replaceAll('-', '').slice(0, 64);
const fileKey = () => `conversation-media/${uuidv7()}`;

/** One row in every new table for the tenant, written as the application role. */
async function seed(tn: Tn): Promise<Seed> {
  const location = tn.locationIds[0] as string;
  const membership = (
    await app<{ id: string }>(tn, sql`select id from iam.membership where kind = 'staff' order by id limit 1`)
  )[0]?.id as string;
  const contact = uuidv7();
  const conversation = uuidv7();
  const note = uuidv7();
  const quickReply = uuidv7();
  const attachment = uuidv7();
  const link = uuidv7();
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
    sql`insert into conversation.note (id, conversation_id, author_membership_id, body, created_at)
        values (${note}, ${conversation}, ${membership}, 'A sample note', ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.note_mention (note_id, membership_id, conversation_id, created_at)
        values (${note}, ${membership}, ${conversation}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.quick_reply (id, shortcut, body, created_by, created_at, updated_at)
        values (${quickReply}, 'hello', 'Hello, thanks for writing.', ${membership}, ${AT}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.attachment (id, conversation_id, uploaded_by, content_kind, mime, bytes, created_at)
        values (${attachment}, ${conversation}, ${membership}, 'image', 'image/png', 1024, ${AT})`,
  );
  await app(
    tn,
    sql`insert into inbound.media_link (id, token_digest, file_key, mime, expires_at, max_fetches, created_at)
        values (${link}, ${digest()}, ${fileKey()}, 'image/png', ${LATER}, 3, ${AT})`,
  );
  return {
    conversation,
    membership,
    note,
    ids: {
      'conversation.note': note,
      'conversation.note_mention': note,
      'conversation.quick_reply': quickReply,
      'conversation.attachment': attachment,
      'inbound.media_link': link,
    },
  };
}

/** the column that names a seeded row of the table */
const idColumn = (table: string) => (table === 'conversation.note_mention' ? 'note_id' : 'id');

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Inbox B proof A', 'AE');
  B = await makeTenant(t.db, 'Inbox B proof B', 'IN');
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

  it('a note is never deleted by the application role, and a deleted note stays deleted', async () => {
    expect(await pgCode(app(A, sql`delete from conversation.note`))).toBe('42501');
    expect(await pgCode(app(A, sql`update conversation.note set conversation_id = conversation_id`))).toBe(
      '42501',
    );
    const gone = uuidv7();
    await app(
      A,
      sql`insert into conversation.note (id, conversation_id, author_membership_id, body, created_at, deleted_at)
          values (${gone}, ${a.conversation}, ${a.membership}, null, ${AT}, ${AT})`,
    );
    expect(
      await pgCode(
        app(A, sql`update conversation.note set body = 'back', deleted_at = null where id = ${gone}`),
      ),
    ).toBe('23514');
  });
});

describe('isolation between two businesses', () => {
  it.each(TABLES)(
    "%s: B sees none of A's rows and its own; A's row answers like an unknown one; B's change of A's rows changes nothing",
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
      // A's row by its id, asked from B: the same empty answer as an id that does not exist
      const byId = (tn: Tn, id: string) =>
        app(tn, sql`select 1 from ${sql.table(table)} where ${sql.ref(idColumn(table))} = ${id}`);
      expect(await byId(B, a.ids[table])).toEqual(await byId(B, uuidv7()));
      expect((await byId(A, a.ids[table])).length).toBeGreaterThan(0);
      const column = NO_DELETE[table];
      const change = column
        ? sql`update ${sql.table(table)} set ${sql.ref(column)} = ${sql.ref(column)}
               where tenant_id = ${A.tenantId} returning 1`
        : sql`delete from ${sql.table(table)} where tenant_id = ${A.tenantId} returning 1`;
      expect((await app(B, change)).length).toBe(0);
      const total = (
        await pg.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [A.tenantId])
      ).rows[0].n;
      expect(total).toBeGreaterThan(0);
    },
  );

  it("B's rows cannot point at A's chat, person or note (composite keys); the same rows in B are accepted", async () => {
    const cases: [string, ReturnType<typeof sql>, ReturnType<typeof sql>][] = [
      [
        'note -> conversation',
        sql`insert into conversation.note (conversation_id, author_membership_id, body, created_at)
            values (${a.conversation}, ${b.membership}, 'x', ${AT})`,
        sql`insert into conversation.note (conversation_id, author_membership_id, body, created_at)
            values (${b.conversation}, ${b.membership}, 'x', ${AT})`,
      ],
      [
        'note -> membership',
        sql`insert into conversation.note (conversation_id, author_membership_id, body, created_at)
            values (${b.conversation}, ${a.membership}, 'x', ${AT})`,
        sql`insert into conversation.note (conversation_id, author_membership_id, body, created_at)
            values (${b.conversation}, ${b.membership}, 'y', ${AT})`,
      ],
      [
        'note_mention -> note',
        sql`insert into conversation.note_mention (note_id, membership_id, conversation_id, created_at)
            values (${a.note}, ${b.membership}, ${b.conversation}, ${AT})`,
        sql`update conversation.note_mention set read_at = ${AT} where note_id = ${b.note}`,
      ],
      [
        'quick_reply -> membership',
        sql`insert into conversation.quick_reply (shortcut, body, created_by, created_at, updated_at)
            values ('thanks', 'Thanks.', ${a.membership}, ${AT}, ${AT})`,
        sql`insert into conversation.quick_reply (shortcut, body, created_by, created_at, updated_at)
            values ('thanks', 'Thanks.', ${b.membership}, ${AT}, ${AT})`,
      ],
      [
        'attachment -> conversation',
        sql`insert into conversation.attachment (id, conversation_id, uploaded_by, content_kind, mime, bytes, created_at)
            values (${uuidv7()}, ${a.conversation}, ${b.membership}, 'document', 'application/pdf', 10, ${AT})`,
        sql`insert into conversation.attachment (id, conversation_id, uploaded_by, content_kind, mime, bytes, created_at)
            values (${uuidv7()}, ${b.conversation}, ${b.membership}, 'document', 'application/pdf', 10, ${AT})`,
      ],
      [
        'attachment -> membership',
        sql`insert into conversation.attachment (id, conversation_id, uploaded_by, content_kind, mime, bytes, created_at)
            values (${uuidv7()}, ${b.conversation}, ${a.membership}, 'document', 'application/pdf', 10, ${AT})`,
        sql`insert into conversation.attachment (id, conversation_id, uploaded_by, content_kind, mime, bytes, created_at)
            values (${uuidv7()}, ${b.conversation}, ${b.membership}, 'document', 'application/pdf', 11, ${AT})`,
      ],
    ];
    for (const [label, refused, accepted] of cases) {
      expect(await pgCode(app(B, refused)), label).toBe('23503');
      expect(await pgCode(app(B, accepted)), label).toBe('ok');
    }
  });

  it('a write that names another business is refused by the policy', async () => {
    for (const q of [
      sql`insert into conversation.note (tenant_id, conversation_id, author_membership_id, body, created_at)
          values (${A.tenantId}, ${b.conversation}, ${b.membership}, 'x', ${AT})`,
      sql`insert into conversation.quick_reply (tenant_id, shortcut, body, created_at, updated_at)
          values (${A.tenantId}, 'other', 'x', ${AT}, ${AT})`,
      sql`insert into conversation.attachment (tenant_id, id, conversation_id, uploaded_by, content_kind, mime, bytes, created_at)
          values (${A.tenantId}, ${uuidv7()}, ${b.conversation}, ${b.membership}, 'image', 'image/png', 1, ${AT})`,
      sql`insert into inbound.media_link (tenant_id, token_digest, file_key, mime, expires_at, max_fetches, created_at)
          values (${A.tenantId}, ${digest()}, ${fileKey()}, 'image/png', ${LATER}, 1, ${AT})`,
    ])
      expect(await pgCode(app(B, q))).toBe('42501');
  });
});
