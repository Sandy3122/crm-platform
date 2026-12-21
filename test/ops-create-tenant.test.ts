// M10-13a (criterion 3): the supported way to make a tenant, tools/ops/create-tenant.ts (`npm run ops:create-tenant`). Written
// from the approved plan (.orchestration/M10-13/03-plan.md, "Files: 13a", owner decision Q4 / PADR-095) BEFORE the tool exists.
// The tests run it as a program, the way an operator does, against this file's own database. The contract they assume:
//   node tools/ops/create-tenant.ts --operator <handle> --ticket <ref> --name <tenant name> --country <AE|IN>
//        --location <Location name> [--location <Location name> ...] [--yes] [--resume <tenant uuid>]
//   stdin: the first admin's e-mail address, one line. NEVER an argument, and never printed.
//   env: the API's CRM_DB_* and CRM_IDENTITY_HMAC_KEY / CRM_IDENTITY_ENCRYPTION_KEY (the tool refuses without the keys).
//   no --yes = a dry run: validates everything, prints what it would create, writes NOTHING (exit 0).
//   --yes: provisionTenantForEmailAdmin (src/app/provision.ts) then the admin by e-mail, "Tenant admin" role, the six role
//     templates, the starter workflows; one audit row `tenant.provisioned` IN the new tenant (operator handle, ticket, ids; no
//     address). Prints ids only (the tenant id and the Location ids, uuids), never the address. Exit 0.
//   --resume <tenant>: re-runs the idempotent steps for an existing tenant (admin by e-mail, role, templates, starters); makes
//     no second tenant. An id that is not a tenant is refused.
//   exit codes as backfill-role-templates.ts: 2 = refused (nothing changed). Handle and ticket are short codes.
//   The sign-in policy stays at the default (e-mail code): the tool writes no policy row (owner Q4, PADR-095).
// Not covered: the production run on crm_dev (evidence in the task file), arg-parsing details beyond the refusals below.
// Synthetic data only; keys are made at run time.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProvisioningIncomplete, provisionTenantForEmailAdmin } from '../src/app/provision.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import {
  addStaffMember,
  type IdentityKeys,
  removeMembership,
  staffIdentityByEmail,
} from '../src/platform/identity/index.ts';
import { ROLE_TEMPLATES } from '../src/platform/policy/role-templates.ts';
import { readRequiredMethods } from '../src/platform/security/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const keys: IdentityKeys = { hmacKey: randomBytes(32), encryptionKey: randomBytes(32) };
const ADMIN = 'first.admin@example.com';
const clock = new TestClock('2026-12-21T08:00:00Z');
let t: TestDb;
let seq = 0;
let rootClient: ReturnType<TestDb['raw']> | undefined;
const root = async (text: string, params: unknown[] = []) => {
  rootClient ??= t.raw('postgres');
  return ((await (await rootClient).query(text, params)).rows ?? []) as Record<string, unknown>[];
};

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

function run(args: string[], o: { input?: string; withKeys?: boolean } = {}) {
  const r = spawnSync(process.execPath, ['tools/ops/create-tenant.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 90_000,
    input: o.input ?? `${ADMIN}\n`,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      ...(o.withKeys === false
        ? {}
        : {
            CRM_IDENTITY_HMAC_KEY: keys.hmacKey.toString('base64'),
            CRM_IDENTITY_ENCRYPTION_KEY: keys.encryptionKey.toString('base64'),
          }),
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
const nameOf = () => `Create Tenant Test ${++seq}`;
const args = (name: string, more: string[] = []) => [
  '--operator',
  'ops.handle',
  '--ticket',
  'OPS-4101',
  '--name',
  name,
  '--country',
  'AE',
  '--location',
  'Marina',
  '--location',
  'Downtown',
  ...more,
];
const tenantCount = async () => Number((await root('select count(*)::int as n from platform.tenant'))[0]?.n);
const tenantByName = async (name: string) =>
  (await root('select id from platform.tenant where name = $1', [name])).map((r) => r.id as string);
const rolesOf = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    (await tx.db.selectFrom('iam.role').select('name').execute()).map((r) => r.name).sort(),
  );
/** everything the tool could write in a tenant, as plain numbers (for "this tenant was not touched") */
const snapshot = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) => {
    const n = async (table: string) =>
      Number(
        (await sql<{ n: number }>`select count(*)::int as n from ${sql.table(table)}`.execute(tx.db)).rows[0]
          ?.n,
      );
    return {
      roles: await n('iam.role'),
      memberships: await n('iam.membership'),
      assignments: await n('iam.role_assignment'),
      audit: await n('platform.audit_log'),
      locations: await n('platform.location'),
      workflows: await n('platform.workflow'),
    };
  });

describe('tools/ops/create-tenant.ts', () => {
  it('refuses every malformed command with exit 2 and creates nothing; the same command, well formed, is accepted (control)', async () => {
    const before = await tenantCount();
    const name = nameOf();
    const good = args(name);
    const without = (flag: string) => {
      const i = good.indexOf(flag);
      return good.filter((_, k) => k !== i && k !== i + 1);
    };
    const bad: [string, string[], { input?: string; withKeys?: boolean }][] = [
      ['no operator', without('--operator'), {}],
      ['no ticket', without('--ticket'), {}],
      ['no name', without('--name'), {}],
      ['no country', without('--country'), {}],
      ['no location', good.filter((a, k) => a !== '--location' && good[k - 1] !== '--location'), {}],
      ['operator that is an address', ['--operator', 'someone@example.com', ...without('--operator')], {}],
      ['unknown flag', [...good, '--tenant', 'x'], {}],
      ['an unknown country', [...without('--country'), '--country', 'ZZ'], {}],
      ['no address on stdin', [...good, '--yes'], { input: '' }],
      ['not an address', [...good, '--yes'], { input: 'not-an-address\n' }],
      ['a list of addresses', [...good, '--yes'], { input: 'a@example.com,b@example.com\n' }],
      ['no identity keys (a real run)', [...good, '--yes'], { withKeys: false }],
      ['no identity keys (a dry run)', good, { withKeys: false }],
    ];
    for (const [label, a, o] of bad) {
      const r = run(a, o);
      expect(r.code, `${label}: ${r.out}`).toBe(2);
      expect(r.out, label).not.toContain('@example.com');
    }
    expect(await tenantCount(), 'nothing was created by any refusal').toBe(before);
    expect(await tenantByName(name)).toEqual([]);
    const ok = run(good);
    expect(ok.code, ok.out).toBe(0);
  });

  it('a dry run writes nothing (no tenant, no address) and does not print the address', async () => {
    const before = await tenantCount();
    const identities = Number((await root('select count(*)::int as n from iam.identity_email'))[0]?.n);
    const name = nameOf();
    const r = run(args(name));
    expect(r.code, r.out).toBe(0);
    expect(r.out.toLowerCase()).toMatch(/dry run|nothing changed/);
    expect(r.out).not.toContain(ADMIN);
    expect(await tenantCount()).toBe(before);
    expect(await tenantByName(name)).toEqual([]);
    expect(Number((await root('select count(*)::int as n from iam.identity_email'))[0]?.n)).toBe(identities);
  });

  it('a real run makes the tenant, its Locations, an admin who can be found by e-mail, the role templates and the starters, audits it in the new tenant and prints ids only', async () => {
    const bystander = await makeTenant(t.db, 'Create tenant bystander', 'AE');
    const bystanderBefore = await snapshot(bystander.tenantId);
    const name = nameOf();
    const r = run(args(name, ['--yes']));
    expect(r.code, r.out).toBe(0);
    const [tenantId, ...extra] = await tenantByName(name);
    expect(tenantId, 'the tenant exists').toBeDefined();
    expect(extra, 'exactly one tenant').toEqual([]);
    const id = tenantId as string;
    const locations = (
      await t.db.withTenant(id, (tx) =>
        tx.db.selectFrom('platform.location').select(['id', 'name']).execute(),
      )
    ).sort((a, b) => a.name.localeCompare(b.name));
    expect(locations.map((l) => l.name)).toEqual(['Downtown', 'Marina']);
    const printed = r.out.match(UUID) ?? [];
    for (const wanted of [id, ...locations.map((l) => l.id)])
      expect(printed, 'ids are printed').toContain(wanted);
    expect(r.out, 'the address is never printed').not.toContain(ADMIN);
    expect(r.out).not.toContain('@');

    // the admin: found by the address exactly as sign-in finds it, holds Tenant admin, and the six templates exist
    expect(
      await staffIdentityByEmail(t.db, keys, { tenantId: id, email: ADMIN, now: clock.now() }),
    ).not.toBeNull();
    expect(await rolesOf(id)).toEqual(['Tenant admin', ...ROLE_TEMPLATES.map((x) => x.name)].sort());
    const held = await t.db.withTenant(id, (tx) =>
      tx.db
        .selectFrom('iam.role_assignment as a')
        .innerJoin('iam.role as r', 'r.id', 'a.role_id')
        .select(['r.name', 'a.scope_type'])
        .execute(),
    );
    expect(held).toEqual([{ name: 'Tenant admin', scope_type: 'tenant' }]);
    expect((await snapshot(id)).workflows, 'starter workflows').toBeGreaterThan(0);
    // PADR-095: the default sign-in policy (e-mail code) is left alone
    expect(await t.db.withTenant(id, (tx) => readRequiredMethods(tx.db))).toEqual(['email_otp']);

    // one audit row in the new tenant: operator, ticket and ids, no address
    const audit = await t.db.withTenant(id, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select(['action', 'data'])
        .where('action', '=', 'tenant.provisioned')
        .execute(),
    );
    expect(audit).toHaveLength(1);
    const text = JSON.stringify(audit[0]?.data);
    expect(text).toContain('ops.handle');
    expect(text).toContain('OPS-4101');
    expect(text).not.toContain('@');

    // isolation: another tenant was not touched by the tool, and still reads its own data
    expect(await snapshot(bystander.tenantId)).toEqual(bystanderBefore);
    expect(bystanderBefore.memberships, 'control: the bystander has data of its own').toBeGreaterThan(0);
    expect(
      await staffIdentityByEmail(t.db, keys, {
        tenantId: bystander.tenantId,
        email: ADMIN,
        now: clock.now(),
      }),
      'the new admin is not a member of the bystander',
    ).toBeNull();
  });

  // --resume is for a tenant whose provisioning did NOT finish (fix round 1): the tool wrote `tenant.provisioned` there and no
  // active Tenant admin assignment exists yet. Anything else is refused with exit 2 and nothing changes: otherwise the flag
  // would be a way to hand "Tenant admin" of any tenant to any address.
  const resume = (id: string, o: { input?: string } = {}) =>
    run(['--operator', 'ops.handle', '--ticket', 'OPS-4101', '--resume', id, '--yes'], o);
  /** a tenant made by the tool, then left the way a half-finished run leaves it: no admin assignment, a template missing */
  async function halfMade() {
    const name = nameOf();
    expect(run(args(name, ['--yes'])).code).toBe(0);
    const id = (await tenantByName(name))[0] as string;
    await root(`delete from iam.role_assignment where tenant_id = $1`, [id]);
    await root(
      `delete from iam.role_permission where role_id in (select id from iam.role where tenant_id = $1 and name = 'Doctor')`,
      [id],
    );
    await root(`delete from iam.role where tenant_id = $1 and name = 'Doctor'`, [id]);
    return id;
  }
  /** everything --resume could change, in one comparable value (including the platform-wide address rows) */
  const state = async (id: string) => ({
    ...(await snapshot(id)),
    tenants: await tenantCount(),
    addresses: Number((await root('select count(*)::int as n from iam.identity_email'))[0]?.n),
  });

  it('--resume repairs a half-made tenant (provisioned, no admin assignment, a template lost) without a second tenant, and refuses an id that is not a tenant', async () => {
    const id = await halfMade();
    expect(await rolesOf(id)).not.toContain('Doctor');
    const before = await state(id);
    const unknown = resume(randomUuidLike());
    expect(unknown.code, unknown.out).toBe(2);
    expect(await state(id)).toEqual(before);

    const resumed = resume(id);
    expect(resumed.code, resumed.out).toBe(0);
    expect(await rolesOf(id)).toEqual(['Tenant admin', ...ROLE_TEMPLATES.map((x) => x.name)].sort());
    const after = await state(id);
    expect(after.tenants, 'no second tenant').toBe(before.tenants);
    expect(after.memberships, 'no second admin').toBe(before.memberships);
    expect(after.assignments, 'the admin holds Tenant admin again').toBe(before.assignments + 1);
    expect(after.locations).toBe(before.locations);
    expect(
      await staffIdentityByEmail(t.db, keys, { tenantId: id, email: ADMIN, now: clock.now() }),
    ).not.toBeNull();
  });

  it('--resume on a FINISHED tenant (admin assigned) with another address is refused (exit 2) and changes nothing', async () => {
    const name = nameOf();
    expect(run(args(name, ['--yes'])).code).toBe(0);
    const id = (await tenantByName(name))[0] as string;
    const before = await state(id);
    const r = resume(id, { input: 'someone.else@example.com\n' });
    expect(r.code, r.out).toBe(2);
    expect(r.out).not.toContain('someone.else');
    expect(await state(id), 'no membership, assignment, address or audit row was added').toEqual(before);
    expect(
      await staffIdentityByEmail(t.db, keys, {
        tenantId: id,
        email: 'someone.else@example.com',
        now: clock.now(),
      }),
    ).toBeNull();
  });

  it('--resume on a tenant the tool did not make (no tenant.provisioned row) is refused (exit 2) and changes nothing', async () => {
    const other = await makeTenant(t.db, 'Resume refused, not tool made', 'AE');
    const before = await state(other.tenantId);
    const r = resume(other.tenantId);
    expect(r.code, r.out).toBe(2);
    expect(await state(other.tenantId)).toEqual(before);
    expect(before.memberships, 'control: the tenant has data of its own').toBeGreaterThan(0);
  });

  it('--resume where the address was removed from the tenant is refused (exit 2); the Membership stays removed', async () => {
    const id = await halfMade();
    const member = (await root('select id from iam.membership where tenant_id = $1', [id]))[0]?.id as string;
    await t.db.withTenant(id, (tx) => removeMembership(tx, member, clock.now()));
    const before = await state(id);
    const r = resume(id);
    expect(r.code, r.out).toBe(2);
    expect(await state(id)).toEqual(before);
    expect((await root('select status from iam.membership where id = $1', [member]))[0]?.status).toBe(
      'removed',
    );
    expect(
      await staffIdentityByEmail(t.db, keys, { tenantId: id, email: ADMIN, now: clock.now() }),
    ).toBeNull();
  });

  it('--resume on a tenant another member now runs is refused (exit 2, tenant_in_use) and changes nothing: B removed A, so no Tenant admin assignment is left', async () => {
    const name = nameOf();
    expect(run(args(name, ['--yes'])).code).toBe(0);
    const id = (await tenantByName(name))[0] as string;
    const first = (await root('select id from iam.membership where tenant_id = $1', [id]))[0]?.id as string;
    // B: a member with a custom role holding roles.manage and members.manage tenant-wide (through the real helpers)
    const b = await addStaffMember(t.db, keys, { tenantId: id, email: 'second.manager@example.com' });
    await grantPermissions(t.db, id, { kind: 'membership', id: b.membershipId }, [
      'roles.manage',
      'members.manage',
    ]);
    // B removes A, the Tenant admin: now no active system "Tenant admin" assignment remains
    await t.db.withTenant(id, (tx) => removeMembership(tx, first, clock.now()));
    const held = await t.db.withTenant(id, (tx) =>
      tx.db
        .selectFrom('iam.role_assignment as a')
        .innerJoin('iam.role as r', 'r.id', 'a.role_id')
        .select('r.name')
        .where('r.name', '=', 'Tenant admin')
        .execute(),
    );
    expect(held, 'setup: no Tenant admin assignment is left').toEqual([]);
    const before = await state(id);
    const r = resume(id, { input: 'new.owner@example.com\n' });
    expect(r.code, r.out).toBe(2);
    expect(r.out).toContain('tenant_in_use');
    expect(r.out).not.toContain('new.owner');
    expect(await state(id), 'no membership, assignment, address or audit row was added').toEqual(before);
    expect(
      await staffIdentityByEmail(t.db, keys, {
        tenantId: id,
        email: 'new.owner@example.com',
        now: clock.now(),
      }),
    ).toBeNull();
    expect(
      await staffIdentityByEmail(t.db, keys, {
        tenantId: id,
        email: 'second.manager@example.com',
        now: clock.now(),
      }),
      'control: B is still an active member',
    ).not.toBeNull();
  });

  it('a step failing after the tenant exists ends with exit 3 INCOMPLETE naming the tenant, and the documented --resume then finishes it', async () => {
    // a trigger on THIS file's own database makes the admin's role assignment fail, as a real failed step would
    await root(
      `create function crm_fail_assignment() returns trigger language plpgsql as $$ begin raise exception 'forced failure'; end $$`,
    );
    await root(
      `create trigger crm_fail_assignment before insert on iam.role_assignment for each row execute function crm_fail_assignment()`,
    );
    const name = nameOf();
    let failed: ReturnType<typeof run>;
    try {
      failed = run(args(name, ['--yes']));
    } finally {
      await root('drop trigger crm_fail_assignment on iam.role_assignment');
      await root('drop function crm_fail_assignment()');
    }
    expect(failed.code, failed.out).toBe(3);
    expect(failed.out).toContain('INCOMPLETE');
    const id = (await tenantByName(name))[0] as string;
    expect(id, 'the tenant exists').toBeDefined();
    expect(failed.out).toContain(id);
    expect(failed.out).not.toContain(ADMIN);
    expect((await snapshot(id)).assignments).toBe(0);
    // the recovery the message advertises really works
    const resumed = resume(id);
    expect(resumed.code, resumed.out).toBe(0);
    expect(await rolesOf(id)).toEqual(['Tenant admin', ...ROLE_TEMPLATES.map((x) => x.name)].sort());
    expect((await snapshot(id)).assignments).toBe(1);
  });
});

describe('provisionTenantForEmailAdmin: who asked is a short code', () => {
  it('refuses an operator or ticket that is free text or an address before making anything (the audit log takes codes only)', async () => {
    const tenant = {
      name: 'Unit refusal',
      countryCode: 'AE',
      locations: [{ name: 'Marina', countryCode: 'AE' }],
    };
    const base = { operator: 'ops.handle', ticket: 'OPS-4101', correlationId: crypto.randomUUID() };
    const before = await tenantCount();
    for (const by of [
      { ...base, operator: 'Some Person' },
      { ...base, operator: 'someone@example.com' },
      { ...base, ticket: '' },
      { ...base, ticket: 'x'.repeat(65) },
      { ...base, ticket: 'call me back about the patient' },
    ])
      await expect(
        provisionTenantForEmailAdmin(t.db, keys, { tenant, adminEmail: ADMIN, by }, clock),
        JSON.stringify(by),
      ).rejects.not.toBeInstanceOf(ProvisioningIncomplete);
    expect(await tenantCount(), 'nothing was made by any refusal').toBe(before);
    // control: short codes are accepted and written as given
    const made = await provisionTenantForEmailAdmin(
      t.db,
      keys,
      { tenant, adminEmail: ADMIN, by: base },
      clock,
    );
    expect(await tenantCount()).toBe(before + 1);
    const audit = await t.db.withTenant(made.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.audit_log')
        .select('data')
        .where('action', '=', 'tenant.provisioned')
        .execute(),
    );
    expect(JSON.stringify(audit[0]?.data)).toContain('OPS-4101');
  });
});

function randomUuidLike(): string {
  return crypto.randomUUID();
}
