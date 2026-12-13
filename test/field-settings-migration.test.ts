// M10-06 (PADR-093): the new tenant table platform.field_settings, its constraints, its row level security and
// grants, and the provisioning default. Written from the approved plan (.orchestration/M10-06/03-plan.md, "Migration",
// "src/platform/tenancy/index.ts") BEFORE the migration exists: every test here is red until the table exists.
// Real PostgreSQL 18. Constraints are tested with the owner role (it bypasses row level security but never CHECK, key
// or foreign-key rules); isolation and grants with the application role through withTenant, and with raw role
// connections for privileges. Synthetic data only.
//
// Provisioning is tested with provisionTenant called DIRECTLY. makeTenant (test/support/db.ts) overrides the row to
// 'normal' for the ~220 older test files (PADR-093 ripple fix) and so cannot show the provisioning default; it is
// asserted here too, so the override itself is pinned.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { provisionTenant } from '../src/platform/tenancy/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let t: TestDb;
let A: Tenant;
let B: Tenant;
let root: Awaited<ReturnType<TestDb['raw']>>;

beforeAll(async () => {
  t = await createTestDb();
  A = await makeTenant(t.db, 'Settings A', 'AE');
  B = await makeTenant(t.db, 'Settings B', 'IN');
  root = await t.raw('postgres');
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

/** the SQLSTATE of a failed statement ('ok' when it did not fail) */
const outcome = async (text: string, params: unknown[] = []): Promise<string> => {
  try {
    await root.query(text, params);
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};
const CHECK = '23514';
const UNIQUE = '23505';
const FK = '23503';

const rowOf = async (tenantId: string) =>
  (
    await root.query(
      `select free_text_default, version, updated_at from platform.field_settings where tenant_id = $1`,
      [tenantId],
    )
  ).rows[0] as { free_text_default: string; version: number; updated_at: Date } | undefined;

describe('the table (PADR-093 decision 2)', () => {
  it('has the planned columns, types and defaults', async () => {
    const r = await root.query(
      `select column_name, data_type, is_nullable, column_default from information_schema.columns
        where table_schema = 'platform' and table_name = 'field_settings'`,
    );
    const col = Object.fromEntries(
      r.rows.map((c) => [c.column_name as string, c as Record<string, string | null>]),
    );
    expect(Object.keys(col).sort()).toEqual(['free_text_default', 'tenant_id', 'updated_at', 'version']);
    expect(col.tenant_id?.data_type).toBe('uuid');
    expect(col.tenant_id?.is_nullable).toBe('NO');
    expect(col.tenant_id?.column_default).toContain('current_tenant_id');
    expect(col.free_text_default?.data_type).toBe('text');
    expect(col.free_text_default?.is_nullable).toBe('NO');
    expect(col.free_text_default?.column_default).toContain('normal');
    expect(col.version?.data_type).toBe('integer');
    expect(col.version?.column_default).toBe('1');
    expect(col.updated_at?.data_type).toBe('timestamp with time zone');
  });

  it('a row written with only a tenant gets the defaults: normal, version 1 (a missing value is never health)', async () => {
    const fresh = uuidv7();
    // the owner role writes a tenant of its own so the other tests' rows stay untouched
    await root.query(
      `insert into platform.tenant (id, name, country_code) values ($1, 'Settings default', 'AE')`,
      [fresh],
    );
    expect(await outcome(`insert into platform.field_settings (tenant_id) values ($1)`, [fresh])).toBe('ok');
    const row = await rowOf(fresh);
    expect(row?.free_text_default).toBe('normal');
    expect(row?.version).toBe(1);
  });
});

describe('the constraints fail on purpose', () => {
  it("free_text_default accepts only 'normal' and 'health' (sensitive is left out on purpose)", async () => {
    const update = (value: string) =>
      outcome(`update platform.field_settings set free_text_default = $2 where tenant_id = $1`, [
        A.tenantId,
        value,
      ]);
    for (const bad of ['sensitive', 'Health', 'HEALTH', '', 'none'])
      expect(await update(bad), JSON.stringify(bad)).toBe(CHECK);
    expect(await update('health')).toBe('ok'); // the limits themselves
    expect(await update('normal')).toBe('ok');
    expect(
      await outcome(`update platform.field_settings set free_text_default = null where tenant_id = $1`, [
        A.tenantId,
      ]),
    ).toBe('23502'); // not null
  });

  it('one row per tenant (primary key on tenant_id)', async () => {
    expect(await outcome(`insert into platform.field_settings (tenant_id) values ($1)`, [A.tenantId])).toBe(
      UNIQUE,
    );
  });

  it('the tenant must exist (foreign key to platform.tenant)', async () => {
    expect(await outcome(`insert into platform.field_settings (tenant_id) values ($1)`, [uuidv7()])).toBe(FK);
  });
});

describe('provisioning (PADR-093 decision 3)', () => {
  it('a tenant provisioned directly starts health-default, version 1: provisioning writes the row', async () => {
    const p = await provisionTenant(t.db, {
      name: 'Provisioned directly',
      countryCode: 'AE',
      locations: [
        { name: 'Provisioned main', countryCode: 'AE', timeZone: 'Asia/Dubai', phoneCountry: 'AE' },
      ],
    });
    const row = await rowOf(p.tenantId);
    expect(row?.free_text_default).toBe('health');
    expect(row?.version).toBe(1);
    // and the application role reads it as that tenant (not a pass by the owner role bypassing row level security)
    const seen = await t.db.withTenant(p.tenantId, async ({ db }) =>
      db.selectFrom('platform.field_settings').select(['free_text_default', 'version']).execute(),
    );
    expect(seen).toEqual([{ free_text_default: 'health', version: 1 }]);
  });

  it('every provisioned tenant has exactly one row, in every country', async () => {
    const p = await provisionTenant(t.db, {
      name: 'Provisioned in India',
      countryCode: 'IN',
      locations: [
        { name: 'Provisioned IN main', countryCode: 'IN', timeZone: 'Asia/Kolkata', phoneCountry: 'IN' },
      ],
    });
    const n = await root.query(
      `select count(*)::int as n from platform.field_settings where tenant_id = $1`,
      [p.tenantId],
    );
    expect(n.rows[0].n).toBe(1);
    expect((await rowOf(p.tenantId))?.free_text_default).toBe('health');
  });

  it("makeTenant (the test helper) overrides that row to 'normal' for older tests", async () => {
    expect((await rowOf(A.tenantId))?.free_text_default).toBe('normal'); // set by makeTenant, before any test touched it
    expect((await rowOf(B.tenantId))?.free_text_default).toBe('normal');
  });
});

describe('isolation: the standard policy, nothing else', () => {
  it('row level security is enabled and forced, with exactly the standard policy', async () => {
    const rls = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'platform' and c.relname = 'field_settings'`,
    );
    expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = await root.query(
      `select policyname, qual from pg_policies where schemaname = 'platform' and tablename = 'field_settings'`,
    );
    expect(policies.rows).toHaveLength(1);
    expect(policies.rows[0].qual).toContain('tenant_id = platform.current_tenant_id()');
  });

  it("tenant B cannot read, change or write tenant A's setting, and still sees and changes its own", async () => {
    await root.query(
      `update platform.field_settings set free_text_default = 'health', version = 7 where tenant_id = $1`,
      [A.tenantId],
    );
    await root.query(
      `update platform.field_settings set free_text_default = 'normal', version = 3 where tenant_id = $1`,
      [B.tenantId],
    );
    const seenByB = await t.db.withTenant(B.tenantId, async ({ db }) => {
      const all = await db
        .selectFrom('platform.field_settings')
        .select(['tenant_id', 'free_text_default', 'version'])
        .execute();
      const foreign = await db
        .selectFrom('platform.field_settings')
        .select('free_text_default')
        .where('tenant_id', '=', A.tenantId)
        .execute();
      const changedForeign = await db
        .updateTable('platform.field_settings')
        .set({ free_text_default: 'normal', version: 99 })
        .where('tenant_id', '=', A.tenantId)
        .executeTakeFirst();
      const changedOwn = await db
        .updateTable('platform.field_settings')
        .set({ free_text_default: 'health', version: 4 })
        .executeTakeFirst();
      return {
        all,
        foreign,
        changedForeign: changedForeign.numUpdatedRows,
        changedOwn: changedOwn.numUpdatedRows,
      };
    });
    expect(seenByB.all).toEqual([{ tenant_id: B.tenantId, free_text_default: 'normal', version: 3 }]); // its own, and only its own
    expect(seenByB.foreign).toEqual([]);
    expect(seenByB.changedForeign).toBe(0n);
    expect(seenByB.changedOwn).toBe(1n); // not a pass by seeing nothing
    expect(await rowOf(A.tenantId)).toMatchObject({ free_text_default: 'health', version: 7 });
    expect(await rowOf(B.tenantId)).toMatchObject({ free_text_default: 'health', version: 4 });
  });

  it("the application role cannot write a row for another tenant (insert with A's id from B's context is refused)", async () => {
    // A's row exists already: use a tenant without one so the refusal is the policy, not the primary key
    await root.query(`delete from platform.field_settings where tenant_id = $1`, [A.tenantId]);
    let code = 'ok';
    try {
      await t.db.withTenant(B.tenantId, async ({ db: tx }) => {
        await sql`insert into platform.field_settings (tenant_id, free_text_default) values (${A.tenantId}, 'health')`.execute(
          tx,
        );
      });
    } catch (e) {
      code = (e as { code?: string }).code ?? String(e);
    }
    expect(code).toBe('42501'); // row-level security: new row violates policy
    expect(await rowOf(A.tenantId)).toBeUndefined();
    // and its own tenant can write its own (A writes A)
    await t.db.withTenant(A.tenantId, async ({ db: tx }) => {
      await sql`insert into platform.field_settings (free_text_default) values ('health')`.execute(tx);
    });
    expect((await rowOf(A.tenantId))?.free_text_default).toBe('health');
  });
});

describe('grants: the plan, nothing wider', () => {
  const can = async (role: string, priv: string) =>
    (await root.query(`select has_table_privilege($1, 'platform.field_settings', $2) as can`, [role, priv]))
      .rows[0].can as boolean;

  it('the application role may select, insert and update, and may NOT delete (a tenant always has a way back to a value)', async () => {
    expect(await can('crm_app', 'SELECT')).toBe(true);
    expect(await can('crm_app', 'INSERT')).toBe(true);
    expect(await can('crm_app', 'UPDATE')).toBe(true);
    expect(await can('crm_app', 'DELETE')).toBe(false);
    expect(await can('crm_app', 'TRUNCATE')).toBe(false);
  });

  it('the provisioner may only insert (it writes the first row of a new tenant and reads nothing back)', async () => {
    expect(await can('crm_provisioner', 'INSERT')).toBe(true);
    for (const priv of ['SELECT', 'UPDATE', 'DELETE'])
      expect(await can('crm_provisioner', priv), priv).toBe(false);
  });

  it('no other application role can touch it', async () => {
    for (const role of ['crm_dispatcher', 'crm_router', 'crm_eraser', 'crm_connector'])
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE'])
        expect(await can(role, priv), `${role} ${priv}`).toBe(false);
  });

  it('the application role really cannot delete (not only by catalogue: the statement is refused)', async () => {
    let code = 'ok';
    try {
      await t.db.withTenant(B.tenantId, async ({ db: tx }) => {
        await sql`delete from platform.field_settings`.execute(tx);
      });
    } catch (e) {
      code = (e as { code?: string }).code ?? String(e);
    }
    expect(code).toBe('42501'); // insufficient privilege
    expect(await rowOf(B.tenantId)).toBeDefined();
  });
});
