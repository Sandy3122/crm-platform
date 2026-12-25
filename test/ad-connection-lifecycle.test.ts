// M16 C0: the life cycle of the ad connections (plan m16-12b-14, "Export, move, restore"): the export (format 15), a move, a restore
// in the same business, and an older export. Model: test/ad-result-lifecycle.test.ts. Real PostgreSQL 18, the real export, move and
// restore on the real files helper. Synthetic data only; time from the TestClock.
//   * the export holds the connections that work or wait for a token (platform, purpose, account, state) and NEVER the reference,
//     the health, the token or a person's sign-in; not the ones that were being made or removed; not another business's
//   * a move and a restore bring every connection back `needs_token` with no reference and no health, never `active`; the old business
//     of a move keeps its own; the person who connected is not carried across a move
//   * a restore never touches a live or a waiting connection of the business (its reference stays), and never makes a second one
//   * a restore or a move makes no event and no work; with an export of format 14 (no such entity) nothing is lost or made
// Not covered: the secret store (test/ad-connection-secrets.test.ts), the offboarding step (test/ad-connection-offboarding.test.ts).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { activeAdConnection } from '../src/modules/adresult/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { insertConnection, insertSignIn } from './support/ad-connection.ts';
import { insertResult, insertSetting, lead, MINUTE, world } from './support/ad-result.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease } from './support/move.ts';

const ENTITY = 'ad_result_connections';
const OPS = { operator: 'ops.handle', ticket: 'OPS-1612' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 7));
const clock = new TestClock('2032-03-01T08:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const catalogue = registerConversationPermissions(platformPermissions());

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-ad-connection-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

async function clinic(label: string) {
  const n = ++seq;
  const tn = await makeTenant(t.db, `Ad connection life ${label} ${n}`, 'AE');
  const member = (
    await addStaffMember(t.db, testKeys(), {
      tenantId: tn.tenantId,
      email: `ad-connection-${n}@example.invalid`,
    })
  ).membershipId;
  await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: member }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  return { ...tn, member };
}
type Clinic = Awaited<ReturnType<typeof clinic>>;

async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `ad-connection-restore-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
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
const enter = (tenantId: string) => startMaintenance(t.db, command(tenantId));
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Ad sharing target ${++seq}`, 'AE');
  await enter(tenantId);
  return tenantId;
}
async function takeExport(c: Clinic): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.member, correlationId: uuidv7() }),
  );
  await drain();
  return id;
}
const manifestOf = async (exportId: string): Promise<ExportManifest> =>
  (await root.query('select manifest from platform.tenant_export where id = $1', [exportId])).rows[0]
    .manifest;
const deps = () => ({ db: t.db, clock, registry, files, batchSize: 2 });
const move = (c: Clinic, exportId: string, to: string) =>
  moveTenant(deps(), {
    fromTenantId: c.tenantId,
    exportId,
    toTenantId: to,
    confirm: true,
    acceptWaiting: false,
    ...OPS,
  });
const restore = (c: Clinic, exportId: string) =>
  restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
async function rewriteExport(c: Clinic, exportId: string, o: { format: number; dropEntities: string[] }) {
  const m = await manifestOf(exportId);
  m.format_version = o.format;
  m.files = m.files.filter((f) => !o.dropEntities.includes(f.entity));
  const key = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
  await files.delete(c.tenantId, key);
  await files.put(c.tenantId, key, Buffer.from(JSON.stringify(m)));
  await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
    exportId,
    JSON.stringify(m),
  ]);
}
/** the moved business with the step of the move that takes late opt-outs over, run */
async function arrived(c: Clinic, exportId: string): Promise<string> {
  const to = await target();
  await move(c, exportId, to);
  await nothingToRelease(t.db, clock, to);
  return to;
}

const dbRows = async (tenantId: string, where = 'true'): Promise<Record<string, unknown>[]> =>
  (
    await root.query(
      `select to_jsonb(x) as r from adresult.connection x where tenant_id = $1 and (${where}) order by platform, purpose, account_id`,
      [tenantId],
    )
  ).rows.map((x: { r: Record<string, unknown> }) => x.r);
const count = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (
    await root.query(`select count(*)::int as n from ${table} where tenant_id = $1 and (${where})`, [
      tenantId,
    ])
  ).rows[0].n;
const exportText = async (c: Clinic, exportId: string, name: string) =>
  (await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, `${name}.jsonl`))).toString(
    'utf8',
  );
const places = (rows: Record<string, unknown>[]) =>
  rows.map((r) => `${r.platform}/${r.purpose}/${r.account_id}/${r.status}`).sort();

interface Planted {
  working: { id: string; secretRef: string | null };
  google: { id: string };
  whatsapp: { id: string };
}
/** a business with a working Meta connection, a Google one waiting for a token, a WhatsApp one, and rows that are not carried */
async function plant(c: Clinic): Promise<Planted> {
  const working = await insertConnection(root, c.tenantId, {
    platform: 'meta',
    purpose: 'results',
    status: 'active',
    connectedBy: c.member,
    health: 'access_expired',
    healthCode: 'token_expired',
  });
  const google = await insertConnection(root, c.tenantId, {
    platform: 'google',
    purpose: 'results',
    status: 'needs_token',
    connectedBy: c.member,
    loginAccountId: '1234567890',
  });
  const whatsapp = await insertConnection(root, c.tenantId, {
    platform: 'meta',
    purpose: 'whatsapp',
    status: 'active',
    connectedBy: c.member,
  });
  // not carried: one that was being made, one that was removed (and still names a token), a Google sign-in in progress
  await insertConnection(root, c.tenantId, { platform: 'meta', purpose: 'test', status: 'pending' });
  await insertConnection(root, c.tenantId, { platform: 'google', purpose: 'test', status: 'removed' }).catch(
    () => undefined,
  );
  await insertSignIn(root, c.tenantId, { memberId: c.member });
  await insertSetting(root, c.tenantId, {
    platform: 'meta',
    mode: 'live',
    liveSince: new Date(clock.now().getTime() - 86_400_000),
  });
  return { working, google, whatsapp };
}

describe('the export', () => {
  it('holds the connections that work or wait for a token, never the reference, the health, a token or a sign-in, and none of another business', async () => {
    const c = await clinic('export');
    const other = await clinic('export other');
    const p = await plant(c);
    await insertConnection(root, other.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'active',
      accountId: '99887766554433',
    });
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(manifest.format_version).toBeGreaterThanOrEqual(15);
    const entry = manifest.files.find((f) => f.entity === ENTITY);
    expect(entry?.rows, 'three connections: working, waiting for a token, WhatsApp').toBe(3);
    const text = await exportText(c, exportId, ENTITY);
    const wrote = text
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(wrote.map((r) => `${r.platform}/${r.purpose}/${r.status}`).sort()).toEqual([
      'google/results/needs_token',
      'meta/results/active',
      'meta/whatsapp/active',
    ]);
    // never in the export: the reference, the health, the check time; no sign-in file
    expect(text).not.toMatch(/secret_ref|sec_[a-z_]+_[0-9a-f]{32}|health|checked_at|token_expired/);
    for (const ref of [p.working.secretRef]) expect(text).not.toContain(ref as string);
    expect(manifest.files.map((f) => f.entity).join(' ')).not.toMatch(/google_sign/);
    // another business's connection is not in this export, and its own export holds it (so the check cannot pass by seeing nothing)
    expect(text).not.toContain('99887766554433');
    const theirs = await takeExport(other);
    expect(await exportText(other, theirs, ENTITY)).toContain('99887766554433');
  }, 240_000);
});

describe('a move', () => {
  it('brings every connection back waiting for a token, with no reference, no health and no person; the platform stays off; the old business keeps its own; no event, no work', async () => {
    const c = await clinic('move');
    const p = await plant(c);
    const before = await dbRows(c.tenantId);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await arrived(c, exportId);

    const moved = await dbRows(to);
    expect(places(moved)).toEqual(
      places(
        (await dbRows(c.tenantId, "status in ('active', 'needs_token')")).map((r) => ({
          ...r,
          status: 'needs_token',
        })),
      ),
    );
    expect(moved).toHaveLength(3);
    for (const r of moved) {
      expect(r.status, 'live never comes back').toBe('needs_token');
      expect(r.secret_ref, 'a token is not carried').toBeNull();
      expect(r.connected_by, 'a staff id of the old business means nothing here').toBeNull();
      expect([r.health, r.health_code]).toEqual(['ok', null]);
      expect(r.checked_at).toBeNull();
    }
    expect(await count('adresult.connection', to, "status in ('active', 'pending')")).toBe(0);
    expect(await t.db.withTenant(to, (tx) => activeAdConnection(tx, 'meta', 'results'))).toBeUndefined();
    expect(await count('adresult.google_sign_in', to), 'a sign-in in progress is not carried').toBe(0);
    expect(await count('adresult.setting', to, "mode <> 'off' or live_since is not null")).toBe(0);
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count('platform.work_item', to, "kind like 'ad_results%'")).toBe(0);
    // the old business keeps what it had, working connection and reference included
    const old = await dbRows(c.tenantId);
    expect(old).toEqual(before);
    expect(old.find((r) => r.id === p.working.id)).toMatchObject({
      status: 'active',
      secret_ref: p.working.secretRef,
    });
  }, 240_000);
});

describe('a restore in the same business', () => {
  const wipeConnections = (tenantId: string) =>
    root.query('delete from adresult.connection where tenant_id = $1', [tenantId]);

  it('after a disaster every connection comes back waiting for a token, never live; no token, no person; a second restore changes nothing', async () => {
    const c = await clinic('restore');
    await plant(c);
    const exportId = await takeExport(c);
    const wasHeld = await dbRows(c.tenantId, "status in ('active', 'needs_token')");
    await wipeConnections(c.tenantId);
    await enter(c.tenantId);
    const report = await restore(c, exportId);
    expect(report.perEntity[ENTITY], 'the three came back').toBe(3);
    expect(report.leftOut[ENTITY] ?? 0).toBe(0);
    expect(report.attention.ad_connection_kept, 'nothing was kept out').toBeUndefined();
    expect(report.missingReferences[ENTITY] ?? 0).toBe(0);
    const back = await dbRows(c.tenantId);
    expect(places(back)).toEqual(places(wasHeld.map((r) => ({ ...r, status: 'needs_token' }))));
    expect(back).toHaveLength(3);
    for (const r of back) {
      expect(r.status).toBe('needs_token');
      expect(r.secret_ref).toBeNull();
      expect([r.health, r.health_code, r.checked_at]).toEqual(['ok', null, null]);
    }
    expect(await count('adresult.connection', c.tenantId, "status <> 'needs_token'")).toBe(0);
    expect(
      await t.db.withTenant(c.tenantId, (tx) => activeAdConnection(tx, 'meta', 'results')),
    ).toBeUndefined();
    // the platform's mode is off again (going live is a new choice), and a restore makes no event or work
    expect(await count('adresult.setting', c.tenantId, "mode <> 'off' or live_since is not null")).toBe(0);
    expect(await count('platform.work_item', c.tenantId, "kind like 'ad_results%'")).toBe(0);
    const once = await dbRows(c.tenantId);
    const again = await restore(c, exportId);
    expect(await dbRows(c.tenantId)).toEqual(once);
    // a second run finds its own rows: they are "already here", not left out and not "missing a reference"
    expect(again.alreadyPresent[ENTITY]).toBe(3);
    expect(again.leftOut[ENTITY] ?? 0).toBe(0);
    expect(again.missingReferences[ENTITY] ?? 0).toBe(0);
  }, 240_000);

  it('a connection the business holds is left as it is, reference included, and no second one is made for its place; a place with only a removed row gets its waiting connection', async () => {
    const c = await clinic('keeps');
    const p = await plant(c);
    const exportId = await takeExport(c);
    clock.advance(60_000);
    // after the export: the working Meta connection was swapped for a newer one (new id, new account, new reference), the Google
    // one is gone, and the WhatsApp one was removed
    await wipeConnections(c.tenantId);
    const newer = await insertConnection(root, c.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'active',
      connectedBy: c.member,
    });
    const waiting = await insertConnection(root, c.tenantId, {
      platform: 'meta',
      purpose: 'whatsapp',
      status: 'pending',
    });
    const removed = await insertConnection(root, c.tenantId, {
      platform: 'google',
      purpose: 'results',
      status: 'removed',
    });
    const was = await dbRows(c.tenantId);
    await enter(c.tenantId);
    const report = await restore(c, exportId);
    // the two that were left out because the place already has one say so as "left out" (the live state wins), never as a missing
    // reference; the third (a place with only a removed row) came in
    expect(report.leftOut[ENTITY], 'left out because one exists').toBe(2);
    expect(report.missingReferences[ENTITY] ?? 0).toBe(0);
    expect(report.perEntity[ENTITY]).toBe(1);
    // in its own words: a code with the count and the ids of the rows that were kept out, not a line of prose
    const kept = report.attention.ad_connection_kept;
    expect(kept?.count).toBe(2);
    expect([...(kept?.ids ?? [])].sort()).toEqual([p.working.id, p.whatsapp.id].sort());
    const now = await dbRows(c.tenantId);
    // the live one and the one being made are exactly as they were
    expect(now.find((r) => r.id === newer.id)).toEqual(was.find((r) => r.id === newer.id));
    expect(now.find((r) => r.id === newer.id)).toMatchObject({
      status: 'active',
      secret_ref: newer.secretRef,
    });
    expect(now.find((r) => r.id === waiting.id)).toEqual(was.find((r) => r.id === waiting.id));
    expect(
      await count(
        'adresult.connection',
        c.tenantId,
        "platform = 'meta' and purpose = 'results' and status <> 'removed'",
      ),
      'no second one beside the live one',
    ).toBe(1);
    expect(
      await count(
        'adresult.connection',
        c.tenantId,
        "platform = 'meta' and purpose = 'whatsapp' and status <> 'removed'",
      ),
    ).toBe(1);
    // the place that only had a removed row gets its waiting connection (the removed one stays as it is)
    expect(now.find((r) => r.id === removed.id)).toEqual(was.find((r) => r.id === removed.id));
    expect(
      await count(
        'adresult.connection',
        c.tenantId,
        "platform = 'google' and purpose = 'results' and status = 'needs_token' and secret_ref is null",
      ),
    ).toBe(1);
    // the exported working connection (id of the old one) did not come back as live
    expect(now.find((r) => r.id === p.working.id)).toBeUndefined();
    expect(await count('adresult.connection', c.tenantId, "status = 'active'")).toBe(1);
  }, 240_000);

  it('an export of format 14 (without the connections) restores and changes no connection of the business', async () => {
    const c = await clinic('older');
    await plant(c);
    const exportId = await takeExport(c);
    await rewriteExport(c, exportId, { format: 14, dropEntities: [ENTITY] });
    const before = await dbRows(c.tenantId);
    await enter(c.tenantId);
    await restore(c, exportId);
    expect(await dbRows(c.tenantId), 'every connection as it was, the live one too').toEqual(before);
    expect(
      await count('adresult.connection', c.tenantId, "status = 'active' and secret_ref is not null"),
    ).toBe(2);
  }, 240_000);
});

describe('a restore ends the sends that were in the air, with the connection', () => {
  async function sends(c: Clinic) {
    const w = await world(t, root, clock, registry, c);
    await insertSetting(root, c.tenantId, {
      platform: 'meta',
      mode: 'live',
      liveSince: new Date(clock.now().getTime() - 86_400_000),
    });
    await insertConnection(root, c.tenantId, {
      platform: 'meta',
      purpose: 'results',
      status: 'active',
      connectedBy: c.member,
    });
    const at = (m: number) => new Date(clock.now().getTime() + m * MINUTE);
    const leadId = async () => (await lead(t, clock, registry, w)).id;
    const ids = {
      sending: await insertResult(root, c.tenantId, {
        inquiryId: await leadId(),
        target: 'Lead',
        state: 'sending',
        attempts: 1,
        firstAttemptAt: at(-1),
        requestId: 'req-synthetic-restore',
        leaseUntil: at(5),
      }),
      tried: await insertResult(root, c.tenantId, {
        inquiryId: await leadId(),
        target: 'Contacted',
        state: 'waiting',
        attempts: 2,
        firstAttemptAt: at(-30),
        nextAttemptAt: at(10),
      }),
      fresh: await insertResult(root, c.tenantId, {
        inquiryId: await leadId(),
        target: 'Won',
        state: 'waiting',
        nextAttemptAt: at(10),
      }),
    };
    return ids;
  }
  const look = async (id: string) =>
    (
      await root.query(
        'select state, reason, lease_until, next_attempt_at from adresult.ad_result where id = $1',
        [id],
      )
    ).rows[0];
  const expectEnded = async (ids: Awaited<ReturnType<typeof sends>>, how: string) => {
    for (const name of ['sending', 'tried'] as const) {
      const r = await look(ids[name]);
      expect([r.state, r.reason], `${how}: ${name}`).toEqual(['unknown', 'restored']);
      expect([r.lease_until, r.next_attempt_at], `${how}: ${name} has no lease and nothing due`).toEqual([
        null,
        null,
      ]);
    }
    const f = await look(ids.fresh);
    expect([f.state, f.reason, f.next_attempt_at], `${how}: never tried`).toEqual([
      'not_sent',
      'restored',
      null,
    ]);
  };

  it('rows the business still holds: one being sent or tried before ends unknown, one never tried ends not_sent, no lease; its working connection is left alone', async () => {
    const c = await clinic('sends held');
    const ids = await sends(c);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    await restore(c, exportId);
    await expectEnded(ids, 'held');
    // the working connection the business holds is not touched by a restore (it was not exported over it either)
    expect(
      await count('adresult.connection', c.tenantId, "status = 'active' and secret_ref is not null"),
    ).toBe(1);
    // and the platform is off with nothing due or waiting to go out
    expect(await count('adresult.setting', c.tenantId, "mode <> 'off' or live_since is not null")).toBe(0);
    expect(await count('adresult.ad_result', c.tenantId, "state in ('waiting', 'sending', 'checking')")).toBe(
      0,
    );
    expect(
      await count('adresult.ad_result', c.tenantId, 'lease_until is not null or next_attempt_at is not null'),
    ).toBe(0);
    expect(await count('platform.work_item', c.tenantId, "kind like 'ad_results%'")).toBe(0);
  }, 240_000);

  it('rows that came back from the export: the same ending', async () => {
    const c = await clinic('sends loaded');
    const ids = await sends(c);
    const exportId = await takeExport(c);
    await root.query('delete from adresult.ad_result where tenant_id = $1', [c.tenantId]);
    await root.query('delete from adresult.connection where tenant_id = $1', [c.tenantId]);
    await enter(c.tenantId);
    await restore(c, exportId);
    await expectEnded(ids, 'loaded');
    expect(await count('adresult.connection', c.tenantId, "status = 'needs_token'")).toBe(1);
  }, 240_000);
});
