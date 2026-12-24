// M16-09 (PADR-029, 030, 101): the "counts as qualified" mark of a stage in the export, the move and the restore. Written from
// the plan ("Restore writes null for a column an older export lacks"; a new one keeps the mark) and the task, not from the code.
// Real PostgreSQL 18, the real export work kind and worker pools, the real move; synthetic data only.
//
// What it proves: a stage's mark goes out in the export and comes back after a move with the same stages marked and the same
// ones not; an export made before the mark existed (the column is missing from its stage rows, signed again so the checksum
// passes) still restores, every stage unmarked and none refused; the control is the same export before it was changed.
// Not here: the report itself (test/reports-campaigns-api.test.ts).
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { type ContactCtx, contactErasureKind, createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { ensureInquirySetup, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const FULL = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view', 'conversations.view'];
const clock = new TestClock('2026-12-24T09:00:00Z');
const keys: IdentityKeys = testKeys();
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const ERASURE_KEYS = fingerprintKeys(randomBytes(32));
const MARKED = ['assessed', 'treatment_plan'];
const UNMARKED = ['new', 'contacted', 'booked', 'won', 'lost', 'no_response', 'on_hold'];

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;
const deps = () => ({ db: t.db, clock, registry, files });

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-stage-mark-export-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registry.register(contactErasureKind(t.db));
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: ERASURE_KEYS });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `mark-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce(),
      ),
    );
    if (rounds.every((r) => r.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

/** a clinic whose stages are the template's and three of its own, two of them marked, with one Contact so the export has rows */
async function clinic() {
  const tenant = await makeTenant(t.db, `Stage mark ${++seq} ${randomBytes(3).toString('hex')}`, 'AE');
  const member = await addStaffMember(t.db, keys, {
    tenantId: tenant.tenantId,
    email: `stage-mark-${seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenant.tenantId, { kind: 'membership', id: member.membershipId }, FULL);
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = {
      tx,
      clock,
      registry,
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
      origin: 'user' as const,
    } as ContactCtx;
    await ensureInquirySetup(c as unknown as InquiryCtx);
    await createContact(c, { name: 'Stage Mark Person', locationId: tenant.locationIds[0] as string });
  });
  // the mark is set straight in the table: this file is about the export and restore, not the settings route
  for (const [i, key] of ['assessed', 'treatment_plan', 'on_hold'].entries())
    await root.query(
      `insert into inquiry.stage (tenant_id, key, label, category, position, is_initial, is_inactivity_target, counts_as_qualified, created_at, updated_at)
       values ($1, $2, $2, 'open', $3, false, false, $4, $5, $5)`,
      [tenant.tenantId, key, 50 + i, MARKED.includes(key), clock.now()],
    );
  return { tenant, tenantId: tenant.tenantId, membershipId: member.membershipId };
}
const stagesOf = async (tenantId: string): Promise<Record<string, boolean>> =>
  Object.fromEntries(
    (
      await root.query('select key, counts_as_qualified from inquiry.stage where tenant_id = $1', [tenantId])
    ).rows.map((r) => [r.key as string, r.counts_as_qualified as boolean]),
  );
async function emptyTarget(): Promise<Tenant> {
  const tenant = await makeTenant(t.db, `Stage mark target ${++seq} ${randomBytes(3).toString('hex')}`, 'AE');
  await root.query(
    "update platform.tenant set state = 'active', mode = 'maintenance', maintenance_since = $1, state_changed_at = $1 where id = $2",
    [clock.now(), tenant.tenantId],
  );
  return tenant;
}
async function takeExport(w: { tenantId: string; membershipId: string }) {
  const { id } = await t.db.withTenant(w.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: w.membershipId, correlationId: uuidv7() }),
  );
  await drain();
  const row = (
    await root.query('select state, error_code, manifest from platform.tenant_export where id = $1', [id])
  ).rows[0] as { state: string; error_code: string | null; manifest: ExportManifest };
  expect({ state: row.state, error: row.error_code }).toEqual({ state: 'done', error: null });
  return { id, manifest: row.manifest };
}
const exportedStages = async (tenantId: string, exportId: string) =>
  (await files.get(tenantId, await exportFileKey(files, tenantId, exportId, 'inquiry_stages.jsonl')))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** Writes the stage rows of an export again with `change`, signed anew so the checksum passes (the plan's "older export"). */
async function resignStages(
  tenantId: string,
  exportId: string,
  change: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
): Promise<void> {
  const name = 'inquiry_stages.jsonl';
  const fileKey = await exportFileKey(files, tenantId, exportId, name);
  const manifestKey = await exportFileKey(files, tenantId, exportId, 'manifest.json');
  const manifest = JSON.parse((await files.get(tenantId, manifestKey)).toString('utf8')) as ExportManifest;
  const body = Buffer.from(
    `${change(await exportedStages(tenantId, exportId))
      .map((r) => JSON.stringify(r))
      .join('\n')}\n`,
    'utf8',
  );
  const signed: ExportManifest = {
    ...manifest,
    files: manifest.files.map((f) =>
      f.name === name
        ? {
            ...f,
            rows: body.toString('utf8').split('\n').filter(Boolean).length,
            bytes: body.length,
            sha256: createHash('sha256').update(body).digest('hex'),
          }
        : f,
    ),
  };
  await files.delete(tenantId, fileKey);
  await files.put(tenantId, fileKey, body);
  await files.delete(tenantId, manifestKey);
  await files.put(tenantId, manifestKey, Buffer.from(JSON.stringify(signed)));
  await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
    exportId,
    JSON.stringify(signed),
  ]);
}

describe('the "counts as qualified" mark in the export, the move and the restore', () => {
  it('goes out in the export and comes back after a move on the same stages, and only on them', async () => {
    const s = await clinic();
    const before = await stagesOf(s.tenantId);
    // the control: the source really has both kinds, so a restore that marks all or none would be seen
    for (const k of MARKED) expect(before[k], k).toBe(true);
    for (const k of UNMARKED) expect(before[k], k).toBe(false);
    const { id } = await takeExport(s);
    const out = await exportedStages(s.tenantId, id);
    expect(Object.fromEntries(out.map((r) => [r.key, r.counts_as_qualified]))).toEqual(before);
    await root.query(
      "update platform.tenant set state = 'active', mode = 'maintenance', maintenance_since = $1, state_changed_at = $1 where id = $2",
      [clock.now(), s.tenantId],
    );
    const target = await emptyTarget();
    await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    expect(await stagesOf(target.tenantId)).toEqual(before);
  });

  it('an export made before the mark existed (no such column in its stage rows) restores, every stage unmarked and none refused', async () => {
    const s = await clinic();
    const { id } = await takeExport(s);
    await resignStages(s.tenantId, id, (rows) =>
      rows.map(({ counts_as_qualified: _gone, ...older }) => older),
    );
    // it is the old shape: the column is not in any row
    expect((await exportedStages(s.tenantId, id)).every((r) => !('counts_as_qualified' in r))).toBe(true);
    await root.query(
      "update platform.tenant set state = 'active', mode = 'maintenance', maintenance_since = $1, state_changed_at = $1 where id = $2",
      [clock.now(), s.tenantId],
    );
    const target = await emptyTarget();
    const report = await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: target.tenantId,
      confirm: true,
    });
    const after = await stagesOf(target.tenantId);
    const source = await stagesOf(s.tenantId);
    // every stage came across (none refused) and none is marked
    expect(Object.keys(after).sort()).toEqual(Object.keys(source).sort());
    expect(Object.values(after).every((x) => x === false)).toBe(true);
    expect(report.perEntity.inquiry_stages).toBe(Object.keys(source).length);
  });
});
