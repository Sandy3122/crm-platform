// M16-11b part 1: the life cycle of the ad-result rules, settings and send record (plan section 6): export (format 14, the four
// entities, and what is never exported), a move, a restore in the same business, and the load stopped and begun again.
//   * the export holds the four entities and keeps health, leases and `request_id` out; the event id of every row is in it
//   * a move or a restore brings the settings back OFF with no going-live moment, and the rules and the Location switches as they
//     were; `accepted`, `tested`, `refused`, `not_sent` and `unknown` stay (they protect against a second send); `waiting`
//     becomes `not_sent` / `restored`; `sending` and `checking` become `unknown` / `restored`; a correction that was due is `failed`
//   * the same event id after a move and after a restore, so the platform counts one
//   * restore, move and import create no result, no event and no work
//   * a restore into a business that still has rows leaves those rows as they are (the read before sending keeps them from sending)
//   * the old business of a move keeps its own rows; nothing of it is sent from the new one
// Real PostgreSQL 18, the real export, move and restore. Synthetic data only; time from the TestClock.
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
import { setAdResultMode } from '../src/modules/adresult/index.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EXPORT_FORMAT_VERSION, type ExportManifest, requestExport } from '../src/platform/export/index.ts';
import { createFiles, type Files } from '../src/platform/files/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createAccess, platformPermissions } from '../src/platform/policy/index.ts';
import { readUniteBeforeReopen, restoreTenant } from '../src/platform/restore/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { startMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  ENTITIES,
  HOUR,
  insertResult,
  insertRule,
  insertSetting,
  lead,
  MINUTE,
  TABLES,
  type World,
  world,
} from './support/ad-result.ts';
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
const catalogue = registerConversationPermissions(platformPermissions());

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** triggers and foreign keys off: it plays the disaster that deletes rows */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let files: Files;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-ad-result-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
  registerTenantExport(registry, { db: t.db, clock, files, fingerprintKeys: KEYS });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const at = (minutes: number) => new Date(clock.now().getTime() + minutes * MINUTE);
async function clinic(label: string) {
  const n = ++seq;
  const tn = await makeTenant(t.db, `Ad result life ${label} ${n}`, 'AE');
  const member = (
    await addStaffMember(t.db, testKeys(), { tenantId: tn.tenantId, email: `ad-result-${n}@example.invalid` })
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
/** the moved business with the step of the move that takes late opt-outs over, run */
async function arrived(c: Clinic, exportId: string): Promise<string> {
  const to = await target();
  await move(c, exportId, to);
  await nothingToRelease(t.db, clock, to);
  await readUnite(to);
  return to;
}

/** the rows of a table of one business as the database has them, without the tenant, the pace of a send and the id of a request */
const SKIP = ['tenant_id', 'request_id', 'lease_until', 'turn', 'next_send_at', 'slow_until'];
const dbRows = async (table: string, tenantId: string, where = 'true'): Promise<Record<string, unknown>[]> =>
  (
    await root.query(
      `select to_jsonb(x) ${SKIP.map((c) => `- '${c}'`).join(' ')} as r from ${table} x where tenant_id = $1 and (${where}) order by x::text`,
      [tenantId],
    )
  ).rows.map((x: { r: Record<string, unknown> }) => x.r);
const count = async (table: string, tenantId: string, where = 'true'): Promise<number> =>
  (
    await root.query(`select count(*)::int as n from ${table} where tenant_id = $1 and (${where})`, [
      tenantId,
    ])
  ).rows[0].n;
const byId = (rows: Record<string, unknown>[]) => new Map(rows.map((r) => [r.id as string, r]));
const entity = (table: string): string => {
  const e = EXPORT_SOURCES.find((s) => s.table === table)?.entity;
  if (!e) throw new Error(`${table} is not an entity of the export`);
  return e;
};

interface Planted {
  w: World;
  /** result ids by the state they were planted in */
  results: Record<string, string>;
  eventIds: Map<string, string>;
}
/** a business with rules, settings (one live, one in test), a Location switch and a send record in every state */
async function plant(c: Clinic): Promise<Planted> {
  const w = await world(t, root, clock, registry, c);
  await insertSetting(
    root,
    c.tenantId,
    { platform: 'meta', mode: 'live', liveSince: at(-2 * 24 * 60), automationStages: true },
    at(-3 * 24 * 60),
  );
  await insertSetting(
    root,
    c.tenantId,
    { platform: 'google', mode: 'test', liveSince: null },
    at(-3 * 24 * 60),
  );
  await root.query(
    `insert into adresult.location_switch (tenant_id, platform, location_id, enabled, changed_at) values ($1, 'meta', $2, false, $3)`,
    [c.tenantId, w.location2, at(-60)],
  );
  const rules = [
    await insertRule(
      root,
      c.tenantId,
      { event: 'lead_received', target: 'Lead', waitMinutes: 60 },
      at(-3 * 24 * 60),
    ),
    await insertRule(
      root,
      c.tenantId,
      {
        event: 'stage_entered',
        stageId: w.stages.contacted as string,
        target: 'Contacted',
        locationId: w.locationId,
      },
      at(-3 * 24 * 60),
    ),
    await insertRule(
      root,
      c.tenantId,
      {
        event: 'won',
        target: 'Purchase',
        valueMode: 'fixed',
        valueAmount: '250.00',
        currency: 'AED',
        waitMinutes: 1440,
      },
      at(-3 * 24 * 60),
    ),
  ];
  const results: Record<string, string> = {};
  const eventIds = new Map<string, string>();
  const plantRow = async (name: string, o: Record<string, unknown>) => {
    const leadId = (await lead(t, clock, registry, w)).id;
    const eventId = `${String(++seq).padStart(2, '0')}${'ab'.repeat(31)}`;
    results[name] = await insertResult(
      root,
      c.tenantId,
      { inquiryId: leadId, ruleId: rules[0] as string, eventId, occurredAt: at(-120), ...o } as never,
      at(-100),
    );
    eventIds.set(name, eventId);
  };
  await plantRow('accepted', {
    state: 'accepted',
    requestId: `req-${seq}`,
    valueSent: '250.00',
    currencySent: 'AED',
    correction: 'sent',
    firstAttemptAt: at(-90),
    attempts: 1,
  });
  await plantRow('tested', { state: 'tested', attempts: 1, firstAttemptAt: at(-90) });
  await plantRow('refused', {
    state: 'refused',
    reason: 'platform_refused',
    providerCode: 'E100',
    attempts: 1,
    firstAttemptAt: at(-90),
  });
  await plantRow('not_sent', { state: 'not_sent', reason: 'before_live' });
  await plantRow('unknown', { state: 'unknown', reason: 'no_answer', attempts: 3, firstAttemptAt: at(-90) });
  await plantRow('waiting', { state: 'waiting', nextAttemptAt: at(30) });
  await plantRow('sending', {
    state: 'sending',
    leaseUntil: at(5),
    requestId: `req-${seq}-s`,
    attempts: 1,
    firstAttemptAt: at(-1),
  });
  await plantRow('checking', {
    state: 'checking',
    nextAttemptAt: at(60),
    requestId: `req-${seq}-c`,
    attempts: 1,
    firstAttemptAt: at(-30),
  });
  await plantRow('correction_due', {
    state: 'accepted',
    valueSent: '250.00',
    currencySent: 'AED',
    correction: 'due',
    attempts: 1,
    firstAttemptAt: at(-90),
  });
  return { w, results, eventIds };
}

describe('the export', () => {
  it('holds the four entities in format 14, with the event id of every row, and none of the health, the lease, the pace or the request id', async () => {
    const c = await clinic('export');
    const p = await plant(c);
    const exportId = await takeExport(c);
    const manifest = await manifestOf(exportId);
    expect(manifest.format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(manifest.format_version).toBeGreaterThanOrEqual(14);
    const expected: Record<string, number> = {
      'adresult.setting': 2,
      'adresult.location_switch': 1,
      'adresult.rule': 3,
      'adresult.ad_result': 9,
    };
    for (const table of TABLES) {
      expect(entity(table), table).toBe(ENTITIES[table]);
      expect(manifest.files.find((f) => f.entity === ENTITIES[table])?.rows, table).toBe(expected[table]);
    }
    const text = async (name: string) =>
      (
        await files.get(c.tenantId, await exportFileKey(files, c.tenantId, exportId, `${name}.jsonl`))
      ).toString('utf8');
    const results = await text(ENTITIES['adresult.ad_result']);
    for (const id of p.eventIds.values()) expect(results, 'the event id is in the export').toContain(id);
    // never exported: the request id, the lease and the pace of a send
    expect(results).not.toMatch(/request_id/);
    expect(results).not.toMatch(/lease_until/);
    expect(results).not.toMatch(/req-/);
    expect(await text(ENTITIES['adresult.setting'])).not.toMatch(/slow_until|next_send_at/);
  }, 120_000);
});

describe('a move', () => {
  it('brings the settings back off with no going-live moment, the rules and the switches as they were, the finished rows as they were, and the open rows as restored; the old business keeps its own', async () => {
    const c = await clinic('move');
    const p = await plant(c);
    const before = {
      settings: await dbRows('adresult.setting', c.tenantId),
      switches: await dbRows('adresult.location_switch', c.tenantId),
      rules: await dbRows('adresult.rule', c.tenantId),
      results: await dbRows('adresult.ad_result', c.tenantId),
    };
    expect(
      before.settings.some((s) => s.mode === 'live' && s.live_since),
      'planted: a live setting',
    ).toBe(true);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await arrived(c, exportId);

    // settings: off, no going-live moment; the other choices stay
    const settings = await dbRows('adresult.setting', to);
    expect(settings.map((s) => [s.platform, s.mode, s.live_since, s.test_since]).sort()).toEqual([
      ['google', 'off', null, null],
      ['meta', 'off', null, null],
    ]);
    expect(
      settings.find((s) => s.platform === 'meta')?.automation_stages,
      'a choice of the business is kept',
    ).toBe(true);
    // rules and Location switches as they were
    const same = (rows: Record<string, unknown>[]) => rows.map(({ tenant_id: _, ...r }) => r);
    expect(same(await dbRows('adresult.rule', to))).toEqual(same(before.rules));
    expect(same(await dbRows('adresult.location_switch', to))).toEqual(same(before.switches));
    // results: nothing is made, nothing is lost
    const moved = byId(await dbRows('adresult.ad_result', to));
    const was = byId(before.results);
    expect([...moved.keys()].sort()).toEqual([...was.keys()].sort());
    for (const name of ['accepted', 'tested', 'refused', 'not_sent', 'unknown']) {
      const id = p.results[name] as string;
      expect(moved.get(id), `${name} stays as it was`).toEqual(was.get(id));
    }
    const waiting = moved.get(p.results.waiting as string);
    expect([waiting?.state, waiting?.reason], 'waiting').toEqual(['not_sent', 'restored']);
    for (const name of ['sending', 'checking']) {
      const row = moved.get(p.results[name] as string);
      expect([row?.state, row?.reason], name).toEqual(['unknown', 'restored']);
    }
    expect(moved.get(p.results.correction_due as string)?.correction).toBe('failed');
    // the same event id for every row, so the platform counts one
    for (const [name, eventId] of p.eventIds)
      expect(moved.get(p.results[name] as string)?.event_id, name).toBe(eventId);
    // the request id of a send in the air is not carried; nothing is waiting, leased or due in the new business
    expect(await count('adresult.ad_result', to, 'request_id is not null')).toBe(0);
    expect(await count('adresult.ad_result', to, "state in ('waiting', 'sending', 'checking')")).toBe(0);
    expect(
      await count('adresult.ad_result', to, 'lease_until is not null or next_attempt_at is not null'),
    ).toBe(0);
    // no event, no work, no new row: a move creates no result
    expect(await count('platform.business_event', to)).toBe(0);
    expect(await count('platform.work_item', to, "kind like 'ad_results%'")).toBe(0);
    // the old business keeps everything it had (it is closed; only the new business can go on)
    expect(await dbRows('adresult.ad_result', c.tenantId)).toEqual(before.results);
    expect(await dbRows('adresult.setting', c.tenantId)).toEqual(before.settings);
  }, 240_000);

  it('a move of a business with no rule and no record at all creates none (an import makes no result either)', async () => {
    const c = await clinic('empty');
    const w = await world(t, root, clock, registry, c);
    for (let n = 0; n < 3; n++) await lead(t, clock, registry, w);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    for (const table of TABLES) expect(await count(table, to), table).toBe(0);
    expect(await count('inquiry.inquiry', to), 'the leads came across').toBeGreaterThan(0);
  }, 240_000);
});

describe('a restore in the same business', () => {
  it('puts back what a disaster deleted: settings off, finished rows as they were, open rows as restored, the same event ids; a second restore changes nothing; no event, no work', async () => {
    const c = await clinic('place');
    const p = await plant(c);
    const exportId = await takeExport(c);
    const before = await dbRows('adresult.ad_result', c.tenantId);
    const rules = await dbRows('adresult.rule', c.tenantId);
    // after the export a lead gets a waiting row: it is not in the export and the disaster does not take it
    const later = (await lead(t, clock, registry, p.w)).id;
    const lateRow = await insertResult(
      root,
      c.tenantId,
      { inquiryId: later, target: 'Late', state: 'waiting', nextAttemptAt: at(120) },
      clock.now(),
    );
    await wipe.query('delete from adresult.ad_result where tenant_id = $1 and id <> $2', [
      c.tenantId,
      lateRow,
    ]);
    for (const table of ['adresult.rule', 'adresult.location_switch', 'adresult.setting'])
      await wipe.query(`delete from ${table} where tenant_id = $1`, [c.tenantId]);
    expect(await count('adresult.ad_result', c.tenantId)).toBe(1);
    const events = await count('platform.business_event', c.tenantId);
    await enter(c.tenantId);
    await restore(c, exportId);
    const after = byId(await dbRows('adresult.ad_result', c.tenantId));
    expect(after.size).toBe(before.length + 1);
    for (const name of ['accepted', 'tested', 'refused', 'not_sent', 'unknown'])
      expect(after.get(p.results[name] as string), name).toEqual(byId(before).get(p.results[name] as string));
    expect(after.get(p.results.waiting as string)).toMatchObject({ state: 'not_sent', reason: 'restored' });
    expect(after.get(p.results.sending as string)).toMatchObject({ state: 'unknown', reason: 'restored' });
    expect(after.get(p.results.checking as string)).toMatchObject({ state: 'unknown', reason: 'restored' });
    expect(after.get(p.results.correction_due as string)?.correction).toBe('failed');
    for (const [name, eventId] of p.eventIds)
      expect(after.get(p.results[name] as string)?.event_id, name).toBe(eventId);
    expect(
      after.get(lateRow),
      'a waiting row the business held ends restored too, it is not in the export',
    ).toMatchObject({
      state: 'not_sent',
      reason: 'restored',
    });
    expect(
      (await dbRows('adresult.setting', c.tenantId))
        .map((s) => [s.platform, s.mode, s.live_since, s.test_since])
        .sort(),
    ).toEqual([
      ['google', 'off', null, null],
      ['meta', 'off', null, null],
    ]);
    expect((await dbRows('adresult.rule', c.tenantId)).map((r) => r.id).sort()).toEqual(
      rules.map((r) => r.id).sort(),
    );
    expect(await count('adresult.location_switch', c.tenantId)).toBe(1);
    const once = await dbRows('adresult.ad_result', c.tenantId);
    await restore(c, exportId);
    expect(await dbRows('adresult.ad_result', c.tenantId)).toEqual(once);
    expect(await count('platform.business_event', c.tenantId)).toBe(events);
    expect(await count('platform.work_item', c.tenantId, "kind like 'ad_results%'")).toBe(0);
  }, 240_000);

  /** a row the business still held when the restore came ends like a loaded one: nothing of it is sent any more */
  const endedAsRestored = (row: Record<string, unknown> | undefined, name: string) => {
    expect(row, `${name}: the row is still there`).toBeDefined();
    const [state, reason] = name === 'waiting' ? ['not_sent', 'restored'] : ['unknown', 'restored'];
    expect([row?.state, row?.reason], name).toEqual([state, reason]);
    expect(row?.finished_at, `${name} has its finishing time`).not.toBeNull();
    expect(
      [row?.lease_until ?? null, row?.next_attempt_at ?? null],
      `${name}: no lease, nothing due`,
    ).toEqual([null, null]);
  };

  it('rows that are still there: the finished ones stay as they were, the open ones cannot send any more, the settings go off, the rules and switches stay; the restore moment is later than all of them', async () => {
    const c = await clinic('keeps');
    const p = await plant(c);
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    const was = {
      rules: await dbRows('adresult.rule', c.tenantId),
      switches: await dbRows('adresult.location_switch', c.tenantId),
      results: byId(await dbRows('adresult.ad_result', c.tenantId)),
    };
    const events = await count('platform.business_event', c.tenantId);
    await enter(c.tenantId);
    await restore(c, exportId);
    const stamp = (
      await root.query('select last_restore_at from platform.tenant where id = $1', [c.tenantId])
    ).rows[0].last_restore_at as Date;
    expect(stamp, 'the restore left its moment').not.toBeNull();
    const now = byId(await dbRows('adresult.ad_result', c.tenantId));
    expect(now.size).toBe(was.results.size);
    for (const name of ['accepted', 'tested', 'refused', 'not_sent', 'unknown', 'correction_due']) {
      const id = p.results[name] as string;
      if (name === 'correction_due')
        expect(now.get(id), 'a due correction is failed, the rest stays').toEqual({
          ...was.results.get(id),
          correction: 'failed',
        });
      else expect(now.get(id), `${name} stays as it was`).toEqual(was.results.get(id));
    }
    for (const name of ['waiting', 'sending', 'checking'])
      endedAsRestored(now.get(p.results[name] as string), name);
    expect(await dbRows('adresult.rule', c.tenantId)).toEqual(was.rules);
    expect(await dbRows('adresult.location_switch', c.tenantId)).toEqual(was.switches);
    expect(
      (await dbRows('adresult.setting', c.tenantId))
        .map((s) => [s.platform, s.mode, s.live_since, s.test_since])
        .sort(),
      'going live is a new choice after a restore',
    ).toEqual([
      ['google', 'off', null, null],
      ['meta', 'off', null, null],
    ]);
    expect(await count('platform.work_item', c.tenantId, "kind like 'ad_results%'")).toBe(0);
    expect(await count('platform.business_event', c.tenantId), 'a restore emits no event').toBe(events);
  }, 240_000);

  it('after a restore in place nothing the business already held can go out: no row is open, every platform is off with no going-live moment, and going live again starts after the restore and after every row that was held', async () => {
    const c = await clinic('golive');
    const p = await plant(c);
    const exportId = await takeExport(c);
    clock.advance(HOUR);
    const held = (await dbRows('adresult.ad_result', c.tenantId)).filter((r) =>
      ['waiting', 'sending', 'checking'].includes(String(r.state)),
    );
    expect(held.length, 'planted: open rows are held').toBe(3);
    await enter(c.tenantId);
    await restore(c, exportId);
    const stamp = (
      await root.query('select last_restore_at from platform.tenant where id = $1', [c.tenantId])
    ).rows[0].last_restore_at as Date;
    expect(await count('adresult.ad_result', c.tenantId, "state in ('waiting', 'sending', 'checking')")).toBe(
      0,
    );
    expect(
      await count('adresult.ad_result', c.tenantId, 'lease_until is not null or next_attempt_at is not null'),
    ).toBe(0);
    expect(
      (await dbRows('adresult.setting', c.tenantId)).map((s) => [s.mode, s.live_since, s.test_since]),
    ).toEqual([
      ['off', null, null],
      ['off', null, null],
    ]);
    // going live again is a new choice that starts after the restore and after every row that was held
    clock.advance(MINUTE);
    const live = await t.db.withTenant(c.tenantId, (tx) =>
      setAdResultMode(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        'meta',
        'live',
      ),
    );
    expect(live.liveSince?.getTime()).toBeGreaterThan(stamp.getTime());
    for (const r of held)
      expect(new Date(r.occurred_at as string).getTime()).toBeLessThan(live.liveSince?.getTime() as number);
    expect(p.results.waiting).toBeDefined();
  }, 240_000);

  it('an older export (format 13, without the four entities) into a business that is live changes no rule and no finished row, and the settings still go off', async () => {
    const c = await clinic('older');
    const p = await plant(c);
    const exportId = await takeExport(c);
    await rewriteExport(c, exportId, { format: 13, dropEntities: Object.values(ENTITIES) });
    clock.advance(HOUR);
    const was = {
      rules: await dbRows('adresult.rule', c.tenantId),
      switches: await dbRows('adresult.location_switch', c.tenantId),
      results: byId(await dbRows('adresult.ad_result', c.tenantId)),
    };
    expect(
      (await dbRows('adresult.setting', c.tenantId)).some((s) => s.mode === 'live'),
      'planted: a live business',
    ).toBe(true);
    await enter(c.tenantId);
    await restore(c, exportId);
    const now = byId(await dbRows('adresult.ad_result', c.tenantId));
    for (const name of ['accepted', 'tested', 'refused', 'not_sent', 'unknown']) {
      const id = p.results[name] as string;
      expect(now.get(id), name).toEqual(was.results.get(id));
    }
    for (const name of ['waiting', 'sending', 'checking'])
      endedAsRestored(now.get(p.results[name] as string), name);
    expect(now.get(p.results.correction_due as string)?.correction, 'a due correction is failed').toBe(
      'failed',
    );
    expect(await dbRows('adresult.rule', c.tenantId)).toEqual(was.rules);
    expect(await dbRows('adresult.location_switch', c.tenantId)).toEqual(was.switches);
    expect(
      (await dbRows('adresult.setting', c.tenantId)).map((s) => [s.mode, s.live_since, s.test_since]),
    ).toEqual([
      ['off', null, null],
      ['off', null, null],
    ]);
  }, 240_000);
});

describe('a restore in place where the same lead, platform and target exist again under another id', () => {
  it('the load goes through and the row that is there stays: one row for the key, the other id is not loaded', async () => {
    const c = await clinic('samekey');
    const p = await plant(c);
    const exportId = await takeExport(c);
    const rename = async (name: string) => {
      const old = p.results[name] as string;
      const fresh = uuidv7();
      await root.query('update adresult.ad_result set id = $2 where id = $1', [old, fresh]);
      return { old, fresh };
    };
    // the business made a new row for the same lead, platform and target after the export (it holds it under another id)
    const accepted = await rename('accepted');
    const waiting = await rename('waiting');
    const before = byId(await dbRows('adresult.ad_result', c.tenantId));
    await enter(c.tenantId);
    await restore(c, exportId);
    const after = byId(await dbRows('adresult.ad_result', c.tenantId));
    expect(after.has(accepted.old), 'the exported id is not loaded beside the row that is there').toBe(false);
    expect(after.has(waiting.old)).toBe(false);
    expect(after.get(accepted.fresh), 'the row that was there stays').toEqual(before.get(accepted.fresh));
    expect(after.get(waiting.fresh), 'a held open row still ends restored').toMatchObject({
      state: 'not_sent',
      reason: 'restored',
    });
    const keys = (await dbRows('adresult.ad_result', c.tenantId)).map(
      (r) => `${r.inquiry_id}/${r.platform}/${r.target}`,
    );
    expect(new Set(keys).size, 'one row per lead, platform and target').toBe(keys.length);
    // the rest of the export came back as usual: nothing is lost
    expect(after.size).toBe(before.size);
  }, 240_000);
});

describe('open rows alone (no setting, no rule): they come back as restored, on a move and in place', () => {
  /** rows only: a business that never chose anything has no setting, so nothing about the settings can decide these cases */
  async function rowsOnly(c: Clinic) {
    const w = await world(t, root, clock, registry, c);
    const ids: Record<string, string> = {};
    const eventIds = new Map<string, string>();
    const plantRow = async (name: string, o: Record<string, unknown>) => {
      const leadId = (await lead(t, clock, registry, w)).id;
      const eventId = `${String(++seq).padStart(2, '0')}${'cd'.repeat(31)}`;
      ids[name] = await insertResult(
        root,
        c.tenantId,
        { inquiryId: leadId, eventId, occurredAt: at(-120), ...o } as never,
        at(-100),
      );
      eventIds.set(name, eventId);
    };
    // the rows are loaded two at a time, in the order of their ids: the open ones come last, so nothing loaded after them can end them
    await plantRow('accepted', { state: 'accepted', attempts: 1, firstAttemptAt: at(-90) });
    await plantRow('due', {
      state: 'accepted',
      valueSent: '10.00',
      currencySent: 'AED',
      correction: 'due',
      attempts: 1,
      firstAttemptAt: at(-90),
    });
    await plantRow('pad', { state: 'accepted', attempts: 1, firstAttemptAt: at(-90) });
    await plantRow('sending', {
      state: 'sending',
      leaseUntil: at(5),
      requestId: `req-${seq}-s`,
      attempts: 1,
      firstAttemptAt: at(-1),
    });
    await plantRow('checking', {
      state: 'checking',
      nextAttemptAt: at(60),
      requestId: `req-${seq}-c`,
      attempts: 1,
      firstAttemptAt: at(-30),
    });
    await plantRow('waiting', { state: 'waiting', nextAttemptAt: at(30) });
    expect(await count('adresult.setting', c.tenantId), 'planted: no setting').toBe(0);
    return { ids, eventIds };
  }
  const check = (rows: Map<string, Record<string, unknown>>, ids: Record<string, string>, where: string) => {
    expect(
      [rows.get(ids.waiting as string)?.state, rows.get(ids.waiting as string)?.reason],
      `${where}: waiting`,
    ).toEqual(['not_sent', 'restored']);
    for (const name of ['sending', 'checking'])
      expect(
        [rows.get(ids[name] as string)?.state, rows.get(ids[name] as string)?.reason],
        `${where}: ${name}`,
      ).toEqual(['unknown', 'restored']);
    expect(rows.get(ids.due as string)?.correction, `${where}: a due correction`).toBe('failed');
    expect(rows.get(ids.accepted as string)?.state, `${where}: accepted stays`).toBe('accepted');
    for (const r of rows.values())
      expect([r.lease_until ?? null, r.next_attempt_at ?? null], `${where}: nothing due`).toEqual([
        null,
        null,
      ]);
  };

  it('a move: the waiting row is not_sent / restored, the sending and checking rows unknown / restored, a due correction failed', async () => {
    const c = await clinic('rowsmove');
    const { ids, eventIds } = await rowsOnly(c);
    const exportId = await takeExport(c);
    await enter(c.tenantId);
    const to = await arrived(c, exportId);
    const moved = byId(await dbRows('adresult.ad_result', to));
    expect(moved.size).toBe(6);
    check(moved, ids, 'moved');
    for (const [name, eventId] of eventIds)
      expect(moved.get(ids[name] as string)?.event_id, name).toBe(eventId);
  }, 240_000);

  it('a restore in place, after a disaster and with the rows still there', async () => {
    const wiped = await clinic('rowsplace');
    const one = await rowsOnly(wiped);
    const exportId = await takeExport(wiped);
    await wipe.query('delete from adresult.ad_result where tenant_id = $1', [wiped.tenantId]);
    await enter(wiped.tenantId);
    await restore(wiped, exportId);
    check(byId(await dbRows('adresult.ad_result', wiped.tenantId)), one.ids, 'after a disaster');

    const held = await clinic('rowsheld');
    const two = await rowsOnly(held);
    const exportHeld = await takeExport(held);
    await enter(held.tenantId);
    await restore(held, exportHeld);
    check(byId(await dbRows('adresult.ad_result', held.tenantId)), two.ids, 'rows still there');
  }, 240_000);
});
