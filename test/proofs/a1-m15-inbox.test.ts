// Proof A1, the tables M15-IX group A adds (the inbox's teams, pins, chat tags and automatic sharing): conversation.team,
// conversation.team_member, conversation.conversation_pin, conversation.chat_tag, conversation.conversation_tag,
// conversation.auto_assign_rule, conversation.agent_availability and conversation.auto_assign_turn, and the new column conversation.conversation.assignee_team_id.
// Each: row level security forced with exactly the standard policy, a tenant id that defaults from the context and leads the
// primary key; each tenant reads only its own rows (both hold rows, so nothing passes by seeing nothing); a write naming
// another tenant is refused; a row of B cannot point at A's team, tag, chat or person (composite foreign keys), next to the same
// statement accepted in A. Real PostgreSQL 18, synthetic data.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const TABLES = [
  'conversation.team',
  'conversation.team_member',
  'conversation.conversation_pin',
  'conversation.chat_tag',
  'conversation.conversation_tag',
  'conversation.auto_assign_rule',
  'conversation.agent_availability',
  'conversation.auto_assign_turn',
] as const;
const AT = new Date('2027-01-01T09:00:00Z');
/** the tables the application role may not delete from, with a column it may update */
const NO_DELETE: Record<string, string> = {
  'conversation.chat_tag': 'label',
  'conversation.agent_availability': 'available',
};

let t: TestDb;
let pg: Client;
type Tn = Awaited<ReturnType<typeof makeTenant>>;
let A: Tn;
let B: Tn;
interface Seed {
  team: string;
  tag: string;
  conversation: string;
  membership: string;
  location: string;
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
  const team = (
    await app<{ id: string }>(
      tn,
      sql`insert into conversation.team (name, created_at, updated_at) values ('Front line', ${AT}, ${AT}) returning id`,
    )
  )[0]?.id as string;
  const tag = (
    await app<{ id: string }>(
      tn,
      sql`insert into conversation.chat_tag (label, created_at, updated_at) values ('Follow up', ${AT}, ${AT}) returning id`,
    )
  )[0]?.id as string;
  await app(
    tn,
    sql`insert into conversation.team_member (team_id, membership_id, added_at) values (${team}, ${membership}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.conversation_pin (membership_id, conversation_id, pinned_at)
        values (${membership}, ${conversation}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.conversation_tag (conversation_id, tag_id, added_at) values (${conversation}, ${tag}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.auto_assign_rule (location_id, mode, team_id, updated_at)
        values (${location}, 'round_robin', ${team}, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.agent_availability (membership_id, available, updated_at) values (${membership}, false, ${AT})`,
  );
  await app(
    tn,
    sql`insert into conversation.auto_assign_turn (location_id, membership_id, last_at) values (${location}, ${membership}, ${AT})`,
  );
  await app(
    tn,
    sql`update conversation.conversation set assignee_team_id = ${team} where id = ${conversation}`,
  );
  return { team, tag, conversation, membership, location };
}

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  A = await makeTenant(t.db, 'Inbox proof A', 'AE');
  B = await makeTenant(t.db, 'Inbox proof B', 'IN');
  a = await seed(A);
  b = await seed(B);
}, 90_000);
afterAll(async () => t?.dispose());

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

  it('a chat tag is never deleted by the application role, and its id never changes', async () => {
    expect(await pgCode(app(A, sql`delete from conversation.chat_tag`))).toBe('42501');
    expect(await pgCode(app(A, sql`update conversation.chat_tag set id = ${uuidv7()}`))).toBe('42501');
  });
});

describe('isolation between two businesses', () => {
  it.each(TABLES)(
    "%s: B sees none of A's rows and its own; B's update and delete of A's rows change nothing",
    async (table) => {
      const count = async (tn: Tn) =>
        ((await app<{ n: number }>(tn, sql`select count(*)::int as n from ${sql.table(table)}`))[0]?.n ??
          0) as number;
      const mine = async (tn: Tn, other: Tn) =>
        (
          await app<{ n: number }>(
            tn,
            sql`select count(*)::int as n from ${sql.table(table)} where tenant_id = ${other.tenantId}`,
          )
        )[0]?.n;
      expect(await count(A)).toBeGreaterThan(0);
      expect(await count(B)).toBeGreaterThan(0);
      expect(await mine(B, A)).toBe(0);
      expect(await mine(A, B)).toBe(0);
      // a chat tag and a switch are never deleted by the application role (no grant): B's update of A's changes nothing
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

  it("B's rows cannot point at A's team, tag, chat or person (composite keys); the same rows in A are accepted", async () => {
    const other = b.membership;
    const cases: [string, ReturnType<typeof sql>, ReturnType<typeof sql>][] = [
      [
        'team_member -> team',
        sql`insert into conversation.team_member (team_id, membership_id, added_at) values (${a.team}, ${other}, ${AT})`,
        sql`insert into conversation.team_member (team_id, membership_id, added_at) values (${b.team}, ${other}, ${AT})
            on conflict do nothing`,
      ],
      [
        'team_member -> membership',
        sql`insert into conversation.team_member (team_id, membership_id, added_at) values (${b.team}, ${a.membership}, ${AT})`,
        sql`select 1`,
      ],
      [
        'pin -> conversation',
        sql`insert into conversation.conversation_pin (membership_id, conversation_id, pinned_at)
            values (${other}, ${a.conversation}, ${AT})`,
        sql`insert into conversation.conversation_pin (membership_id, conversation_id, pinned_at)
            values (${other}, ${b.conversation}, ${AT}) on conflict do nothing`,
      ],
      [
        'conversation_tag -> tag',
        sql`insert into conversation.conversation_tag (conversation_id, tag_id, added_at) values (${b.conversation}, ${a.tag}, ${AT})`,
        sql`insert into conversation.conversation_tag (conversation_id, tag_id, added_at) values (${b.conversation}, ${b.tag}, ${AT})
            on conflict do nothing`,
      ],
      [
        'rule -> team',
        sql`update conversation.auto_assign_rule set team_id = ${a.team}`,
        sql`update conversation.auto_assign_rule set team_id = ${b.team}`,
      ],
      [
        'availability -> membership',
        sql`insert into conversation.agent_availability (membership_id, available, updated_at) values (${a.membership}, true, ${AT})`,
        sql`select 1`,
      ],
      [
        'turn -> membership',
        sql`insert into conversation.auto_assign_turn (location_id, membership_id, last_at) values (${b.location}, ${a.membership}, ${AT})`,
        sql`select 1`,
      ],
      [
        'conversation -> team',
        sql`update conversation.conversation set assignee_team_id = ${a.team} where id = ${b.conversation}`,
        sql`update conversation.conversation set assignee_team_id = ${b.team} where id = ${b.conversation}`,
      ],
    ];
    for (const [label, refused, accepted] of cases) {
      expect(await pgCode(app(B, refused)), label).toBe('23503');
      expect(await pgCode(app(B, accepted)), label).toBe('ok');
    }
  });

  it('a write that names another business is refused by the policy', async () => {
    expect(
      await pgCode(
        app(
          B,
          sql`insert into conversation.team (tenant_id, name, created_at, updated_at) values (${A.tenantId}, 'Sneaky', ${AT}, ${AT})`,
        ),
      ),
    ).toBe('42501');
    expect(
      await pgCode(
        app(
          B,
          sql`insert into conversation.chat_tag (tenant_id, label, created_at, updated_at) values (${A.tenantId}, 'Sneaky', ${AT}, ${AT})`,
        ),
      ),
    ).toBe('42501');
    // the same name in B is fine: names are unique per business only
    expect(
      await pgCode(
        app(
          B,
          sql`insert into conversation.team (name, created_at, updated_at) values ('Inbox proof only', ${AT}, ${AT})`,
        ),
      ),
    ).toBe('ok');
    expect(
      await pgCode(
        app(
          A,
          sql`insert into conversation.team (name, created_at, updated_at) values ('inbox proof ONLY', ${AT}, ${AT})`,
        ),
      ),
    ).toBe('ok');
  });
});
