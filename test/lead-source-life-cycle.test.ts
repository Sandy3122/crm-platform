// M16-05 part 05a: what happens to a lead source when its business is exported, restored, moved and deleted. Criterion of the task:
// "Restore and move bring the source back paused, without its secret." Plus the plan ("Export, restore, move, erasure, deletion"):
// the address (public id), the Location, the category, the id field and the field map come back; the secret, the test values and the
// marks do not; an export from before this part still loads; deleting a business leaves no key row, no secret and no source.
// Real PostgreSQL 18, the real export, move, restore and deletion; synthetic data; the TestClock. Written before the code, from the plan.
//   Assumed: the export carries the table inbound.lead_source (the test finds its entity by the table name, not by a guessed code),
//   and the manifest format is 10 or later. Not tried here: the export format numbers (test/offboarding.test.ts, EXPORTED_SINCE).
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import {
  EXPORT_SOURCES,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  EXPORT_FORMAT_VERSION,
  type ExportManifest,
  NOT_EXPORTED,
  requestExport,
} from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createHostedForm } from '../src/platform/inbound/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { restoreTenant } from '../src/platform/restore/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore, isStored, type SecretRef } from '../src/platform/secrets/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { addSource, insertText, keyText, publicId } from './support/lead-source.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1605' };
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const PERMISSIONS = [
  'export.run',
  'health_data.view',
  'sensitive_data.view',
  'revenue.view',
  'conversations.view',
  'roles.manage',
];
const CANARY = 'canary-test-value-0b1d7c';
const clock = new TestClock('2026-12-24T09:00:00Z');
const { registry } = buildRuntime(clock);
const catalogue = registerConversationPermissions(platformPermissions());
const secrets = new InMemorySecretStore();
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let api: ApiHarness;
let seq = 0;

const sourceEntity = (): string => {
  const e = EXPORT_SOURCES.find((s) => s.table === 'inbound.lead_source')?.entity;
  if (!e) throw new Error('no export source carries inbound.lead_source');
  return e;
};
const entityOf = (table: string): string => {
  const e = EXPORT_SOURCES.find((s) => s.table === table)?.entity;
  if (!e) throw new Error(`no export source carries ${table}`);
  return e;
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica'); // plays the disaster that deletes rows
  dir = mkdtempSync(join(tmpdir(), 'crm-lead-source-life-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
  api = await startApi(t.db, clock, { registry, permissions: catalogue, files });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- a business with two sources -------------------------------------------------------------------------------------------
interface Clinic {
  tenantId: string;
  loc: string;
  member: string;
  /** active, with a current key, test values, marks, two map rows and one unmapped answer */
  a: { id: string; publicId: string; secretRef: string; secret: string; entry: string };
  /** testing, no key */
  b: { id: string; publicId: string };
  hostedForm: string;
}
async function clinic(label: string): Promise<Clinic> {
  const n = ++seq;
  const tenant = await makeTenant(t.db, `Lead source life ${label} ${n}`, 'AE');
  const { tenantId } = tenant;
  const loc = tenant.locationIds[0] as string;
  const member = (await addStaffMember(t.db, testKeys(), { tenantId, email: `life-${n}@example.invalid` }))
    .membershipId;
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: member }, PERMISSIONS);
  const a = await addSource(root, tenantId, loc, {
    tag: `lifea${n}`,
    status: 'active',
    over: {
      source_category: 'referral',
      id_path: 'order.id',
      rate_limit_per_minute: 1200,
      test_values: { 'contact.email': CANARY },
      test_at: clock.now(),
      tests_received: 3,
      last_received_at: clock.now(),
      last_refused_at: clock.now(),
      last_refused_code: 'paused',
    },
  });
  const b = await addSource(root, tenantId, loc, { tag: `lifeb${n}`, status: 'testing' });
  const keyId = uuidv7();
  const secretRef = `sec_webhook_key_${keyId.replaceAll('-', '')}`;
  const secret = `whsec_${randomBytes(32).toString('base64')}`;
  await root.query(keyText(tenantId, { id: keyId, source: a.id }));
  await secrets.putAt(tenantId, secretRef as SecretRef, secret);
  for (const [field, kind, target] of [
    ['contact.email', 'contact', { field: 'email' }],
    ['page.url', 'visit', { to: 'page' }],
  ] as const)
    await root.query(
      insertText('inbound.form_field_map', {
        tenant_id: tenantId,
        id: uuidv7(),
        lead_source_id: a.id,
        form_id: a.id,
        field_key: field,
        kind,
        target,
      }),
    );
  const entry = uuidv7();
  await root.query(
    insertText('inbound.inbox', {
      tenant_id: tenantId,
      id: entry,
      lead_source_id: a.id,
      system: 'lead_webhook',
      vendor_event_id: `life-${entry}`,
      event_type: 'lead',
      source: 'webhook',
      // received before the export was asked for: a delivery that came after it is, rightly, an entry left behind by a move
      received_at: new Date(clock.now().getTime() - 3_600_000),
      processed: true,
      processed_at: new Date(clock.now().getTime() - 3_000_000),
      lead_outcome: 'created',
    }),
  );
  await root.query(
    insertText('inbound.unmapped_answer', {
      tenant_id: tenantId,
      id: uuidv7(),
      lead_source_id: a.id,
      form_id: a.id,
      field_key: 'note',
      reason: 'no_mapping',
      inbox_id: entry,
    }),
  );
  // an older kind of owner beside it, so an older export has something to load
  const hostedForm = await t.db.withTenant(tenantId, (tx) =>
    createHostedForm(tx, { formKey: publicId(`lifeform${n}`), allowedOrigins: ['https://life.example.com'] }),
  );
  await root.query(
    insertText('inbound.form_field_map', {
      tenant_id: tenantId,
      id: uuidv7(),
      hosted_form_id: hostedForm,
      form_id: 'form-a',
      field_key: 'email',
      kind: 'contact',
      target: { field: 'email' },
    }),
  );
  return {
    tenantId,
    loc,
    member,
    a: { ...a, secretRef, secret, entry },
    b,
    hostedForm,
  };
}

// ---- the engine ----------------------------------------------------------------------------------------------------------
async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `life-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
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
const enter = (tenantId: string) =>
  startMaintenance(t.db, { tenantId, reason: 'move', ...OPS, clock, registry });
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Lead source life target ${++seq}`, 'AE');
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
    acceptWaiting: false,
    fromTenantId: c.tenantId,
    exportId,
    toTenantId: to,
    confirm: true,
    ...OPS,
  });
const restore = (c: Clinic, exportId: string) =>
  restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
/** nothing kept: null, or an empty object (the plan does not say which one a new row holds) */
const isEmpty = (v: unknown) =>
  v === null || v === undefined || (typeof v === 'object' && Object.keys(v as object).length === 0);
const rows = async (sql: string, ...params: unknown[]) => (await root.query(sql, params)).rows;
const count = async (table: string, tenantId: string, where = 'true') =>
  (await rows(`select count(*)::int as n from ${table} where tenant_id = $1 and (${where})`, tenantId))[0]
    .n as number;
const sourcesOf = (tenantId: string) =>
  rows(
    `select id, public_id, name, status, location_id, source_category, id_path, test_values, test_fields, test_at,
            tests_received, last_received_at, last_refused_at, last_refused_code
       from inbound.lead_source where tenant_id = $1 order by public_id`,
    tenantId,
  );
const keysOf = (tenantId: string) => count('platform.webhook_key', tenantId, 'lead_source_id is not null');

// ============================================================================================================================
describe('the export of a business with lead sources', () => {
  it('holds the address, the Location, the category, the id field and the map; never the secret, the test values, the marks or an unprocessed body', async () => {
    const c = await clinic('export');
    const exportId = await takeExport(c);
    const m = await manifestOf(exportId);
    expect(m.format_version).toBeGreaterThanOrEqual(10);
    expect(m.format_version).toBe(EXPORT_FORMAT_VERSION);
    const fileOf = (entity: string) => m.files.find((f) => f.entity === entity);
    expect(fileOf(sourceEntity())?.rows).toBe(2);
    expect(fileOf(entityOf('inbound.form_field_map'))?.rows).toBe(3); // two of the source, one of the hosted form
    expect(fileOf(entityOf('inbound.unmapped_answer'))?.rows).toBe(1);

    const body = async (entity: string) => {
      const key = await exportFileKey(files, c.tenantId, exportId, fileOf(entity)?.name as string);
      return (await files.get(c.tenantId, key)).toString('utf8');
    };
    const exported = (await body(sourceEntity()))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const one = exported.find((r) => r.id === c.a.id) as Record<string, unknown>;
    expect(one).toMatchObject({
      public_id: c.a.publicId,
      location_id: c.loc,
      source_category: 'referral',
      id_path: 'order.id',
    });
    for (const column of [
      'test_values',
      'test_fields',
      'test_at',
      'tests_received',
      'last_received_at',
      'last_refused_at',
      'last_refused_code',
    ])
      expect(Object.keys(one), `the export must not carry ${column}`).not.toContain(column);

    // nothing of the secret or of a test is in ANY file of the export (the audit log is in it too)
    let all = '';
    for (const f of m.files) all += await body(f.entity);
    for (const never of [CANARY, c.a.secret, c.a.secretRef]) expect(all, never).not.toContain(never);
    // control: the files are not empty, the address of the source is in them
    expect(all).toContain(c.a.publicId);
  }, 120_000);
});

describe('a move', () => {
  it('brings each source back paused, without a key, with its address, Location, category, id field and map; nothing of the tests; the other business is untouched', async () => {
    const c = await clinic('move');
    const other = await clinic('bystander');
    const bystander = { sources: await sourcesOf(other.tenantId), keys: await keysOf(other.tenantId) };
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.missingReferences[sourceEntity()] ?? 0).toBe(0);
    expect(report.perEntity[sourceEntity()]).toBe(2);

    const moved = await sourcesOf(to);
    expect(moved.map((r) => r.public_id).sort()).toEqual([c.a.publicId, c.b.publicId].sort());
    expect(moved.map((r) => r.status)).toEqual(['paused', 'paused']);
    const a = moved.find((r) => r.public_id === c.a.publicId);
    expect(a).toMatchObject({
      id: c.a.id,
      name: expect.any(String),
      location_id: c.loc,
      source_category: 'referral',
      id_path: 'order.id',
      test_at: null,
      last_received_at: null,
      last_refused_at: null,
      last_refused_code: null,
    });
    expect(a?.tests_received ?? 0).toBe(0);
    for (const v of [a?.test_values, a?.test_fields])
      expect(isEmpty(v), 'a test is not carried over').toBe(true);
    expect(await keysOf(to), 'no key comes with a move').toBe(0);
    // the address and the map stay: the same path, the same fields, with the id of the source as their form
    const maps = await rows(
      `select field_key, kind, form_id, route_id, hosted_form_id from inbound.form_field_map
        where tenant_id = $1 and lead_source_id = $2 order by field_key`,
      to,
      c.a.id,
    );
    expect(maps).toEqual([
      { field_key: 'contact.email', kind: 'contact', form_id: c.a.id, route_id: null, hosted_form_id: null },
      { field_key: 'page.url', kind: 'visit', form_id: c.a.id, route_id: null, hosted_form_id: null },
    ]);
    expect(await count('inbound.unmapped_answer', to, `lead_source_id = '${c.a.id}'`)).toBe(1);
    // the entry the answer belongs to comes back closed, with an outcome: no entry of a source is ever processed without one
    expect(
      await rows(
        `select processed, lead_outcome, source, event_type from inbound.inbox where tenant_id = $1 and lead_source_id = $2`,
        to,
        c.a.id,
      ),
    ).toEqual([
      { processed: true, lead_outcome: expect.any(String), source: 'webhook', event_type: 'history' },
    ]);
    // a move starts nothing and publishes nothing; the other business is as it was
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count('inbound.message_outbox', to)).toBe(0);
    expect(await count('inbound.inbox', to, `not processed`)).toBe(0);
    expect({ sources: await sourcesOf(other.tenantId), keys: await keysOf(other.tenantId) }).toEqual(
      bystander,
    );
    expect(bystander.keys).toBe(1);
    expect(await isStored(secrets, other.a.secretRef as SecretRef)).toBe(true);
  }, 180_000);
});

describe('a restore in place', () => {
  it('a lost source comes back paused and without a key; a source that is still there stays as it is, with its key; a second restore changes nothing', async () => {
    const c = await clinic('place');
    const exportId = await takeExport(c);
    const before = await sourcesOf(c.tenantId);
    // the disaster takes source A with its key, its map and its answers; B is untouched
    for (const [table, where] of [
      ['platform.webhook_key', `lead_source_id = '${c.a.id}'`],
      ['inbound.unmapped_answer', `lead_source_id = '${c.a.id}'`],
      ['inbound.form_field_map', `lead_source_id = '${c.a.id}'`],
      ['inbound.inbox', `lead_source_id = '${c.a.id}'`],
      ['inbound.lead_source', `id = '${c.a.id}'`],
    ])
      await wipe.query(`delete from ${table} where tenant_id = $1 and ${where}`, [c.tenantId]);
    // B changed meanwhile: the live row wins over the export
    await root.query(
      `update inbound.lead_source set name = 'Renamed live', status = 'active' where id = $1`,
      [c.b.id],
    );
    await enter(c.tenantId);
    await restore(c, exportId);
    const now = await sourcesOf(c.tenantId);
    const a = now.find((r) => r.id === c.a.id);
    expect(a).toMatchObject({
      public_id: c.a.publicId,
      status: 'paused',
      location_id: c.loc,
      id_path: 'order.id',
    });
    expect(isEmpty(a?.test_values)).toBe(true);
    expect(now.find((r) => r.id === c.b.id)).toMatchObject({ name: 'Renamed live', status: 'active' });
    expect(before).toHaveLength(2);
    expect(await keysOf(c.tenantId), 'the restored source has no key; nothing else had one').toBe(0);
    expect(await count('inbound.form_field_map', c.tenantId, `lead_source_id = '${c.a.id}'`)).toBe(2);
    const after = await sourcesOf(c.tenantId);
    await restore(c, exportId);
    expect(await sourcesOf(c.tenantId)).toEqual(after);
  }, 180_000);
});

describe('an export from before this part', () => {
  it('still loads: it holds no sources and its maps have no source column; the maps of the hosted form arrive, and nothing of a source appears', async () => {
    const c = await clinic('older');
    const exportId = await takeExport(c);
    const m = await manifestOf(exportId);
    const mapsEntity = entityOf('inbound.form_field_map');
    const answersEntity = entityOf('inbound.unmapped_answer');
    // the file of the older format: no source group, and no row or column that names a source
    for (const entity of [mapsEntity, answersEntity]) {
      const f = m.files.find((x) => x.entity === entity);
      const key = await exportFileKey(files, c.tenantId, exportId, f?.name as string);
      const text = (await files.get(c.tenantId, key)).toString('utf8');
      const older = text
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((r) => r.lead_source_id == null)
        .map((r) => {
          const { lead_source_id: _gone, ...rest } = r;
          return JSON.stringify(rest);
        });
      const body = older.length > 0 ? `${older.join('\n')}\n` : '';
      await files.delete(c.tenantId, key);
      await files.put(c.tenantId, key, Buffer.from(body));
      if (f) {
        f.rows = older.length;
        f.bytes = Buffer.byteLength(body);
        f.sha256 = createHash('sha256').update(body).digest('hex');
      }
    }
    m.format_version = EXPORT_FORMAT_VERSION - 1;
    m.files = m.files.filter((f) => f.entity !== sourceEntity());
    const manifestKey = await exportFileKey(files, c.tenantId, exportId, 'manifest.json');
    await files.delete(c.tenantId, manifestKey);
    await files.put(c.tenantId, manifestKey, Buffer.from(JSON.stringify(m)));
    await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
      exportId,
      JSON.stringify(m),
    ]);

    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.notInExport).toContain(sourceEntity());
    expect(await count('inbound.lead_source', to)).toBe(0);
    expect(await count('inbound.form_field_map', to, 'lead_source_id is not null')).toBe(0);
    expect(await count('inbound.form_field_map', to, 'hosted_form_id is not null')).toBe(1);
    expect(await keysOf(to)).toBe(0);
  }, 180_000);
});

describe('deleting a business', () => {
  it('leaves no source, no key row, no map row, no entry and no secret of it; the other business keeps all of its own', async () => {
    const gone = await clinic('delete');
    const stays = await clinic('delete bystander');
    expect(await isStored(secrets, gone.a.secretRef as SecretRef)).toBe(true);
    const actor = { tenantId: gone.tenantId, ...OPS, clock };
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    const { exportId } = await exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: gone.member,
      permissions: catalogue,
      registry,
    });
    await drain();
    const cookie = await makeSession(t.db, gone.tenantId, gone.member, clock.now(), PERMISSIONS);
    const res = await fetch(`${api.base}/v1/exports/${exportId}/files/manifest.json`, {
      ...withSession(cookie),
      redirect: 'manual',
    });
    expect(res.status).toBe(200);
    const digest = createHash('sha256')
      .update(Buffer.from(await res.arrayBuffer()))
      .digest('hex');
    const { waitUntil } = await confirmReceipt(t.db, { ...actor, files, sha256: digest });
    clock.advance(waitUntil.getTime() - clock.now().getTime() + 1000);
    await deleteTenant(t.db, {
      ...actor,
      files,
      secrets,
      outside: offboardingOutsideSteps({ db: t.db, clock, registry: new WorkRegistry(), secrets }),
      acceptNotExported: NOT_EXPORTED.map((x) => x.code),
    });
    for (const table of [
      'inbound.lead_source',
      'platform.webhook_key',
      'inbound.form_field_map',
      'inbound.unmapped_answer',
      'inbound.inbox',
    ])
      expect(await count(table, gone.tenantId), table).toBe(0);
    expect(await isStored(secrets, gone.a.secretRef as SecretRef)).toBe(false);
    // the other business: its two sources, its key and its secret
    expect(await count('inbound.lead_source', stays.tenantId)).toBe(2);
    expect(await keysOf(stays.tenantId)).toBe(1);
    expect(await isStored(secrets, stays.a.secretRef as SecretRef)).toBe(true);
  }, 180_000);
});
