// M10-10: smoke test of the operator command tools/ops/backfill-role-templates.ts, written from the approved plan
// (.orchestration/m10-10-role-templates/03-plan.md) BEFORE it exists. The real logic is tested in
// test/role-templates.test.ts against backfillRoleTemplates; here only the command's own contract, run as a program
// the way an operator does (same shape as tools/ops/clear-ip-allowlist.ts and reset-second-factor.ts):
//   node tools/ops/backfill-role-templates.ts --operator <handle> --ticket <ref> [--yes]
//   - strict arguments; --operator and --ticket required (non-zero exit, nothing written)
//   - a dry run by default: prints what would happen, writes nothing; --yes is required to write
//   - tenants come from runnableTenantIds (active and suspended), so a tenant being offboarded is left alone
// Not covered: the exit code 3 for a tenant that failed (a failing tenant is proven at function level; there is no
// way to make one tenant fail through the command alone without touching the schema). Synthetic data only.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { ensureRoleTemplates } from '../src/platform/policy/role-templates.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';

let t: TestDb;
const key = () => randomBytes(32).toString('base64');
/** M16-12b: the third wave of the Clinic admin and Marketing top-ups */
const AD = ['ad_results.view', 'ad_results.manage'];

beforeAll(async () => {
  t = await createTestDb();
}, 60_000);
afterAll(async () => {
  await t?.dispose();
});

function runTool(args: string[]) {
  const r = spawnSync(process.execPath, ['tools/ops/backfill-role-templates.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'test',
      CRM_DB_HOST: t.config.host,
      CRM_DB_PORT: String(t.config.port),
      CRM_DB_NAME: t.name,
      CRM_DB_PASSWORD: DB_PASSWORD,
      CRM_IDENTITY_HMAC_KEY: key(),
      CRM_IDENTITY_ENCRYPTION_KEY: key(),
    },
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const roleNames = (tenantId: string) =>
  t.db.withTenant(tenantId, async (tx) =>
    (await tx.db.selectFrom('iam.role').select('name').execute()).map((r) => r.name).sort(),
  );
const audits = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.audit_log')
      .select(['actor_type', 'data'])
      .where('action', '=', 'access.role_templates_ensured')
      .execute(),
  );

describe('tools/ops/backfill-role-templates.ts', () => {
  it('refuses a missing --operator, a missing --ticket and an unknown flag with a non-zero exit, and writes nothing', async () => {
    const A = await makeTenant(t.db, 'Backfill cli args');
    for (const [label, args] of [
      ['no operator', ['--ticket', 'OPS-1', '--yes']],
      ['no ticket', ['--operator', 'ops.handle', '--yes']],
      ['no arguments', []],
      ['unknown flag', ['--operator', 'ops.handle', '--ticket', 'OPS-1', '--yes', '--tenant', 'x']],
    ] as [string, string[]][]) {
      const run = runTool(args);
      expect(run.code, `${label}: ${run.out}`).not.toBe(0);
    }
    expect(await roleNames(A.tenantId)).toEqual([]);
    expect(await audits(A.tenantId)).toHaveLength(0);
    // control: the well-formed command is accepted (a dry run), so the refusals above were about the arguments
    const ok = runTool(['--operator', 'ops.handle', '--ticket', 'OPS-1']);
    expect(ok.code, ok.out).toBe(0);
    expect(await roleNames(A.tenantId)).toEqual([]);
  });

  it('a clinic in maintenance is skipped and named, dry run too; the others are done (M12-02d)', async () => {
    const frozen = await makeTenant(t.db, 'Backfill cli frozen');
    const open = await makeTenant(t.db, 'Backfill cli open');
    const root = await t.raw('postgres');
    await root.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1",
      [frozen.tenantId],
    );
    for (const yes of [[], ['--yes']]) {
      const run = runTool(['--operator', 'ops.handle', '--ticket', 'OPS-1202', ...yes]);
      expect(run.code, run.out).toBe(0);
      expect(run.out).toContain(`SKIPPED: tenant ${frozen.tenantId}`);
      expect(run.out).not.toContain(`SKIPPED: tenant ${open.tenantId}`);
    }
    expect(await roleNames(frozen.tenantId)).toEqual([]);
    expect(await audits(frozen.tenantId)).toHaveLength(0);
    expect(await roleNames(open.tenantId)).toHaveLength(7);
  });

  it('is a dry run without --yes (writes nothing); with --yes it fills active and suspended tenants, not one being offboarded, audits as the operator, and a second run is a no-op', async () => {
    const active = await makeTenant(t.db, 'Backfill cli active');
    const suspended = await makeTenant(t.db, 'Backfill cli suspended', 'IN');
    const offboarding = await makeTenant(t.db, 'Backfill cli offboarding');
    const root = await t.raw('postgres');
    await root.query(`update platform.tenant set state = 'suspended' where id = $1`, [suspended.tenantId]);
    await root.query(`update platform.tenant set state = 'offboarding' where id = $1`, [
      offboarding.tenantId,
    ]);
    const base = ['--operator', 'ops.handle', '--ticket', 'OPS-1010'];

    const dry = runTool(base);
    expect(dry.code, dry.out).toBe(0);
    for (const tn of [active, suspended, offboarding]) {
      expect(await roleNames(tn.tenantId), 'dry run').toEqual([]);
      expect(await audits(tn.tenantId), 'dry run').toHaveLength(0);
    }

    const real = runTool([...base, '--yes']);
    expect(real.code, real.out).toBe(0);
    for (const tn of [active, suspended]) {
      expect(await roleNames(tn.tenantId)).toEqual(
        [
          'Call centre',
          'Clinic admin',
          'Doctor',
          'Front desk',
          'Manager',
          'Marketing',
          'Partner program',
        ].sort(),
      );
      const rows = await audits(tn.tenantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.actor_type).toBe('operator');
      expect(JSON.stringify(rows[0]?.data)).toContain('OPS-1010');
    }
    expect(await roleNames(offboarding.tenantId)).toEqual([]);

    const again = runTool([...base, '--yes']);
    expect(again.code, again.out).toBe(0);
    for (const tn of [active, suspended]) {
      expect(await roleNames(tn.tenantId)).toHaveLength(7);
      expect(await audits(tn.tenantId)).toHaveLength(1);
    }
  });

  // M16-07 (P0): the operator sees the new right per role in the dry run, and a Clinic admin topped up in M10-20 gets it too
  it('names tracking.manage and the ad-result rights per role in the dry run, adds them with --yes, and says nothing about a second factor when roles.assign is not added', async () => {
    const tn = await makeTenant(t.db, 'Backfill cli tracking');
    await ensureRoleTemplates(t.db, { tenantId: tn.tenantId, catalogue: buildPermissionCatalogue() });
    // a business whose Clinic admin already got the M10-20 rights, from before M16-07
    await t.db.withTenant(tn.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where(
          'role_id',
          'in',
          tx.db.selectFrom('iam.role').select('id').where('name', 'in', ['Clinic admin', 'Marketing']),
        )
        .where('permission', 'in', ['tracking.manage', ...AD])
        .execute(),
    );
    // and, being from before M15-IX, its Clinic admin has no inbox.manage either (the later wave)
    await t.db.withTenant(tn.tenantId, (tx) =>
      tx.db
        .deleteFrom('iam.role_permission')
        .where('role_id', 'in', tx.db.selectFrom('iam.role').select('id').where('name', '=', 'Clinic admin'))
        .where('permission', '=', 'inbox.manage')
        .execute(),
    );
    const gains = (name: string) => [
      'tracking.manage',
      ...AD,
      ...(name === 'Clinic admin' ? ['inbox.manage'] : []),
    ];
    const holding = () =>
      t.db.withTenant(tn.tenantId, async (tx) =>
        (
          await tx.db
            .selectFrom('iam.role_permission')
            .innerJoin('iam.role', 'iam.role.id', 'iam.role_permission.role_id')
            .select('iam.role.name')
            .where('permission', 'in', ['tracking.manage', ...AD])
            .groupBy('iam.role.name')
            .having((eb) => eb.fn.countAll(), '=', 3)
            .execute()
        )
          .map((r) => r.name)
          .sort(),
      );
    const base = ['--operator', 'ops.handle', '--ticket', 'OPS-1607'];

    const dry = runTool(base);
    expect(dry.code, dry.out).toBe(0);
    for (const name of ['Clinic admin', 'Marketing'])
      expect(dry.out).toContain(
        `tenant ${tn.tenantId}: role "${name}": 0 people, 0 API keys would gain ${gains(name).join(', ')}`,
      );
    expect(dry.out).not.toContain('second factor');
    expect(await holding()).toEqual([]);

    const real = runTool([...base, '--yes']);
    expect(real.code, real.out).toBe(0);
    expect(real.out).toContain(
      `tenant ${tn.tenantId}: role "Clinic admin": 0 people, 0 API keys gained ${gains('Clinic admin').join(', ')}`,
    );
    expect(await holding()).toEqual(['Clinic admin', 'Marketing']);
  });
});
