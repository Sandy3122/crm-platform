// M12-03: two operator commands themselves, as processes: the dry run of `offboard-tenant delete` for a clinic that confirmed
// an export of format 1, and one confirmed `restore-tenant move` with the lists a person must check. What they do is tested
// in offboarding.test.ts and restore-workflows.test.ts. Real PostgreSQL 18, synthetic data only.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EXPORT_SOURCES, registerTenantExport } from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { systemClock as clock } from '../src/platform/clock/index.ts';
import {
  EXPORTED_SINCE,
  type ExportManifest,
  manifestDigest,
  requestExport,
} from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import {
  confirmReceipt,
  exportForOffboarding,
  freezeTenant,
  offboardingStatus,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { DB_PASSWORD } from './support/env.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { nothingToRelease, remindersDone } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1203' };
const ARGS = ['--operator', OPS.operator, '--ticket', OPS.ticket];
const { registry } = buildRuntime(clock);
const catalogue = registerConversationPermissions(platformPermissions());
const key = randomBytes(32);
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** foreign keys off: an inbox row without its form */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let secretsDir: string;

beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-export-move-cli-test-'));
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-export-move-cli-secrets-'));
  files = createFiles({ dir, encryptionKey: key });
  registerTenantExport(registry, { db: t.db, clock, files });
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  for (const d of [dir, secretsDir]) rmSync(d, { recursive: true, force: true });
});

const run = (tool: string, args: string[], env: Record<string, string> = {}) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(
      process.execPath,
      [`tools/ops/${tool}.ts`, ...args, ...ARGS],
      {
        timeout: 90_000,
        env: {
          PATH: process.env.PATH ?? '',
          NODE_ENV: 'test',
          CRM_DB_HOST: t.config.host,
          CRM_DB_PORT: String(t.config.port),
          CRM_DB_NAME: t.name,
          CRM_DB_PASSWORD: DB_PASSWORD,
          CRM_ERASURE_FINGERPRINT_KEY: randomBytes(32).toString('base64'),
          FILES_ROOT: dir,
          FILES_ENCRYPTION_KEY: key.toString('base64'),
          ...env,
        },
      },
      (e, stdout, stderr) => done({ code: e ? Number(e.code) : 0, out: `${stdout}\n${stderr}` }),
    ),
  );
async function clinic(name: string) {
  const { tenantId } = await makeTenant(t.db, name, 'AE');
  const m = await addStaffMember(t.db, testKeys(), { tenantId, email: `${uuidv7()}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
    'roles.manage',
  ]);
  return { tenantId, admin: m.membershipId };
}
async function writeExports(): Promise<void> {
  for (let n = 1; n > 0; ) {
    n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `cli-${pool}`,
          concurrency: 2,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
  }
}

describe('the operator commands, as an operator runs them', () => {
  it('offboard-tenant delete, dry run: a clinic that confirmed an export of format 1 is told that its workflows are lost', async () => {
    const { tenantId, admin } = await clinic('Offboard command');
    const actor = { tenantId, ...OPS, clock };
    const route = uuidv7();
    await root.query(
      "insert into inbound.route (id, tenant_id, system, external_id) values ($1, $2, 'gallabox', 'cli-waiting')",
      [route, tenantId],
    );
    await root.query(
      `insert into inbound.inbox (tenant_id, route_id, system, vendor_event_id, event_type, payload, received_at, processed)
       values ($1, $2, 'gallabox', 'cli-waiting', 'message', '{}', now(), false)`,
      [tenantId, route],
    );
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    const { exportId } = await exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: admin,
      permissions: catalogue,
      registry,
    });
    await writeExports();
    const name = await exportFileKey(files, tenantId, exportId, 'manifest.json');
    const m = JSON.parse((await files.get(tenantId, name)).toString('utf8')) as ExportManifest;
    const later = EXPORTED_SINCE.flatMap((c) => [...c.tables]);
    const gone = EXPORT_SOURCES.filter((s) => s.table && later.includes(s.table)).map((s) => s.entity);
    m.format_version = 1;
    m.files = m.files.filter((f) => !gone.includes(f.entity));
    const body = Buffer.from(JSON.stringify(m));
    await files.delete(tenantId, name);
    await files.put(tenantId, name, body);
    // the receipt is the checksum of the manifest as the API serves it: the row's own copy
    const row = await root.query<{ manifest: ExportManifest }>(
      'update platform.tenant_export set manifest = $2::jsonb where id = $1 returning manifest',
      [exportId, body.toString('utf8')],
    );
    const served = row.rows[0]?.manifest as ExportManifest;
    await confirmReceipt(t.db, { ...actor, files, sha256: manifestDigest(served) });

    // M12-06c: a host without a secret store refuses first, a dry run too, and says nothing that reads like a plan
    const before = await offboardingStatus(t.db, tenantId);
    for (const more of [[], ['--confirm']]) {
      const refused = await run('offboard-tenant', ['delete', '--tenant', tenantId, ...more]);
      expect(refused.code, refused.out).toBe(2);
      expect(refused.out).toContain('Refused (secrets_unavailable)');
      expect(refused.out).not.toContain('Dry run');
      expect(refused.out).not.toContain('The export does NOT hold');
    }
    expect(await offboardingStatus(t.db, tenantId)).toEqual(before);

    const r = await run('offboard-tenant', ['delete', '--tenant', tenantId], {
      CRM_DEV_SECRETS_DIR: secretsDir,
    });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('The export does NOT hold the following');
    expect(r.out).toMatch(/^ {2}workflows: /m);
    expect(r.out).toContain('whatsapp 1, meta_leads 0, website_forms 0');
    expect(r.out).toContain('Dry run: nothing changed.');
  }, 120_000);

  it('restore-tenant move --confirm: prints every list a person must check, to its last line, and names nobody', async () => {
    const { tenantId, admin } = await clinic('Move command');
    const ids = { workflow: uuidv7(), contact: uuidv7(), task: uuidv7(), run: uuidv7(), lost: uuidv7() };
    const definition = JSON.stringify({ steps: [{ id: 'recall', type: 'wait', durationMs: 86_400_000 }] });
    const ago = new Date(Date.now() - 3_600_000);
    const loc = (await root.query('select id from platform.location where tenant_id = $1', [tenantId]))
      .rows[0].id;
    await root.query(
      `insert into contact.contact (tenant_id, id, name, location_id, created_at, updated_at) values ($1, $2, 'Synthetic Quillfeather', $3, $4, $4)`,
      [tenantId, ids.contact, loc, ago],
    );
    await root.query(
      `insert into platform.workflow (tenant_id, id, name, trigger_event, definition, status, version, created_at)
       values ($1, $2, 'Recall', 'contact.created', $3, 'active', 1, $4)`,
      [tenantId, ids.workflow, definition, ago],
    );
    await root.query(
      `insert into platform.workflow_version (tenant_id, workflow_id, version, definition, trigger_event, allow_chained, content_hash, published_at)
       values ($1, $2, 1, $3, 'contact.created', false, encode(sha256('x'), 'hex'), $4)`,
      [tenantId, ids.workflow, definition, ago],
    );
    for (const [id, about] of [
      [ids.run, ids.contact],
      [ids.lost, ids.lost],
    ])
      await root.query(
        `insert into platform.workflow_run (tenant_id, id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id, trigger_entity_version, origin, chain_depth, anchor_value, correlation_id, created_at, updated_at)
         values ($1, $2, $3, 1, 'contact', $4, $2, 1, 'user', 0, $5, $2, $5, $5)`,
        [tenantId, id, ids.workflow, about, ago],
      );
    await root.query(
      `insert into task.task (tenant_id, id, location_id, due_at, state, type_code, title, origin, created_at, updated_at)
       values ($1, $2, $3, $4, 'open', 'call_back', 'Call back', 'user', $4, $4)`,
      [tenantId, ids.task, loc, ago],
    );
    const { id: early } = await t.db.withTenant(tenantId, (tx) =>
      requestExport(tx, { registry, clock }, { membershipId: admin, correlationId: uuidv7() }),
    );
    await writeExports();
    const { tenantId: to } = await makeTenant(t.db, 'Move command target', 'AE');
    for (const id of [tenantId, to])
      await startMaintenance(t.db, { tenantId: id, reason: 'move', ...OPS, clock, registry });
    // M12-02d: only an export asked for after the maintenance began is taken, and one command asks for it and says how far it is
    const older = await run('restore-tenant', ['move', '--from', tenantId, '--export', early, '--to', to]);
    expect(older.code, older.out).toBe(2);
    expect(older.out).toContain('Refused (export_before_maintenance)');
    const forMove = ['export-for-move', '--tenant', tenantId, '--admin', admin];
    expect((await run('restore-tenant', forMove)).out).toContain('No export was made for a move');
    const asked = await run('restore-tenant', [...forMove, '--confirm']);
    expect(asked.code, asked.out).toBe(0);
    expect(asked.out).toContain('Asked for. The worker writes it.');
    await writeExports();
    const written = await run('restore-tenant', forMove);
    const exportId = /^Ready\. Give it to the move: --export (\S+)\. /m.exec(written.out)?.[1] as string;
    expect(asked.out, written.out).toContain(`export ${exportId}: queued`);

    // a website entry that came after the export: named and refused, until the operator accepts it (M12-05)
    const late = uuidv7();
    await wipe.query(
      `insert into inbound.inbox (id, hosted_form_id, tenant_id, system, vendor_event_id, event_type, payload, source, received_at, processed)
       values ($1::uuid, $1::uuid, $2, 'hosted_form', 'late', 'entry', '{"note":"Quillfeather"}', 'hosted_form', now(), false)`,
      [late, tenantId],
    );
    const args = ['move', '--from', tenantId, '--export', exportId, '--to', to, '--confirm'];
    const refused = await run('restore-tenant', args);
    expect(refused.code, refused.out).toBe(2);
    expect(refused.out).toContain('Refused (entries_left_behind)');
    expect(refused.out).toContain(`  ${late}  website form  received `);
    expect(refused.out).not.toContain('Quillfeather');

    const r = await run('restore-tenant', [...args, '--accept-waiting-left-behind']);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`  ${late}  website form  received `);
    const due = new Date(ago.getTime() + 86_400_000).toISOString();
    expect(r.out).toMatch(/^CHECK automation runs that were waiting .*: 2$/m);
    expect(r.out).toContain(`  contact ${ids.contact}  workflow ${ids.workflow}  step recall  ${due}\n`);
    expect(r.out).toContain(
      `  contact ${ids.lost}  workflow ${ids.workflow}  step recall  ${due}  record not restored\n`,
    );
    expect(r.out).toContain('  end of this list: 2\n');
    expect(r.out).toMatch(
      /^CHECK Tasks already overdue at the load.*may already have gone out before.*: 1$/m,
    );
    expect(r.out).toContain(`  ${ids.task}\n  end of this list: 1\n`);
    expect(r.out).toContain('Done. Restore marker set');
    expect(r.out).not.toMatch(/Quillfeather|Call back/);

    const open = ['end-maintenance', '--tenant', to, '--reason', 'moved', '--confirm'];
    // the old clinic's number and Page are asked about first
    expect((await run('tenant-lifecycle', open)).out).toContain('Refused (connections_not_released)');
    await nothingToRelease(t.db, clock, to);
    // then the reminders (M12-02c), then the entries
    expect((await run('tenant-lifecycle', open)).out).toContain('Refused (reminders_not_set_up)');
    await remindersDone(t.db, clock, to);
    const closed = await run('tenant-lifecycle', open);
    expect(closed.code, closed.out).toBe(2);
    expect(closed.out).toContain(`  ${late}  website form  received `);
    expect(closed.out).toContain('--accept-entries-left-behind');
    const opened = await run('tenant-lifecycle', [...open, '--accept-entries-left-behind']);
    expect(opened.code, opened.out).toBe(0);
  }, 120_000);
});
