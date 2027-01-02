// Proof A1 — tenant-isolation suite (claude/14 section 2a; PADR-003, 019, 020, 057 A4, C).
// Release gate. Coverage grows with each feature: every new table, route, work kind, export,
// rollup, search path and feed consumer adds its case here or in its own proof.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NestedTransactionError, sql } from '../../src/platform/db/index.ts';
import { checkCatalog, checkRoles } from '../../tools/checks/db-catalog.ts';
import { checkFiles } from '../../tools/checks/repo-rules.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { ROOT_DATABASE_URL, TEMPLATE_DB, urlFor } from '../support/env.ts';

let t: TestDb;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 1 }); // one pooled connection: every transaction reuses it
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
});
afterAll(async () => t?.dispose());

const countLocations = (tenantId: string) =>
  t.db.withTenant(
    tenantId,
    async ({ db }) => await db.selectFrom('platform.location').select(['id', 'tenant_id']).execute(),
  );

describe('A1 pool: tenants alternate on one pooled connection', () => {
  it('each tenant sees only its own rows, through an error and a rollback midway', async () => {
    const backendPids = new Set<number>();
    const pid = (tenantId: string) =>
      t.db.withTenant(tenantId, async ({ db }) => {
        const r = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db);
        backendPids.add(r.rows[0]?.pid ?? -1);
      });

    for (let round = 0; round < 3; round++) {
      await pid(A.tenantId);
      expect((await countLocations(A.tenantId)).map((r) => r.tenant_id)).toEqual([A.tenantId]);

      // Tenant B's transaction fails midway and rolls back
      await expect(
        t.db.withTenant(B.tenantId, async ({ db }) => {
          await db
            .insertInto('platform.location')
            .values({
              name: `B extra ${round}`,
              country_code: 'IN',
              time_zone: 'Asia/Kolkata',
              phone_country: 'IN',
            })
            .execute();
          await sql`select 1 / 0`.execute(db);
        }),
      ).rejects.toThrow(/division by zero/);

      await pid(B.tenantId);
      expect((await countLocations(B.tenantId)).map((r) => r.tenant_id)).toEqual([B.tenantId]);
      expect(await countLocations(A.tenantId)).toHaveLength(1);
    }
    expect(backendPids.size).toBe(1); // the same physical connection served every transaction
  });

  it('no tenant context returns nothing, and the context does not survive the transaction', async () => {
    await t.db.withTenant(A.tenantId, async () => undefined);
    const rows = await t.db.withPlatform(async ({ db }) => {
      const setting = await sql<{
        v: string | null;
      }>`select current_setting('app.tenant_id', true) as v`.execute(db);
      const locs = await db.selectFrom('platform.location').selectAll().execute();
      const members = await db.selectFrom('iam.membership').selectAll().execute();
      return { setting: setting.rows[0]?.v, locs: locs.length, members: members.length };
    });
    expect(rows).toEqual({ setting: '', locs: 0, members: 0 });
  });

  it('a write for another tenant is rejected by the policy, not hidden', async () => {
    await expect(
      t.db.withTenant(A.tenantId, async ({ db }) => {
        await db
          .insertInto('platform.location')
          .values({
            tenant_id: B.tenantId,
            name: 'smuggled',
            country_code: 'AE',
            time_zone: 'Asia/Dubai',
            phone_country: 'AE',
          } as never)
          .execute();
      }),
    ).rejects.toThrow(/row-level security/);
    // updates aimed at the other tenant's rows find nothing to update
    const updated = await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .updateTable('platform.location')
        .set({ name: 'renamed' })
        .where('id', '=', B.locationIds[0] ?? '')
        .executeTakeFirst(),
    );
    expect(updated.numUpdatedRows).toBe(0n);
  });

  it('a write with no tenant context fails (NOT NULL tenant_id), never lands untenanted', async () => {
    await expect(
      t.db.withPlatform(async ({ db }) =>
        db
          .insertInto('platform.audit_log')
          .values({ actor_type: 'system', action: 'x', correlation_id: A.tenantId })
          .execute(),
      ),
    ).rejects.toThrow(/null value in column "tenant_id"|row-level security/);
  });

  it('transactions do not nest, and a finished transaction cannot run statements', async () => {
    await expect(
      t.db.withTenant(A.tenantId, () => t.db.withTenant(B.tenantId, async () => undefined)),
    ).rejects.toBeInstanceOf(NestedTransactionError);

    let kept: unknown;
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      kept = db;
    });
    await expect(sql`select 1`.execute(kept as never)).rejects.toThrow(/already committed/);
  });
});

describe('A1 roles: what each role can and cannot do (runtime, in addition to the catalog check)', () => {
  it('crm_app with a session-level SET still sees only through the policy and cannot bypass it', async () => {
    const c = await t.raw('crm_app');
    await expect(c.query('alter table platform.location disable row level security')).rejects.toThrow(
      /must be owner/,
    );
    await expect(c.query('drop policy tenant_isolation on platform.location')).rejects.toThrow(
      /must be owner/,
    );
    await expect(c.query('truncate platform.audit_log')).rejects.toThrow(/permission denied/);
    await expect(c.query('delete from platform.audit_log')).rejects.toThrow(/permission denied/);
    await expect(c.query('update platform.audit_log set action = action')).rejects.toThrow(
      /permission denied/,
    );
    // switching row security off does not lift it: a query the policy would filter errors instead
    await c.query('set row_security = off');
    await expect(c.query('select * from platform.location')).rejects.toThrow(/row-level security/);
  });

  it('the owner (migrations, backfills) is filtered too, because of FORCE', async () => {
    const owner = await t.raw('crm_owner');
    const r = await owner.query('select count(*)::int as n from platform.location');
    expect(r.rows[0].n).toBe(0);
    await owner.query('begin');
    await owner.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    const scoped = await owner.query('select count(*)::int as n from platform.location');
    await owner.query('rollback');
    expect(scoped.rows[0].n).toBe(1);
  });

  it('the dispatcher sees scheduling columns only and cannot write anything but claim columns', async () => {
    await t.db.withTenant(A.tenantId, async ({ db }) =>
      db
        .insertInto('platform.work_item')
        .values({
          kind: 'test',
          pool: 'a',
          priority: 1,
          runs_in_maintenance: false,
          runs_when_suspended: false,
          not_before: new Date(),
          correlation_id: A.tenantId,
          ref_type: 'x',
          ref_id: A.tenantId,
        })
        .execute(),
    );
    const d = await t.raw('crm_dispatcher');
    expect((await d.query('select id, tenant_id, state from platform.work_item')).rowCount).toBe(1);
    await expect(d.query('select ref_id from platform.work_item')).rejects.toThrow(/permission denied/);
    await expect(d.query('select correlation_id from platform.work_item')).rejects.toThrow(
      /permission denied/,
    );
    await expect(d.query(`update platform.work_item set ref_type = 'y'`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(d.query('delete from platform.work_item')).rejects.toThrow(/permission denied/);
    await expect(d.query('select * from platform.location')).rejects.toThrow(/permission denied/);
    await expect(d.query('select name from platform.tenant')).rejects.toThrow(/permission denied/);
  });

  it('the provisioner creates rows but cannot read tenant data', async () => {
    const p = await t.raw('crm_provisioner');
    await p.query('begin');
    await p.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    await expect(p.query('select * from platform.location')).rejects.toThrow(/permission denied/);
    await p.query('rollback');
    await p.query('begin');
    await p.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    await expect(p.query('select id from iam.membership')).rejects.toThrow(/permission denied/);
    await p.query('rollback');
  });

  it('the provisioner cannot move an active tenant out of active, nor another tenant at all (PADR-021)', async () => {
    const p = await t.raw('crm_provisioner');
    // M11-08 (PADR-031): active -> suspended is now a lifecycle command of the provisioning role, and only with a clinic
    // phone (tenant A has none, so it is refused with an error); every other move out of active changes nothing or errors
    for (const state of ['suspended', 'deleted', 'offboarding', 'provisioning']) {
      await p.query('begin');
      await p.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
      const r = await p
        .query(`update platform.tenant set state = $1 where id = $2`, [state, A.tenantId])
        .then((res) => res.rowCount ?? 0)
        .catch(() => 'refused' as const);
      if (state === 'suspended') expect(r, 'active -> suspended without a clinic phone').toBe('refused');
      else expect([0, 'refused'], `active -> ${state}`).toContain(r);
      await p.query('rollback');
    }
    await p.query('begin');
    await p.query(`select set_config('app.tenant_id', $1, true)`, [A.tenantId]);
    const other = await p.query(`update platform.tenant set state = 'active' where id = $1`, [B.tenantId]);
    expect(other.rowCount).toBe(0);
    await p.query('rollback');
    const su = await t.raw('postgres');
    const rows = await su.query(`select state from platform.tenant where id = any($1)`, [
      [A.tenantId, B.tenantId],
    ]);
    expect(rows.rows.map((r) => r.state)).toEqual(['active', 'active']);
  });
});

describe('A1 structure: the catalog check catches every way a table can lose isolation', () => {
  // Each case breaks a fresh clone of the migrated database and must produce the named failure.
  const cases: [string, string, RegExp][] = [
    [
      'table without FORCE',
      `create table platform.referral_note (tenant_id uuid not null default platform.current_tenant_id(), id uuid primary key);
      alter table platform.referral_note enable row level security;
      create policy tenant_isolation on platform.referral_note using (tenant_id = platform.current_tenant_id());`,
      /referral_note: FORCE/,
    ],
    [
      'table without RLS',
      `create table platform.plain (tenant_id uuid not null default platform.current_tenant_id(), id uuid primary key)`,
      /plain: row level security not enabled/,
    ],
    [
      'RLS and FORCE but no policy',
      `create table platform.no_policy (tenant_id uuid not null default platform.current_tenant_id(), id uuid primary key);
      alter table platform.no_policy enable row level security; alter table platform.no_policy force row level security;`,
      /no_policy: standard policy/,
    ],
    [
      'extra permissive policy',
      `create policy leaky on platform.location for select using (true)`,
      /policy leaky is not on the approved list/,
    ],
    [
      'non-standard policy text',
      `drop policy tenant_isolation on platform.location;
      create policy tenant_isolation on platform.location using (tenant_id::text = current_setting('app.tenant_id'))`,
      /location: tenant_isolation deviates/,
    ],
    [
      'tenant_id without default',
      `alter table platform.location alter column tenant_id drop default`,
      /tenant_id default/,
    ],
    [
      'global unique index on a tenant table',
      `create unique index loc_name_global on platform.location (name)`,
      /does not include tenant_id/,
    ],
    [
      'untenanted table',
      `create table platform.global_thing (id uuid primary key)`,
      /global_thing: no tenant_id/,
    ],
    [
      'DELETE on the audit log',
      `grant delete on platform.audit_log to crm_app`,
      /audit_log: crm_app has DELETE/,
    ],
    ['TRUNCATE for the app', `grant truncate on platform.location to crm_app`, /crm_app has TRUNCATE/],
    [
      'dispatcher reads a payload column',
      `grant select (ref_id) on platform.work_item to crm_dispatcher`,
      /ref_id: crm_dispatcher SELECT=true/,
    ],
    [
      'eraser table-level grant',
      `grant select on contact.contact to crm_eraser`,
      /contact\.contact: crm_eraser has table-level SELECT/,
    ],
    [
      'eraser reads a name',
      `grant select (name) on contact.contact to crm_eraser`,
      /contact\.name: crm_eraser SELECT=true/,
    ],
    [
      'eraser deletes outside its list',
      `grant delete on platform.audit_log to crm_eraser`,
      /audit_log: crm_eraser DELETE=true/,
    ],
    [
      'the app role regains the right to insert a route',
      `grant insert on inbound.route to crm_app`,
      /inbound\.route: crm_app has INSERT \(only crm_connector may write routes\)/,
    ],
    [
      'the app role regains the right to update a route status',
      `grant update (status) on inbound.route to crm_app`,
      /inbound\.route: crm_app has UPDATE \(only crm_connector may write routes\)/,
    ],
    [
      'the app role regains the right to insert a connection',
      `grant insert on inbound.whatsapp_connection to crm_app`,
      /inbound\.whatsapp_connection: crm_app has INSERT/,
    ],
    [
      'the app role regains the right to change a connection status',
      `grant update (status) on inbound.whatsapp_connection to crm_app`,
      /whatsapp_connection\.status: crm_app has UPDATE/,
    ],
    [
      'the app role regains the right to insert a Meta Page connection',
      `grant insert on inbound.meta_page_connection to crm_app`,
      /inbound\.meta_page_connection: crm_app has INSERT \(only crm_connector may write connections\)/,
    ],
    [
      'the app role regains the right to change a Meta Page connection status',
      `grant update (status) on inbound.meta_page_connection to crm_app`,
      /meta_page_connection\.status: crm_app has UPDATE \(only crm_connector may write connections\)/,
    ],
    [
      'the app role regains the right to change a Meta Page token reference',
      `grant update (secret_ref) on inbound.meta_page_connection to crm_app`,
      /meta_page_connection\.secret_ref: crm_app has UPDATE/,
    ],
    [
      'the app role may delete a Meta Page connection',
      `grant delete on inbound.meta_page_connection to crm_app`,
      /inbound\.meta_page_connection: crm_app has DELETE \(only crm_connector writes connections\)/,
    ],
    [
      'the app role may delete a messaging connection',
      `grant delete on inbound.whatsapp_connection to crm_app`,
      /inbound\.whatsapp_connection: crm_app has DELETE \(only crm_connector writes connections\)/,
    ],
    [
      'the provisioning role may insert a Meta Page connection',
      `grant insert on inbound.meta_page_connection to crm_provisioner`,
      /inbound\.meta_page_connection: crm_provisioner has INSERT \(only crm_connector writes connections\)/,
    ],
    [
      'the setup role may delete a Meta Page connection',
      `grant delete on inbound.meta_page_connection to crm_connector`,
      /inbound\.meta_page_connection: crm_connector has DELETE/,
    ],
    [
      'the router role reads a column of a hosted form beyond the approved list',
      `grant select (created_at) on inbound.hosted_form to crm_router`,
      /inbound\.hosted_form\.created_at: crm_router SELECT=true/,
    ],
    [
      'the router role may change a hosted form',
      `grant update (status) on inbound.hosted_form to crm_router`,
      /inbound\.hosted_form\.status: crm_router UPDATE=true/,
    ],
    [
      'the router role may write a route',
      `grant insert on inbound.route to crm_router`,
      /inbound\.route: crm_router has INSERT \(only crm_connector may write routes\)/,
    ],
    [
      'the setup role reaches beyond its tables',
      `grant insert on inbound.inbox to crm_connector`,
      /inbound\.inbox: crm_connector has INSERT outside its approved list/,
    ],
    [
      'the setup role may delete a route',
      `grant delete on inbound.route to crm_connector`,
      /inbound\.route: crm_connector has DELETE/,
    ],
    [
      'deletion role on a shared iam table',
      `grant delete on iam.identity_tenant to crm_deleter`,
      /identity_tenant: crm_deleter DELETE=true/,
    ],
    [
      'deletion role on a kept table',
      `grant delete on platform.tenant_invoice to crm_deleter`,
      /tenant_invoice: crm_deleter DELETE=true/,
    ],
    [
      'deletion role reads tenant data',
      `grant select (name) on contact.contact to crm_deleter`,
      /contact\.contact: crm_deleter has SELECT/,
    ],
    [
      'deletion role loses a tenant table',
      `revoke delete on contact.contact from crm_deleter`,
      /contact\.contact: crm_deleter DELETE=false/,
    ],
    [
      'app rewrites the offboarding record',
      `grant update on platform.tenant_offboarding_event to crm_app`,
      /tenant_offboarding_event: crm_app has UPDATE on an append-only table/,
    ],
    [
      'eraser loses a delete it needs',
      `revoke delete on contact.consent from crm_eraser`,
      /consent: crm_eraser DELETE=false/,
    ],
    [
      'app deletes from the erasure ledger',
      `grant delete on platform.erasure_ledger to crm_app`,
      /erasure_ledger: crm_app has DELETE on an append-only table/,
    ],
    [
      'app rewrites a published workflow version',
      `grant update on platform.workflow_version to crm_app`,
      /workflow_version: crm_app has UPDATE on a never-rewritten table/,
    ],
    [
      'app rewrites the workflow action log',
      `grant update on platform.workflow_action_log to crm_app`,
      /workflow_action_log: crm_app has UPDATE on a never-rewritten table/,
    ],
    [
      'dispatcher table-level grant',
      `grant select on platform.business_event to crm_dispatcher`,
      /crm_dispatcher has table-level SELECT/,
    ],
    [
      'a published read view without security_invoker',
      `create view platform.rv_mut_probe as select id from platform.location`,
      /platform\.rv_mut_probe: published read view without security_invoker = true/,
    ],
    [
      'a published read view with security_invoker = false',
      `create view platform.rv_mut_probe with (security_invoker = false) as select id from platform.location`,
      /platform\.rv_mut_probe: published read view without security_invoker = true/,
    ],
    [
      'tenant function changed',
      `create or replace function platform.current_tenant_id() returns uuid language sql stable as $$ select null::uuid $$`,
      /current_tenant_id\(\) differs/,
    ],
    [
      'security definer function',
      `create function platform.peek() returns bigint language sql security definer as $$ select count(*) from platform.location $$`,
      /SECURITY DEFINER/,
    ],
  ];

  it.each(cases)('%s', async (_name, breakSql, expected) => {
    const root = new pg.Client({ connectionString: ROOT_DATABASE_URL });
    await root.connect();
    const mut = `${t.name}_m`;
    try {
      await root.query(`drop database if exists ${mut} with (force)`);
      await root.query(`create database ${mut} template ${TEMPLATE_DB} owner crm_owner`);
      const su = new pg.Client({ connectionString: urlFor(mut, 'postgres') });
      await su.connect();
      try {
        await su.query('set role crm_owner'); // what a migration could do
        await su.query(breakSql).catch(async () => {
          await su.query('reset role');
          await su.query(breakSql);
        });
      } finally {
        await su.end();
      }
      expect((await checkCatalog(urlFor(mut, 'postgres'))).join('\n')).toMatch(expected);
    } finally {
      await root.query(`drop database if exists ${mut} with (force)`);
      await root.end();
    }
  });

  // Role attributes are cluster-wide: checked on throwaway roles so parallel tests are unaffected.
  it.each([
    ['BYPASSRLS', 'nobypassrls', 'alter role %R bypassrls', /superuser, BYPASSRLS/],
    ['membership in the owner role', 'nobypassrls', 'grant crm_owner to %R', /member of crm_owner/],
    ['CREATEDB', 'nobypassrls', 'alter role %R createdb', /CREATEDB/],
  ])('role check catches %s', async (_n, attrs, breakSql, expected) => {
    const role = `crm_mut_${Math.random().toString(16).slice(2, 10)}`;
    const root = new pg.Client({ connectionString: ROOT_DATABASE_URL });
    await root.connect();
    try {
      await root.query(`create role ${role} ${attrs}`);
      expect(await checkRoles(ROOT_DATABASE_URL, [role])).toEqual([]);
      await root.query(breakSql.replace('%R', role));
      expect((await checkRoles(ROOT_DATABASE_URL, [role])).join('\n')).toMatch(expected);
    } finally {
      await root.query(`drop role if exists ${role}`);
      await root.end();
    }
  });

  it('the unbroken database passes', async () => {
    expect(await checkCatalog(urlFor(t.name, 'postgres'))).toEqual([]);
  });
});

describe('A1 repository rules: plain SET of the tenant setting fails the build', () => {
  const bad: [string, string, string][] = [
    ['no-plain-set-tenant', 'src/modules/x/repo.ts', 'await sql`SET app.tenant_id = ${id}`.execute(db)'],
    [
      'no-plain-set-tenant',
      'src/modules/x/repo.ts',
      "await sql`set session app.tenant_id to 'x'`.execute(db)",
    ],
    ['no-plain-set-tenant', 'tools/x.sql', "SET app.tenant_id TO 'x';"],
    [
      'no-session-level-set-config',
      'src/platform/work/x.ts',
      "sql`select set_config('app.tenant_id', ${id}, false)`",
    ],
    [
      'tenant-context-only-in-helper',
      'src/modules/x/repo.ts',
      "sql`select set_config('app.tenant_id', ${id}, true)`",
    ],
    [
      'migrations-never-weaken-rls',
      'migrations/committed/000009.sql',
      'alter table platform.location disable row level security;',
    ],
    [
      'migrations-never-weaken-rls',
      'migrations/committed/000009.sql',
      'alter table platform.location no force row level security;',
    ],
    ['migrations-never-weaken-rls', 'migrations/current.sql', 'alter role crm_app bypassrls;'],
    [
      'no-security-definer',
      'migrations/current.sql',
      'create function f() returns int language sql security definer as $$ select 1 $$;',
    ],
    ['env-only-in-config', 'src/modules/x/config.ts', 'const url = process.env.DATABASE_URL;'],
    ['eraser-only-in-erasure', 'src/modules/contact/commands.ts', 'await db.withEraser(tenantId, fn);'],
    ['eraser-only-in-erasure', 'src/platform/work/index.ts', 'db.withEraser (t, f)'],
  ];
  it.each(bad)('%s: %s', (rule, path, text) => {
    expect(checkFiles([{ path, text }]).some((p) => p.includes(`[${rule}]`))).toBe(true);
  });
  it('a module erasure file may open the erasure transaction', () => {
    expect(
      checkFiles([{ path: 'src/modules/contact/erasure.ts', text: 'await db.withEraser(tenantId, fn);' }]),
    ).toEqual([]);
  });
  it('the helper itself is allowed to set the context locally', () => {
    expect(
      checkFiles([
        {
          path: 'src/platform/db/index.ts',
          text: "sql`select pg_catalog.set_config('app.tenant_id', ${tenantId}, true)`",
        },
      ]),
    ).toEqual([]);
  });
});
