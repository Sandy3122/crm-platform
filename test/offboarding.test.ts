// M11-14 (PADR-031 steps 1-5, PADR-045, 048, 081, 097): offboarding with the human gate. Written from the task's criteria
// (docs/build/TASKS-M11.md, M11-14) and the plan with its amendments (.orchestration/M11-14/03-plan.md) BEFORE the code.
// Real PostgreSQL 18, the real work queue, the real files helper on a temporary folder, HTTP through the real server,
// the platform clock (TestClock), synthetic data only.
//
// Criteria:
//   1. each step refuses to run out of order or (step 5) before the wait ends
//   2. a crash half way through step 5 and a re-run finish with the same end state
//   3. after step 5 no table holding that tenant's rows (every foreign key to platform.tenant in pg_constraint, and every
//      table with tenant_id) has a row of it except the kept list; the id cannot be provisioned again; another tenant's
//      data is untouched
//   4. an inbound webhook for the deleted tenant is parked, not processed
// plus the plan's amendments: a retention hold blocks steps 1 and 5; while offboarding an admin may read and download the
// export and nothing else; a work kind without runs_when_offboarding is not claimed; the tombstone refuses restore, move
// and provisioning --resume and answers like an unknown tenant.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import { assertResumable } from '../src/app/provision.ts';
import { EXPORT_SOURCES, registerTenantExport } from '../src/app/tenant-export.ts';
import { createContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  EXPORT_FORMAT_VERSION,
  EXPORTED_SINCE,
  type ExportManifest,
  NOT_CLINIC_COLUMNS,
  NOT_CLINIC_RECORDS,
  NOT_EXPORTED,
  type NotExportedCategory,
  notExportedIn,
} from '../src/platform/export/index.ts';
import { createFiles, type Files, FilesError } from '../src/platform/files/index.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { connectRoute } from '../src/platform/inbound/index.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { moveTenant, restoreTenant } from '../src/platform/restore/index.ts';
import { addErasureCopies } from '../src/platform/retention/copied.ts';
import { placeHold, releaseHold } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { reactivate } from '../src/platform/tenancy/lifecycle.ts';
import { claimMoveTarget, markMovedOut } from '../src/platform/tenancy/moved-out.ts';
import {
  confirmReceipt,
  deleteTenant,
  deletionOrder,
  exportForOffboarding,
  freezeTenant,
  KEPT_TABLES,
  notInConfirmedExport,
  OFFBOARDING_WAIT_DAYS,
  type OffboardingRefusal,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { removeUnusedIdentities } from '../src/platform/tenancy/unused-identities.ts';
import { claim, enqueue, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { MARKET_AE, MARKET_IN, seedDemo } from '../tools/dev/seed.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { registerClient } from './support/service-client.ts';

/** FROZEN: what an export of format 1 holds. Never add to it: what joins later goes into EXPORTED_SINCE. */
const FORMAT_ONE = [
  'company.company',
  'company.company_contact',
  'contact.consent',
  'contact.contact',
  'contact.contact_point',
  'contact.contact_point_link',
  'contact.contact_tag',
  'contact.external_ref',
  'contact.relationship',
  'contact.tag_definition',
  'conversation.conversation',
  'deal.deal',
  'deal.deal_party',
  'deal.product',
  'iam.membership',
  'iam.role',
  'iam.role_assignment',
  'iam.role_permission',
  'iam.service_client',
  'inbound.whatsapp_connection',
  'inquiry.inquiry',
  'inquiry.lost_reason',
  'inquiry.referrer',
  'inquiry.source',
  'inquiry.stage',
  'inquiry.stage_change',
  'platform.audit_log',
  'platform.bookable_resource',
  'platform.booking',
  'platform.booking_attendee',
  'platform.booking_external_link',
  'platform.booking_service',
  'platform.field_definition',
  'platform.location',
  'task.task',
];
const FORMAT_ONE_COLUMNS = 327;
const DAY = 86_400_000;
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const FULL = ['export.run', 'health_data.view', 'sensitive_data.view', 'revenue.view', 'conversations.view'];
const ADMIN = [...FULL, 'roles.manage'];
const SECRET = 'test-app-secret-offboarding-not-real';
const OPS = { operator: 'ops.handle', ticket: 'OPS-1414' };

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let api: ApiHarness;
let files: Files;
let dir: string;
const clock = new TestClock('2026-12-22T09:00:00Z');
const keys: IdentityKeys = testKeys();
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const secrets = new InMemorySecretStore();
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-offboarding-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files });
  api = await startApi(t.db, clock, {
    registry,
    permissions: catalogue,
    files,
    webhooks: { appSecret: SECRET },
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

// ---- helpers ----------------------------------------------------------------------------------------------------------
async function addMember(tenantId: string, label: string, perms: string[], email?: string) {
  const m = await addStaffMember(t.db, keys, {
    tenantId,
    email: email ?? `${label}-${++seq}@example.invalid`,
  });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms);
  const cookie = () => makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
  return { ...m, cookie };
}

async function drain(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const rounds = await Promise.all(
      POOLS.map((pool) =>
        new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `offboarding-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, membershipId, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce(),
      ),
    );
    if (rounds.every((n) => n.length === 0)) return;
  }
  throw new Error('queue did not drain');
}

const refusal = async (p: Promise<unknown>): Promise<OffboardingRefusal | 'none'> => {
  try {
    await p;
    return 'none';
  } catch (e) {
    const code = (e as { code?: unknown; name?: string }).code;
    if ((e as Error).name === 'OffboardingRefused') return code as OffboardingRefusal;
    throw e;
  }
};

const getExport = (cookie: string, id: string) =>
  fetch(`${api.base}/v1/exports/${id}`, { ...withSession(cookie), redirect: 'manual' });
const download = (cookie: string, id: string, name: string) =>
  fetch(`${api.base}/v1/exports/${id}/files/${name}`, { ...withSession(cookie), redirect: 'manual' });
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/** Makes a written export look like one of format 1 (made before M12-03): fewer files, the old number. */
async function asFormatOne(tenantId: string, exportId: string): Promise<void> {
  const key = await exportFileKey(files, tenantId, exportId, 'manifest.json');
  const m = JSON.parse((await files.get(tenantId, key)).toString('utf8')) as ExportManifest;
  const later = EXPORTED_SINCE.flatMap((c) => [...c.tables]);
  const gone = EXPORT_SOURCES.filter((s) => s.table && later.includes(s.table)).map((s) => s.entity);
  m.format_version = 1;
  m.files = m.files.filter((f) => !gone.includes(f.entity));
  await files.delete(tenantId, key);
  await files.put(tenantId, key, Buffer.from(JSON.stringify(m)));
  await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
    exportId,
    JSON.stringify(m),
  ]);
}

/** Steps 1-4 for a tenant, with the admin downloading the manifest through the API (the file gate). */
async function toStepFour(
  tenantId: string,
  admin: { membershipId: string; cookie(): Promise<string> },
  written: (tenantId: string, exportId: string) => Promise<void> = async () => {},
) {
  const actor = { tenantId, ...OPS, clock };
  await requestOffboarding(t.db, actor);
  await freezeTenant(t.db, actor);
  const { exportId } = await exportForOffboarding(t.db, {
    ...actor,
    adminMembershipId: admin.membershipId,
    permissions: catalogue,
    registry,
  });
  await drain();
  await written(tenantId, exportId);
  const cookie = await admin.cookie();
  const res = await download(cookie, exportId, 'manifest.json');
  expect(res.status).toBe(200);
  const digest = sha256(Buffer.from(await res.arrayBuffer()));
  const { waitUntil } = await confirmReceipt(t.db, { ...actor, files, sha256: digest });
  return { exportId, cookie, waitUntil, digest };
}

const outside = () => offboardingOutsideSteps({ db: t.db, clock, registry: new WorkRegistry(), secrets });

/** Rows of `tenantId` in every table with a tenant_id column (as the superuser, outside row level security). */
async function rowsByTable(tenantId: string): Promise<Record<string, number>> {
  const tables = (
    await root.query<{ name: string }>(
      `select quote_ident(n.nspname) || '.' || quote_ident(c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'graphile_migrate')
          and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id'
                       and not a.attisdropped)
        order by 1`,
    )
  ).rows;
  const out: Record<string, number> = {};
  for (const { name } of tables) {
    const n = Number(
      (await root.query(`select count(*) as n from ${name} where tenant_id = $1`, [tenantId])).rows[0].n,
    );
    if (n > 0) out[name] = n;
  }
  return out;
}

/** Rows referring to `tenantId` through each foreign key to platform.tenant (pg_constraint), by table.column. */
async function rowsByTenantForeignKey(tenantId: string): Promise<Record<string, number>> {
  const fks = (
    await root.query<{ tbl: string; col: string }>(
      `select k.conrelid::regclass::text as tbl, a.attname as col
         from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
        where k.contype = 'f' and k.confrelid = 'platform.tenant'::regclass and array_length(k.conkey, 1) = 1
        order by 1, 2`,
    )
  ).rows;
  expect(fks.length).toBeGreaterThan(100); // the walk really covers the catalogue
  const out: Record<string, number> = {};
  for (const { tbl, col } of fks) {
    const n = Number(
      (await root.query(`select count(*) as n from ${tbl} where ${col} = $1`, [tenantId])).rows[0].n,
    );
    if (n > 0) out[`${tbl}.${col}`] = n;
  }
  return out;
}

/** A write as the provisioning role on the tenant's own row; answers 'ok' or the SQLSTATE. */
async function asProvisioner(tenantId: string, text: string, params: unknown[] = []): Promise<string> {
  const prov = await t.raw('crm_provisioner');
  await prov.query('begin');
  try {
    await prov.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
    await prov.query(text, params);
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'error';
  } finally {
    await prov.query('rollback');
  }
}

const keptOnly = (rows: Record<string, number>) =>
  Object.keys(rows).filter((k) => !KEPT_TABLES.includes(k.split('.').slice(0, 2).join('.')));

// ====================================================================================================================
describe('the steps run only in order, and step 5 only after the wait (platform clock)', () => {
  it('each step is refused before the one before it is recorded; deletion is refused one second before the wait ends', async () => {
    const tenant = await makeTenant(t.db, `Offboard order ${++seq}`, 'AE');
    const actor = { tenantId: tenant.tenantId, ...OPS, clock };
    const admin = await addMember(tenant.tenantId, 'order-admin', ADMIN);
    const del = () =>
      deleteTenant(t.db, {
        ...actor,
        files,
        secrets,
        outside: outside(),
        acceptNotExported: NOT_EXPORTED.map((c) => c.code),
      });

    expect(await refusal(freezeTenant(t.db, actor))).toBe('out_of_order');
    expect(
      await refusal(
        exportForOffboarding(t.db, {
          ...actor,
          adminMembershipId: admin.membershipId,
          permissions: catalogue,
          registry,
        }),
      ),
    ).toBe('out_of_order');
    expect(await refusal(confirmReceipt(t.db, { ...actor, files, sha256: '0'.repeat(64) }))).toBe(
      'out_of_order',
    );
    expect(await refusal(del())).toBe('out_of_order');

    await requestOffboarding(t.db, actor);
    expect(await refusal(confirmReceipt(t.db, { ...actor, files, sha256: '0'.repeat(64) }))).toBe(
      'out_of_order',
    );
    expect(await refusal(del())).toBe('out_of_order');
    await freezeTenant(t.db, actor);
    expect(await refusal(del())).toBe('out_of_order');
    const { exportId } = await exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: admin.membershipId,
      permissions: catalogue,
      registry,
    });
    // the export is not written yet: the confirmation waits for it
    expect(await refusal(confirmReceipt(t.db, { ...actor, files, sha256: '0'.repeat(64) }))).toBe(
      'export_not_ready',
    );
    await drain();
    // a checksum that is not the manifest's is refused and nothing moves on
    expect(await refusal(confirmReceipt(t.db, { ...actor, files, sha256: 'a'.repeat(64) }))).toBe(
      'checksum_mismatch',
    );
    expect(await refusal(del())).toBe('out_of_order');
    const res = await download(await admin.cookie(), exportId, 'manifest.json');
    const digest = sha256(Buffer.from(await res.arrayBuffer()));
    const { waitUntil } = await confirmReceipt(t.db, { ...actor, files, sha256: digest });
    expect(waitUntil.getTime() - clock.now().getTime()).toBe(OFFBOARDING_WAIT_DAYS * DAY);
    // from step 4 on, the provisioning role cannot shorten the wait, swap the receipt or the export, or set deleted_at
    const id = tenant.tenantId;
    for (const change of [
      `offboarding_wait_until = now()`,
      `offboarding_receipt_sha256 = '${'b'.repeat(64)}'`,
      `offboarding_export_id = '${uuidv7()}'`,
      `deleted_at = now()`,
      `offboarding_ticket = 'OPS-2'`,
    ])
      expect(await asProvisioner(id, `update platform.tenant set ${change} where id = $1`, [id])).toBe(
        '23514',
      );

    clock.set(new Date(waitUntil.getTime() - 1000));
    expect(await refusal(del())).toBe('waiting_period');
    clock.set(waitUntil);
    expect((await del()).tables).toBeGreaterThan(100);
    // the database holds the same order: the provisioning role cannot skip a step or leave the tombstone
    const prov = await t.raw('crm_provisioner');
    await prov.query('begin');
    await prov.query(`select set_config('app.tenant_id', $1, true)`, [tenant.tenantId]);
    const out = await prov.query(`update platform.tenant set state = 'active' where id = $1`, [
      tenant.tenantId,
    ]);
    await prov.query('rollback');
    expect(out.rowCount).toBe(0);
    await expect(
      reactivate(t.db, { tenantId: tenant.tenantId, reason: 'paid', ...OPS, clock, registry }),
    ).rejects.toMatchObject({ code: 'illegal_transition' });
  });

  it('the guard refuses a skipped step written straight to the row by the provisioning role', async () => {
    const tenant = await makeTenant(t.db, `Offboard guard ${++seq}`, 'AE');
    const prov = await t.raw('crm_provisioner');
    await prov.query('begin');
    await prov.query(`select set_config('app.tenant_id', $1, true)`, [tenant.tenantId]);
    await expect(
      prov.query(`update platform.tenant set state = 'offboarding', offboarding_step = 2 where id = $1`, [
        tenant.tenantId,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await prov.query('rollback');
    // step 2 is the freeze: recording it while the state stays active is refused
    await requestOffboarding(t.db, { tenantId: tenant.tenantId, ...OPS, clock });
    expect(
      await asProvisioner(tenant.tenantId, `update platform.tenant set offboarding_step = 2 where id = $1`, [
        tenant.tenantId,
      ]),
    ).toBe('23514');
  });

  it('M12-02a: a tenant in maintenance that was not moved out cannot start offboarding, by the command or by direct SQL as the provisioning role', async () => {
    const { tenantId } = await makeTenant(t.db, `Offboard maintenance ${++seq}`, 'AE');
    const step1 = `update platform.tenant set offboarding_step = 1, offboarding_ticket = 'OPS-1',
                          offboarding_requested_at = now() where id = $1`;
    expect(await asProvisioner(tenantId, step1, [tenantId])).toBe('ok'); // control: normal mode (rolled back)
    await root.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = $1 where id = $2",
      [clock.now(), tenantId],
    );
    expect(await refusal(requestOffboarding(t.db, { tenantId, ...OPS, clock }))).toBe('out_of_order');
    expect(await asProvisioner(tenantId, step1, [tenantId])).toBe('23514');
    // step 1 taken in normal mode, then maintenance: the freeze is refused as well
    await root.query("update platform.tenant set mode = 'normal' where id = $1", [tenantId]);
    await requestOffboarding(t.db, { tenantId, ...OPS, clock });
    await root.query("update platform.tenant set mode = 'maintenance' where id = $1", [tenantId]);
    expect(await refusal(freezeTenant(t.db, { tenantId, ...OPS, clock }))).toBe('out_of_order');
    expect(
      await asProvisioner(
        tenantId,
        `update platform.tenant set state = 'offboarding', offboarding_step = 2, mode = 'normal' where id = $1`,
        [tenantId],
      ),
    ).toBe('23514');
  });

  it('M12-02a: a tenant that was moved out goes through all five steps from maintenance: the export is written and downloaded, and it ends as a tombstone', async () => {
    const tenant = await makeTenant(t.db, `Offboard moved ${++seq}`, 'AE');
    const { tenantId } = tenant;
    const other = await makeTenant(t.db, `Offboard moved to ${++seq}`, 'AE');
    const admin = await addMember(tenantId, 'moved-admin', ADMIN);
    // its webhooks go with it (M12-14)
    const client = await registerClient(t.db, tenant, { permissions: ['webhooks.manage'] });
    const endpoint = uuidv7();
    await root.query(
      `insert into platform.webhook_endpoint
         (tenant_id, id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
       values ($1, $2, $3, 'n', 'https://hooks.example.com/', 'hooks.example.com', 'v2a', $4, $4, $4)`,
      [tenantId, endpoint, client.id, clock.now()],
    );
    await root.query(
      `insert into platform.webhook_subscription (tenant_id, endpoint_id, resource_type, change_type) values ($1, $2, 'contact', 'updated')`,
      [tenantId, endpoint],
    );
    await root.query(
      `insert into platform.webhook_delivery (tenant_id, id, endpoint_id, kind, next_attempt_at, created_at) values ($1, $2, $3, 'ping', $4, $4)`,
      [tenantId, uuidv7(), endpoint, clock.now()],
    );
    expect(await rowsByTable(tenantId)).toMatchObject({ 'platform.webhook_delivery': 1 });
    await root.query(
      "update platform.tenant set mode = 'maintenance', maintenance_since = $1 where id = $2",
      [clock.now(), tenantId],
    );
    const mode = (m: string) =>
      root.query('update platform.tenant set mode = $1 where id = $2', [m, other.tenantId]);
    await mode('maintenance');
    const actor = { clock, correlationId: uuidv7(), ...OPS };
    expect(await claimMoveTarget(t.db, { ...actor, tenantId: other.tenantId, otherTenantId: tenantId })).toBe(
      true,
    );
    expect(
      await markMovedOut(t.db, { ...actor, tenantId, otherTenantId: other.tenantId, targetChanges: 1 }),
    ).toBe(true);
    // the target holds nothing yet, and then everything but was never opened: no step (moved-out.test.ts has each case)
    const request = () => refusal(requestOffboarding(t.db, { tenantId, ...OPS, clock }));
    expect(await request()).toBe('move_unfinished');
    await root.query('update platform.tenant set move_loaded_at = $1 where id = $2', [
      clock.now(),
      other.tenantId,
    ]);
    expect(await request()).toBe('move_unfinished');
    await mode('normal');
    const row = async () =>
      (
        await root.query(
          'select state, mode, offboarding_step, moved_to from platform.tenant where id = $1',
          [tenantId],
        )
      ).rows[0];
    // the steps keep their order for it too: no freeze before the request
    expect(await refusal(freezeTenant(t.db, { tenantId, ...OPS, clock }))).toBe('out_of_order');
    // M12-02f: this clinic was itself moved here once, so it holds an erasure of an earlier clinic; it goes with the tenant
    const at = clock.now().toISOString();
    const keepUntil = new Date(clock.now().getTime() + 30 * DAY).toISOString();
    await t.db.withTenant(tenantId, (tx) =>
      addErasureCopies(tx, undefined, [
        {
          id: uuidv7(),
          entity_type: 'contact',
          record_id: uuidv7(),
          related_ids: [],
          erased_at: at,
          keep_until: keepUntil,
          prints: [
            { kind: 'phone', print: '5e'.repeat(32), key_version: 1, key_owner: uuidv7(), created_at: at },
          ],
        },
      ]),
    );
    expect(await rowsByTable(tenantId)).toMatchObject({
      'platform.erasure_ledger': 1,
      'platform.erasure_fingerprint': 1,
    });
    const { waitUntil } = await toStepFour(tenantId, admin); // steps 1 to 4, the export written by the worker
    expect(await row()).toMatchObject({ state: 'offboarding', mode: 'normal', offboarding_step: 4 });
    const del = {
      tenantId,
      ...OPS,
      clock,
      files,
      secrets,
      outside: outside(),
      acceptNotExported: NOT_EXPORTED.map((c) => c.code),
    };
    expect(await refusal(deleteTenant(t.db, del))).toBe('waiting_period');
    clock.advance(waitUntil.getTime() - clock.now().getTime() + 1000);
    await deleteTenant(t.db, del);
    expect(await row()).toMatchObject({ state: 'deleted', offboarding_step: 5, moved_to: other.tenantId });
    expect(keptOnly(await rowsByTable(tenantId))).toEqual([]);
  });
});

// ====================================================================================================================
describe('a retention hold blocks the request and the deletion; hold rows are kept', () => {
  it('request refused while a hold is open; deletion refused when a hold is placed during the wait', async () => {
    const tenant = await makeTenant(t.db, `Offboard hold ${++seq}`, 'AE');
    const actor = { tenantId: tenant.tenantId, ...OPS, clock };
    const admin = await addMember(tenant.tenantId, 'hold-admin', ADMIN);
    const recordId = uuidv7();
    const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]) => ({
      tx,
      clock,
      actor: { actorType: 'system' as const, actorId: null, correlationId: uuidv7() },
    });
    const reviewOn = new Date(clock.now().getTime() + 400 * DAY).toISOString().slice(0, 10);
    await t.db.withTenant(tenant.tenantId, (tx) =>
      placeHold(ctx(tx), { entityType: 'contact', recordId, reason: 'dispute', reviewOn }),
    );
    expect(await refusal(requestOffboarding(t.db, actor))).toBe('retention_hold');
    await t.db.withTenant(tenant.tenantId, (tx) =>
      releaseHold(ctx(tx), { entityType: 'contact', recordId, reason: 'resolved' }),
    );
    const { waitUntil } = await toStepFour(tenant.tenantId, admin);
    clock.set(waitUntil);
    // the hold machinery is the tenant's own; placed by a test fixture as the owner during the wait
    await root.query(
      `insert into platform.retention_hold (tenant_id, entity_type, record_id, reason, review_on, placed_at)
       values ($1, 'contact', $2, 'legal_request', $3, $4)`,
      [tenant.tenantId, uuidv7(), reviewOn, clock.now()],
    );
    expect(await refusal(deleteTenant(t.db, { ...actor, files, secrets, outside: outside() }))).toBe(
      'retention_hold',
    );
  });
});

// ====================================================================================================================
describe('while offboarding: an admin reads and downloads the export, and nothing else', () => {
  it('admin: export status and files 200; other reads, writes and a new export 403; a non-admin and a service client are out', async () => {
    const tenant = await makeTenant(t.db, `Offboard http ${++seq}`, 'AE');
    const actor = { tenantId: tenant.tenantId, ...OPS, clock };
    const admin = await addMember(tenant.tenantId, 'http-admin', ADMIN);
    const staff = await addMember(tenant.tenantId, 'http-staff', ['contacts.view']);
    const staffCookie = await staff.cookie();
    const clientId = `svc-offboard-${seq}`;
    await makeServiceClient(t.db, tenant.tenantId, clientId, ['locations.view']);
    await requestOffboarding(t.db, actor);
    const frozen = await freezeTenant(t.db, actor);
    expect(frozen.serviceClientsDisabled).toBe(1);
    expect(frozen.sessionsEnded).toBeGreaterThanOrEqual(1);
    const { exportId } = await exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: admin.membershipId,
      permissions: catalogue,
      registry,
    });
    await drain();
    const cookie = await admin.cookie();
    const status = await getExport(cookie, exportId);
    expect(status.status).toBe(200);
    const body = (await status.json()) as { state: string; manifest: { files: { name: string }[] } };
    expect(body.state).toBe('done');
    const first = body.manifest.files[0]?.name as string;
    expect((await download(cookie, exportId, first)).status).toBe(200);
    expect((await download(cookie, exportId, 'manifest.json')).status).toBe(200);

    const contacts = await fetch(`${api.base}/v1/locations`, withSession(cookie));
    expect(contacts.status).toBe(403);
    expect(((await contacts.json()) as { code: string }).code).toBe('tenant_suspended');
    const post = await fetch(`${api.base}/v1/exports`, {
      method: 'POST',
      ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: '{}',
    });
    expect(post.status).toBe(403);
    // the non-admin's session was ended at the freeze; a fresh one gets nothing either
    expect((await getExport(staffCookie, exportId)).status).toBe(401);
    expect((await getExport(await staff.cookie(), exportId)).status).toBe(403);
    // the service client was disabled at the freeze
    const disabled = await root.query('select status from iam.service_client where client_id = $1', [
      clientId,
    ]);
    expect(disabled.rows[0].status).toBe('disabled');
  });
});

// ====================================================================================================================
describe('the work queue serves an offboarding tenant only the kinds that declare runs_when_offboarding', () => {
  it('the export kind is claimed; a kind without the declaration is not', async () => {
    const tenant = await makeTenant(t.db, `Offboard queue ${++seq}`, 'AE');
    const actor = { tenantId: tenant.tenantId, ...OPS, clock };
    const local = new WorkRegistry();
    const base = {
      pool: 'b' as const,
      priority: 3 as const,
      orderingKey: 'none' as const,
      expiry: { kind: 'after' as const, ms: DAY },
      retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 1000 },
      leaseMs: 60_000,
      timeoutMs: 30_000,
      deadLetterOwner: 'platform_operations' as const,
      handler: async () => ({ status: 'done' as const }),
    };
    local.register({ ...base, name: 'test.offboard_held', pause: { maintenance: 'hold', suspended: 'run' } });
    local.register({
      ...base,
      name: 'test.offboard_runs',
      pause: { maintenance: 'hold', suspended: 'run', offboarding: 'run' },
    });
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    await t.db.withTenant(tenant.tenantId, async (tx) => {
      await enqueue(tx, local, clock, { kind: 'test.offboard_held', correlationId: uuidv7() });
      await enqueue(tx, local, clock, { kind: 'test.offboard_runs', correlationId: uuidv7() });
    });
    const claimed = await claim(t.db, {
      pool: 'b',
      workerId: 'offboard-queue',
      batch: 50,
      perTenantPerRound: 50,
      inflightCapPerTenant: 50,
      leaseMsByKind: new Map([
        ['test.offboard_held', 60_000],
        ['test.offboard_runs', 60_000],
      ]),
      defaultLeaseMs: 60_000,
      now: clock.now(),
    });
    const mine = claimed.filter((c) => c.tenantId === tenant.tenantId).map((c) => c.kind);
    expect(mine).toEqual(['test.offboard_runs']);
    const flags = await root.query(
      'select kind, runs_when_offboarding from platform.work_item where tenant_id = $1 order by kind',
      [tenant.tenantId],
    );
    expect(flags.rows).toEqual([
      { kind: 'test.offboard_held', runs_when_offboarding: false },
      { kind: 'test.offboard_runs', runs_when_offboarding: true },
    ]);
  });
});

// ====================================================================================================================
describe('M12-05: no clinic is deleted on an export that is not whole', () => {
  const stateOf = async (tenantId: string, exportId: string) => ({
    tenant: (
      await root.query(
        'select state, offboarding_step, offboarding_export_id, offboarding_receipt_sha256, offboarding_wait_until from platform.tenant where id = $1',
        [tenantId],
      )
    ).rows[0],
    rows: await rowsByTable(tenantId),
    files: (await files.list(tenantId, `exports/${exportId}/`)).sort(),
  });

  it('a file missing, shortened, exchanged or altered on disk: step 4 and the deletion refuse with export_damaged and change nothing', async () => {
    const { tenantId } = await makeTenant(t.db, `Offboard damaged ${++seq}`, 'AE');
    const actor = { tenantId, ...OPS, clock };
    const admin = await addMember(tenantId, 'damaged-admin', ADMIN);
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    const queue = (from: Files | undefined = files) =>
      exportForOffboarding(t.db, {
        ...actor,
        files: from,
        adminMembershipId: admin.membershipId,
        permissions: catalogue,
        registry,
      });
    const { exportId } = await queue();
    await drain();
    const digest = async (id: string) =>
      sha256(Buffer.from(await (await download(await admin.cookie(), id, 'manifest.json')).arrayBuffer()));
    const damages = async (id: string, attempt: () => Promise<unknown>) => {
      const before = await stateOf(tenantId, id);
      for (const file of ['memberships.jsonl', 'manifest.json']) {
        const key = await exportFileKey(files, tenantId, id, file);
        const own = await files.get(tenantId, key);
        expect(own.length).toBeGreaterThan(10);
        const onDisk = join(dir, tenantId, key);
        const raw = readFileSync(onDisk);
        const flipped = Buffer.from(raw);
        flipped[flipped.length - 20] = (flipped[flipped.length - 20] as number) ^ 1;
        const cases: [string, () => Promise<void> | void][] = [
          ['missing', () => files.delete(tenantId, key)],
          ['shorter', () => files.put(tenantId, key, own.subarray(0, own.length - 1))],
          ['same size, other bytes', () => files.put(tenantId, key, Buffer.alloc(own.length, 'x'))],
          ['altered on disk', () => writeFileSync(onDisk, flipped)],
        ];
        if (file === 'manifest.json') {
          const other = { ...JSON.parse(own.toString('utf8')), schema_version: 1 };
          cases.push([
            'another manifest',
            () => files.put(tenantId, key, Buffer.from(JSON.stringify(other))),
          ]);
        }
        for (const [name, damage] of cases) {
          await damage();
          expect(await refusal(attempt()), `${file}: ${name}`).toBe('export_damaged');
          await files.delete(tenantId, key);
          writeFileSync(onDisk, raw);
        }
      }
      expect(await stateOf(tenantId, id)).toEqual(before);
      const key = await exportFileKey(files, tenantId, id, 'memberships.jsonl');
      return () => files.delete(tenantId, key);
    };

    const first = await digest(exportId);
    expect(await refusal(confirmReceipt(t.db, { ...actor, files: undefined, sha256: first }))).toBe(
      'files_unavailable',
    );
    const loseFile = await damages(exportId, () => confirmReceipt(t.db, { ...actor, files, sha256: first }));
    // whole: the step only repeats itself. Damaged: it makes a new export, and that one is confirmed
    expect(await queue()).toMatchObject({ exportId, repeated: true });
    await loseFile();
    const again = await queue();
    expect(again).toMatchObject({ repeated: false });
    expect(again.exportId).not.toBe(exportId);
    await drain();
    // a run that stopped right after its step was recorded: the damaged export can still be downloaded. The next run ends it
    const old = 'select state, manifest from platform.tenant_export where id = $1';
    expect((await root.query(old, [exportId])).rows).toEqual([{ state: 'failed', manifest: null }]);
    await root.query(
      `update platform.tenant_export e set state = 'done', manifest = n.manifest, error_code = null
         from platform.tenant_export n where e.id = $1 and n.id = $2`,
      [exportId, again.exportId],
    );
    expect(await queue()).toMatchObject({ exportId: again.exportId, repeated: true });
    expect((await root.query(old, [exportId])).rows).toEqual([{ state: 'failed', manifest: null }]);
    expect((await root.query(old, [again.exportId])).rows[0].state).toBe('done');
    const secondDigest = await digest(again.exportId);
    const { waitUntil } = await confirmReceipt(t.db, { ...actor, files, sha256: secondDigest });
    clock.set(waitUntil);
    let outsideRan = 0;
    let outsideFails = false;
    const del = (from: Files = files) =>
      deleteTenant(t.db, {
        ...actor,
        files: from,
        secrets,
        outside: [
          {
            system: 'counted',
            run: async () => {
              if (outsideFails) throw new Error('outside');
              return ++outsideRan;
            },
          },
        ],
        acceptNotExported: NOT_EXPORTED.map((c) => c.code),
      });
    const loseConfirmed = await damages(again.exportId, del);

    // a disk error is not damage: it is thrown as it is, and no new export is made for it
    const before = await stateOf(tenantId, again.exportId);
    const broken: Files = { ...files, digest: () => Promise.reject(new FilesError('storage', 'EIO')) };
    await expect(del(broken)).rejects.toMatchObject({ name: 'FilesError', code: 'storage' });
    await expect(queue(broken)).rejects.toMatchObject({ name: 'FilesError', code: 'storage' });
    // no way back while the confirmed export is whole, or when nobody can look
    expect(await refusal(queue())).toBe('out_of_order');
    const blind = exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: admin.membershipId,
      permissions: catalogue,
      registry,
    });
    expect(await refusal(blind)).toBe('files_unavailable');
    expect(await stateOf(tenantId, again.exportId)).toEqual(before);

    // damaged during the wait: a new export, back at step 3, nothing of the old receipt left
    await loseConfirmed();
    const third = await queue();
    expect(third.repeated).toBe(false);
    expect((await stateOf(tenantId, third.exportId)).tenant).toEqual({
      state: 'offboarding',
      offboarding_step: 3,
      offboarding_export_id: third.exportId,
      offboarding_receipt_sha256: null,
      offboarding_wait_until: null,
    });
    const event = await root.query(
      "select operator, ticket, data from platform.tenant_offboarding_event where tenant_id = $1 and data ->> 'export_id' = $2",
      [tenantId, third.exportId],
    );
    expect(event.rows).toEqual([
      {
        operator: OPS.operator,
        ticket: OPS.ticket,
        data: {
          export_id: third.exportId,
          admin_membership_id: admin.membershipId,
          replaces_damaged: again.exportId,
          receipt_cleared: true,
        },
      },
    ]);
    expect(await refusal(del())).toBe('out_of_order');
    await drain();
    // the damaged ones are not offered any more and leave no files
    for (const id of [exportId, again.exportId]) {
      expect(await files.list(tenantId, `exports/${id}/`)).toEqual([]);
      const row = await root.query(
        'select state, manifest, error_code from platform.tenant_export where id = $1',
        [id],
      );
      expect(row.rows).toEqual([{ state: 'failed', manifest: null, error_code: 'export_damaged' }]);
    }
    // the new one is confirmed with its own checksum, and the whole wait starts again
    expect(await refusal(confirmReceipt(t.db, { ...actor, files, sha256: secondDigest }))).toBe(
      'checksum_mismatch',
    );
    const confirmed = await confirmReceipt(t.db, { ...actor, files, sha256: await digest(third.exportId) });
    expect(confirmed.waitUntil.getTime()).toBe(clock.now().getTime() + OFFBOARDING_WAIT_DAYS * 86_400_000);
    expect(await refusal(del())).toBe('waiting_period');
    clock.set(confirmed.waitUntil);
    expect(outsideRan).toBe(0);
    // once the deletion began there is no way back, whatever happens to the export
    outsideFails = true;
    expect(await refusal(del())).toBe('outside_failed');
    await files.delete(tenantId, await exportFileKey(files, tenantId, third.exportId, 'memberships.jsonl'));
    expect(await refusal(queue())).toBe('out_of_order');
    outsideFails = false;
    expect((await del()).alreadyDeleted).toBe(false);
    expect(outsideRan).toBe(1);
  }, 120_000);

  it('step 4 changes while a command works: a deletion that looked at the old state is refused, and an export that cannot be recorded ends failed', async () => {
    const { tenantId } = await makeTenant(t.db, `Offboard race ${++seq}`, 'AE');
    const actor = { tenantId, ...OPS, clock };
    const admin = await addMember(tenantId, 'race-admin', ADMIN);
    const { exportId, waitUntil, digest } = await toStepFour(tenantId, admin);
    clock.set(waitUntil);
    const set = (column: string, value: unknown) =>
      root.query(`update platform.tenant set ${column} = $2 where id = $1`, [tenantId, value]);
    /** the files, with one change of the tenant's row while they are read back */
    const during = (change: () => Promise<unknown>): Files => {
      let once: (() => Promise<unknown>) | undefined = change;
      return {
        ...files,
        digest: async (...args) => {
          const run = once;
          once = undefined;
          await run?.();
          return files.digest(...args);
        },
      };
    };
    let outsideRan = 0;
    const del = (from: Files) =>
      deleteTenant(t.db, {
        ...actor,
        files: from,
        secrets,
        outside: [{ system: 'counted', run: async () => ++outsideRan }],
        acceptNotExported: NOT_EXPORTED.map((c) => c.code),
      });
    for (const [column, other, own] of [
      ['offboarding_export_id', uuidv7(), exportId],
      ['offboarding_receipt_sha256', 'b'.repeat(64), digest],
      ['offboarding_wait_until', new Date(waitUntil.getTime() + 1), waitUntil],
    ] as const) {
      expect(await refusal(del(during(() => set(column, other)))), column).toBe('out_of_order');
      const now = await stateOf(tenantId, exportId);
      expect(now.tenant, column).toMatchObject({
        state: 'offboarding',
        offboarding_step: 4,
        [column]: other,
      });
      await set(column, own);
    }
    expect(outsideRan).toBe(0);

    // the deletion begins while a new export is being asked for in place of a damaged one
    const key = await exportFileKey(files, tenantId, exportId, 'memberships.jsonl');
    const own = await files.get(tenantId, key);
    await files.delete(tenantId, key);
    const queue = exportForOffboarding(t.db, {
      ...actor,
      files: during(() => set('offboarding_step', 5)),
      adminMembershipId: admin.membershipId,
      permissions: catalogue,
      registry,
    });
    expect(await refusal(queue)).toBe('out_of_order');
    await drain();
    const made = await root.query(
      'select id, state, error_code from platform.tenant_export where tenant_id = $1 and id <> $2',
      [tenantId, exportId],
    );
    expect(made.rows).toEqual([{ id: expect.any(String), state: 'failed', error_code: 'not_recorded' }]);
    expect(await files.list(tenantId, `exports/${made.rows[0].id}/`)).toEqual([]);
    // the confirmed one is not touched, and with its file back the unchanged state is accepted
    expect((await stateOf(tenantId, exportId)).tenant).toMatchObject({ offboarding_export_id: exportId });
    await set('offboarding_step', 4);
    await files.put(tenantId, key, own);
    expect((await del(files)).alreadyDeleted).toBe(false);
    expect(outsideRan).toBe(1);
  }, 120_000);

  it('the database itself: step 4 goes back to 3 only with another export and an empty receipt and wait, and step 5 never', async () => {
    const { tenantId } = await makeTenant(t.db, `Offboard way back ${++seq}`, 'AE');
    const old = uuidv7();
    const at = async (step: number) =>
      root.query(
        `update platform.tenant set state = 'offboarding', offboarding_step = $2, offboarding_export_id = $3,
                offboarding_receipt_sha256 = $4, offboarding_wait_until = $5 where id = $1`,
        [tenantId, step, old, 'a'.repeat(64), clock.now()],
      );
    const back = (set: string) =>
      asProvisioner(tenantId, `update platform.tenant set ${set} where id = $1`, [tenantId]);
    const cleared = 'offboarding_receipt_sha256 = null, offboarding_wait_until = null';
    const whole = `offboarding_step = 3, offboarding_export_id = '${uuidv7()}', ${cleared}`;
    await at(4);
    expect(await back(whole)).toBe('ok'); // the control (rolled back)
    for (const set of [
      `offboarding_step = 3, ${cleared}`, // the same export
      `offboarding_step = 3, offboarding_export_id = null, ${cleared}`,
      whole.replace('offboarding_receipt_sha256 = null, ', ''),
      whole.replace(', offboarding_wait_until = null', ''),
      whole.replace('offboarding_step = 3', 'offboarding_step = 2'),
      whole.replace('offboarding_step = 3, ', ''), // stays at 4
      cleared,
      `${whole}, offboarding_ticket = 'OTHER'`,
      `${whole}, mode = 'maintenance'`,
      `${whole}, moved_out_at = now(), moved_to = '${uuidv7()}'`,
      `${whole}, move_source = '${uuidv7()}'`,
      `${whole}, state = 'deleted', deleted_at = now()`,
    ])
      expect(await back(set), set).toBe('23514');
    await at(5);
    expect(await back(whole)).toBe('23514');
  });

  it('an export made before each run had its folder is read, checked, confirmed and deleted as before', async () => {
    const { tenantId } = await makeTenant(t.db, `Offboard old layout ${++seq}`, 'AE');
    const admin = await addMember(tenantId, 'old-layout', ADMIN);
    const { exportId, waitUntil } = await toStepFour(tenantId, admin, async (id, exportIdNow) => {
      const manifestKey = await exportFileKey(files, id, exportIdNow, 'manifest.json');
      const { run, ...old } = JSON.parse(
        (await files.get(id, manifestKey)).toString('utf8'),
      ) as ExportManifest;
      expect(run).toBeDefined();
      for (const f of old.files) {
        const key = await exportFileKey(files, id, exportIdNow, f.name);
        await files.put(id, `exports/${exportIdNow}/${f.name}`, await files.get(id, key));
        await files.delete(id, key);
      }
      await files.delete(id, manifestKey);
      await files.put(id, `exports/${exportIdNow}/manifest.json`, Buffer.from(JSON.stringify(old)));
      await root.query('update platform.tenant_export set manifest = $2::jsonb where id = $1', [
        exportIdNow,
        JSON.stringify(old),
      ]);
    });
    expect((await download(await admin.cookie(), exportId, 'locations.jsonl')).status).toBe(200);
    clock.set(waitUntil);
    const done = await deleteTenant(t.db, {
      tenantId,
      ...OPS,
      clock,
      files,
      secrets,
      outside: outside(),
      acceptNotExported: NOT_EXPORTED.map((c) => c.code),
    });
    expect(done.alreadyDeleted).toBe(false);
  }, 120_000);
});

// ====================================================================================================================
describe('step 5: a crash half way, a re-run, and nothing left but the kept records', () => {
  let A: string;
  let B: string;
  let shared: { identityId: string };
  let onlyA: { identityId: string };
  let bBefore: Record<string, number>;
  let aKeptBefore: Record<string, number>;
  let uniteRef: string;
  const PAGE_A = `page-a-${randomBytes(4).toString('hex')}`;
  const PAGE_B = `page-b-${randomBytes(4).toString('hex')}`;

  beforeAll(async () => {
    A = (await seedDemo({ db: t.db, clock, keys }, MARKET_AE)).tenantId;
    B = (await seedDemo({ db: t.db, clock, keys }, MARKET_IN)).tenantId;
    const admin = await addMember(A, 'seed-admin', ADMIN);
    onlyA = admin;
    const email = `both-${++seq}@example.invalid`;
    shared = await addMember(A, 'shared', ['contacts.view'], email);
    await addMember(B, 'shared', ['contacts.view'], email);
    await t.db.withTenant(A, (tx) =>
      createContact(
        {
          tx,
          clock,
          registry,
          actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
          origin: 'user',
        },
        { name: 'Quillfeather Offboard' },
      ),
    );
    await t.db.withConnector(A, (tx) => connectRoute(tx, 'meta_leadgen', PAGE_A));
    await t.db.withConnector(B, (tx) => connectRoute(tx, 'meta_leadgen', PAGE_B));
    uniteRef = await secrets.put(A, 'unite_connection', 'synthetic-unite-credential');
    await root.query(
      `insert into platform.unite_connection (tenant_id, name, credential_ref) values ($1, $2, $3)`,
      [A, 'Unite offboard', uniteRef],
    );
    await files.put(B, 'exports/keep-b/marker.txt', Buffer.from('b'));
    // a tenant table made later through platform.protect_tenant_table (as a future migration would) is purged too
    await root.query(`create table platform.zz_offboard_later (
        tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
        id uuid primary key default uuidv7())`);
    await root.query(`call platform.protect_tenant_table('platform.zz_offboard_later')`);
    await root.query(`insert into platform.zz_offboard_later (tenant_id) values ($1), ($1), ($2)`, [A, B]);
    const { waitUntil } = await toStepFour(A, admin);
    clock.set(waitUntil);
    bBefore = await rowsByTable(B);
    aKeptBefore = Object.fromEntries(
      Object.entries(await rowsByTable(A)).filter(([k]) => KEPT_TABLES.includes(k)),
    );
  }, 180_000);

  it('refused before anything is touched: a wider policy on a tenant table, or no files helper while exports exist', async () => {
    await root.query(`create table platform.zz_offboard_loose (
        tenant_id uuid not null default platform.current_tenant_id() references platform.tenant (id),
        id uuid primary key default uuidv7())`);
    await root.query(`call platform.protect_tenant_table('platform.zz_offboard_loose')`);
    await root.query(`create policy loose on platform.zz_offboard_loose for delete using (true)`);
    try {
      await expect(
        deleteTenant(t.db, { tenantId: A, ...OPS, clock, files, secrets, outside: outside() }),
      ).rejects.toThrow('policy other than the standard one');
    } finally {
      await root.query('drop table platform.zz_offboard_loose');
    }
    expect(await refusal(deleteTenant(t.db, { tenantId: A, ...OPS, clock, outside: outside() }))).toBe(
      'files_unavailable',
    );
    // nothing moved: still step 4, rows and files still there
    const row = await root.query('select offboarding_step from platform.tenant where id = $1', [A]);
    expect(row.rows[0].offboarding_step).toBe(4);
    expect((await files.list(A, '')).length).toBeGreaterThan(0);
  });

  it('refused without the acceptance of what the export does not carry, and nothing is deleted (M11-18)', async () => {
    const rows = await rowsByTable(A);
    const stored = await files.list(A, '');
    const del = { tenantId: A, ...OPS, clock, files, secrets, outside: outside() };
    const all = NOT_EXPORTED.map((c) => c.code);
    // every code by name: none, all but one, and one that is not on the list are each refused
    expect(await refusal(deleteTenant(t.db, del))).toBe('export_incomplete');
    expect(await refusal(deleteTenant(t.db, { ...del, acceptNotExported: all.slice(1) }))).toBe(
      'export_incomplete',
    );
    expect(await refusal(deleteTenant(t.db, { ...del, acceptNotExported: [...all, 'everything'] }))).toBe(
      'not_exported_unknown',
    );
    expect(await rowsByTable(A)).toEqual(rows);
    expect(await files.list(A, '')).toEqual(stored);
    const row = await root.query('select state, offboarding_step from platform.tenant where id = $1', [A]);
    expect(row.rows[0]).toEqual({ state: 'offboarding', offboarding_step: 4 });
  });

  it('the deletion role holds nothing on the shared iam tables (no row security there): every DELETE is refused', async () => {
    const deleter = await t.raw('crm_deleter');
    for (const table of [
      'iam.identity_tenant',
      'iam.identity',
      'iam.identity_email',
      'iam.identity_credential',
      'iam.webauthn_challenge',
      'iam.login_challenge',
    ]) {
      await deleter.query('begin');
      await deleter.query(`select set_config('app.tenant_id', $1, true)`, [A]);
      const code = await deleter.query(`delete from ${table}`).then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
      await deleter.query('rollback');
      expect(code, table).toBe('42501');
    }
  });

  it('a crash after some tables, then a re-run: the tenant is a tombstone with only the kept rows', async () => {
    const actor = { tenantId: A, ...OPS, clock, files, secrets, outside: outside() };
    await expect(
      deleteTenant(t.db, {
        ...actor,
        faultAfterTables: 40,
        acceptNotExported: NOT_EXPORTED.map((c) => c.code),
      }),
    ).rejects.toThrow('injected fault');
    const half = await rowsByTable(A);
    expect(keptOnly(half).length).toBeGreaterThan(0); // really half way: rows are left
    expect((await root.query('select state from platform.tenant where id = $1', [A])).rows[0].state).toBe(
      'offboarding',
    );
    // a category that joined the list after the start was never accepted: the resumed run refuses and deletes nothing
    const list = NOT_EXPORTED as NotExportedCategory[];
    list.push({ code: 'added_later', what: 'a test category', tables: [] });
    try {
      expect(await refusal(deleteTenant(t.db, actor))).toBe('export_incomplete');
    } finally {
      list.pop();
    }
    expect(await rowsByTable(A)).toEqual(half);
    // the acceptance was recorded with the start: the re-run finishes without it (M11-18)
    const report = await deleteTenant(t.db, actor);
    expect(report.alreadyDeleted).toBe(false);
    // pending: the recorded people with no link to another tenant (the shared person is not one of them)
    const started = await root.query(
      `select data from platform.tenant_offboarding_event where tenant_id = $1 and action = 'offboarding.deletion_started'`,
      [A],
    );
    const recorded: string[] = started.rows[0].data.identities;
    expect(started.rows[0].data.accepted_not_exported).toEqual(NOT_EXPORTED.map((c) => c.code));
    expect(recorded).toEqual(expect.arrayContaining([onlyA.identityId, shared.identityId]));
    const elsewhere = await root.query(
      'select distinct identity_id from iam.identity_tenant where identity_id = any($1) and sign_in_tenant <> $2',
      [recorded, A],
    );
    expect(elsewhere.rows.map((r) => r.identity_id)).toContain(shared.identityId);
    expect(report.identitiesPending).toBe(recorded.length - elsewhere.rows.length);
    // and a third run changes nothing
    expect((await deleteTenant(t.db, actor)).alreadyDeleted).toBe(true);

    const after = await rowsByTable(A);
    expect(keptOnly(after)).toEqual([]);
    // the kept records are exactly what they were, plus the offboarding events of step 5
    for (const [k, n] of Object.entries(aKeptBefore))
      if (k !== 'platform.tenant_offboarding_event') expect(after[k]).toBe(n);
    expect(after['platform.tenant_offboarding_event']).toBeGreaterThan(
      aKeptBefore['platform.tenant_offboarding_event'] ?? 0,
    );
    // by foreign key: only the kept tables, and the sign-in index row that waits for the identity decision
    expect(keptOnly(await rowsByTenantForeignKey(A))).toEqual(['iam.identity_tenant.sign_in_tenant']);
    expect(
      Number(
        (await root.query('select count(*) as n from platform.zz_offboard_later where tenant_id = $1', [B]))
          .rows[0].n,
      ),
    ).toBe(1);
    const tomb = await root.query(
      'select state, deleted_at, offboarding_step from platform.tenant where id = $1',
      [A],
    );
    expect(tomb.rows[0]).toMatchObject({ state: 'deleted', offboarding_step: 5 });
    expect(tomb.rows[0].deleted_at).not.toBeNull();
    // files and the Unite credential are gone; the deletion itself removes no identity row
    expect(await files.list(A, '')).toEqual([]);
    await expect(secrets.reveal(uniteRef as never)).rejects.toMatchObject({ code: 'not_found' });
    const ids = await root.query('select id from iam.identity where id = any($1) order by id', [
      [onlyA.identityId, shared.identityId],
    ]);
    expect(ids.rows.length).toBe(2);
    // M12-09: the next command removes the sign-ins nobody else uses; now no row at all names the clinic but the kept ones
    const signIns = await removeUnusedIdentities(t.db, { tenantId: A, ...OPS, clock });
    expect(signIns).toMatchObject({ memberElsewhere: 0, busy: 0, notEmail: 0 });
    const left = await root.query('select id from iam.identity where id = any($1)', [
      [onlyA.identityId, shared.identityId],
    ]);
    expect(left.rows).toEqual([{ id: shared.identityId }]);
    expect(keptOnly(await rowsByTenantForeignKey(A))).toEqual([]);
  });

  it('another tenant is untouched: every row, its files and its route', async () => {
    expect(await rowsByTable(B)).toEqual(bBefore);
    expect(await files.list(B, '')).toEqual(['exports/keep-b/marker.txt']);
    const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
    const body = JSON.stringify({
      object: 'page',
      entry: [
        { id: PAGE_B, changes: [{ field: 'leadgen', value: { leadgen_id: 'lead-b-1', page_id: PAGE_B } }] },
      ],
    });
    const res = await fetch(`${api.base}/webhooks/meta`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
      body,
    });
    expect(res.status).toBe(200);
    const stored = await root.query('select count(*)::int as n from inbound.inbox where tenant_id = $1', [B]);
    expect(stored.rows[0].n).toBeGreaterThan(0);
  });

  it('an inbound webhook for the deleted tenant is parked, not processed', async () => {
    const sign = (body: string) => `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`;
    const body = JSON.stringify({
      object: 'page',
      entry: [
        { id: PAGE_A, changes: [{ field: 'leadgen', value: { leadgen_id: 'lead-a-1', page_id: PAGE_A } }] },
      ],
    });
    const res = await fetch(`${api.base}/webhooks/meta`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': sign(body) },
      body,
    });
    expect(res.status).toBe(200);
    const parked = await root.query(
      `select count(*)::int as n from inbound.parked_notification where system = 'meta_leadgen' and external_id = $1`,
      [PAGE_A],
    );
    expect(parked.rows[0].n).toBe(1);
    const inbox = await root.query('select count(*)::int as n from inbound.inbox where tenant_id = $1', [A]);
    expect(inbox.rows[0].n).toBe(0);
    const work = await root.query('select count(*)::int as n from platform.work_item where tenant_id = $1', [
      A,
    ]);
    expect(work.rows[0].n).toBe(0);
  });

  it('the tombstone: never provisioned, restored or moved into again; every request answers like an unknown tenant', async () => {
    // the id cannot be provisioned again: the row stays, so a new tenant row with that id is a unique violation
    await expect(
      t.db.withProvisioner(A, (tx) =>
        tx.db.insertInto('platform.tenant').values({ id: A, name: 'Again', country_code: 'AE' }).execute(),
      ),
    ).rejects.toMatchObject({ code: '23505' });
    await expect(
      assertResumable(t.db, keys, { tenantId: A, adminEmail: `again-${seq}@example.invalid` }),
    ).rejects.toMatchObject({ code: 'not_resumable' });
    const deps = { db: t.db, clock, registry, files };
    await expect(
      restoreTenant(deps, { tenantId: A, exportId: uuidv7(), confirm: true, ...OPS }),
    ).rejects.toMatchObject({ code: 'tenant_deleted' });
    await expect(
      moveTenant(deps, { fromTenantId: B, exportId: uuidv7(), toTenantId: A, confirm: true, ...OPS }),
    ).rejects.toMatchObject({ code: 'tenant_deleted' });
    // a cookie for the deleted tenant and one for a tenant that never existed get the same answer
    const deleted = await fetch(
      `${api.base}/v1/locations`,
      withSession(`s1.${A}.${randomBytes(32).toString('base64url')}`),
    );
    const unknown = await fetch(
      `${api.base}/v1/locations`,
      withSession(`s1.${uuidv7()}.${randomBytes(32).toString('base64url')}`),
    );
    expect(deleted.status).toBe(unknown.status);
    expect(((await deleted.json()) as { code: string }).code).toBe(
      ((await unknown.json()) as { code: string }).code,
    );
  });
});

// ====================================================================================================================
describe('what the export does not carry is named (M11-18)', () => {
  it('an export of format 1 the clinic confirmed: the deletion names what joined later, asks for it, and still knows it after the export row is gone (M12-03)', async () => {
    const joined = EXPORTED_SINCE.map((c) => c.code);
    expect(joined).toEqual([
      'workflows',
      'webhook_endpoints',
      'messages',
      'messaging_choices',
      'forms',
      'lead_history',
      'record_links',
      'booking_details',
      'settings',
      'access_history',
      'connected_system_setup',
      'money_and_referrals',
      'lead_visits', // M16-02 (the code is the test writer's choice; the builder may rename it here)
      'automation_setups', // M16-08a2, format 8
      'tracking_setup', // M16-03a (the code the plan names)
      'incoming_webhooks', // M16-05a, format 10
      'qualified_stages', // M16-09, format 11
      'chat_clicks', // M16-06a, format 12
      'ad_sharing_choices', // M16-11a, format 13 (the code is the test writer's choice; the builder may rename it here)
      'ad_results', // M16-11b, format 14 (the code is the test writer's choice; the builder may rename it here)
      'ad_result_connections', // M16 C0, format 15
      'lead_request_channel', // M16-08f F2a, format 16
      'lead_click_marks', // M16-08d B6-0, format 17
      'task_automation', // M16-08d B6c, format 17
      'campaign_costs', // M16-16, format 18
      'inbox_notes_and_quick_replies', // M15-IX group B, format 19
      'ai_assistant', // M15-IX group C, format 19
    ]);
    const codes = async (id: string) => (await notInConfirmedExport(t.db, id)).map((c) => c.code);
    const today = await makeTenant(t.db, `Offboard format two ${++seq}`, 'AE');
    await toStepFour(today.tenantId, await addMember(today.tenantId, 'format-two', ADMIN));
    expect(await codes(today.tenantId)).toEqual(NOT_EXPORTED.map((c) => c.code));

    const { tenantId } = await makeTenant(t.db, `Offboard format one ${++seq}`, 'AE');
    const admin = await addMember(tenantId, 'format-one', ADMIN);
    const { waitUntil } = await toStepFour(tenantId, admin, asFormatOne);
    expect(await codes(tenantId)).toEqual([...NOT_EXPORTED.map((c) => c.code), ...joined]);
    clock.advance(waitUntil.getTime() - clock.now().getTime() + 1000);
    const del = { tenantId, ...OPS, clock, files, secrets, outside: outside() };
    // also when today's export leaves nothing out any more
    const list = NOT_EXPORTED as NotExportedCategory[];
    const all = list.splice(0);
    const rows = await rowsByTable(tenantId);
    try {
      expect(await refusal(deleteTenant(t.db, del))).toBe('export_incomplete');
      expect(await rowsByTable(tenantId)).toEqual(rows);
      // accepted, and stopped after every table was emptied but before the end: the export row is gone
      await expect(
        deleteTenant(t.db, {
          ...del,
          acceptNotExported: joined,
          faultAfterTables: await t.db.withDeleter(
            tenantId,
            async (tx) => (await deletionOrder(tx)).length - 1,
          ),
        }),
      ).rejects.toThrow('injected fault');
      expect(await rowsByTable(tenantId)).not.toHaveProperty('platform.tenant_export');
      expect(await codes(tenantId)).toEqual(joined);
    } finally {
      list.push(...all);
    }
    const started = await root.query(
      `select data from platform.tenant_offboarding_event where tenant_id = $1 and action = 'offboarding.deletion_started'`,
      [tenantId],
    );
    expect(started.rows[0].data).toMatchObject({ export_format: 1, accepted_not_exported: joined });
    expect(
      (await deleteTenant(t.db, { ...del, acceptNotExported: await codes(tenantId) })).alreadyDeleted,
    ).toBe(false);
  });

  it('whatever joins the export is recorded with its format: the tables of format 1 and EXPORTED_SINCE are all it carries', () => {
    const now = [...new Set(EXPORT_SOURCES.flatMap((s) => (s.table ? [s.table] : [])))].sort();
    const later = EXPORTED_SINCE.flatMap((c) => [...c.tables]);
    expect(now).toEqual([...FORMAT_ONE, ...later].sort());
    // FROZEN per format once released: a group that joins later has a new number, and a new line here
    const perFormat = Object.fromEntries(
      [...new Set(EXPORTED_SINCE.map((c) => c.since))].map((n) => [
        n,
        EXPORTED_SINCE.filter((c) => c.since === n).reduce(
          (sum, c) => sum + c.tables.length + (c.columns?.length ?? 0),
          0,
        ),
      ]),
    );
    // M16-02: format 7 = the two tables of a lead's visit and the eight new columns of inquiry.first_touch_identifier (six click
    // ids, the click time and the result seed)
    // 8: the three Setup columns of workflow_run (M16-08a2)
    // 9: M16-03a, six tables: websites, URL values, names seen, maps, source rules and the click ids of other platforms
    // 10: M16-05a, one table (lead sources) and the new owner column of the field map and of the unmapped answers
    // 11: M16-09, the mark "counts as qualified" of a stage
    // 12: M16-06a, one table (the visit joined to a chat) and seven columns: the click time, ad id and ad type of a chat and of a Lead's WhatsApp click, and the time of a sender's first message
    // 13: M16-11a, one table (a person's yes or no to sharing results with ad platforms)
    // 14: M16-11b, four tables (the settings, the Location switches, the rules and the send record of sharing results)
    // 15: M16 C0, one table (the connections to Meta and Google, never the token) and the column "send website leads"
    // 16: M16-08f F2a, one column: how a lead's request came in (inquiry.first_touch.request_channel)
    // 17: M16-08d B6, two columns: the click names a lead ever held and the automation an admin Task is about
    // 18: M16-16, one table (the campaign costs a business typed)
    // 19: M15-IX groups B and C, six tables (notes, their mentions, quick replies, AI settings, job models, the fact a key was saved)
    // and one column (the mark "sent by AI" of a message)
    expect(perFormat).toEqual({
      2: 12,
      3: 8,
      4: 17,
      5: 19,
      6: 11,
      7: 10,
      8: 3,
      9: 6,
      10: 3,
      11: 1,
      12: 8,
      13: 1,
      14: 4,
      15: 2,
      16: 1,
      17: 2,
      18: 1,
      19: 7,
    });
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 13)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(['contact.ad_sharing']);
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 14)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(['adresult.ad_result', 'adresult.location_switch', 'adresult.rule', 'adresult.setting']);
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 15)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(['adresult.connection', 'adresult.setting.send_website_leads']);
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 16)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(['inquiry.first_touch.request_channel']);
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 17)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(['inquiry.first_touch_identifier.had_click_ids', 'task.task.workflow_id']);
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 12)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(
      [
        'conversation.conversation_visit',
        'conversation.conversation_identifier.clicked_at',
        'conversation.conversation_identifier.wa_ad_id',
        'conversation.conversation_identifier.wa_ad_type',
        'inquiry.first_touch_identifier.wa_clicked_at',
        'inquiry.first_touch_identifier.wa_ad_id',
        'inquiry.first_touch_identifier.wa_ad_type',
        'inbound.whatsapp_conversation.first_touch_at',
      ].sort(),
    );
    // the unused codes of a WhatsApp tap are not exported (at most 7 days old, of people who have not written yet): the table is
    // named as a record the export leaves out, and no entity of the export is that table
    expect([...NOT_CLINIC_RECORDS, ...NOT_EXPORTED.flatMap((c) => [...c.tables])]).toContain(
      'inbound.whatsapp_tap',
    );
    expect(EXPORT_SOURCES.some((s) => s.table === 'inbound.whatsapp_tap')).toBe(false);
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 10)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(
      [
        'inbound.lead_source',
        'inbound.form_field_map.lead_source_id',
        'inbound.unmapped_answer.lead_source_id',
      ].sort(),
    );
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 9)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(
      [
        'inbound.website',
        'inquiry.url_value',
        'inquiry.url_name_seen',
        'inquiry.url_value_map',
        'inquiry.source_rule',
        'inquiry.touch_click_id',
      ].sort(),
    );
    expect(
      EXPORTED_SINCE.filter((c) => c.since === 7)
        .flatMap((c) => [...c.tables, ...(c.columns ?? [])])
        .sort(),
    ).toEqual(
      [
        'inquiry.touch',
        'inquiry.touch_value',
        ...['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'clicked_at', 'result_seed'].map(
          (c) => `inquiry.first_touch_identifier.${c}`,
        ),
      ].sort(),
    );
    expect(Math.max(...EXPORTED_SINCE.map((c) => c.since))).toBe(EXPORT_FORMAT_VERSION);
    const carried = EXPORT_SOURCES.flatMap((s) => (s.columns ?? []).map((c) => `${s.table}.${c}`));
    for (const c of EXPORTED_SINCE.flatMap((x) => [...(x.columns ?? [])])) expect(carried).toContain(c);
    // columns of format 1 tables that joined later must be named as well
    // (M16-02: only the columns of tables that are in format 1 count here; the new columns of a table that joined later are
    // named in EXPORTED_SINCE and checked against what the sources carry above)
    const tableOf = (column: string) => column.split('.').slice(0, 2).join('.');
    expect(
      EXPORT_SOURCES.filter((s) => s.table && FORMAT_ONE.includes(s.table)).reduce(
        (n, s) => n + (s.columns?.length ?? 0),
        0,
      ),
    ).toBe(
      FORMAT_ONE_COLUMNS +
        EXPORTED_SINCE.flatMap((c) => [...(c.columns ?? [])]).filter((c) => FORMAT_ONE.includes(tableOf(c)))
          .length,
    );
    expect(notExportedIn(Number.NaN).length).toBe(NOT_EXPORTED.length + EXPORTED_SINCE.length);
  });

  it('every tenant table a deletion empties is exported, listed as not exported, or listed as no clinic record: exactly one of them', async () => {
    const { tenantId } = await makeTenant(t.db, `Offboard lists ${++seq}`, 'AE');
    const purged = (await t.db.withDeleter(tenantId, (tx) => deletionOrder(tx))).filter(
      (n) => !n.startsWith('platform.zz_'),
    );
    const listed = [
      ...new Set(EXPORT_SOURCES.flatMap((s) => (s.table ? [s.table] : []))),
      ...NOT_EXPORTED.flatMap((c) => [...c.tables]),
      ...NOT_CLINIC_RECORDS,
    ];
    expect(listed.sort()).toEqual([...purged].sort());
  });

  it('every column an exported table has is exported, listed as not exported, or listed as no clinic data: exactly one of them', async () => {
    const all: string[] = [];
    const carried: string[] = [];
    for (const s of EXPORT_SOURCES) {
      if (!s.table || !s.columns) continue;
      const cols = await root.query<{ c: string }>(
        `select attname as c from pg_attribute
          where attrelid = $1::regclass and attnum > 0 and not attisdropped and attname <> 'tenant_id'`,
        [s.table],
      );
      all.push(...cols.rows.map((r) => `${s.table}.${r.c}`));
      carried.push(...s.columns.map((c) => `${s.table}.${c}`));
    }
    const listed = [
      ...new Set(carried),
      ...NOT_EXPORTED.flatMap((c) => [...(c.columns ?? [])]),
      ...Object.keys(NOT_CLINIC_COLUMNS),
    ];
    expect(listed.sort()).toEqual([...new Set(all)].sort());
  });
});

describe('the kept tables are the same everywhere', () => {
  it('KEPT_TABLES equals the tenant tables the deletion role cannot delete from (migration and procedure), and the catalog', async () => {
    const r = await root.query<{ name: string }>(
      `select n.nspname || '.' || c.relname as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'graphile_migrate')
          and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
          and not has_table_privilege('crm_deleter', c.oid, 'DELETE')
        order by 1`,
    );
    expect(r.rows.map((x) => x.name)).toEqual([...KEPT_TABLES].sort());
    // the procedure future migrations use keeps the same list
    const proc = await root.query<{ src: string }>(
      `select prosrc as src from pg_proc where oid = 'platform.protect_tenant_table(regclass)'::regprocedure`,
    );
    for (const table of KEPT_TABLES) expect(proc.rows[0]?.src).toContain(`'${table}'`);
    // the catalog check's list (tools/checks/db-catalog.ts DELETER_KEPT, not exported: read from its source)
    const catalog = readFileSync('tools/checks/db-catalog.ts', 'utf8');
    const block = /const DELETER_KEPT = \[([^\]]*)\]/.exec(catalog)?.[1] ?? '';
    const deleterKept = [...block.matchAll(/'([a-z_]+\.[a-z_]+)'/g)].map((m) => m[1]);
    expect(deleterKept.sort()).toEqual([...KEPT_TABLES].sort());
  });
});
