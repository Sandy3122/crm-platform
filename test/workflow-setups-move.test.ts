// M16-08a1 step 3, "export and restore of the new format": a move of a clinic carries an automation in the new form
// (`{ setups: [...] }`) as it carries the old one (`{ steps }`), and the role check of the move looks in EVERY Setup.
//   - a draft in the new form arrives unchanged, next to a draft in the old form (an old file loads unchanged);
//   - a role id named only in Setup 2 of a draft, a role the new clinic does not have, is listed in the report
//     (`workflow_role_missing`) like one in a straight automation; a draft with no role is not listed.
// Today the export reads `$.steps[*].params.role_id` in SQL, so a role in Setup 2 is never seen (the clinic would find a
// step with a missing role only when it runs). Same set-up as test/restore-workflows.test.ts ("a workflow that names a role
// the new tenant does not have is listed"): real PostgreSQL 18, the real worker, the real files helper; synthetic data only.
// NOT covered: a restore in place, the pinned versions and the ended-run list of a new-form definition (they read the same one
// function; the existing restore tests run unchanged), a run in the middle of a new-form definition (one Setup only until M16-08a2).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { contactErasureKind } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { STARTER_PREFIX } from '../src/platform/automation/starters.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1603' };
const clock = new TestClock('2026-12-24T06:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const ERASURE_KEYS = fingerprintKeys(randomBytes(32));

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-setups-move-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: ERASURE_KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const action = (id: string, roleId?: string) => ({
  id,
  type: 'action',
  action: 'assign',
  ...(roleId ? { params: { role_id: roleId } } : {}),
});
const setup = (id: string, steps: unknown[]) => ({ id, title: '', mode: 'none', conditions: [], steps });

/** the starter drafts every new clinic is made with, as provisioning writes them: two rows, one name each */
async function starterRows(tenantId: string, names: string[]): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const name of names)
    ids[name] = (
      await root.query(
        `insert into platform.workflow (tenant_id, name, trigger_event, definition, status, version, draft_definition, draft_trigger_event, draft_allow_chained, draft_updated_at, created_at)
         values ($1, $2, 'booking.created', '{"steps":[]}', 'draft', 0, '{"steps":[]}', 'booking.created', false, $3, $3) returning id`,
        [tenantId, name, clock.now()],
      )
    ).rows[0].id as string;
  return ids;
}
const setDraft = (id: string, definition: unknown) =>
  root.query('update platform.workflow set draft_definition = $2::jsonb where id = $1', [
    id,
    JSON.stringify(definition),
  ]);

async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const p of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool: p,
          workerId: `setups-move-${p}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
    if (n === 0) return;
  }
  throw new Error('queue did not drain');
}
const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });

describe('a move carries an automation in the new form', () => {
  it('a draft in the new form arrives unchanged beside one in the old form, and a role named only in Setup 2 is listed as missing', async () => {
    const { tenantId } = await makeTenant(t.db, `Setups move ${++seq}`, 'AE');
    const m = await addStaffMember(t.db, testKeys(), {
      tenantId,
      email: `setups-move-${seq}@example.invalid`,
    });
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, [
      'workflows.manage',
      'export.run',
      'health_data.view',
      'sensitive_data.view',
      'revenue.view',
      'conversations.view',
    ]);
    const names = [`${STARTER_PREFIX}one`, `${STARTER_PREFIX}two`, `${STARTER_PREFIX}three`];
    const ids = await starterRows(tenantId, names);
    const [oldRole, newRole] = [uuidv7(), uuidv7()]; // roles the new clinic does not have
    const oldForm = { steps: [action('a', oldRole)] };
    const newForm = { setups: [setup('s1', [action('a1')]), setup('s2', [action('b1', newRole)])] }; // the role is ONLY in Setup 2
    const newNoRole = { setups: [setup('s1', [action('c1')]), setup('s2', [action('c2')])] };
    await setDraft(ids[names[0] as string] as string, oldForm);
    await setDraft(ids[names[1] as string] as string, newForm);
    await setDraft(ids[names[2] as string] as string, newNoRole);

    const { id: exportId } = await t.db.withTenant(tenantId, (tx) =>
      requestExport(tx, { registry, clock }, { membershipId: m.membershipId, correlationId: uuidv7() }),
    );
    await drain();
    await startMaintenance(t.db, command(tenantId));
    const target = (await makeTenant(t.db, `Setups move target ${++seq}`, 'AE')).tenantId;
    await starterRows(target, names.slice(0, 2)); // a new clinic is made with its starter drafts; the moved ones give way
    await startMaintenance(t.db, command(target));

    const report = await moveTenant(
      { db: t.db, clock, registry, files, batchSize: 3 },
      { fromTenantId: tenantId, exportId, toTenantId: target, confirm: true, ...OPS },
    );

    // what arrived is what left: the new form stays new, the old stays old, nothing is rewritten
    const drafts = async (id: string) =>
      (
        await root.query(
          'select name, draft_definition from platform.workflow where tenant_id = $1 order by name',
          [id],
        )
      ).rows;
    expect(await drafts(target)).toEqual(await drafts(tenantId));
    const byName = Object.fromEntries((await drafts(target)).map((r) => [r.name, r.draft_definition]));
    expect(byName).toEqual({
      [names[0] as string]: oldForm,
      [names[1] as string]: newForm,
      [names[2] as string]: newNoRole,
    });
    // the role check sees both Setups: the old draft and the draft whose role is in Setup 2, not the draft with no role
    expect(report.attention.workflow_role_missing).toEqual({
      count: 2,
      ids: [ids[names[0] as string], ids[names[1] as string]].sort(),
    });
  });
});
