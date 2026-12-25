// Proof A1, the four tables M16-11b adds in the new schema `adresult`: setting (one row per business and platform),
// location_switch, rule and ad_result (the send record). Row level security forced with exactly the standard policy, a tenant
// id that defaults from the context, the tenant in every key; the rights of the application role (select and insert on all four,
// delete only on rule and location_switch, update by named columns, never the columns that name the lead, the platform, the
// target or the creation); the other roles of the process have none; each tenant reads only its own rows; another tenant's
// statements change nothing; a write that names another tenant, or another tenant's lead, stage, Location or field, is refused.
// Both tenants hold rows, so no check passes by seeing nothing. Real PostgreSQL 18, synthetic data.
// (The rules of the tables, the life cycle and the erasure are in test/ad-result-*.test.ts.)
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../../src/app/compose.ts';
import { TestClock } from '../../src/platform/clock/index.ts';
import { sql } from '../../src/platform/db/index.ts';
import type { WorkRegistry } from '../../src/platform/work/index.ts';
import {
  DENIED,
  FOREIGN_KEY,
  insertResult,
  insertRule,
  insertSetting,
  lead,
  pgCode,
  TABLES,
  type World,
  world,
} from '../support/ad-result.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const clock = new TestClock('2032-03-01T08:00:00Z');
let t: TestDb;
let pg: Client;
let registry: WorkRegistry;
let A: World;
let B: World;
let leadA: string;
let leadB: string;
let ruleA: string;
let ruleB: string;
let resultA: string;
let resultB: string;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
  A = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result proof A', 'AE'));
  B = await world(t, pg, clock, registry, await makeTenant(t.db, 'Ad result proof B', 'IN'));
  leadA = (await lead(t, clock, registry, A)).id;
  leadB = (await lead(t, clock, registry, B)).id;
  for (const [w, id] of [
    [A, leadA],
    [B, leadB],
  ] as const) {
    await insertSetting(pg, w.tn.tenantId, { mode: 'live' });
    await pg.query(
      `insert into adresult.location_switch (tenant_id, platform, location_id, enabled, changed_at)
       values ($1, 'meta', $2, false, $3)`,
      [w.tn.tenantId, w.locationId, clock.now()],
    );
    const rule = await insertRule(pg, w.tn.tenantId, { event: 'won' });
    const result = await insertResult(pg, w.tn.tenantId, { inquiryId: id, ruleId: rule });
    if (w === A) [ruleA, resultA] = [rule, result];
    else [ruleB, resultB] = [rule, result];
  }
}, 120_000);
afterAll(async () => t?.dispose());

/** run as the application role in this tenant */
const app = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
  t.db.withTenant(w.tn.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const priv = async (role: string, table: string, p: string) =>
  (await pg.query('select has_table_privilege($1, $2::regclass, $3) as ok', [role, table, p])).rows[0]
    .ok as boolean;
const colPriv = async (table: string, col: string, p: 'UPDATE' | 'INSERT' | 'SELECT' = 'UPDATE') =>
  (await pg.query('select has_column_privilege($1, $2::regclass, $3, $4) as ok', ['crm_app', table, col, p]))
    .rows[0].ok as boolean;

describe('the new tables are tenant tables like the others', () => {
  it('row level security is on and forced, with the one standard policy, a tenant id that defaults from the context, and the tenant in every key', async () => {
    const keys: Record<string, string[]> = {
      'adresult.setting': ['tenant_id', 'platform'],
      'adresult.location_switch': ['tenant_id', 'platform', 'location_id'],
      'adresult.rule': ['tenant_id', 'id'],
      'adresult.ad_result': ['tenant_id', 'id'],
    };
    for (const table of TABLES) {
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
      expect([...pk].sort(), table).toEqual([...(keys[table] as string[])].sort());
      // every other unique key and unique index of the table names the tenant too
      const uniques = (
        await pg.query(
          `select i.indexrelid::regclass::text as name,
                  bool_or(a.attname = 'tenant_id') as has_tenant
             from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
            where i.indrelid = $1::regclass and i.indisunique
            group by i.indexrelid`,
          [table],
        )
      ).rows as { name: string; has_tenant: boolean }[];
      for (const u of uniques) expect(u.has_tenant, `${table} ${u.name}`).toBe(true);
    }
  });

  it('the application role: select and insert on all four, delete on the rule and the Location switch only; no other role of the process reads them', async () => {
    for (const table of TABLES) {
      expect(await priv('crm_app', table, 'SELECT'), table).toBe(true);
      expect(await priv('crm_app', table, 'INSERT'), table).toBe(true);
      expect(await priv('crm_app', table, 'TRUNCATE'), table).toBe(false);
    }
    expect(await priv('crm_app', 'adresult.rule', 'DELETE')).toBe(true);
    expect(await priv('crm_app', 'adresult.location_switch', 'DELETE')).toBe(true);
    // a rule is removed; the setting and the record are not: the record is the protection against a second send
    expect(await priv('crm_app', 'adresult.setting', 'DELETE')).toBe(false);
    expect(await priv('crm_app', 'adresult.ad_result', 'DELETE')).toBe(false);
    // nothing of the pipeline besides the application role has a reason to read them; offboarding deletes through the deletion role
    for (const table of TABLES) {
      for (const role of ['crm_router', 'crm_dispatcher', 'crm_eraser', 'crm_connector'])
        for (const p of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
          expect(await priv(role, table, p), `${role} ${p} ${table}`).toBe(false);
      expect(await priv('crm_deleter', table, 'DELETE'), table).toBe(true);
    }
  });

  it('update is by named columns: the state and its dates yes; the lead, the platform, the target, the tenant and the creation time never', async () => {
    for (const c of [
      'state',
      'reason',
      'attempts',
      'next_attempt_at',
      'lease_until',
      'finished_at',
      'event_id',
      'request_id',
      'provider_code',
      'value_sent',
      'correction',
    ])
      expect(await colPriv('adresult.ad_result', c), `ad_result.${c}`).toBe(true);
    for (const c of ['tenant_id', 'id', 'inquiry_id', 'platform', 'target', 'created_at'])
      expect(await colPriv('adresult.ad_result', c), `ad_result.${c}`).toBe(false);
    for (const c of ['tenant_id', 'id', 'platform'])
      expect(await colPriv('adresult.rule', c), `rule.${c}`).toBe(false);
    for (const c of ['enabled', 'wait_minutes', 'target', 'stage_id', 'value_mode'])
      expect(await colPriv('adresult.rule', c), `rule.${c}`).toBe(true);
    for (const c of ['tenant_id', 'platform'])
      expect(await colPriv('adresult.setting', c), `setting.${c}`).toBe(false);
    for (const c of ['mode', 'live_since', 'automation_stages'])
      expect(await colPriv('adresult.setting', c), `setting.${c}`).toBe(true);
    // the statements themselves
    expect(await pgCode(app(A, sql`update adresult.ad_result set target = 'Other'`))).toBe(DENIED);
    expect(await pgCode(app(A, sql`update adresult.ad_result set inquiry_id = ${leadA}`))).toBe(DENIED);
    expect(await pgCode(app(A, sql`update adresult.ad_result set platform = 'google'`))).toBe(DENIED);
    expect(await pgCode(app(A, sql`delete from adresult.ad_result`))).toBe(DENIED);
    expect(await pgCode(app(A, sql`delete from adresult.setting`))).toBe(DENIED);
  });
});

describe('isolation: rules, settings and the send record of two businesses', () => {
  it("each business reads exactly its own rows in all four tables; B's statements on A's rows change nothing", async () => {
    for (const table of TABLES) {
      const a = await app<{ tenant_id: string }>(A, sql.raw(`select tenant_id from ${table}`));
      const b = await app<{ tenant_id: string }>(B, sql.raw(`select tenant_id from ${table}`));
      expect(a.length, `A ${table}`).toBeGreaterThan(0);
      expect(b.length, `B ${table}`).toBeGreaterThan(0);
      expect(new Set(a.map((r) => r.tenant_id)), `A ${table}`).toEqual(new Set([A.tn.tenantId]));
      expect(new Set(b.map((r) => r.tenant_id)), `B ${table}`).toEqual(new Set([B.tn.tenantId]));
    }
    expect((await app(B, sql`select 1 from adresult.ad_result where id = ${resultA}`)).length).toBe(0);
    expect((await app(B, sql`select 1 from adresult.rule where id = ${ruleA}`)).length).toBe(0);
    expect((await app(A, sql`select 1 from adresult.ad_result where id = ${resultA}`)).length).toBe(1);
    // an unknown row, not a refusal that would tell B the row exists
    expect(
      (
        await app(
          B,
          sql`update adresult.ad_result set state = 'unknown', reason = 'erased', finished_at = now() where id = ${resultA} returning 1`,
        )
      ).length,
    ).toBe(0);
    expect(
      (await app(B, sql`update adresult.rule set enabled = false where id = ${ruleA} returning 1`)).length,
    ).toBe(0);
    expect((await app(B, sql`delete from adresult.rule where id = ${ruleA} returning 1`)).length).toBe(0);
    expect(
      (
        await app(
          B,
          sql`delete from adresult.location_switch where location_id = ${A.locationId} returning 1`,
        )
      ).length,
    ).toBe(0);
    const a = (await pg.query('select state from adresult.ad_result where id = $1', [resultA])).rows[0];
    expect(a.state).toBe('waiting');
    expect((await pg.query('select enabled from adresult.rule where id = $1', [ruleA])).rows[0].enabled).toBe(
      true,
    );
    expect(ruleB).not.toBe(ruleA);
    expect(resultB).not.toBe(resultA);
  });

  it('a write that names another business is refused: its tenant, its lead, its stage, its Location, its field', async () => {
    // the other tenant's id on a row
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.rule (tenant_id, platform, event, target) values (${A.tn.tenantId}, 'meta', 'lead_received', 'Lead')`,
        ),
      ),
    ).toBe(DENIED);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.setting (tenant_id, platform, mode) values (${A.tn.tenantId}, 'google', 'off')`,
        ),
      ),
    ).toBe(DENIED);
    // B's own rows that point at A's records: the two-column keys refuse each of them
    const rule = (stage: string | null, location: string | null, field: string | null) =>
      app(
        B,
        sql`insert into adresult.rule (platform, event, stage_id, target, location_id, value_mode, value_field_id)
            values ('meta', ${stage ? 'stage_entered' : 'lead_received'}, ${stage}, 'Names Another', ${location}, ${field ? 'field' : 'none'}, ${field})`,
      );
    expect(await pgCode(rule(A.stages.contacted as string, null, null)), "A's stage").toBe(FOREIGN_KEY);
    expect(await pgCode(rule(null, A.locationId, null)), "A's Location").toBe(FOREIGN_KEY);
    expect(await pgCode(rule(null, null, A.fieldId)), "A's field").toBe(FOREIGN_KEY);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.location_switch (platform, location_id, enabled, changed_at) values ('google', ${A.locationId}, false, now())`,
        ),
      ),
      "A's Location in a switch",
    ).toBe(FOREIGN_KEY);
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.ad_result (inquiry_id, platform, target, event, occurred_at, event_id, state, channel)
              values (${leadA}, 'meta', 'Names A Lead', 'lead_received', now(), ${'a'.repeat(64)}, 'waiting', 'main')`,
        ),
      ),
      "A's lead",
    ).toBe(FOREIGN_KEY);
    // the same statements for B's own stage, Location, field and lead are accepted
    expect(await pgCode(rule(B.stages.contacted as string, null, null))).toBe('ok');
    expect(await pgCode(rule(null, B.locationId, null))).toBe('ok');
    expect(await pgCode(rule(null, null, B.fieldId))).toBe('ok');
    expect(
      await pgCode(
        app(
          B,
          sql`insert into adresult.location_switch (platform, location_id, enabled, changed_at) values ('google', ${B.locationId}, false, now())`,
        ),
      ),
    ).toBe('ok');
    // the same lead, platform and target in two businesses are two rows: an id means something only inside its business
    const ownLead = await lead(t, clock, registry, B);
    for (const [w, id] of [
      [A, (await lead(t, clock, registry, A)).id],
      [B, ownLead.id],
    ] as const)
      expect(
        await pgCode(
          app(
            w,
            sql`insert into adresult.ad_result (inquiry_id, platform, target, event, occurred_at, event_id, state, channel)
                values (${id}, 'meta', 'Same Target', 'lead_received', now(), ${'b'.repeat(64)}, 'waiting', 'main')`,
          ),
        ),
      ).toBe('ok');
    // and the owner's delete of a lead that has a record cannot leave the record without its lead
    const gone = await pgCode(
      pg.query('delete from inquiry.inquiry where tenant_id = $1 and id = $2', [A.tn.tenantId, leadA]),
    );
    const left = (
      await pg.query('select count(*)::int as n from adresult.ad_result where inquiry_id = $1', [leadA])
    ).rows[0].n;
    expect(gone === 'ok' ? left : 0).toBe(0);
  });
});
