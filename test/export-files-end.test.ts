// M12-20-F4 (PADR-058 C): the files of a done export have an end date, EXPORT_FILES_DAYS (at most 35) after it finished. After it
// the download answers 404 and the worker's hourly check arms their removal; the export then says `files_expired`. A tenant that
// is being offboarded keeps them until its deletion. Real PostgreSQL 18, the local-disk files helper, synthetic data only.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerTenantExport } from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FILES_DAYS, ensureExportFilesExpiry } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const DAY = 86_400_000;
// every export right, and an admin-tier one (what an offboarding tenant still admits)
const ADMIN = [
  'export.run',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  'conversations.view',
  'roles.manage',
];
const clock = new TestClock('2026-12-26T09:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-export-end-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  api = await startApi(t.db, clock, { registry, permissions: catalogue, files });
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

async function drain(): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const rounds = await Promise.all(
      (['a', 'b', 'c', 'd', 'e'] as const).map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `export-end-${pool}`,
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

/** A tenant with one done export; answers what the tests need. */
async function doneExport(label: string) {
  const tenant = await makeTenant(t.db, `Export end ${label} ${randomBytes(3).toString('hex')}`, 'AE');
  const m = await addStaffMember(t.db, testKeys(), {
    tenantId: tenant.tenantId,
    email: `export-end-${label}-${++seq}@example.invalid`,
  });
  const cookieNow = () => makeSession(t.db, tenant.tenantId, m.membershipId, clock.now(), ADMIN);
  const cookie = await cookieNow();
  const res = await fetch(`${api.base}/v1/exports`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: '{}',
  });
  expect(res.status).toBe(202);
  const { id } = (await res.json()) as { id: string };
  await drain();
  const download = async () =>
    (await fetch(`${api.base}/v1/exports/${id}/files/contacts.jsonl`, { ...withSession(await cookieNow()) }))
      .status;
  const row = () =>
    root
      .query('select state, error_code from platform.tenant_export where id = $1', [id])
      .then((r) => r.rows[0] as { state: string; error_code: string | null });
  const stored = () => files.list(tenant.tenantId, `exports/${id}/`);
  const arm = () =>
    t.db.withTenant(tenant.tenantId, (tx) => ensureExportFilesExpiry(tx, registry, clock, uuidv7()));
  expect((await row()).state).toBe('done');
  return { tenantId: tenant.tenantId, id, download, row, stored, arm };
}

describe('M12-20-F4: export files end after EXPORT_FILES_DAYS', () => {
  it('is at most the 35-day erasure lag', () => {
    expect(EXPORT_FILES_DAYS).toBeGreaterThan(0);
    expect(EXPORT_FILES_DAYS).toBeLessThanOrEqual(35);
  });

  it('downloads until the end date; after it a 404 at once, then the files go and the export says files_expired', async () => {
    const e = await doneExport('expires');
    expect(await e.download()).toBe(200);
    expect(await e.arm()).toBe(0); // not due yet
    clock.advance(EXPORT_FILES_DAYS * DAY - 60_000);
    expect(await e.download()).toBe(200);
    clock.advance(60_000);
    expect(await e.download()).toBe(404); // before any removal ran
    expect((await e.stored()).length).toBeGreaterThan(0);
    expect(await e.arm()).toBe(1);
    await drain();
    expect(await e.stored()).toEqual([]);
    expect(await e.row()).toEqual({ state: 'done', error_code: 'files_expired' });
    expect(await e.arm()).toBe(0); // nothing armed again
    expect(await e.download()).toBe(404);
  });

  it('a tenant that is being offboarded keeps its export files past the end date, and they can still be downloaded', async () => {
    const e = await doneExport('offboarding');
    await root.query(`update platform.tenant set state = 'offboarding' where id = $1`, [e.tenantId]);
    clock.advance((EXPORT_FILES_DAYS + 1) * DAY);
    expect(await e.arm()).toBe(0);
    await drain();
    expect((await e.stored()).length).toBeGreaterThan(0);
    expect(await e.download()).toBe(200);
    expect((await e.row()).error_code).toBeNull();
  });
});
