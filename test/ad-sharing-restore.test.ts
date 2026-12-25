// M16-11a (part 1): a person's "yes" or "no" to sharing results in the export, a move and a restore in the same business (plan 3.4 and
// section 6; export format 13; the entity of the table contact.ad_sharing, which `requires` the Contact and clears `recorded_by` on a move).
//   * the export holds the records of people who are not erased, and none of an erased person's, whatever a table still holds
//   * a move brings every record across equal (the member who typed it does not come along); the old business keeps its own; no event
//     is published, no work is made and nothing is sent
//   * a "no" given in the old business after the export, or before an export that does not hold the table, still comes across to the
//     new business (the reminders step of a move takes late opt-outs over); a second run adds nothing
//   * a restore in the same business puts back what a disaster deleted, never touches a "no" given after the export (also from an
//     export of format 12 that has no such table), and never brings back the records of a person erased since
// Real PostgreSQL 18, the real export, move, restore, erasure and worker pools. Synthetic data only; time from the TestClock.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import {
  EXPORT_SOURCES,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { adSharingState, recordAdSharing } from '../src/modules/contact/ad-sharing.ts';
import {
  confirmMerge,
  contactErasureKind,
  eraseContact,
  proposeMerge,
} from '../src/modules/contact/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { readUniteBeforeReopen, restoreTenant, setUpReminders } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { ctxOf, HOUR, MINUTE, person, type Rig, rowsOf, say, unconfirmedOf } from './support/ad-sharing.ts';
import { grantPermissions } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease } from './support/move.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1611' };
const KEYS = fingerprintKeys(Buffer.alloc(32, 7));
const clock = new TestClock('2032-03-01T08:00:00Z');
const runtime = buildRuntime(clock);
const { registry } = runtime;
const TABLE = 'contact.ad_sharing';
const catalogue = registerConversationPermissions(platformPermissions());

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it plays the disaster that deletes rows, and writes what an old program left */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;
let rig: Rig;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-ad-sharing-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
  registry.register(contactErasureKind(t.db));
  rig = { t, clock, registry };
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const at = (minutes: number) => new Date(clock.now().getTime() + minutes * MINUTE);
async function clinic(label: string) {
  const n = ++seq;
  const tn = await makeTenant(t.db, `Ad sharing restore ${label} ${n}`, 'AE');
  const member = (
    await addStaffMember(t.db, testKeys(), {
      tenantId: tn.tenantId,
      email: `ad-sharing-${n}@example.invalid`,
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
/** the rows of the table of one business as the database has them; the tenant is not part of a row */
const dbRows = async (tenantId: string, extra = '') =>
  (
    await root.query(
      `select to_jsonb(x) - 'tenant_id' as r from ${TABLE} x where tenant_id = $1 ${extra} order by x.id`,
      [tenantId],
    )
  ).rows.map((x: { r: Record<string, unknown> }) => x.r);
const withoutMember = (rows: Record<string, unknown>[]) => rows.map(({ recorded_by: _, ...r }) => r);
const count = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (
    await root.query(`select count(*)::int as n from ${table} where tenant_id = $1 and (${where})`, [
      tenantId,
    ])
  ).rows[0].n;
const entity = (): string => {
  const e = EXPORT_SOURCES.find((s) => s.table === TABLE)?.entity;
  if (!e) throw new Error(`${TABLE} is not an entity of the export`);
  return e;
};
const stateIn = (tenantId: string, contactId: string) =>
  t.db.withTenant(tenantId, (tx) => adSharingState(tx, contactId));
/** a person of the clinic with records the way staff made them, one typed by a member */
async function people(c: Clinic, label: string) {
  const out = {
    no: await person(rig, c, `${label} No`),
    yes: await person(rig, c, `${label} Yes`),
    both: await person(rig, c, `${label} Both`),
  };
  const typed = await say(rig, c, out.no.id, 'no', at(-90));
  await say(rig, c, out.yes.id, 'yes', at(-80));
  await say(rig, c, out.both.id, 'no', at(-70));
  await say(rig, c, out.both.id, 'yes', at(-60));
  await wipe.query(`update ${TABLE} set recorded_by = $2 where id = $1`, [typed, c.member]);
  return out;
}

async function drain(between?: () => Promise<void>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    let n = 0;
    for (const pool of ['a', 'b', 'c', 'd', 'e'] as const)
      n += (
        await new WorkerPool(t.db, registry, clock, {
          pool,
          workerId: `ad-sharing-restore-${pool}`,
          concurrency: 4,
          holdsPermission: (tx, id, permission, locationId) =>
            createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock }).can(
              permission,
              locationId ?? undefined,
            ),
        }).runOnce()
      ).length;
    if (n === 0) return;
    await between?.();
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
async function takeExport(c: Clinic, between?: () => Promise<void>): Promise<string> {
  const { id } = await t.db.withTenant(c.tenantId, (tx) =>
    requestExport(tx, { registry, clock }, { membershipId: c.member, correlationId: uuidv7() }),
  );
  await drain(between);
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
const erase = (c: Clinic, contactId: string) =>
  t.db.withTenant(c.tenantId, (tx) =>
    eraseContact(ctxOf(rig, tx), contactId, {
      keys: KEYS,
      grants: new Grants(
        [
          'contacts.erase',
          'retention_hold.view',
          'retention.manage',
          'health_data.view',
          'sensitive_data.view',
        ].map((permission) => ({
          permission,
          scope: { type: 'tenant' as const },
        })),
      ),
    }),
  );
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
const readUnite = (tenantId: string) =>
  readUniteBeforeReopen(
    {
      db: t.db,
      clock,
      registry,
      keys: KEYS,
      pacerGapMs: 0,
      readerFor: () => ({ getAllAppointments: () => Promise.reject(new Error('no answer (injected)')) }),
      applier: {} as never,
    },
    { tenantId, confirm: true, ...OPS },
  );
const setUp = (tenantId: string) =>
  setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry }), { tenantId, confirm: true, ...OPS });
/** the moved business with the step of the move that takes late opt-outs over, run */
async function arrived(c: Clinic, exportId: string): Promise<string> {
  const to = await target();
  await move(c, exportId, to);
  await nothingToRelease(t.db, clock, to);
  await readUnite(to);
  return to;
}
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('the export', () => {
  it('holds the records of people who are not erased, in the entity of the table, and none of an erased person even when the table still has one', async () => {
    const c = await clinic('export');
    const p = await people(c, 'Export');
    const gone = await person(rig, c, 'Export Erased');
    await say(rig, c, gone.id, 'no', at(-30));
    await erase(c, gone.id);
    await drain();
    expect(await count(TABLE, c.tenantId, `contact_id = '${gone.id}'`)).toBe(0);
    // what an older program version leaves behind after an erasure (its erasure does not know the table)
    const leftover = uuidv7();
    await wipe.query(
      `insert into ${TABLE} (tenant_id, id, contact_id, choice, source, recorded_at) values ($1, $2, $3, 'no', 'staff', $4)`,
      [c.tenantId, leftover, gone.id, at(-5)],
    );
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(manifest.format_version).toBeGreaterThanOrEqual(13);
    const file = manifest.files.find((f) => f.entity === entity());
    expect(file?.rows, 'the four records of people who are not erased').toBe(4);
    const text = (
      await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, `${entity()}.jsonl`))
    ).toString('utf8');
    expect(text).toContain(p.no.id);
    expect(text).toContain(p.both.id);
    expect(text).not.toContain(leftover);
    expect(text).not.toContain(gone.id);
    expect(sha(Buffer.from(text))).toBe(file?.sha256);
  }, 120_000);
});

describe('a move', () => {
  it('brings every record across equal, without the member who typed it; no event, no work, nothing sent; the old business keeps its own', async () => {
    const c = await clinic('move');
    const p = await people(c, 'Move');
    const before = await dbRows(c.tenantId);
    expect(before).toHaveLength(4);
    expect(
      before.some((r) => r.recorded_by !== null),
      'planted: a member typed one',
    ).toBe(true);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.missingReferences[entity()]).toBe(0);
    expect(report.notInExport).not.toContain(entity());
    const moved = await dbRows(to);
    expect(withoutMember(moved)).toEqual(withoutMember(before));
    expect(moved.every((r) => r.recorded_by === null)).toBe(true);
    expect(await dbRows(c.tenantId)).toEqual(before);
    expect(await stateIn(to, p.no.id)).toBe('no');
    expect(await stateIn(to, p.yes.id)).toBe('yes');
    expect(await stateIn(to, p.both.id)).toBe('yes');
    expect(await count('platform.business_event', to)).toBe(0);
    expect(
      await count(
        'platform.work_item',
        to,
        "(kind like 'workflow%' or kind like 'messaging%') and kind <> 'workflow.history_prune'",
      ),
    ).toBe(0);
  }, 120_000);

  it('a "no" given in the old business after the export comes across with its own id and time, and a second run adds nothing; a later "yes" here wins', async () => {
    const c = await clinic('late no');
    const p = await people(c, 'Late');
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    const late = await say(rig, c, p.yes.id, 'no', clock.now());
    const lateAt = clock.now();
    const newcomer = await person(rig, c, 'Late New Person');
    const lateNew = await say(rig, c, newcomer.id, 'no', clock.now());
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    expect((await dbRows(to)).map((r) => r.id)).not.toContain(late);
    const report = await setUp(to);
    // the "no" of a person who is not in the new business is counted, not lost silently; the other one came across
    expect(report.optOuts.unmatched).toEqual([lateNew]);
    expect(report.optOuts.copied).toBe(1);
    const arrivedRow = (await dbRows(to)).find((r) => r.id === late);
    expect(arrivedRow, 'the late "no" is in the new business').toBeDefined();
    expect(new Date(arrivedRow?.recorded_at as string).getTime()).toBe(lateAt.getTime());
    expect(await stateIn(to, p.yes.id)).toBe('no');
    // the person who did not exist in the export is not in the new business: nothing is made up for them, and the report names the record
    expect((await dbRows(to)).map((r) => r.id)).not.toContain(lateNew);
    const rows = await dbRows(to);
    await setUp(to);
    expect(await dbRows(to)).toEqual(rows);
    // a later yes recorded here still wins
    clock.advance(MINUTE);
    await say(rig, { ...c, tenantId: to } as never, p.yes.id, 'yes', clock.now());
    expect(await stateIn(to, p.yes.id)).toBe('yes');
  }, 180_000);

  it('a "no" given after the export to a person who is then merged into another: in the new business the person is no, and so is the survivor', async () => {
    const c = await clinic('merge after');
    const x = await person(rig, c, 'Move Merge Loser');
    const y = await person(rig, c, 'Move Merge Survivor');
    await say(rig, c, y.id, 'yes', at(-30));
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    await say(rig, c, x.id, 'no', clock.now());
    clock.advance(MINUTE);
    await t.db.withTenant(c.tenantId, async (tx) => {
      const r = await proposeMerge(ctxOf(rig, tx), { loserId: x.id, survivorId: y.id });
      await confirmMerge(ctxOf(rig, tx), r.id, {});
    });
    expect(await stateIn(c.tenantId, y.id), 'planted: the old business answers no for the survivor').toBe(
      'no',
    );
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    const report = await setUp(to);
    expect(await stateIn(to, x.id), 'the person who said no').toBe('no');
    expect(await stateIn(to, y.id), 'the survivor, who has the no of the merged person').toBe('no');
    expect(report.optOuts.copied, 'counted in the report').toBeGreaterThanOrEqual(1);
    expect(await count('platform.business_event', to)).toBe(0);
  }, 180_000);

  it('a move with many people (more than one batch of the takeover): a "no" given before, during or after the export always comes across; nobody gets a "no" they did not say', async () => {
    const c = await clinic('many');
    const N = 1300;
    const location = c.locationIds[0] as string;
    // the people are made in bulk (as the database owner), each with an older "yes"; the records are written the way the program writes them
    const ids = (
      await root.query(
        `insert into contact.contact (tenant_id, id, name, location_id, created_at, updated_at)
         select $1, gen_random_uuid(), 'Crowd Person ' || g, $2, $3, $3 from generate_series(1, $4) g returning id`,
        [c.tenantId, location, at(-300), N],
      )
    ).rows.map((r: { id: string }) => r.id);
    const write = (who: string[], choice: 'yes' | 'no', when: Date) =>
      root.query(
        `insert into ${TABLE} (tenant_id, id, contact_id, choice, source, recorded_at)
         select $1, gen_random_uuid(), x, $3, 'staff', $4 from unnest($2::uuid[]) x`,
        [c.tenantId, who, choice, when],
      );
    await write(ids, 'yes', at(-200));
    // a third before the export, a third during it (one slice after each step of the workers), a third after it; the last third are
    // the people of the last batch of the takeover; the rest said nothing
    const third = Math.floor(N / 4);
    const [before, during, after] = [
      ids.slice(0, third),
      ids.slice(third, 2 * third),
      ids.slice(2 * third, 3 * third),
    ];
    const silent = ids.slice(3 * third);
    await write(before, 'no', at(-100));
    const slices = Array.from({ length: 10 }, (_, k) =>
      during.slice(Math.floor((k * during.length) / 10), Math.floor(((k + 1) * during.length) / 10)),
    );
    const exportId = await takeExport(c, async () => {
      const slice = slices.shift();
      if (!slice) return;
      clock.advance(1_000);
      await write(slice, 'no', clock.now());
    });
    for (const slice of slices) {
      clock.advance(1_000);
      await write(slice, 'no', clock.now());
    }
    clock.advance(HOUR);
    await write(after, 'no', clock.now());
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    const report = await setUp(to);
    const noIn = async (tenantId: string) =>
      new Set<string>(
        (
          await root.query(
            `select contact_id from (select distinct on (contact_id) contact_id, choice from ${TABLE} where tenant_id = $1
               order by contact_id, recorded_at desc, choice asc, id desc) x where choice = 'no'`,
            [tenantId],
          )
        ).rows.map((r: { contact_id: string }) => r.contact_id),
      );
    const said = new Set([...before, ...during, ...after]);
    const there = await noIn(to);
    expect(
      [...said].filter((id) => !there.has(id)),
      'a "no" that did not come across',
    ).toEqual([]);
    expect(
      [...there].filter((id) => !said.has(id)),
      'a "no" nobody said',
    ).toEqual([]);
    expect(report.optOuts.unmatched).toEqual([]);
    // and the one answer, for people of every part (first, middle, last of each, and the silent)
    for (const id of [
      before[0],
      before.at(-1),
      during[0],
      during.at(-1),
      after[0],
      after.at(-1),
      silent[0],
      silent.at(-1),
    ] as string[])
      expect(await stateIn(to, id), id).toBe(said.has(id) ? 'no' : 'yes');
  }, 300_000);

  it('an unconfirmed "yes" is in the export as it was, comes across to the new business still unconfirmed, and decides nothing there; a "no" given after the export and then covered by a newer unconfirmed "yes" still comes across', async () => {
    const c = await clinic('unconfirmed');
    const first = await person(rig, c, 'Unconfirmed Move First');
    const alone = await person(rig, c, 'Unconfirmed Move Alone');
    const late = await person(rig, c, 'Unconfirmed Move Late');
    await say(rig, c, first.id, 'no', at(-90));
    const stranger = await say(rig, c, first.id, 'yes', at(-80), { confirmed: false, source: 'webhook' });
    const aloneRow = await say(rig, c, alone.id, 'yes', at(-70), {
      confirmed: false,
      source: 'meta_lead_form',
    });
    const before = await dbRows(c.tenantId);
    expect(
      before
        .filter((r) => r.confirmed === false)
        .map((r) => r.id)
        .sort(),
      'planted',
    ).toEqual([stranger, aloneRow].sort());
    const exportId = await takeExport(c);
    const text = (
      await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, `${entity()}.jsonl`))
    ).toString('utf8');
    const exported = text
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(exported.find((r) => r.id === stranger)?.confirmed, 'the export keeps it unconfirmed').toBe(false);
    expect(exported.find((r) => r.id === aloneRow)?.confirmed).toBe(false);
    // after the export: a "no" for a third person, and then a newer unconfirmed "yes" of a stranger: the newest row of all
    clock.advance(HOUR);
    const lateNo = await say(rig, c, late.id, 'no', clock.now());
    clock.advance(MINUTE);
    await say(rig, c, late.id, 'yes', clock.now(), { confirmed: false, source: 'webhook' });
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    await setUp(to);
    const moved = await dbRows(to);
    for (const row of before)
      expect(withoutMember([moved.find((r) => r.id === row.id) as Record<string, unknown>])).toEqual(
        withoutMember([row]),
      );
    expect(await unconfirmedOf(rig, { ...c, tenantId: to } as never, first.id)).toEqual([stranger]);
    expect(
      await stateIn(to, first.id),
      'the "no" decides, the stranger\'s "yes" is newer and unconfirmed',
    ).toBe('no');
    expect(await stateIn(to, alone.id), 'an unconfirmed "yes" alone is no answer').toBe('none');
    expect(
      moved.map((r) => r.id),
      'the "no" given after the export comes across',
    ).toContain(lateNo);
    expect(await stateIn(to, late.id), 'also when an unconfirmed "yes" is the newest row of all').toBe('no');
    expect(await count('platform.business_event', to)).toBe(0);
  }, 240_000);

  it('a "no" that a form repeats writes no second row, and the one that stays is not lost in a move with a late export', async () => {
    const c = await clinic('repeat');
    const early = await person(rig, c, 'Repeat Early');
    const late = await person(rig, c, 'Repeat Late');
    await say(rig, c, early.id, 'no', at(-60));
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    const lateNo = await say(rig, c, late.id, 'no', clock.now());
    // the forms of the same people say "no" again, from the moment after the export
    for (const who of [early, late])
      for (const lead of ['lead-1', 'lead-2']) {
        clock.advance(MINUTE);
        await t.db.withTenant(c.tenantId, (tx) =>
          recordAdSharing(ctxOf(rig, tx), {
            contactId: who.id,
            choice: 'no',
            source: 'meta_lead_form',
            evidenceRef: lead,
            notOverANo: true,
          }),
        );
      }
    expect((await rowsOf(rig, c, early.id)).length, 'a repeated "no" writes nothing').toBe(1);
    expect((await rowsOf(rig, c, late.id)).map((r) => r.id)).toEqual([lateNo]);
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    await setUp(to);
    expect(await stateIn(to, early.id)).toBe('no');
    expect(
      (await dbRows(to)).map((r) => r.id),
      'the late "no" comes across with its own id',
    ).toContain(lateNo);
    expect(await stateIn(to, late.id)).toBe('no');
  }, 240_000);

  it('from an older export (format 12, without the table) the person is there with no record, the report names the table, and a "no" the old business holds still comes across', async () => {
    const c = await clinic('older');
    const p = await people(c, 'Older');
    const exportId = await takeExport(c);
    await rewriteExport(c, exportId, { format: 12, dropEntities: [entity()] });
    await enter(c.tenantId);
    const to = await target();
    const report = await move(c, exportId, to);
    expect(report.marked).toBe(true);
    expect(report.notInExport).toContain(entity());
    expect(await dbRows(to)).toEqual([]);
    expect(await stateIn(to, p.no.id)).toBe('none');
    await nothingToRelease(t.db, clock, to);
    await readUnite(to);
    const older = await setUp(to);
    expect(older.optOuts.copied, 'the "no" of the person who is in the new business').toBeGreaterThanOrEqual(
      1,
    );
    // the "no" that was given before the export, and is not in the older file, is not lost
    expect(await stateIn(to, p.no.id)).toBe('no');
    expect(await stateIn(to, p.both.id)).toBe('yes');
    expect(await count('platform.business_event', to)).toBe(0);
  }, 180_000);
});

describe('a restore in the same business', () => {
  it('puts back what a disaster deleted, equal; a "no" given after the export stays the answer; a second restore changes nothing; no event', async () => {
    const c = await clinic('place');
    const p = await people(c, 'Place');
    const exportId = await takeExport(c);
    const exported = await dbRows(c.tenantId);
    clock.advance(HOUR);
    const lateNo = await say(rig, c, p.yes.id, 'no', clock.now());
    // the disaster deletes the records of the export, not the one given afterwards
    await wipe.query(`delete from ${TABLE} where tenant_id = $1 and id <> $2`, [c.tenantId, lateNo]);
    expect(await dbRows(c.tenantId)).toHaveLength(1);
    const events = await count('platform.business_event', c.tenantId);
    await enter(c.tenantId);
    await restore(c, exportId);
    const after = await dbRows(c.tenantId);
    expect(after.map((r) => r.id).sort()).toEqual([...exported.map((r) => r.id), lateNo].sort());
    for (const row of exported) expect(after.find((r) => r.id === row.id)).toEqual(row);
    // the "no" of after the export is still the newest, so the answer for that person is still no
    expect(await stateIn(c.tenantId, p.yes.id)).toBe('no');
    await restore(c, exportId);
    expect(await dbRows(c.tenantId)).toEqual(after);
    expect(await count('platform.business_event', c.tenantId)).toBe(events);
  }, 180_000);

  it('puts back an unconfirmed "yes" as it was (confirmed = false), and it still decides nothing', async () => {
    const c = await clinic('unconfirmed place');
    const p = await person(rig, c, 'Unconfirmed Place');
    await say(rig, c, p.id, 'no', at(-90));
    const stranger = await say(rig, c, p.id, 'yes', at(-80), { confirmed: false, source: 'webhook' });
    const exportId = await takeExport(c);
    const exported = await dbRows(c.tenantId);
    await wipe.query(`delete from ${TABLE} where tenant_id = $1`, [c.tenantId]);
    await enter(c.tenantId);
    await restore(c, exportId);
    expect(await dbRows(c.tenantId)).toEqual(exported);
    expect(await unconfirmedOf(rig, c, p.id)).toEqual([stranger]);
    expect(await stateIn(c.tenantId, p.id)).toBe('no');
  }, 180_000);

  it('never brings back the records of a person erased since the export', async () => {
    const c = await clinic('erased');
    const keeper = await person(rig, c, 'Restore Keeper');
    const victim = await person(rig, c, 'Restore Victim');
    await say(rig, c, keeper.id, 'no', at(-30));
    await say(rig, c, victim.id, 'no', at(-30));
    const exportId = await takeExport(c);
    await erase(c, victim.id);
    await drain();
    expect(await count(TABLE, c.tenantId, `contact_id = '${victim.id}'`)).toBe(0);
    await wipe.query(`delete from ${TABLE} where tenant_id = $1`, [c.tenantId]);
    await enter(c.tenantId);
    await restore(c, exportId);
    expect(await count(TABLE, c.tenantId, `contact_id = '${keeper.id}'`)).toBe(1);
    expect(await count(TABLE, c.tenantId, `contact_id = '${victim.id}'`)).toBe(0);
    expect(await stateIn(c.tenantId, keeper.id)).toBe('no');
  }, 180_000);

  it('from an export of format 12, which has no such table, the records of today stay as they are and nothing is deleted', async () => {
    const c = await clinic('older restore');
    const p = await people(c, 'OlderRestore');
    const exportId = await takeExport(c);
    await rewriteExport(c, exportId, { format: 12, dropEntities: [entity()] });
    clock.advance(HOUR);
    await say(rig, c, p.yes.id, 'no', clock.now());
    const before = await dbRows(c.tenantId);
    expect(before).toHaveLength(5);
    await enter(c.tenantId);
    await restore(c, exportId);
    expect(await dbRows(c.tenantId)).toEqual(before);
    expect(await stateIn(c.tenantId, p.yes.id)).toBe('no');
    expect(await rowsOf(rig, c, p.no.id)).toHaveLength(1);
  }, 180_000);
});
