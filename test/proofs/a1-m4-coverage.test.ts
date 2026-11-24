// Proof A1, M4 coverage (M4-10 isolation audit, item M4; claude/14 section 2a; PADR-003, 019, 020, 081): every tenant
// table migration 000039 adds (the WhatsApp send path, health, settings and contact-time tables) has row level security
// enabled and forced with exactly the standard policy, each tenant holds rows in it, tenant B cannot see, change or
// remove tenant A's rows, and a row of tenant B cannot point at tenant A's connection, Location, attempt or Membership
// (the two-column foreign keys carry the tenant). Synthetic data only.
import { readdirSync, readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import {
  connectGallabox,
  createSimulatedChannel,
  registerMessagingKinds,
} from '../../src/platform/messaging/index.ts';
import { InMemorySecretStore } from '../../src/platform/secrets/index.ts';
import { WorkRegistry } from '../../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Side = { tenantId: string; locationId: string; membershipId: string; ids: Record<string, string> };
let t: TestDb;
let A: Side;
let B: Side;
const clock = new TestClock('2026-11-21T08:00:00Z');
const registry = new WorkRegistry();

const EXPECTED = [
  // M4-07 and M4-06
  'inbound.connection_location',
  'inbound.message_attempt',
  'inbound.message_outbox',
  'inbound.connection_health',
  // M4-10
  'inbound.connection_request',
  'inbound.connection_checklist',
  'inbound.contact_time_window',
  'inbound.contact_time_preference',
];

let seq = 0;
async function seed(name: string): Promise<Side> {
  const tn = await makeTenant(t.db, name, 'AE');
  const locationId = tn.locationIds[0] as string;
  const membershipId = tn.adminMembershipId as string;
  const sim = createSimulatedChannel({ clock });
  const n = ++seq;
  const conn = await connectGallabox(
    {
      db: t.db,
      secrets: new InMemorySecretStore(),
      clock,
      registry,
      callbackBase: 'https://crm.example.test',
      channelFromCredentials: () => sim.channel,
      openChannel: () => sim.channel,
    },
    tn.tenantId,
    {
      accountId: `acct-a1m4-${n}`,
      channelId: `chan-a1m4-${n}`,
      apiKey: 'a1m4-key-synthetic',
      apiSecret: 'a1m4-secret-synthetic',
      displayPhone: '+971 4 000 0000',
    },
  );
  const ids: Record<string, string> = { connection: conn.id };
  await t.db.withTenant(tn.tenantId, async ({ db }) => {
    const one = async <T>(q: ReturnType<typeof sql<T>>) => (await q.execute(db)).rows[0] as T;
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${conn.id}, ${locationId})`.execute(db);
    await sql`insert into inbound.connection_health (connection_id, updated_at)
              values (${conn.id}, now())`.execute(db);
    ids.attempt = uuidv7();
    await sql`insert into inbound.message_attempt
                (id, connection_id, location_id, category, recipient_hash, created_at, updated_at)
              values (${ids.attempt}, ${conn.id}, ${locationId}, 'transactional', ${'0'.repeat(32)}, now(), now())`.execute(
      db,
    );
    await sql`insert into inbound.message_outbox (attempt_id, payload, expires_at)
              values (${ids.attempt}, '{}'::jsonb, now() + interval '1 day')`.execute(db);
    ids.request = (
      await one<{ id: string }>(
        sql`insert into inbound.connection_request
              (kind, connection_id, idempotency_key, requested_by_membership, created_at, updated_at)
            values ('pause', ${conn.id}, ${uuidv7()}, ${membershipId}, now(), now()) returning id`,
      )
    ).id;
    await sql`insert into inbound.connection_checklist (connection_id, item, confirmed_by_membership, confirmed_at)
              values (${conn.id}, 'bots', ${membershipId}, now())`.execute(db);
    await sql`insert into inbound.contact_time_window (location_id, time_window, start_minute, end_minute, updated_at)
              values (${locationId}, 'morning', 540, 720, now())`.execute(db);
    await sql`insert into inbound.contact_time_preference (contact_id, time_window, updated_by_membership, updated_at)
              values (${uuidv7()}, 'evening', ${membershipId}, now())`.execute(db);
  });
  return { tenantId: tn.tenantId, locationId, membershipId, ids };
}

beforeAll(async () => {
  t = await createTestDb();
  registerMessagingKinds(registry, { clock, alert: { silent: () => undefined, recovered: () => undefined } });
  A = await seed('M4 Tenant A');
  B = await seed('M4 Tenant B');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

describe('A1 M4 tables (migration 000039)', () => {
  // 000039 was committed in one piece (2026-11-24): the M4 blocks 1 to 12 and the M5 blocks 13 to 13g. The four M5
  // tables are pinned by their own proofs (a1-m5-coverage, a1-m5-questions-coverage); a table in 000039 that is in
  // neither list still fails here.
  const M5_IN_000039 = [
    'inbound.form_field_map',
    'inbound.form_question',
    'inbound.hosted_submission',
    'inbound.unmapped_answer',
  ];

  it('the tables migration 000039 creates are exactly the eight M4 tables and the four M5 tables', () => {
    const fromCommitted = readdirSync('migrations/committed')
      .filter((f) => /^000039[-.]/.test(f))
      .flatMap((f) =>
        [
          ...readFileSync(`migrations/committed/${f}`, 'utf8').matchAll(
            /create table (?:if not exists )?(\w+\.\w+)/gi,
          ),
        ].map((m) => m[1] as string),
      );
    // while 000039 is still pending, its tables are in current.sql; once it is committed a pending table belongs to a
    // later milestone, which pins it in its own proof
    const m4Committed = readdirSync('migrations/committed').some((f) => /^000039[-.]/.test(f));
    const pending = m4Committed
      ? []
      : [
          ...readFileSync('migrations/current.sql', 'utf8').matchAll(
            /create table (?:if not exists )?(\w+\.\w+)/gi,
          ),
        ].map((m) => m[1] as string);
    expect([...new Set([...fromCommitted, ...pending])].sort()).toEqual(
      [...EXPECTED, ...M5_IN_000039].sort(),
    );
  });

  it.each(EXPECTED)(
    '%s: row level security enabled and forced, exactly the standard policy, tenant_id NOT NULL',
    async (table) => {
      const [schema, name] = table.split('.');
      const root = await t.raw('postgres');
      const r = await root.query(
        `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname::text from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relname = $2`,
        [schema, name],
      );
      expect(r.rows[0], table).toMatchObject({
        relrowsecurity: true,
        relforcerowsecurity: true,
        policies: 1,
        polname: 'tenant_isolation',
        expr: '(tenant_id = platform.current_tenant_id())',
        notnull: true,
      });
    },
  );

  it.each(EXPECTED)(
    '%s: each tenant sees its own rows only; tenant B cannot see, change or remove tenant A rows',
    async (table) => {
      const tbl = sql.raw(table);
      const rowsOf = (s: Side) =>
        t.db.withTenant(
          s.tenantId,
          async ({ db }) =>
            (await sql<{ tenant_id: string }>`select tenant_id from ${tbl} x`.execute(db)).rows,
        );
      const a = await rowsOf(A);
      const b = await rowsOf(B);
      expect(a.length, `${table}: tenant A has rows`).toBeGreaterThan(0);
      expect(b.length, `${table}: tenant B has rows`).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.tenant_id))).toEqual(new Set([A.tenantId]));
      expect(new Set(b.map((r) => r.tenant_id))).toEqual(new Set([B.tenantId]));
      for (const stmt of [
        sql`update ${tbl} set tenant_id = tenant_id where tenant_id = ${A.tenantId}`,
        sql`delete from ${tbl} where tenant_id = ${A.tenantId}`,
      ]) {
        const touched = await t.db
          .withTenant(B.tenantId, async ({ db }) => Number((await stmt.execute(db)).numAffectedRows ?? 0))
          .catch((e: Error) => {
            expect(e.message).toMatch(/permission denied/);
            return 0;
          });
        expect(touched).toBe(0);
      }
      expect((await rowsOf(A)).length).toBe(a.length);
    },
  );

  it('tenant B cannot change the columns crm_app may update on tenant A rows (zero rows, A unchanged)', async () => {
    const cases = [
      sql`update inbound.connection_location set connection_id = null where connection_id = ${A.ids.connection}`,
      sql`update inbound.connection_request set status = 'failed', error_code = 'not_found', completed_at = now()
            where id = ${A.ids.request}`,
      sql`update inbound.contact_time_window set start_minute = 600 where location_id = ${A.locationId}`,
      sql`update inbound.contact_time_preference set time_window = 'any' where tenant_id = ${A.tenantId}`,
      sql`update inbound.connection_health set unhealthy = true where connection_id = ${A.ids.connection}`,
    ];
    for (const stmt of cases) {
      const n = await t.db.withTenant(B.tenantId, async ({ db }) =>
        Number((await stmt.execute(db)).numAffectedRows ?? 0),
      );
      expect(n).toBe(0);
    }
    const req = await t.db.withTenant(A.tenantId, async ({ db }) =>
      sql<{
        status: string;
      }>`select status from inbound.connection_request where id = ${A.ids.request}`.execute(db),
    );
    expect(req.rows[0]?.status).toBe('pending');
  });

  it('without a tenant context nothing is visible', async () => {
    for (const table of EXPECTED) {
      const n = await t.db.withPlatform(
        async ({ db }) =>
          (await sql<{ n: number }>`select count(*)::int as n from ${sql.raw(table)}`.execute(db)).rows[0]?.n,
      );
      expect(n, table).toBe(0);
    }
  });

  it("a row of tenant B cannot reference tenant A's connection, Location, attempt or Membership", async () => {
    const cases: [string, ReturnType<typeof sql>][] = [
      [
        'location map -> connection',
        sql`insert into inbound.connection_location (connection_id, location_id)
            values (${A.ids.connection}, ${uuidv7()})`,
      ],
      [
        'location map -> location',
        sql`insert into inbound.connection_location (connection_id, location_id)
            values (${B.ids.connection}, ${A.locationId})`,
      ],
      [
        'health -> connection',
        sql`insert into inbound.connection_health (connection_id, updated_at) values (${A.ids.connection}, now())`,
      ],
      [
        'attempt -> connection',
        sql`insert into inbound.message_attempt (id, connection_id, category, recipient_hash, created_at, updated_at)
            values (${uuidv7()}, ${A.ids.connection}, 'transactional', ${'1'.repeat(32)}, now(), now())`,
      ],
      [
        'outbox -> attempt',
        sql`insert into inbound.message_outbox (attempt_id, payload, expires_at)
            values (${A.ids.attempt}, '{}'::jsonb, now())`,
      ],
      [
        'request -> connection',
        sql`insert into inbound.connection_request (kind, connection_id, idempotency_key, created_at, updated_at)
            values ('pause', ${A.ids.connection}, ${uuidv7()}, now(), now())`,
      ],
      [
        'request -> membership',
        sql`insert into inbound.connection_request
              (kind, connection_id, idempotency_key, requested_by_membership, created_at, updated_at)
            values ('pause', ${B.ids.connection}, ${uuidv7()}, ${A.membershipId}, now(), now())`,
      ],
      [
        'checklist -> connection',
        sql`insert into inbound.connection_checklist (connection_id, item, confirmed_at)
            values (${A.ids.connection}, 'auto_reply', now())`,
      ],
      [
        'checklist -> membership',
        sql`insert into inbound.connection_checklist (connection_id, item, confirmed_by_membership, confirmed_at)
            values (${B.ids.connection}, 'agent_inbox', ${A.membershipId}, now())`,
      ],
      [
        'window -> location',
        sql`insert into inbound.contact_time_window (location_id, time_window, start_minute, end_minute, updated_at)
            values (${A.locationId}, 'evening', 1020, 1200, now())`,
      ],
      [
        'preference -> membership',
        sql`insert into inbound.contact_time_preference (contact_id, time_window, updated_by_membership, updated_at)
            values (${uuidv7()}, 'any', ${A.membershipId}, now())`,
      ],
    ];
    for (const [name, stmt] of cases) {
      const err = await t.db
        .withTenant(B.tenantId, async ({ db }) => {
          await stmt.execute(db);
          return null;
        })
        .catch((e: Error) => e);
      expect(err, name).toBeInstanceOf(Error);
      expect((err as Error).message, name).toMatch(/foreign key|violates/);
    }
  });
});
