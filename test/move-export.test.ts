// M12-02d, second part (PADR-100): the export a move needs is made after the clinic was closed, so nothing staff saved is lost; it is
// the only export that runs in maintenance; it is handed over only when nothing changed while it was written; and a move takes no other
// export. Real PostgreSQL 18, the real worker and the real files helper; synthetic data only. The command itself: export-move-cli.test.ts.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { registerRestoreRebuildKinds, registerTenantExport } from '../src/app/tenant-export.ts';
import { recordConsent, updateContact } from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { Database } from '../src/platform/db/index.ts';
import { requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  cancelMove,
  type ExportForMoveReport,
  exportForMove,
  moveTenant,
  readUniteBeforeReopen,
  restoreTenant,
} from '../src/platform/restore/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { clearIpAllowlistAsOperator } from '../src/platform/security/recovery.ts';
import { commandLines } from '../src/platform/tenancy/after-export.ts';
import { endMaintenance, startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import {
  abandonRestoreRun,
  beginRestoreRun,
  restoreUnfinished,
} from '../src/platform/tenancy/restore-marker.ts';
import { enqueue, LEASE_MARGIN_MS, type WorkKind } from '../src/platform/work/index.ts';
import { createTestDb, makeSandbox, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { type RestoreRig, restoreWorlds, type World } from './support/restore-world.ts';

const clock = new TestClock('2026-12-23T09:00:00Z');
const { registry } = buildRuntime(clock);
const catalogue = registerConversationPermissions(platformPermissions());
const rig = {} as RestoreRig;
const { world, ctxOf, emptyTarget, drain } = restoreWorlds(rig, {
  clock,
  registry,
  catalogue,
  keys: testKeys(),
  permissions: [
    'export.run',
    'health_data.view',
    'sensitive_data.view',
    'revenue.view',
    'conversations.view',
  ],
});
const OPS = { operator: 'ops.handle', ticket: 'OPS-1224' };
const MINUTE = 60_000;

/** maintenance holds it (`test.held`); it runs and says nothing good about itself (`test.counts`); it runs and is harmless */
const testKind = (name: string, pause: WorkKind['pause']): WorkKind => ({
  name,
  pool: 'c',
  priority: 3,
  orderingKey: 'none',
  expiry: { kind: 'never', reason: 'a kind of this test only' },
  pause,
  retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 1000 },
  leaseMs: 60_000,
  timeoutMs: 30_000,
  deadLetterOwner: 'platform_operations',
  handler: async (ctx) => {
    await ctx.inTenant((tx) => ctx.completeIn(tx));
    return { status: 'done' };
  },
});
registry.register(testKind('test.held', { maintenance: 'hold', suspended: 'hold' }));
registry.register(testKind('test.counts', { maintenance: 'run', suspended: 'hold', besideExport: 'counts' }));
registry.register(
  testKind('test.harmless', { maintenance: 'run', suspended: 'hold', besideExport: 'harmless' }),
);

let t: TestDb;
let root: pg.Client;
let dir: string;
/** done once, when the worker is about to write the Contacts of an export: after its first look and before its last */
let whileWritten: (() => Promise<unknown>) | undefined;
/** done once, when a move reads the first file of its export: after its checks and before the old clinic is closed */
let whileChecked: (() => Promise<unknown>) | undefined;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  dir = mkdtempSync(join(tmpdir(), 'crm-move-export-test-'));
  const plain = createFiles({ dir, encryptionKey: randomBytes(32) });
  const files = new Proxy(plain, {
    get(target, p) {
      const v = Reflect.get(target, p, target) as unknown;
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        if (p === 'put' && String(args[1]).endsWith('/contacts.jsonl')) {
          const f = whileWritten;
          whileWritten = undefined;
          await f?.();
        }
        if (p === 'get') {
          const f = whileChecked;
          whileChecked = undefined;
          await f?.();
        }
        return v.apply(target, args);
      };
    },
  }) as Files;
  Object.assign(rig, { t, root, files });
  registerTenantExport(registry, { db: t.db, clock, files });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterEach(() => {
  whileWritten = undefined;
  whileChecked = undefined;
});
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const command = (tenantId: string) => ({ tenantId, reason: 'move', ...OPS, clock, registry });
const close = (tenantId: string) => startMaintenance(t.db, command(tenantId));
const reopen = (tenantId: string) => endMaintenance(t.db, command(tenantId));
const ask = (
  w: { tenantId: string; membershipId: string },
  confirm = true,
  files: Files | undefined = rig.files,
): Promise<ExportForMoveReport> =>
  exportForMove(
    { db: t.db, clock, registry, files, permissions: catalogue },
    { tenantId: w.tenantId, membershipId: w.membershipId, confirm, ...OPS },
  );
/** asked for, written by the worker, and what became of it */
async function made(w: World): Promise<ExportForMoveReport> {
  await ask(w);
  await drain();
  return ask(w, false);
}
async function ready(w: World): Promise<string> {
  const r = await made(w);
  expect(r).toMatchObject({ state: 'done', errorCode: null, damaged: false });
  return r.exportId as string;
}
const ordinary = (w: World) =>
  t.db.withTenant(w.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: w.membershipId, correlationId: uuidv7() }),
  );
const newTarget = async (label: string): Promise<string> => {
  const { tenantId } = await emptyTarget(label);
  await close(tenantId);
  return tenantId;
};
const move = (from: string, exportId: string, to: string, confirm = true) =>
  moveTenant(
    { db: t.db, clock, registry, files: rig.files },
    { fromTenantId: from, exportId, toTenantId: to, confirm, acceptWaiting: true, ...OPS },
  );
const restore = (tenantId: string, exportId: string) =>
  restoreTenant(
    { db: t.db, clock, registry, files: rig.files },
    { tenantId, exportId, confirm: true, ...OPS },
  );
const codeOf = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => 'not refused',
    (e: { code?: unknown }) => e.code ?? e,
  );
const one = async (sql: string, args: unknown[]) => (await root.query(sql, args)).rows[0];
const itemOf = (exportId: string) =>
  one(
    "select state, attempt, runs_in_maintenance from platform.work_item where ref_id = $1 and kind = 'tenant.export'",
    [exportId],
  );
const exportRow = (id: string) =>
  one('select state, error_code from platform.tenant_export where id = $1', [id]);
const tenantRow = (id: string) =>
  one('select mode, move_source, moved_to from platform.tenant where id = $1', [id]);
const queue = async (tenantId: string, kind: string): Promise<string> =>
  (await t.db.withTenant(tenantId, (tx) =>
    enqueue(tx, registry, clock, { kind, correlationId: uuidv7() }),
  )) as string;
/** a worker takes the item now, as the claim does */
const taken = (id: string) =>
  root.query(
    `update platform.work_item set state = 'claimed', attempt = attempt + 1, claimed_by = 'move-export', claimed_at = $2, lease_until = $3 where id = $1`,
    [id, clock.now(), new Date(clock.now().getTime() + MINUTE)],
  );
const leaseUntil = (id: string, ms: number) =>
  root.query('update platform.work_item set lease_until = $2 where id = $1', [
    id,
    new Date(clock.now().getTime() + ms),
  ]);
const ended = (id: string) =>
  root.query(
    "update platform.work_item set state = 'done', finished_at = $2, lease_until = null where id = $1",
    [id, clock.now()],
  );
const rowsOf = async (tenantId: string, exportId: string, entity: string) =>
  (await rig.files.get(tenantId, await exportFileKey(rig.files, tenantId, exportId, `${entity}.jsonl`)))
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
const rename = (w: World, name: string) =>
  t.db.withTenant(w.tenantId, (tx) => updateContact(ctxOf(tx), w.contactIds[0] as string, { name }));

// ====================================================================================================================
describe('the command', () => {
  it('in maintenance its export is written, and an ordinary one stays held; asked again it is the same one; a dry run writes nothing', async () => {
    const w = await world('command');
    const { id: held } = await ordinary(w);
    await close(w.tenantId);
    expect(await ask(w, false)).toMatchObject({
      dryRun: true,
      exportId: null,
      state: null,
      requested: false,
    });
    const count = async () =>
      Number(
        (await one('select count(*) as n from platform.tenant_export where tenant_id = $1', [w.tenantId])).n,
      );
    expect(await count()).toBe(1);

    const first = await ask(w);
    expect(first).toMatchObject({ state: 'queued', requested: true });
    expect(await ask(w)).toMatchObject({ exportId: first.exportId, state: 'queued', requested: false });
    await drain();
    expect(await ask(w)).toMatchObject({ exportId: first.exportId, state: 'done', requested: false });
    expect(await count()).toBe(2);
    expect(await itemOf(first.exportId as string)).toMatchObject({
      state: 'done',
      runs_in_maintenance: true,
    });
    expect(await itemOf(held)).toMatchObject({ state: 'ready', attempt: 0, runs_in_maintenance: false });

    const audit = await root.query(
      "select data from platform.audit_log where tenant_id = $1 and action = 'tenant.move_export_requested'",
      [w.tenantId],
    );
    expect(audit.rows.map((r) => r.data)).toEqual([
      { ...OPS, export_id: first.exportId, membership: w.membershipId, mode_changes: 1, restores: 0 },
    ]);

    // a file of it is gone: another one is asked for
    await rig.files.delete(
      w.tenantId,
      await exportFileKey(rig.files, w.tenantId, first.exportId as string, 'contacts.jsonl'),
    );
    expect(await ask(w, false)).toMatchObject({ exportId: first.exportId, damaged: true });
    const second = await ask(w);
    expect(second).toMatchObject({ requested: true, damaged: false });
    expect(second.exportId).not.toBe(first.exportId);
    await drain();
    // the audit trail shows both, and a move takes only the newer one
    const asked = await root.query(
      "select data ->> 'export_id' as id from platform.audit_log where tenant_id = $1 and action = 'tenant.move_export_requested' order by at, id",
      [w.tenantId],
    );
    expect(asked.rows.map((r) => r.id).sort()).toEqual([first.exportId, second.exportId].sort());
    const to = await newTarget('command');
    expect(await codeOf(move(w.tenantId, first.exportId as string, to))).toMatch(/^export_/);
    expect((await tenantRow(w.tenantId)).moved_to).toBeNull();
    expect((await move(w.tenantId, second.exportId as string, to)).marked).toBe(true);
  });

  it('refuses a clinic that is not closed for a move, and a person who may not have the export; nothing is written', async () => {
    const w = await world('refusals');
    const other = await world('refusals-other');
    const few = (await emptyTarget('refusals-few')).membershipId;
    expect(await codeOf(ask(w))).toBe('not_in_maintenance');
    expect(await codeOf(ask(w, false))).toBe('not_in_maintenance');
    expect(await codeOf(ask({ tenantId: uuidv7(), membershipId: w.membershipId }))).toBe('unknown_tenant');
    const sandbox = (await makeSandbox(t.db, 'Move export sandbox')).tenantId;
    expect(await codeOf(ask({ tenantId: sandbox, membershipId: w.membershipId }))).toBe('sandbox_tenant');
    await requestOffboarding(t.db, { tenantId: other.tenantId, ...OPS, clock });
    expect(await codeOf(ask(other))).toBe('offboarding_started');

    await close(w.tenantId);
    for (const membershipId of [other.membershipId, few, uuidv7()])
      expect(await codeOf(ask({ tenantId: w.tenantId, membershipId }))).toBe('not_export_admin');
    expect(
      await codeOf(
        exportForMove(
          { db: t.db, clock, registry, files: undefined, permissions: catalogue },
          { tenantId: w.tenantId, membershipId: w.membershipId, confirm: true, ...OPS },
        ),
      ),
    ).toBe('files_unavailable');
    await t.db.withTenant(w.tenantId, (tx) =>
      beginRestoreRun(tx, { runId: uuidv7(), exportId: uuidv7(), sourceTenantId: w.tenantId }),
    );
    expect(await codeOf(ask(w))).toBe('restore_unfinished');
    expect(
      (await root.query('select 1 from platform.tenant_export where tenant_id = $1', [w.tenantId])).rows,
    ).toEqual([]);
  });

  it('the daily limit counts it and does not stop it; nobody else can give an item the right to run in maintenance', async () => {
    const w = await world('limit');
    for (let i = 0; i < 10; i++) await ordinary(w);
    await expect(ordinary(w)).rejects.toMatchObject({ code: 'plan_limit_reached' });
    await close(w.tenantId);
    expect(await ask(w)).toMatchObject({ requested: true });

    await expect(
      t.db.withTenant(w.tenantId, (tx) =>
        enqueue(tx, registry, clock, { kind: 'test.held', correlationId: uuidv7(), runsInMaintenance: true }),
      ),
    ).rejects.toThrow('has no items that run in maintenance');
    expect(
      registry
        .all()
        .filter((k) => k.pause.maintenanceByItem)
        .map((k) => k.name),
    ).toEqual(['tenant.export']);
    const naming = (word: RegExp) =>
      ['src', 'tools'].flatMap((d) =>
        readdirSync(d, { recursive: true, encoding: 'utf8' })
          .filter((f) => f.endsWith('.ts') && word.test(readFileSync(join(d, f), 'utf8')))
          .map((f) => join(d, f)),
      );
    expect(naming(/requestExportForMove\(/).sort()).toEqual([
      'src/platform/export/request.ts',
      'src/platform/restore/move-export.ts',
    ]);
    expect(naming(/runsInMaintenance: /)).toEqual(['src/platform/export/request.ts']);
  });
});

// ====================================================================================================================
describe('what a move accepts', () => {
  it('only an export made in this maintenance with nothing loaded since; refused in a dry run too, and nothing is marked', async () => {
    const w = await world('accepts');
    const { id: before } = await ordinary(w);
    await drain();
    await close(w.tenantId);
    const to = await newTarget('accepts');
    const refused = async (id: string, why: string) => {
      for (const confirm of [false, true])
        expect(await codeOf(move(w.tenantId, id, to, confirm)), why).toBe('export_before_maintenance');
      expect((await tenantRow(to)).move_source).toBeNull();
      expect((await tenantRow(w.tenantId)).moved_to).toBeNull();
    };
    await refused(before, 'made before the maintenance');
    await root.query('update platform.tenant_export set requested_at = $2 where id = $1', [
      before,
      new Date(clock.now().getTime() + 2 * MINUTE),
    ]);
    await refused(before, 'and the clock of its host was ahead');

    const earlier = await ready(w);
    await reopen(w.tenantId);
    await rename(w, 'Changed between the two');
    await close(w.tenantId);
    await refused(earlier, 'made in an earlier maintenance');

    const loaded = await ready(w);
    const run = { runId: uuidv7(), exportId: loaded };
    await t.db.withTenant(w.tenantId, async (tx) => {
      await beginRestoreRun(tx, { ...run, sourceTenantId: w.tenantId });
      await abandonRestoreRun(tx, { ...run, ...OPS });
    });
    await refused(loaded, 'something was loaded into the old clinic after it');

    // an export of another clinic is unknown here, with a proof of its own or without
    const other = await world('accepts-other');
    await close(other.tenantId);
    expect(await codeOf(move(w.tenantId, await ready(other), to))).toBe('export_not_found');

    expect((await move(w.tenantId, await ready(w), to)).marked).toBe(true);
  });

  it('an operator command that wrote into the old clinic after the export is named with its time, in the dry run and in the move; one before it is not', async () => {
    const w = await world('commands');
    const other = await world('commands-other');
    await close(w.tenantId);
    await close(other.tenantId);
    // no Location of these clinics has Unite, so nobody is asked; the command leaves its row all the same
    const readUnite = (tenantId: string) =>
      readUniteBeforeReopen(
        {
          db: t.db,
          clock,
          registry,
          keys: undefined,
          readerFor: () => {
            throw new Error('Unite must not be asked');
          },
          applier: undefined as never,
        },
        { tenantId, confirm: true, ...OPS },
      );
    await readUnite(w.tenantId);
    const exportId = await ready(w);
    await readUnite(other.tenantId);
    // the clinic itself came here by an earlier move: such a row has an id without an order, and the time it had there
    await root.query(
      `insert into platform.audit_log (tenant_id, id, at, actor_type, action, entity_type, entity_id, correlation_id)
       values ($1, 'ffffffff-ffff-ffff-ffff-ffffffffffff', now() - interval '30 days', 'operator', 'tenant.unite_read', 'tenant', $2, $3)`,
      [w.tenantId, uuidv7(), uuidv7()],
    );
    const to = await newTarget('commands');
    expect((await move(w.tenantId, exportId, to, false)).commandsAfterExport).toEqual([]);
    await readUnite(w.tenantId);
    expect(commandLines((await move(w.tenantId, exportId, to, false)).commandsAfterExport ?? [])).toEqual([
      expect.stringMatching(/^CHECK: 1 operator command/),
      expect.stringMatching(/^ {2}read-unite {2}\d{4}-.*Z {2}\(the new clinic reads Unite itself/),
    ]);
    // this one the new clinic does not repair, so the way out is printed
    await clearIpAllowlistAsOperator(t.db, {
      tenantId: w.tenantId,
      dryRun: false,
      correlationId: uuidv7(),
      ...OPS,
    });
    const named = [
      { command: 'read-unite', at: expect.any(Date), note: expect.any(String) },
      { command: 'clear-ip-allowlist', at: expect.any(Date), note: null },
    ];
    const dry = await move(w.tenantId, exportId, to, false);
    expect(dry.commandsAfterExport).toEqual(named);
    expect(commandLines(dry.commandsAfterExport ?? []).join('\n')).toMatch(
      /\n {2}clear-ip-allowlist {2}\d{4}-.*Z\nMake a new export/,
    );
    expect((await move(w.tenantId, exportId, to)).commandsAfterExport).toEqual(named);
  });

  it('one asked for in an earlier stay never starts in a later one; one older than the maintenance is refused by its time too', async () => {
    const w = await world('stays');
    await close(w.tenantId);
    const { exportId: early } = await ask(w);
    await reopen(w.tenantId);
    await close(w.tenantId);
    await drain();
    expect(await exportRow(early as string)).toEqual({ state: 'failed', error_code: 'changed_meanwhile' });
    const exportId = await ready(w);
    await root.query(
      `update platform.tenant_export x set requested_at = t.maintenance_since - interval '1 second'
         from platform.tenant t where t.id = x.tenant_id and x.id = $1`,
      [exportId],
    );
    expect(await codeOf(move(w.tenantId, exportId, await newTarget('stays')))).toBe(
      'export_before_maintenance',
    );
  });

  it('what staff changed just before the maintenance is in the new clinic; after a cancel the same export goes into another one', async () => {
    const w = await world('whole-way');
    const [contact, stopped] = w.contactIds as [string, string];
    const starts = new Date(clock.now().getTime() + 50 * 3_600_000);
    await rename(w, 'Renamed Just Before');
    await root.query('update platform.booking set starts_at = $2, ends_at = $3 where id = $1', [
      w.bookingId,
      starts,
      new Date(starts.getTime() + 1_800_000),
    ]);
    const point = await one(
      "select p.id from contact.contact_point p join contact.contact_point_link l on l.tenant_id = p.tenant_id and l.contact_point_id = p.id where l.contact_id = $1 and p.kind = 'phone'",
      [stopped],
    );
    const consent = await t.db.withTenant(w.tenantId, (tx) =>
      recordConsent(ctxOf(tx), {
        contactPointId: point.id,
        contactId: stopped,
        channel: 'whatsapp',
        purpose: 'marketing',
        kind: 'opt_out',
        source: 'form',
      }),
    );
    await close(w.tenantId);
    const exportId = await ready(w);
    const arrived = async (to: string) => ({
      name: (await one('select name from contact.contact where tenant_id = $1 and id = $2', [to, contact]))
        ?.name,
      starts: (
        await one('select starts_at from platform.booking where tenant_id = $1 and id = $2', [
          to,
          w.bookingId,
        ])
      )?.starts_at,
      stop: (await one('select kind from contact.consent where tenant_id = $1 and id = $2', [to, consent.id]))
        ?.kind,
    });
    const all = { name: 'Renamed Just Before', starts, stop: 'opt_out' };
    const first = await newTarget('whole-way-1');
    await move(w.tenantId, exportId, first);
    expect(await arrived(first)).toEqual(all);
    expect(await codeOf(ask(w))).toBe('moved_out');

    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: w.tenantId, toTenantId: first, confirm: true, acceptWaiting: true, ...OPS },
    );
    const second = await newTarget('whole-way-2');
    await move(w.tenantId, exportId, second);
    expect(await arrived(second)).toEqual(all);
  });

  it('the same move a second time ends within the time limit, on a clinic the database has no statistics of (M12-06a-F1)', async () => {
    const VISITS = 5000;
    const w = await world('second-run');
    const loc = w.tenant.locationIds[0] as string;
    // coming visits, each with its own person, of 20 doctors; no foreign keys while it fills the tables
    const filler = await t.raw('postgres');
    await filler.query('set session_replication_role = replica');
    const id = (part: string, n = 'i') =>
      `('00000000-0000-7000-${part}-' || lpad((${n})::text, 12, '0'))::uuid`;
    const at = `$2::timestamptz + (1 + i / 20) * interval '1 hour'`;
    const fill = (sql: string, args: unknown[]) => filler.query(sql, [w.tenantId, ...args]);
    await fill(
      `insert into platform.bookable_resource (tenant_id, id, location_id, name)
       select $1, ${id('8010')}, $2, 'Doctor ' || i from generate_series(0, 19) i`,
      [loc],
    );
    await fill(
      `insert into contact.contact (tenant_id, id, name, location_id, created_at, updated_at)
       select $1, ${id('8011')}, 'Synthetic ' || i, $2, now(), now() from generate_series(1, $3::int) i`,
      [loc, VISITS],
    );
    await fill(
      `insert into platform.booking (tenant_id, id, location_id, service_id, starts_at, ends_at, capacity)
       select $1, ${id('8012')}, $3, (select service_id from platform.booking where id = $4), ${at}, ${at} + interval '30 minutes', 1
         from generate_series(1, $5::int) i`,
      [clock.now(), loc, w.bookingId, VISITS],
    );
    await fill(
      `insert into platform.booking_attendee (tenant_id, id, booking_id, contact_id)
       select $1, ${id('8013')}, ${id('8012')}, ${id('8011')} from generate_series(1, $2::int) i`,
      [VISITS],
    );
    await fill(
      `insert into platform.booking_resource (tenant_id, id, booking_id, resource_id)
       select $1, ${id('8014')}, ${id('8012')}, ${id('8010', 'i % 20')} from generate_series(1, $2::int) i`,
      [VISITS],
    );
    await fill(
      `insert into platform.resource_occupancy (tenant_id, resource_id, kind, booking_resource_id, occupied)
       select $1, ${id('8010', 'i % 20')}, 'booking', ${id('8014')}, tstzrange(${at}, ${at} + interval '30 minutes', '[)')
         from generate_series(1, $3::int) i`,
      [clock.now(), VISITS],
    );
    // the database knows the old clinic; what is loaded after this it does not know, and no background analyze may tell it
    const background = async (on: boolean) => {
      for (const name of [
        'platform.booking',
        'platform.booking_attendee',
        'platform.booking_resource',
        'iam.service_relationship',
      ])
        await root.query(
          `alter table ${name} ${on ? 'reset (autovacuum_enabled)' : 'set (autovacuum_enabled = false)'}`,
        );
    };
    // the limit of the running product, not the longer one of the other tests
    const db = new Database({ ...t.config, statementTimeoutMs: 5000 });
    try {
      await background(false);
      await root.query('analyze');

      await close(w.tenantId);
      const exportId = await ready(w);
      const to = await newTarget('second-run-to');
      const again = () =>
        moveTenant(
          { db, clock, registry, files: rig.files },
          { fromTenantId: w.tenantId, exportId, toTenantId: to, confirm: true, acceptWaiting: true, ...OPS },
        );
      const treated = () =>
        root
          .query(
            'select id, resource_id, contact_id, source, valid_from, valid_until from iam.service_relationship where tenant_id = $1 order by id',
            [to],
          )
          .then((r) => r.rows);
      const first = await again();
      expect(first.marked).toBe(true);
      const after = await treated();
      expect(after.length).toBeGreaterThanOrEqual(VISITS);
      const second = await again();
      expect(second.marked).toBe(true);
      expect(second.callList?.length).toBeGreaterThanOrEqual(VISITS);
      expect(await treated()).toEqual(after);
    } finally {
      await db.close();
      await background(true); // for the tests after this one
    }
  }, 120_000);

  it('the old clinic opened and closed, or loaded into, between the checks of the move and its closing: refused', async () => {
    const w = await world('window');
    await close(w.tenantId);
    const to = await newTarget('window');
    const exportId = await ready(w);
    whileChecked = async () => {
      await reopen(w.tenantId);
      await rename(w, 'Saved in between');
      await close(w.tenantId);
    };
    expect(await codeOf(move(w.tenantId, exportId, to))).toBe('export_before_maintenance');
    expect((await tenantRow(w.tenantId)).moved_to).toBeNull();

    const again = await ready(w);
    whileChecked = () =>
      t.db.withTenant(w.tenantId, (tx) =>
        beginRestoreRun(tx, { runId: uuidv7(), exportId: again, sourceTenantId: w.tenantId }),
      );
    expect(await codeOf(move(w.tenantId, again, to))).toBe('export_before_maintenance');
    expect(
      (await root.query('select 1 from contact.contact where tenant_id = $1', [to])).rows,
      'nothing was loaded',
    ).toEqual([]);
    // the old clinic is marked by then: the way out is to cancel the move, and it works
    expect((await tenantRow(w.tenantId)).moved_to).toBe(to);
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: w.tenantId, toTenantId: to, confirm: true, acceptWaiting: true, ...OPS },
    );
    expect(await tenantRow(w.tenantId)).toMatchObject({ mode: 'maintenance', moved_to: null });
  });
});

// ====================================================================================================================
describe('work a worker took before the maintenance', () => {
  it('the export waits for it and then holds what it wrote; a dead worker is not waited for for ever; the waiting is no failure', async () => {
    const w = await world('waits');
    const item = await queue(w.tenantId, 'test.held');
    await taken(item);
    await close(w.tenantId);
    expect(await ask(w)).toMatchObject({ state: 'queued', workInFlight: true });
    await drain();
    const waiting = await ask(w);
    expect(waiting).toMatchObject({ state: 'queued', errorCode: 'work_in_flight', requested: false });
    await rename(w, 'Written by the held work');
    await ended(item);
    clock.advance(MINUTE + 1000);
    await drain();
    expect(await ask(w)).toMatchObject({ exportId: waiting.exportId, state: 'done', errorCode: null });
    expect((await rowsOf(w.tenantId, waiting.exportId as string, 'contacts')).map((r) => r.name)).toContain(
      'Written by the held work',
    );
    expect(
      (await one('select failures from platform.work_item where ref_id = $1', [waiting.exportId])).failures,
    ).toBe(0);

    const v = await world('dead-worker');
    await taken(await queue(v.tenantId, 'test.held'));
    await close(v.tenantId);
    clock.advance(MINUTE + LEASE_MARGIN_MS - 1000);
    expect(await made(v)).toMatchObject({ state: 'queued', errorCode: 'work_in_flight' });
    clock.advance(MINUTE + 1000);
    await drain();
    expect(await ask(v)).toMatchObject({ state: 'done' });
  });

  it('handed over only when each item is as it was at the start, looked at one by one', async () => {
    const cases: [
      string,
      'done' | 'changed_meanwhile' | 'restored_meanwhile',
      (w: World, old: string[]) => Promise<unknown>,
    ][] = [
      [
        'a claim that slipped through ran, and an old item was deleted: the sum is the same',
        'changed_meanwhile',
        async (_w, [a, b]) => {
          await taken(a as string);
          await ended(a as string);
          await root.query('delete from platform.work_item where id = $1', [b]);
        },
      ],
      [
        'only the deletion of an item that was there',
        'changed_meanwhile',
        (_w, [a]) => root.query('delete from platform.work_item where id = $1', [a]),
      ],
      ['an item is in the hands of a worker', 'changed_meanwhile', (_w, [a]) => taken(a as string)],
      [
        'an old item was taken and is done',
        'changed_meanwhile',
        async (_w, [a]) => {
          await taken(a as string);
          await ended(a as string);
        },
      ],
      [
        'a worker that was given up as dead goes on',
        'changed_meanwhile',
        (_w, [, , dead]) => leaseUntil(dead as string, MINUTE),
      ],
      [
        'a new item of a kind that counts ran',
        'changed_meanwhile',
        async (w) => {
          const id = await queue(w.tenantId, 'test.counts');
          await taken(id);
          await ended(id);
        },
      ],
      [
        'a harmless one ran, and a new held one came',
        'done',
        async (w) => {
          const id = await queue(w.tenantId, 'test.harmless');
          await taken(id);
          await ended(id);
          await queue(w.tenantId, 'test.held');
        },
      ],
      [
        'the clinic was opened and closed again',
        'changed_meanwhile',
        async (w) => {
          await reopen(w.tenantId);
          await close(w.tenantId);
        },
      ],
      [
        'a load began',
        'restored_meanwhile',
        (w) =>
          t.db.withTenant(w.tenantId, (tx) =>
            beginRestoreRun(tx, { runId: uuidv7(), exportId: uuidv7(), sourceTenantId: w.tenantId }),
          ),
      ],
    ];
    for (const [what, expected, meanwhile] of cases) {
      const w = await world('looks');
      const old = [await queue(w.tenantId, 'test.held'), await queue(w.tenantId, 'test.held')];
      // it ran and ended before the start, a moment before the maintenance: that says nothing
      const finished = await queue(w.tenantId, 'test.counts');
      await taken(finished);
      await ended(finished);
      // its worker is given up as dead: nobody waits for it
      const dead = await queue(w.tenantId, 'test.held');
      await taken(dead);
      await leaseUntil(dead, -20 * MINUTE);
      old.push(dead);
      await close(w.tenantId);
      let happened = false;
      whileWritten = async () => {
        happened = true;
        await meanwhile(w, old);
      };
      const { exportId } = await ask(w);
      await drain();
      expect(happened, what).toBe(true);
      expect(await exportRow(exportId as string), what).toEqual(
        expected === 'done' ? { state: 'done', error_code: null } : { state: 'failed', error_code: expected },
      );
      const files = await rig.files.list(w.tenantId, `exports/${exportId}/`);
      expect(files.length > 0, `${what}: files`).toBe(expected === 'done');
      if (what.startsWith('only the deletion')) {
        // asked again, another one is made, and nothing stands in its way
        const next = await ask(w);
        expect(next).toMatchObject({ requested: true });
        expect(next.exportId).not.toBe(exportId);
        await drain();
        expect(await ask(w)).toMatchObject({ exportId: next.exportId, state: 'done' });
      }
    }
  }, 60_000);

  it('a right taken away while it is written: nothing is handed over and the files go', async () => {
    const w = await world('rights');
    await close(w.tenantId);
    whileWritten = () =>
      root.query('delete from iam.role_assignment where tenant_id = $1 and membership_id = $2', [
        w.tenantId,
        w.membershipId,
      ]);
    const { exportId } = await ask(w);
    await drain();
    expect(await exportRow(exportId as string)).toEqual({
      state: 'failed',
      error_code: 'permission_revoked',
    });
    expect(await rig.files.list(w.tenantId, `exports/${exportId}/`)).toEqual([]);
    expect(await codeOf(ask(w))).toBe('not_export_admin');
  });
});

// ====================================================================================================================
describe('an export and a load into the same clinic', () => {
  it('the load first: the export waits, and another clinic goes on; the export first: the load is refused', async () => {
    const w = await world('turns');
    const other = await world('turns-other');
    const { id: older } = await ordinary(w);
    await drain();
    await close(w.tenantId);
    await close(other.tenantId);
    const batch = await t.raw('postgres');
    await batch.query('begin');
    await batch.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`tenant-load:${w.tenantId}`]);
    const waiting = await made(w);
    expect(waiting).toMatchObject({ state: 'queued' });
    expect(await made(other)).toMatchObject({ state: 'done' });
    await batch.query('rollback');

    let load: unknown;
    whileWritten = async () => {
      load = await codeOf(restore(w.tenantId, older));
    };
    clock.advance(MINUTE + 1000);
    await drain();
    expect(load).toBe('export_running');
    expect(await ask(w)).toMatchObject({ exportId: waiting.exportId, state: 'done' });
  });

  it('no export starts between two transactions of a load that is not finished', async () => {
    const w = await world('between');
    const { id: older } = await ordinary(w);
    await drain();
    await close(w.tenantId);
    const { exportId } = await ask(w);
    await root.query('delete from platform.booking_attendee where tenant_id = $1 and booking_id = $2', [
      w.tenantId,
      w.bookingId,
    ]);
    const attendees = async () =>
      (
        await root.query('select 1 from platform.booking_attendee where tenant_id = $1 and booking_id = $2', [
          w.tenantId,
          w.bookingId,
        ])
      ).rows.length;
    // after every transaction of the load the worker looks for work, and the export is due each time
    const seen: unknown[] = [];
    const db = new Proxy(t.db, {
      get(target, p) {
        const v = Reflect.get(target, p, target) as unknown;
        if (typeof v !== 'function') return v;
        if (p !== 'withTenant') return v.bind(target);
        return async (...args: unknown[]) => {
          const r: unknown = await v.apply(target, args);
          if (await t.db.withTenant(w.tenantId, restoreUnfinished)) {
            clock.advance(MINUTE + 1000);
            await drain();
            seen.push({ ...(await exportRow(exportId as string)), attendees: await attendees() });
          }
          return r;
        };
      },
    });
    await restoreTenant(
      { db, clock, registry, files: rig.files },
      { tenantId: w.tenantId, exportId: older, confirm: true, ...OPS },
    );
    const waits = { state: 'queued', error_code: 'restore_unfinished' };
    expect(seen).toContainEqual({ ...waits, attendees: 0 });
    expect(seen).toContainEqual({ ...waits, attendees: 1 });
    expect(seen.filter((x) => (x as { state: string }).state !== 'queued')).toEqual([]);
  });

  it('a load that stopped: the export waits for its end; one asked for before a load ends failed, the ordinary one too', async () => {
    const w = await world('stopped-load');
    const { id: older } = await ordinary(w);
    await drain();
    const { id: held } = await ordinary(w);
    await close(w.tenantId);
    const { exportId } = await ask(w);
    const run = { runId: uuidv7(), exportId: older };
    await t.db.withTenant(w.tenantId, (tx) => beginRestoreRun(tx, { ...run, sourceTenantId: w.tenantId }));
    await drain();
    expect(await exportRow(exportId as string)).toEqual({
      state: 'queued',
      error_code: 'restore_unfinished',
    });
    // a waiting export is no obstacle for the load (PADR-021: a restore in place takes an older export)
    expect((await restore(w.tenantId, older)).marked).toBe(true);
    clock.advance(MINUTE + 1000);
    await drain();
    expect(await exportRow(exportId as string)).toEqual({
      state: 'failed',
      error_code: 'restored_meanwhile',
    });
    await root.query("update platform.tenant set mode = 'normal', maintenance_since = null where id = $1", [
      w.tenantId,
    ]);
    await drain();
    expect(await exportRow(held)).toEqual({ state: 'failed', error_code: 'restored_meanwhile' });
  });
});
