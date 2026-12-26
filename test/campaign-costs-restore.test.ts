// M16-16 (outline test 6): the campaign costs a business typed in the export, a move, a cancelled move and a restore in the same
// business (export format 17, 18 when joined; the entity `campaign_costs`, which `requires` its field and clears `updated_by` on a
// move). Real PostgreSQL 18, the real export, move, cancel and restore; synthetic data only; time from the TestClock.
//   * the export holds every typed amount, exact (bigint, never a float);
//   * a move brings every row across equal, without the member who typed it; the old business keeps its own; no event;
//   * a cancelled move leaves the old business's amounts as they were, and a second move to a new target brings them again;
//   * a restore in the same business puts back what a disaster deleted, and an amount typed again after the export stays
//     the live one (the row with the same field, option, month and currency is left out and counted).
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EXPORT_SOURCES,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { contactErasureKind } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { cancelMove, restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1616' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 9));
const clock = new TestClock('2032-03-01T08:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const TABLE = 'inquiry.campaign_cost';
const catalogue = registerConversationPermissions(platformPermissions());
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-campaign-cost-restore-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/** a business with one choice field and four typed amounts: two months, two currencies, one large, one typed by a member */
async function clinic(label: string) {
  const n = ++seq;
  const tn = await makeTenant(t.db, `Campaign cost restore ${label} ${n}`, 'AE');
  const member = (
    await addStaffMember(t.db, testKeys(), {
      tenantId: tn.tenantId,
      email: `campaign-cost-${n}@example.invalid`,
    })
  ).membershipId;
  await grantPermissions(t.db, tn.tenantId, { kind: 'membership', id: member }, [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ]);
  const field = await t.db.withTenant(tn.tenantId, (tx) =>
    createFieldDefinition(tx, clock, catalogue, actor, {
      entityType: 'inquiry',
      permission: null,
      key: 'campaign_group',
      label: 'Campaign group',
      type: 'choice',
      filterable: true,
      options: [{ label: 'Spring' }, { label: 'Summer' }],
    } as never),
  );
  const [spring, summer] = field.options.map((o) => o.id) as [string, string];
  for (const [option, month, currency, amount, by] of [
    [spring, '2032-01-01', 'AED', '125000', member],
    [spring, '2032-01-01', 'INR', '2500000', null],
    [summer, '2032-02-01', 'AED', '99999999999999', null],
    [summer, '2032-01-01', 'AED', '0', null],
  ] as const)
    await root.query(
      `insert into ${TABLE} (tenant_id, field_id, option_id, month, currency, amount_minor, updated_by) values ($1, $2, $3, $4, $5, $6, $7)`,
      [tn.tenantId, field.id, option, month, currency, amount, by],
    );
  return { ...tn, member, fieldId: field.id, spring, summer };
}
type Clinic = Awaited<ReturnType<typeof clinic>>;
/** the rows as the database has them, the tenant left out, bigint as text so nothing is rounded */
const dbRows = async (tenantId: string) =>
  (
    await root.query(
      `select to_jsonb(x) - 'tenant_id' || jsonb_build_object('amount_minor', x.amount_minor::text) as r
         from ${TABLE} x where tenant_id = $1 order by x.id`,
      [tenantId],
    )
  ).rows.map((x: { r: Record<string, unknown> }) => x.r);
const withoutMember = (rows: Record<string, unknown>[]) => rows.map(({ updated_by: _, ...r }) => r);
const count = async (table: string, tenantId: string): Promise<number> =>
  (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [tenantId])).rows[0].n;
const entity = (): string => {
  const e = EXPORT_SOURCES.find((s) => s.table === TABLE)?.entity;
  if (!e) throw new Error(`${TABLE} is not an entity of the export`);
  return e;
};

async function drain(): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `campaign-cost-${pool}`,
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
const enter = (tenantId: string) =>
  startMaintenance(t.db, { tenantId, reason: 'move', ...OPS, clock, registry });
async function target(): Promise<string> {
  const { tenantId } = await makeTenant(t.db, `Campaign cost target ${++seq}`, 'AE');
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

describe('the export', () => {
  it('holds every typed amount, exact, in the entity of the table', async () => {
    const c = await clinic('export');
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(manifest.files.find((f) => f.entity === entity())?.rows).toBe(4);
    const lines = (
      await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, `${entity()}.jsonl`))
    )
      .toString('utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((r) => r.amount_minor).sort((a, b) => Number(a) - Number(b))).toEqual([
      0, 125_000, 2_500_000, 99_999_999_999_999,
    ]);
    expect(
      lines.every((r) => typeof r.month === 'string' && /^\d{4}-\d{2}-01$/.test(r.month as string)),
    ).toBe(true);
  }, 120_000);
});

describe('a move', () => {
  it('brings every row across equal, without the member who typed it; the old business keeps its own; no event', async () => {
    const c = await clinic('move');
    const before = await dbRows(c.tenantId);
    expect(
      before.some((r) => r.updated_by !== null),
      'planted: a member typed one',
    ).toBe(true);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.missingReferences[entity()]).toBe(0);
    const moved = await dbRows(to);
    expect(withoutMember(moved)).toEqual(withoutMember(before));
    expect(moved.every((r) => r.updated_by === null)).toBe(true);
    expect(await dbRows(c.tenantId)).toEqual(before);
    expect(await count('platform.business_event', to)).toBe(0);
  }, 180_000);

  it('a cancelled move leaves the old business as it was; a second move to a new target brings every row again', async () => {
    const c = await clinic('cancel');
    const before = await dbRows(c.tenantId);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const first = await target();
    await move(c, exportId, first);
    expect(withoutMember(await dbRows(first))).toEqual(withoutMember(before));
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: c.tenantId, toTenantId: first, confirm: true, ...OPS },
    );
    expect(await dbRows(c.tenantId)).toEqual(before);
    const second = await target();
    expect(await move(c, exportId, second)).toMatchObject({ marked: true });
    expect(withoutMember(await dbRows(second))).toEqual(withoutMember(before));
  }, 180_000);
});

describe('a restore in the same business', () => {
  it('puts back what a disaster deleted, equal; an amount typed again after the export stays the live one; a second restore changes nothing', async () => {
    const c = await clinic('place');
    const exportId = await takeExport(c);
    const exported = await dbRows(c.tenantId);
    // after the export the business typed January's Spring AED again (a new row: the old one was removed first)
    await root.query(`delete from ${TABLE} where tenant_id = $1 and option_id = $2 and currency = 'AED'`, [
      c.tenantId,
      c.spring,
    ]);
    const retyped = uuidv7();
    await root.query(
      `insert into ${TABLE} (tenant_id, id, field_id, option_id, month, currency, amount_minor) values ($1, $2, $3, $4, '2032-01-01', 'AED', 130000)`,
      [c.tenantId, retyped, c.fieldId, c.spring],
    );
    // the disaster deletes the other rows
    await root.query(`delete from ${TABLE} where tenant_id = $1 and id <> $2`, [c.tenantId, retyped]);
    await enter(c.tenantId);
    const restore = () => restoreTenant(deps(), { tenantId: c.tenantId, exportId, confirm: true, ...OPS });
    await restore();
    const after = await dbRows(c.tenantId);
    const typedAgain = exported.find((r) => r.option_id === c.spring && r.currency === 'AED');
    expect(after.map((r) => r.id).sort()).toEqual(
      [...exported.filter((r) => r !== typedAgain).map((r) => r.id), retyped].sort(),
    );
    expect(after.find((r) => r.id === retyped)?.amount_minor).toBe('130000');
    for (const row of exported.filter((r) => r !== typedAgain))
      expect(after.find((r) => r.id === row.id)).toEqual(row);
    await restore();
    expect(await dbRows(c.tenantId)).toEqual(after);
  }, 180_000);
});
