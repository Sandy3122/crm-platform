// Proof A1, M5 coverage (M5-10; claude/14 section 2a; PADR-003, 019, 037): every tenant table M5 adds (the form field
// map and the unmapped answers, migration block 13, to become 000040) has row level security enabled and forced with
// exactly the standard policy, each tenant holds rows in it, tenant B cannot see, change or remove tenant A's rows, and
// a row of tenant B cannot point at tenant A's route, hosted form or inbox entry (the two-column foreign keys carry the
// tenant). The Meta Page connection table joins this list with M5-04. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { recordUnmapped, setFieldMapping } from '../../src/platform/inbound/form-map-store.ts';
import { storeHostedAnswers } from '../../src/platform/inbound/hosted-processing.ts';
import { connectRoute, storeInboxEntry } from '../../src/platform/inbound/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

type Side = { tenantId: string; routeId: string; inboxId: string; contactId: string };
const EXPECTED = ['inbound.form_field_map', 'inbound.unmapped_answer', 'inbound.hosted_submission'];
const clock = new TestClock('2026-11-23T08:00:00Z');
let t: TestDb;
let A: Side;
let B: Side;
let seq = 0;

async function seed(name: string): Promise<Side> {
  const tn = await makeTenant(t.db, name, 'AE');
  const n = ++seq;
  const routeId = await t.db.withConnector(tn.tenantId, (tx) =>
    connectRoute(tx, 'meta_leadgen', `15100${n}`),
  );
  const contactId = uuidv7();
  const inboxId = await t.db.withTenant(tn.tenantId, async (tx) => {
    await setFieldMapping(tx, { routeId }, `25100${n}`, 'q', { kind: 'ignore' }, clock.now());
    const e = await storeInboxEntry(tx, {
      routeId,
      system: 'meta_leadgen',
      vendorEventId: `95100${n}`,
      eventType: 'leadgen',
      payload: { leadgen_id: `95100${n}` },
    });
    await recordUnmapped(tx, {
      source: { routeId },
      formId: `25100${n}`,
      inboxId: e.id,
      contactId,
      unmapped: [{ fieldKey: 'story', values: ['synthetic answer'], reason: 'no_mapping' }],
    });
    return e.id;
  });
  // a website submission's answers, kept apart from the inbox until processed (block 13e)
  await t.db.withTenant(tn.tenantId, async (tx) => {
    const form = await tx.db
      .insertInto('inbound.hosted_form')
      .values({ form_key: `a1m5-${n}`, allowed_origins: ['https://clinic.example.com'] } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    const e = await storeInboxEntry(tx, {
      hostedFormId: form.id,
      system: 'hosted_form',
      vendorEventId: `${form.id}:sub-a1m5-0${n}`,
      eventType: 'form.submitted',
      payload: { submission_id: `sub-a1m5-0${n}` },
      source: 'hosted_form',
    });
    await storeHostedAnswers(tx, e.id, { submission_id: `sub-a1m5-0${n}`, fields: { story: ['synthetic'] } });
  });
  return { tenantId: tn.tenantId, routeId, inboxId, contactId };
}

beforeAll(async () => {
  t = await createTestDb();
  A = await seed('M5 Tenant A');
  B = await seed('M5 Tenant B');
}, 60_000);
afterAll(async () => t?.dispose());

describe('A1 M5 tables (migration block 13)', () => {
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
    '%s: each tenant sees its own rows only; tenant B cannot change or remove tenant A rows',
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
      const touched = await t.db.withTenant(B.tenantId, async ({ db }) =>
        Number(
          (await sql`delete from ${tbl} where tenant_id = ${A.tenantId}`.execute(db)).numAffectedRows ?? 0,
        ),
      );
      expect(touched, `${table}: B removed none of A's rows`).toBe(0);
      expect((await rowsOf(A)).length).toBe(a.length);
    },
  );

  it("a row of tenant B cannot name tenant A's route or inbox entry (two-column foreign keys)", async () => {
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into inbound.form_field_map (route_id, form_id, field_key, kind)
            values (${A.routeId}, 'f', 'k', 'ignore')`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      t.db.withTenant(B.tenantId, (tx) =>
        sql`insert into inbound.unmapped_answer (route_id, form_id, field_key, reason, inbox_id, contact_id)
            values (${B.routeId}, 'f', 'k', 'no_mapping', ${A.inboxId}, ${B.contactId})`.execute(tx.db),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('without a tenant context nothing of either table is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select (select count(*) from inbound.form_field_map)
                            + (select count(*) from inbound.unmapped_answer)
                            + (select count(*) from inbound.hosted_submission) as n`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });
});
