// M16 C0: offboarding and the secrets of ad connections (plan m16-12b-14, section 10 "Offboarding" and change 2). The real deletion
// (`deleteTenant`) with the real outside steps, on the real work queue and the real files helper; the secret store is the real in-memory
// store with failures planted. Models: test/offboarding-outside.test.ts (M12-12b, the webhook signing keys).
//   * the step `ad_result_connections` deletes the token of EVERY connection that names one (working, swapped out, removed, a never
//     finished one), secret first, then the reference; no call goes to Meta or Google (the network is blocked here)
//   * a store that fails half way stops the deletion at that step, before any row goes; the next run finishes it; another business keeps its
//     connections and its secrets
//   * without a secret store a business that has such a connection is refused; one that has none passes
//   * a connection row that comes in after the step (a worker that stood still) stops the deletion at the same step instead of being
//     deleted with its table, and the next run removes it with its secret
//   * after the deletion no secret of the business is left in the store
// Not covered: the other outside steps (test/offboarding-outside.test.ts); the report wording.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import { registerTenantExport } from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FORMAT_VERSION, notExportedIn } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { newSecretRef, type SecretRef } from '../src/platform/secrets/index.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  OffboardingRefused,
  type OutsideSystemStep,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { insertConnection, letters } from './support/ad-connection.ts';
import { SpyStore } from './support/ad-connection-rig.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1616' };
const ADMIN = [
  'export.run',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  'conversations.view',
  'roles.manage',
];
const DAY = 86_400_000;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const STEP = 'ad_result_connections';

const clock = new TestClock('2032-03-01T08:00:00Z');
const keys = testKeys();
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const store = new SpyStore();
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let files: Files;
let dir: string;
let seq = 0;
let realFetch: typeof fetch;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-offboarding-ad-connection-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  api = await startApi(t.db, clock, {
    registry,
    permissions: registerConversationPermissions(platformPermissions()),
    files,
  });
  // nothing leaves the machine: a call to Meta or Google would throw here
  realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
    blocked.push(new URL(url).host);
    throw new Error(`blocked outside request: ${new URL(url).host}`);
  }) as typeof fetch;
}, 120_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});
const blocked: string[] = [];

const steps = (over: Partial<Parameters<typeof offboardingOutsideSteps>[0]> = {}) =>
  offboardingOutsideSteps({
    db: t.db,
    clock,
    registry,
    secrets: store,
    publicBaseUrl: 'https://crm.example.test',
    ...over,
  });
const del = (tenantId: string, outside: OutsideSystemStep[] = steps()) =>
  deleteTenant(t.db, {
    tenantId,
    ...OPS,
    clock,
    files,
    secrets: store,
    outside,
    acceptNotExported: notExportedIn(EXPORT_FORMAT_VERSION).map((c) => c.code),
  });
async function refusedAt(
  p: Promise<unknown>,
): Promise<{ code: string; system: string | undefined; text: string }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OffboardingRefused)
      return { code: e.code, system: e.system, text: `${e.stack} ${JSON.stringify(e)} ${String(e.cause)}` };
    throw e;
  }
  throw new Error('the deletion was not refused');
}

async function drain(): Promise<void> {
  const catalogue = registerConversationPermissions(platformPermissions());
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `ad-connection-offboarding-${pool}`,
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
/** steps 1 to 4 of an offboarding: the admin downloads the manifest and confirms; the clock moves to the end of the wait */
async function toStepFive(tenantId: string): Promise<void> {
  const m = await addStaffMember(t.db, keys, {
    tenantId,
    email: `ad-connection-admin-${++seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, ADMIN);
  const actor = { tenantId, ...OPS, clock };
  await requestOffboarding(t.db, actor);
  await freezeTenant(t.db, actor);
  const { exportId } = await exportForOffboarding(t.db, {
    ...actor,
    adminMembershipId: m.membershipId,
    permissions: registerConversationPermissions(platformPermissions()),
    registry,
  });
  await drain();
  const cookie = await makeSession(t.db, tenantId, m.membershipId, clock.now(), ADMIN);
  const res = await fetch(`${api.base}/v1/exports/${exportId}/files/manifest.json`, {
    ...withSession(cookie),
    redirect: 'manual',
  });
  expect(res.status).toBe(200);
  const digest = createHash('sha256')
    .update(Buffer.from(await res.arrayBuffer()))
    .digest('hex');
  const { waitUntil } = await confirmReceipt(t.db, { ...actor, files, sha256: digest });
  clock.set(new Date(waitUntil.getTime() + DAY / 24));
}

/** a business with a working Meta connection, a swapped-out one, a removed one, a never finished one and a Google one, each with a token */
async function seed(label: string) {
  const { tenantId } = await makeTenant(t.db, label, 'AE');
  const refs: Record<string, string> = {};
  const add = async (name: string, o: Parameters<typeof insertConnection>[2]) => {
    const row = await insertConnection(root, tenantId, o);
    await store.putAt(tenantId, row.secretRef as SecretRef, `tok${letters(30)}`);
    refs[name] = row.secretRef as string;
  };
  await add('active', { platform: 'meta', purpose: 'results', status: 'active' });
  await add('whatsapp', { platform: 'meta', purpose: 'whatsapp', status: 'active' });
  await add('removed', { platform: 'meta', purpose: 'results', status: 'removed' });
  await add('pending', { platform: 'meta', purpose: 'test', status: 'pending' });
  await add('google', { platform: 'google', purpose: 'results', status: 'active' });
  await insertConnection(root, tenantId, { platform: 'meta', purpose: 'test', status: 'needs_token' }); // names nothing
  return { tenantId, refs };
}
const refsOf = async (tenantId: string) =>
  (
    await root.query(
      'select secret_ref from adresult.connection where tenant_id = $1 and secret_ref is not null order by id',
      [tenantId],
    )
  ).rows.map((r) => r.secret_ref as string);
const rowsOf = async (tenantId: string) =>
  Number(
    (await root.query('select count(*)::int as n from adresult.connection where tenant_id = $1', [tenantId]))
      .rows[0].n,
  );
const stateOf = async (tenantId: string) =>
  (await root.query('select state from platform.tenant where id = $1', [tenantId])).rows[0].state as string;
const FAILED = { code: 'outside_failed', system: STEP };

describe('the deletion of a business leaves no token of an ad connection behind', () => {
  it('a store that fails half way stops the deletion before any row goes; the next run finishes; another business keeps its connections and its tokens; nothing is asked of Meta or Google', async () => {
    const a = await seed('Ad connection offboarding A');
    const b = await seed('Ad connection offboarding B');
    expect(store.refs(a.tenantId).sort(), 'planted: the store holds five tokens of A').toEqual(
      Object.values(a.refs).sort(),
    );
    await toStepFive(a.tenantId);
    // the store cannot delete one of them
    const stuck = a.refs.google as string;
    store.before.remove = (ref) =>
      ref === stuck ? Promise.reject(new Error(`store down near ${ref}`)) : undefined;
    const first = await refusedAt(del(a.tenantId));
    expect(first).toMatchObject(FAILED);
    expect(first.text, 'the refusal names no reference').not.toMatch(/sec_[a-z_]+_[0-9a-f]{32}/);
    expect(await stateOf(a.tenantId), 'the deletion has not begun').toBe('offboarding');
    expect(await rowsOf(a.tenantId), 'no row went').toBe(6);
    expect(store.live.has(stuck)).toBe(true);
    // a reference is emptied only after its secret is gone: each of the others is either still there, or gone with its reference emptied
    const left = await refsOf(a.tenantId);
    for (const ref of Object.values(a.refs))
      expect(store.live.has(ref) ? left.includes(ref) : !left.includes(ref), ref).toBe(true);
    expect(left).toContain(stuck);
    // the store is back: the second run finishes
    store.heal();
    const report = await del(a.tenantId);
    expect(report.outside).toMatchObject({ [STEP]: expect.any(Number) });
    expect(await stateOf(a.tenantId)).toBe('deleted');
    expect(await rowsOf(a.tenantId)).toBe(0);
    expect(store.refs(a.tenantId), 'no secret of the business is left').toEqual([]);
    // the other business: rows, references and tokens as they were
    expect(await rowsOf(b.tenantId)).toBe(6);
    expect((await refsOf(b.tenantId)).sort()).toEqual(Object.values(b.refs).sort());
    expect(store.refs(b.tenantId).sort()).toEqual(Object.values(b.refs).sort());
    expect(blocked, 'no call to Meta or Google').toEqual([]);
  }, 120_000);

  it('the secret is deleted but the answer is lost: the row stays with its reference and the next run, finding nothing in the store, finishes', async () => {
    const a = await seed('Ad connection offboarding lost answer');
    await toStepFive(a.tenantId);
    const gone = a.refs.removed as string;
    store.after.remove = (ref) => (ref === gone ? Promise.reject(new Error('no answer')) : undefined);
    expect(await refusedAt(del(a.tenantId))).toMatchObject(FAILED);
    expect(store.live.has(gone), 'the store did its work').toBe(false);
    expect(await refsOf(a.tenantId), 'the row still names it').toContain(gone);
    store.heal();
    await del(a.tenantId);
    expect(await stateOf(a.tenantId)).toBe('deleted');
    expect(store.refs(a.tenantId)).toEqual([]);
  }, 120_000);

  it('without a secret store a business that has such a connection is refused; one that names no secret passes', async () => {
    const a = await seed('Ad connection offboarding no store');
    await expect(
      steps({ secrets: undefined })
        .find((s) => s.system === STEP)
        ?.run(a.tenantId),
    ).rejects.toThrow(/cannot be reached/);
    const { tenantId: none } = await makeTenant(t.db, 'Ad connection offboarding none', 'AE');
    await insertConnection(root, none, { platform: 'google', status: 'needs_token' });
    expect(
      await steps({ secrets: undefined })
        .find((s) => s.system === STEP)
        ?.run(none),
    ).toBe(0);
    // and a business with no connection at all
    const { tenantId: empty } = await makeTenant(t.db, 'Ad connection offboarding empty', 'AE');
    expect(
      await steps({ secrets: undefined })
        .find((s) => s.system === STEP)
        ?.run(empty),
    ).toBe(0);
  });

  it('a connection that comes in after the step is not deleted with its table: the deletion stops at the same step, and the next run removes it with its secret', async () => {
    const a = await seed('Ad connection offboarding late');
    await toStepFive(a.tenantId);
    const ref = newSecretRef('google_ads_refresh');
    const late: OutsideSystemStep = {
      system: 'test_late',
      run: async (id) => {
        // a worker that stood still: it writes after the step ran and before the tables go
        await store.putAt(id, ref, `tok${letters(30)}`);
        await insertConnection(root, id, {
          platform: 'meta',
          purpose: 'whatsapp',
          status: 'pending',
          secretRef: ref,
        });
        return 0;
      },
    };
    expect(await refusedAt(del(a.tenantId, [...steps(), late]))).toMatchObject(FAILED);
    expect(await stateOf(a.tenantId)).toBe('offboarding');
    expect(store.live.has(ref), 'its token is not lost to the table deletion').toBe(true);
    expect(await refsOf(a.tenantId)).toContain(ref);
    await del(a.tenantId);
    expect(await stateOf(a.tenantId)).toBe('deleted');
    expect(store.refs(a.tenantId)).toEqual([]);
  }, 120_000);
});
