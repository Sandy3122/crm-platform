// Proof A1, the tables M11-06 adds (PADR-097, 066): platform.tenant_bundle, platform.tenant_invoice and
// platform.billing_notice (the reminder dedupe) and platform.tenant_bundle_payment (payments, append only).
// For each: row level security enabled AND forced with exactly the standard policy, tenant_id NOT NULL, both tenants hold
// rows, neither sees the other's, nothing is visible without a tenant context. For the bundle and invoice tables the
// application role holds SELECT only (every write refused with 42501), and a write carrying another tenant's tenant_id is
// refused by the policy itself (checked through the provisioner role, which does hold INSERT). Synthetic data only.
//
// Each assertion breaks if its guard goes: drop FORCE or the policy and the "sees" cases return the other row or the
// no-context count is not 0; grant INSERT/UPDATE/DELETE to crm_app and the 42501 cases accept; relax the policy
// WITH CHECK and the foreign-tenant insert is accepted.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../../src/platform/db/index.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';

const BUNDLE = 'platform.tenant_bundle';
const INVOICE = 'platform.tenant_invoice';
const NOTICE = 'platform.billing_notice';

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let A: string;
let B: string;
const bundleOf: Record<string, string> = {};

const sqlstate = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.code ?? err.cause?.code ?? String(e);
  }
};

// seed as the table owner (outside row security) so the proof does not depend on how billing is recorded
async function seed(tenantId: string, term: number, amount: number): Promise<void> {
  const b = await root.query(
    `insert into platform.tenant_bundle (tenant_id, term_months, starts_on, ends_on, payment_state, recorded_at, recorded_by)
     values ($1, $2, '2026-12-01', ('2026-12-01'::date + make_interval(months => $2)), 'recorded_paid', now(), 'a1.proof')
     returning id`,
    [tenantId, term],
  );
  bundleOf[tenantId] = b.rows[0].id;
  await root.query(
    `insert into platform.tenant_invoice (tenant_id, number, bundle_id, period_start, period_end, amount_minor, currency, state, issued_at)
     values ($1, nextval('platform.invoice_number_seq'), $2, '2026-12-01', ('2026-12-01'::date + make_interval(months => $3)), $4, 'AED', 'issued', now())`,
    [tenantId, b.rows[0].id, term, amount],
  );
}

const countIn = (tenantId: string, table: string, where = 'true') =>
  t.db.withTenant(tenantId, async (tx) =>
    Number(
      (
        await sql<{ n: string }>`select count(*) as n from ${sql.raw(table)} where ${sql.raw(where)}`.execute(
          tx.db,
        )
      ).rows[0]?.n,
    ),
  );

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  A = (await makeTenant(t.db, 'A1M11 Billing One', 'AE')).tenantId;
  B = (await makeTenant(t.db, 'A1M11 Billing Two', 'IN')).tenantId;
  await seed(A, 12, 120_000);
  await seed(B, 6, 55_000);
}, 180_000);

afterAll(async () => t?.dispose());

describe.each([BUNDLE, INVOICE])('A1 coverage: %s', (table) => {
  const [schema, name] = table.split('.') as [string, string];

  it('row security forced, exactly the standard policy, tenant_id NOT NULL', async () => {
    const r = await root.query(
      `select c.relrowsecurity, c.relforcerowsecurity,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
              (select p.polname from pg_policy p where p.polrelid = c.oid limit 1) as polname,
              (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
              (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = $1 and c.relname = $2`,
      [schema, name],
    );
    expect(r.rows[0]).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      polname: 'tenant_isolation',
      expr: '(tenant_id = platform.current_tenant_id())',
      notnull: true,
    });
  });

  it("each tenant sees its own row only; B's row is invisible to A and B still sees its own (not an empty table)", async () => {
    expect(await countIn(A, table)).toBe(1);
    expect(await countIn(B, table)).toBe(1);
    expect(await countIn(A, table, `tenant_id = '${B}'`)).toBe(0);
    expect(await countIn(B, table, `tenant_id = '${B}'`)).toBe(1);
    const all = await root.query(`select count(*)::int as n from ${table} where tenant_id in ($1, $2)`, [
      A,
      B,
    ]);
    expect(all.rows[0].n).toBe(2);
  });

  it('without a tenant context nothing is visible', async () => {
    const n = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from ${sql.raw(table)}`.execute(tx.db),
    );
    expect(Number(n.rows[0]?.n)).toBe(0);
  });

  it('the application role holds SELECT only, and every write is refused (42501), even on its own tenant rows', async () => {
    const r = await root.query(
      `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
      [table],
    );
    expect(r.rows[0]).toEqual({ sel: true, ins: false, upd: false, del: false, trunc: false });
    const write = (text: string) => sqlstate(() => t.db.withTenant(A, (tx) => sql.raw(text).execute(tx.db)));
    expect(await write(`insert into ${table} (tenant_id) values ('${A}')`)).toBe('42501');
    expect(await write(`update ${table} set tenant_id = tenant_id`)).toBe('42501');
    expect(await write(`delete from ${table}`)).toBe('42501');
    expect(await countIn(A, table)).toBe(1);
    expect(await countIn(B, table)).toBe(1);
  });
});

describe('A1: a write carrying another tenant_id under a tenant context is refused by the policy', () => {
  it('the provisioner insert for the wrong tenant is refused (42501); the same statement for its own tenant is accepted', async () => {
    const priv = await root.query(`select has_table_privilege('crm_provisioner', $1, 'INSERT') as ins`, [
      BUNDLE,
    ]);
    expect(priv.rows[0].ins).toBe(true); // so the refusal below is row level security, not a missing grant
    const C = (await makeTenant(t.db, 'A1M11 Billing Three', 'AE')).tenantId;
    const insertFor = (ctx: string, target: string) =>
      sqlstate(() =>
        t.db.withProvisioner(ctx, (tx) =>
          sql`insert into platform.tenant_bundle (tenant_id, term_months, starts_on, ends_on, payment_state, recorded_at, recorded_by)
              values (${target}, 3, '2026-12-22', '2027-03-22', 'recorded_paid', now(), 'a1.proof')`.execute(
            tx.db,
          ),
        ),
      );
    expect(await insertFor(A, B)).toBe('42501'); // A's context, B's tenant_id
    expect(await insertFor(C, C)).toBe('ok'); // mutation: its own tenant is accepted
    expect(
      (await root.query(`select count(*)::int as n from platform.tenant_bundle where tenant_id = $1`, [B]))
        .rows[0].n,
    ).toBe(1);
  });
});

const PAYMENT = 'platform.tenant_bundle_payment';

const rlsShape = async (table: string) => {
  const r = await root.query(
    `select c.relrowsecurity, c.relforcerowsecurity,
            (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies,
            (select pg_get_expr(p.polqual, p.polrelid) from pg_policy p where p.polrelid = c.oid limit 1) as expr,
            (select a.attnotnull from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id') as notnull
       from pg_class c where c.oid = to_regclass($1)`,
    [table],
  );
  return r.rows[0];
};
const privileges = async (table: string) =>
  (
    await root.query(
      `select has_table_privilege('crm_app', $1, 'SELECT') as sel,
              has_table_privilege('crm_app', $1, 'INSERT') as ins,
              has_table_privilege('crm_app', $1, 'UPDATE') as upd,
              has_table_privilege('crm_app', $1, 'DELETE') as del,
              has_table_privilege('crm_app', $1, 'TRUNCATE') as trunc`,
      [table],
    )
  ).rows[0];

// platform.billing_notice: the renewal reminder dedupe, written by the daily sweep (crm_app SELECT and INSERT only).
describe(`A1 coverage: ${NOTICE}`, () => {
  it('forced row security with the standard policy and tenant_id NOT NULL', async () => {
    expect(await rlsShape(NOTICE)).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      expr: '(tenant_id = platform.current_tenant_id())',
      notnull: true,
    });
  });

  it('each tenant sees only its own notice rows, and B still sees its own', async () => {
    for (const [tenant, offset] of [
      [A, 30],
      [B, 7],
    ] as const)
      await root.query(
        `insert into platform.billing_notice (tenant_id, bundle_id, offset_days, sent_on) values ($1, $2, $3, '2026-12-02')`,
        [tenant, bundleOf[tenant], offset],
      );
    expect(await countIn(A, NOTICE)).toBe(1);
    expect(await countIn(B, NOTICE)).toBe(1);
    expect(await countIn(A, NOTICE, `tenant_id = '${B}'`)).toBe(0);
    expect(await countIn(B, NOTICE, `tenant_id = '${B}'`)).toBe(1);
    const none = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.billing_notice`.execute(tx.db),
    );
    expect(Number(none.rows[0]?.n)).toBe(0); // no tenant context, nothing visible
  });

  it('the application role holds SELECT and INSERT only (no UPDATE, DELETE or TRUNCATE) and cannot change a row (42501)', async () => {
    expect(await privileges(NOTICE)).toEqual({ sel: true, ins: true, upd: false, del: false, trunc: false });
    const write = (text: string) => sqlstate(() => t.db.withTenant(A, (tx) => sql.raw(text).execute(tx.db)));
    expect(await write(`update platform.billing_notice set sent_on = sent_on`)).toBe('42501');
    expect(await write(`delete from platform.billing_notice`)).toBe('42501');
    expect(await countIn(A, NOTICE)).toBe(1);
  });
});

// platform.tenant_bundle_payment: a payment recorded against a bundle, append only (the bundle row is never updated).
describe(`A1 coverage: ${PAYMENT}`, () => {
  it('forced row security with the standard policy and tenant_id NOT NULL', async () => {
    expect(await rlsShape(PAYMENT)).toMatchObject({
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: 1,
      expr: '(tenant_id = platform.current_tenant_id())',
      notnull: true,
    });
  });

  it("each tenant sees only its own payment; B's is invisible to A and B still sees its own; nothing without a context", async () => {
    for (const tenant of [A, B])
      await root.query(
        `insert into platform.tenant_bundle_payment (tenant_id, bundle_id, recorded_at, recorded_by)
         values ($1, $2, now(), 'a1.proof')`,
        [tenant, bundleOf[tenant]],
      );
    expect(await countIn(A, PAYMENT)).toBe(1);
    expect(await countIn(B, PAYMENT)).toBe(1);
    expect(await countIn(A, PAYMENT, `tenant_id = '${B}'`)).toBe(0);
    expect(await countIn(B, PAYMENT, `tenant_id = '${B}'`)).toBe(1);
    const none = await t.db.withPlatform((tx) =>
      sql<{ n: string }>`select count(*) as n from platform.tenant_bundle_payment`.execute(tx.db),
    );
    expect(Number(none.rows[0]?.n)).toBe(0);
  });

  it('the application role holds SELECT only and every write is refused (42501)', async () => {
    expect(await privileges(PAYMENT)).toEqual({
      sel: true,
      ins: false,
      upd: false,
      del: false,
      trunc: false,
    });
    const write = (text: string) => sqlstate(() => t.db.withTenant(A, (tx) => sql.raw(text).execute(tx.db)));
    expect(await write(`insert into ${PAYMENT} (tenant_id) values ('${A}')`)).toBe('42501');
    expect(await write(`update ${PAYMENT} set tenant_id = tenant_id`)).toBe('42501');
    expect(await write(`delete from ${PAYMENT}`)).toBe('42501');
    expect(await countIn(A, PAYMENT)).toBe(1);
  });
});
