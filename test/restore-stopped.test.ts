// M12-02h (PADR-021): a load that stops leaves no role without its permissions and no row without its data steps, the next
// run finishes it, and nobody gets a right back that the clinic took away. Written from the task's criteria
// (docs/build/TASKS-M12.md). Real PostgreSQL 18, the real export, restore and move; synthetic data only.
//
// The acceptance tests go through EVERY registered sink, never through a list of names: a new entity type is stopped at and
// compared by itself, and the test fails with its name while the clinic of test/support/restore-world.ts has no row of it.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { offboardingOutsideSteps } from '../src/app/offboarding.ts';
import { setUpRemindersDeps } from '../src/app/restore-reminders.ts';
import { uniteReadDeps } from '../src/app/restore-unite.ts';
import {
  EXPORT_SOURCES,
  RESTORE_REBUILDS,
  RESTORE_SINKS,
  registerRestoreRebuildKinds,
  registerTenantExport,
} from '../src/app/tenant-export.ts';
import { registerConversationPermissions } from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { Database, sql } from '../src/platform/db/index.ts';
import {
  EXPORTED_SINCE,
  type ExportManifest,
  manifestDigest,
  readExport,
} from '../src/platform/export/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import { addPermissionToRole, removePermissionFromRole } from '../src/platform/policy/roles.ts';
import {
  abandonRestore,
  cancelMove,
  checkLines,
  checkSinks,
  type DataMigrationStep,
  type RestoreReport,
  type RestoreSink,
  readUniteBeforeReopen,
  restoreTenant,
  screenOnlyLines,
  setUpReminders,
  unfinishedRestores,
} from '../src/platform/restore/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { endMaintenance } from '../src/platform/tenancy/lifecycle.ts';
import {
  confirmReceipt,
  deleteTenant,
  exportForOffboarding,
  freezeTenant,
  notInConfirmedExport,
  requestOffboarding,
} from '../src/platform/tenancy/offboarding.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { exportFileKey } from './support/export-files.ts';
import { testKeys } from './support/identity.ts';
import { moveEarlierExport as moveTenant, nothingToRelease, proofOfEarlierExport } from './support/move.ts';
import { type RestoreRig, restoreWorlds, type World } from './support/restore-world.ts';
import { registerClient } from './support/service-client.ts';

const clock = new TestClock('2026-12-22T09:00:00Z');
const runtime = buildRuntime(clock);
const registry = runtime.registry;
const catalogue = registerConversationPermissions(platformPermissions());
const rig = {} as RestoreRig;
const { world, everyEntity, emptyTarget, maintenance, normal, drain, takeExport, resignManifest } =
  restoreWorlds(rig, {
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
const SINKS = checkSinks(RESTORE_SINKS);
const OPS = { operator: 'ops.handle', ticket: 'OPS-1202' };

let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
/** a superuser session with triggers and foreign keys off: it plays the disaster that deletes rows */
let wipe: Awaited<ReturnType<TestDb['raw']>>;
let dir: string;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  root = await t.raw('postgres');
  wipe = await t.raw('postgres');
  await wipe.query('set session_replication_role = replica');
  dir = mkdtempSync(join(tmpdir(), 'crm-restore-stopped-test-'));
  Object.assign(rig, { t, root, files: createFiles({ dir, encryptionKey: randomBytes(32) }) });
  registerTenantExport(registry, { db: t.db, clock, files: rig.files });
  registerRestoreRebuildKinds(registry);
}, 90_000);
afterAll(async () => {
  await t?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/** batches of two rows, so an entity type is more than one transaction */
const deps = (sinks?: readonly RestoreSink[]) => ({
  db: t.db,
  clock,
  registry,
  files: rig.files,
  batchSize: 2,
  ...(sinks ? { sinks } : {}),
});
/** the registered rebuilds, after a look at what the last batch left: a rebuild writes in the loaded rows too */
const lookFirst = (look: () => Promise<void>) => ({
  rebuilds: [{ name: 'look', kinds: [], run: look }, ...RESTORE_REBUILDS],
});
/** the registered sinks, but the process dies when the load reaches `entity` */
const dyingAt = (entity: string, sinks = SINKS): RestoreSink[] =>
  sinks.map((s) =>
    s.entity === entity ? { ...s, load: () => Promise.reject(new Error(`stopped at ${entity}`)) } : s,
  );

/** the process dies in the second batch of `entity`: its first batch is written */
const dyingInSecondBatch = (entity: string, sinks = SINKS): RestoreSink[] =>
  sinks.map((s) => {
    if (s.entity !== entity) return s;
    let batch = 0;
    return {
      ...s,
      load: (...args) =>
        ++batch === 2 ? Promise.reject(new Error(`stopped inside ${entity}`)) : s.load(...args),
    };
  });
/** every rebuild has written, then the process dies before their transaction ends */
const dyingInRebuild = {
  rebuilds: [
    ...RESTORE_REBUILDS,
    { name: 'dies', kinds: [], run: () => Promise.reject(new Error('stopped in a rebuild')) },
  ],
};

/** every row of a tenant in every table that has a tenant, as one checksum per table */
async function everything(tenantId: string): Promise<Record<string, string>> {
  const tables = await root.query<{ t: string }>(
    `select c.oid::regclass::text as t from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id'
      where c.relkind = 'r' and c.relnamespace::regnamespace::text !~ '^pg_' order by 1`,
  );
  const out: Record<string, string> = {};
  for (const { t: table } of tables.rows)
    out[table] = (
      await root.query<{ sum: string }>(
        `select count(*) || ' ' || md5(coalesce(string_agg(x::text, '|' order by x::text), '')) as sum from ${table} x where tenant_id = $1`,
        [tenantId],
      )
    ).rows[0]?.sum as string;
  return out;
}

// ---- what a tenant holds, by the export's own tables and columns -------------------------------------------------------
type Held = Record<string, string[]>;
/** a Page route that only holds history has another id in every target of a move: shown by its Page */
const shown = (c: string) =>
  c === 'route_id' ? '(select p.external_id from inbound.route p where p.id = x.route_id)' : `x.${c}`;
const sourceFor = (entity: string) => {
  const s = EXPORT_SOURCES.find((x) => x.entity === entity);
  if (!s?.table || !s.columns) throw new Error(`no table of ${entity}`);
  return { table: s.table, columns: s.columns };
};
async function held(tenantId: string): Promise<Held> {
  const out: Held = {};
  for (const { entity } of SINKS) {
    const { table, columns } = sourceFor(entity);
    // an audit row has another id in every target of a move
    const names = columns.filter((c) => !(entity === 'audit_entries' && c === 'id'));
    const where =
      entity === 'audit_entries' ? 'and x.correlation_id = any($2::uuid[])' : 'and $2::uuid[] is not null';
    const r = await root.query<{ r: string }>(
      `select jsonb_build_array(${names.map(shown).join(', ')})::text as r from ${table} x where tenant_id = $1 ${where} order by 1`,
      [tenantId, historyOf],
    );
    out[entity] = r.rows.map((x) => x.r);
  }
  out.feed = (
    await root.query<{ r: string }>(
      `select concat_ws(' ', entity_type, entity_id, entity_version, op, origin) as r from platform.change_entry where tenant_id = $1 order by 1`,
      [tenantId],
    )
  ).rows.map((x) => x.r);
  // the connections that only hold history (M12-04) are no entity a restore loads, but a load writes them
  out.connections = await connectionsOf(tenantId);
  // M12-05: the Page routes that only hold history, and the empty entries behind the unmapped answers
  out.pages = (
    await root.query<{ r: string }>(
      `select concat_ws(' ', external_id, status) as r from inbound.route where tenant_id = $1 and system = 'meta_leadgen' order by 1`,
      [tenantId],
    )
  ).rows.map((x) => x.r);
  out.entries = (
    await root.query<{ r: string }>(
      `select concat_ws(' ', id, vendor_event_id, event_type, processed, payload) as r from inbound.inbox where tenant_id = $1 order by 1`,
      [tenantId],
    )
  ).rows.map((x) => x.r);
  return out;
}
/** each WhatsApp connection with its status and its route, its own tenant's id left out */
async function connectionsOf(tenantId: string): Promise<string[]> {
  const r = await root.query<{ r: string }>(
    `select concat_ws(' ', c.id, c.status, c.display_phone, r.status, replace(r.external_id, $1::text, 'here')) as r
       from inbound.route r left join inbound.whatsapp_connection c on c.route_id = r.id where r.tenant_id = $1::uuid and r.system = 'whatsapp' order by 1`,
    [tenantId],
  );
  return r.rows.map((x) => x.r);
}
/** the correlation ids of the exported audit rows: only those rows are compared, the loads write their own */
let historyOf: string[] = [];
const minus = (a: Held, before: Held): Held =>
  Object.fromEntries(Object.entries(a).map(([e, rows]) => [e, rows.filter((r) => !before[e]?.includes(r))]));

/** of the types M12-06a and M12-06b added: one row for each clinic, so there is no second batch to stop in. Many older types have one batch too */
const ONE_BATCH = [
  'ad_result_location_switches',
  'ad_result_settings',
  'ai_settings', // M15-IX group C: one row for each business
  'field_settings',
  'sign_in_policy',
  'unite_connections',
];
/** in no load: they are only compared, because a load cannot make a connection (M12-06b). The disaster leaves them */
const COMPARED = ['unite_connections', 'unite_locations'];
const ADDED = EXPORTED_SINCE.filter((c) => c.since >= 5).flatMap((c) => c.tables);
/** the rows of each file of the export; every entity type a restore loads must have some */
async function rowsOfExport(tenantId: string, id: string, m: ExportManifest) {
  const without = SINKS.map((s) => s.entity).filter(
    (e) => !m.files.some((f) => f.entity === e && f.rows > 0),
  );
  expect(
    without,
    'entity types without a row: add one to everyEntity in test/support/restore-world.ts',
  ).toEqual([]);
  const small = SINKS.map((s) => s.entity).filter(
    (e) => ADDED.includes(sourceFor(e).table) && m.files.some((f) => f.entity === e && f.rows <= 2),
  );
  expect(small.sort(), 'types that are not stopped inside a second batch').toEqual(ONE_BATCH);
  // not a type of M12-06a, but every visit needs its doctor or room
  expect(m.files.find((f) => f.entity === 'bookable_resources')?.rows, 'a second batch').toBeGreaterThan(2);
  const audit = (
    await rig.files.get(tenantId, await exportFileKey(rig.files, tenantId, id, 'audit_entries.jsonl'))
  ).toString('utf8');
  historyOf = audit
    .trim()
    .split('\n')
    .map((l) => (JSON.parse(l) as { correlation_id: string }).correlation_id);
  return Object.fromEntries(m.files.map((f) => [f.entity, f.rows]));
}
/** every row of the export is in exactly one count of the report */
function expectSum(report: RestoreReport, rows: Record<string, number>, loaded: readonly RestoreSink[]) {
  for (const { entity: e } of loaded)
    expect(
      (report.perEntity[e] ?? 0) +
        (report.alreadyPresent[e] ?? 0) +
        (report.leftOut[e] ?? 0) +
        (report.leftOutErased[e] ?? 0) +
        (report.missingReferences[e] ?? 0) +
        (report.heldForReview[e]?.length ?? 0),
      `rows of ${e} in the report`,
    ).toBe(rows[e]);
}
/** visits whose time looks free. In the test clinic every visit has a slot, so none may be without one at any moment */
const withoutSlot = async (tenantId: string) =>
  (
    await root.query<{ id: string }>(
      `select b.id from platform.booking b where b.tenant_id = $1 and not exists
         (select 1 from platform.booking_resource l
            join platform.resource_occupancy o on o.tenant_id = l.tenant_id and o.booking_resource_id = l.id and o.active
           where l.tenant_id = b.tenant_id and l.booking_id = b.id)`,
      [tenantId],
    )
  ).rows.map((r) => r.id);
const outside = async (tenantId: string) =>
  (
    await root.query(
      `select (select count(*)::int from platform.business_event where tenant_id = $1) as events,
              (select count(*)::int from inbound.message_outbox where tenant_id = $1) as outbox`,
      [tenantId],
    )
  ).rows[0];

/**
 * Stops `run` at each entity type in turn, one further every time, also inside each type that has a second batch, then in a
 * rebuild; then lets it finish.
 *
 * The run after a stop loads the types of the same stage again, over their own rows and while the later types of that stage are
 * missing, as the real command does. It leaves out the types of the stages before, or the time grows with the square of the
 * number of types. The first run of each stage and the last two take every type.
 */
async function stopEverywhere(
  loaded: readonly RestoreSink[],
  tenantId: string,
  before: Held,
  /** what an undisturbed load holds after its last batch */
  loadedWhole: Held,
  rows: Record<string, number>,
  run: (sinks: readonly RestoreSink[], more?: object) => Promise<RestoreReport>,
  /** types an undisturbed load writes no row of: comparing them proves nothing */
  nothingLoaded: readonly string[] = [],
): Promise<RestoreReport> {
  expect(
    loaded.map((s) => s.entity).filter((e) => !loadedWhole[e]?.length),
    'types without a row to compare',
  ).toEqual(nothingLoaded);
  for (const [i, sink] of loaded.entries()) {
    // SINKS is in the order of the stages, so `again` begins with the first type of this stage
    const again = SINKS.filter((s) => s.stage >= sink.stage);
    const sinks =
      sink.stage !== loaded[i - 1]?.stage
        ? SINKS
        : SINKS.filter(
            (s) =>
              again.includes(s) ||
              // the test's data step belongs to it; a type written with its parent needs the parent
              s.entity === 'contacts' ||
              again.some((o) => o.into?.entity === s.entity),
          );
    await expect(run(dyingAt(sink.entity, sinks))).rejects.toThrow(`stopped at ${sink.entity}`);
    // everything before the stop is whole, data steps and permissions included
    const wholeBefore = (now: Held, where: string) => {
      for (const done of loaded.slice(0, i))
        expect(now[done.entity], `${done.entity}, stopped ${where} ${sink.entity}`).toEqual(
          loadedWhole[done.entity],
        );
    };
    wholeBefore(minus(await held(tenantId), before), 'at');
    expect(await withoutSlot(tenantId), `visits without a slot, stopped at ${sink.entity}`).toEqual([]);
    const roles = await root.query(
      `select count(*)::int as n from iam.role r where r.tenant_id = $1 and not exists
         (select 1 from iam.role_permission p where p.tenant_id = r.tenant_id and p.role_id = r.id)`,
      [tenantId],
    );
    expect(roles.rows[0].n, `roles without permissions, stopped at ${sink.entity}`).toBe(0);
    if ((rows[sink.entity] ?? 0) <= 2) continue;
    await expect(run(dyingInSecondBatch(sink.entity, sinks))).rejects.toThrow(
      `stopped inside ${sink.entity}`,
    );
    // the first batch is there, each of its rows as an undisturbed load leaves it
    const then = minus(await held(tenantId), before);
    wholeBefore(then, 'inside');
    expect(await withoutSlot(tenantId), `visits without a slot, stopped inside ${sink.entity}`).toEqual([]);
    const half = then[sink.entity] ?? [];
    expect(
      half.filter((row) => !loadedWhole[sink.entity]?.includes(row)),
      `half of ${sink.entity}`,
    ).toEqual([]);
    if (nothingLoaded.includes(sink.entity)) expect(half).toEqual([]);
    else expect(half.length, `half of ${sink.entity} has rows`).toBeGreaterThan(0);
    if (sink.entity === 'contacts') expect(half).toHaveLength(2);
  }
  await expect(run(SINKS, dyingInRebuild)).rejects.toThrow('stopped in a rebuild');
  expect(minus(await held(tenantId), before), 'stopped in a rebuild').toEqual(loadedWhole);
  return run(SINKS);
}

// ====================================================================================================================
describe('stopped at every entity type in turn, then run again: the same as an undisturbed load', () => {
  it('a move, with an export of an older version whose data step must run exactly once per row', async () => {
    const s = await world('stop-move');
    const { connectionId: wa } = await everyEntity(s);
    const { id, manifest } = await takeExport(s);
    const rows = await rowsOfExport(s.tenantId, id, manifest);
    const schema = Number((await root.query('select platform.schema_version() as v')).rows[0].v);
    await resignManifest(s.tenantId, id, (m) => ({ ...m, schema_version: schema - 1 }));
    // not safe to repeat: a second time would give another version
    const step: DataMigrationStep = {
      name: 'test.touch',
      since: schema,
      entity: 'contacts',
      feed: 'contact',
      reads: [],
      async apply(tx, ids) {
        const r = await sql<{ id: string; version: number }>`
          update contact.contact set version = version + 1 where id = any(${[...ids]}::uuid[]) returning id, version::int as version`.execute(
          tx.db,
        );
        return r.rows;
      },
    };
    const to = async (tenantId: string, sinks: readonly RestoreSink[], more = {}) =>
      moveTenant(
        { ...deps(sinks), dataMigrations: [step], ...more },
        { fromTenantId: s.tenantId, exportId: id, toTenantId: tenantId, confirm: true, ...OPS },
      );
    const loaded = SINKS.filter((x) => !x.inPlaceOnly);
    expect(rows.contacts, 'the data step must run in more than one batch').toBeGreaterThan(2);
    await maintenance(s.tenantId);
    const stranger = await world('stranger');
    await everyEntity(stranger);
    const strangerBefore = await everything(stranger.tenantId);

    const one = (await emptyTarget('undisturbed')).tenantId;
    await maintenance(one);
    const beforeOne = await held(one);
    let loadedWhole: Held = {};
    const look = lookFirst(async () => {
      loadedWhole = minus(await held(one), beforeOne);
    });
    const first = await to(one, SINKS, look);
    expectSum(first, rows, loaded);
    const undisturbed = minus(await held(one), beforeOne);
    expect(undisturbed.connections, 'one history connection').toEqual([
      `${wa} removed +971500000000 disconnected history:here:${wa}`,
    ]);
    expect(first.migrated).toEqual({ 'test.touch': rows.contacts });
    expect(undisturbed.feed?.filter((f) => f.endsWith('updated migration'))).toHaveLength(
      rows.contacts as number,
    );
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: s.tenantId, toTenantId: one, confirm: true, ...OPS },
    );

    const two = (await emptyTarget('stopped')).tenantId;
    await maintenance(two);
    const beforeTwo = await held(two);
    const quiet = await outside(two);
    const last = await stopEverywhere(
      loaded,
      two,
      beforeTwo,
      loadedWhole,
      rows,
      (sinks, more) => to(two, sinks, more),
      // the new clinic keeps its own row; the others belong to the Unite connection, which is made again
      [
        'field_settings',
        'unite_doctor_maps',
        'unite_visit_type_maps',
        'external_references',
        'booking_external_links',
        'unite_attention_items',
        'unite_writes',
      ],
    );
    expect(await everything(stranger.tenantId), 'another clinic').toEqual(strangerBefore);
    expect(minus(await held(two), beforeTwo)).toEqual(undisturbed);
    expectSum(last, rows, loaded);
    expect(last.leftOut).toEqual(first.leftOut);
    expect(last.missingReferences).toEqual(first.missingReferences);
    expect(last.attention).toEqual(first.attention);
    expect(last.marked).toBe(true);
    expect(await outside(two)).toEqual(quiet);
  }, 180_000);

  it('a restore in place after everything was lost', async () => {
    const s = await world('stop-place');
    await everyEntity(s);
    const { id, manifest } = await takeExport(s);
    const rows = await rowsOfExport(s.tenantId, id, manifest);
    await maintenance(s.tenantId);
    const stranger = await world('stranger-place');
    await everyEntity(stranger);
    const strangerBefore = await everything(stranger.tenantId);
    const lose = async () => {
      for (const { entity } of SINKS.filter((x) => !COMPARED.includes(x.entity)))
        await wipe.query(`delete from ${sourceFor(entity).table} where tenant_id = $1`, [s.tenantId]);
      await wipe.query('delete from platform.change_entry where tenant_id = $1', [s.tenantId]);
    };
    const run = (sinks: readonly RestoreSink[], more = {}) =>
      restoreTenant(
        { ...deps(sinks), ...more },
        { tenantId: s.tenantId, exportId: id, confirm: true, ...OPS },
      );
    await lose();
    const nothing = await held(s.tenantId);
    let loadedWhole: Held = {};
    const look = lookFirst(async () => {
      loadedWhole = minus(await held(s.tenantId), nothing);
    });
    const first = await run(SINKS, look);
    expectSum(first, rows, SINKS);
    const undisturbed = await held(s.tenantId);
    for (const { entity } of SINKS) expect(undisturbed[entity]?.length, entity).toBeGreaterThan(0);
    await lose();
    const last = await stopEverywhere(SINKS, s.tenantId, nothing, loadedWhole, rows, run, COMPARED);
    expect(await everything(stranger.tenantId), 'another clinic').toEqual(strangerBefore);
    expect(await held(s.tenantId)).toEqual(undisturbed);
    expectSum(last, rows, SINKS);
    expect(last.leftOut).toEqual(first.leftOut);
    expect(last.attention).toEqual(first.attention);
  }, 180_000);
});

// ====================================================================================================================
describe('an export file with its ids in capitals (M12-05)', () => {
  const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const capitals = (v: unknown): unknown =>
    typeof v === 'string' && UUID.test(v) ? v.toUpperCase() : Array.isArray(v) ? v.map(capitals) : v;

  it('a move that stopped and is run again leaves what the same export in lower case leaves; a text that looks like an id stays as it was written', async () => {
    const s = await world('capitals');
    const { connectionId: wa } = await everyEntity(s);
    const words = uuidv7().toUpperCase();
    await root.query(
      `insert into conversation.message_stub (tenant_id, conversation_id, direction, body, provider_message_id, sent_at, created_at)
       select tenant_id, conversation_id, 'inbound', $2, 'wamid.synthetic-capitals', sent_at, created_at from conversation.message_stub where tenant_id = $1 limit 1`,
      [s.tenantId, words],
    );
    const { id, manifest } = await takeExport(s);
    const rows = await rowsOfExport(s.tenantId, id, manifest);
    const loaded = SINKS.filter((x) => !x.inPlaceOnly);
    await maintenance(s.tenantId);
    const into = async (label: string) => {
      const { tenantId } = await emptyTarget(label);
      await maintenance(tenantId);
      return { tenantId, before: await held(tenantId) };
    };
    const move = (to: string, sinks?: readonly RestoreSink[]) =>
      moveTenant(deps(sinks), {
        fromTenantId: s.tenantId,
        exportId: id,
        toTenantId: to,
        confirm: true,
        ...OPS,
      });
    const one = await into('lower');
    await move(one.tenantId);
    const lower = minus(await held(one.tenantId), one.before);
    await cancelMove(
      { db: t.db, clock },
      { fromTenantId: s.tenantId, toTenantId: one.tenantId, confirm: true, ...OPS },
    );

    const signed = new Map<string, string>();
    for (const f of manifest.files) {
      const key = await exportFileKey(rig.files, s.tenantId, id, f.name);
      const text = (await rig.files.get(s.tenantId, key)).toString('utf8');
      const body = Buffer.from(
        text
          .split('\n')
          .map((l) =>
            l === ''
              ? l
              : JSON.stringify(
                  Object.fromEntries(Object.entries(JSON.parse(l)).map(([k, v]) => [k, capitals(v)])),
                ),
          )
          .join('\n'),
      );
      await rig.files.delete(s.tenantId, key);
      await rig.files.put(s.tenantId, key, body);
      signed.set(f.name, `${body.length} ${createHash('sha256').update(body).digest('hex')}`);
    }
    await resignManifest(s.tenantId, id, (m) => ({
      ...m,
      files: m.files.map((f) => {
        const [bytes, sha256] = (signed.get(f.name) as string).split(' ') as [string, string];
        return { ...f, bytes: Number(bytes), sha256 };
      }),
    }));
    const two = await into('capitals');
    const last = loaded.at(-1)?.entity as string;
    await expect(move(two.tenantId, dyingAt(last))).rejects.toThrow(`stopped at ${last}`);
    const report = await move(two.tenantId);
    expect(report.marked).toBe(true);
    expectSum(report, rows, loaded);
    expect(minus(await held(two.tenantId), two.before)).toEqual(lower);
    expect(lower.connections).toEqual([`${wa} removed +971500000000 disconnected history:here:${wa}`]);
    expect(lower.messages?.filter((m) => m.includes(words))).toHaveLength(1);
  }, 60_000);
});

// ====================================================================================================================
describe('the permissions of a role', () => {
  const permissionsOf = async (roleId: string): Promise<string[]> =>
    (
      await root.query('select permission as p from iam.role_permission where role_id = $1 order by 1', [
        roleId,
      ])
    ).rows.map((r: { p: string }) => r.p);
  const roleThere = async (roleId: string) =>
    (await root.query('select 1 from iam.role where id = $1', [roleId])).rows.length === 1;
  const restore = (s: World, id: string, sinks?: readonly RestoreSink[]) =>
    restoreTenant(deps(sinks), { tenantId: s.tenantId, exportId: id, confirm: true, ...OPS });
  /** an administrator changes a role with the real functions (and their audit rows) */
  const admin = (s: World, change: typeof addPermissionToRole, roleId: string, permission: string) =>
    t.db.withTenant(s.tenantId, async (tx) => {
      const decision = await change(
        {
          tx,
          catalogue,
          actor: { kind: 'membership', id: s.membershipId },
          actorGrants: new Grants(
            ['roles.manage', 'export.run', 'revenue.view'].map((p) => ({
              permission: p,
              scope: { type: 'tenant' },
            })),
          ),
          correlationId: uuidv7(),
        },
        roleId,
        permission,
      );
      expect(decision).toEqual({ ok: true });
    });
  const loseRole = async (roleId: string) => {
    await wipe.query('delete from iam.role_permission where role_id = $1', [roleId]);
    await wipe.query('delete from iam.role where id = $1', [roleId]);
  };
  async function clinic(label: string) {
    const s = await world(label);
    const { roleId } = await everyEntity(s);
    const { id } = await takeExport(s);
    return { s, id, roleId, name: `Billing desk ${s.tag}` };
  }

  it('stopped between a role and its permissions: neither is there, and the next run writes both', async () => {
    const { s, id, roleId } = await clinic('half');
    await loseRole(roleId);
    await maintenance(s.tenantId);
    const dies = SINKS.map((x) =>
      x.loadInto ? { ...x, loadInto: () => Promise.reject(new Error('stopped')) } : x,
    );
    await expect(restore(s, id, dies)).rejects.toThrow('stopped');
    expect(await roleThere(roleId)).toBe(false);
    const report = await restore(s, id);
    expect(await permissionsOf(roleId)).toEqual(['export.run', 'revenue.view']);
    expect([
      report.perEntity.roles,
      report.perEntity.role_permissions,
      report.leftOut.role_permissions,
    ]).toEqual([1, 2, 0]);
  });

  it('a load stops, the clinic opens, an administrator takes a permission away: the next run does not give it back, counts it as left out, and says nothing is wrong', async () => {
    const { s, id, roleId } = await clinic('on-purpose');
    await loseRole(roleId);
    await maintenance(s.tenantId);
    await expect(restore(s, id, dyingAt('bookings'))).rejects.toThrow('stopped');
    await normal(s.tenantId);
    await admin(s, removePermissionFromRole, roleId, 'revenue.view');
    await maintenance(s.tenantId);
    const report = await restore(s, id);
    expect(await permissionsOf(roleId)).toEqual(['export.run']);
    expect(report.leftOut.role_permissions).toBe(1);
    expect(report.perEntity.role_permissions).toBe(0);
    expect(report.attention.role_permissions_left_out).toBeUndefined();
  });

  it('M12-05: a role whose permissions come in two batches is listed once, with all of them', async () => {
    const s = await world('two-batches');
    const { roleId } = await everyEntity(s);
    await root.query(
      "insert into iam.role_permission (tenant_id, role_id, permission) values ($1, $2, 'sensitive_data.view')",
      [s.tenantId, roleId],
    );
    const { id } = await takeExport(s);
    await wipe.query('delete from iam.role_permission where role_id = $1', [roleId]);
    await maintenance(s.tenantId);
    let batches = 0;
    const counted = SINKS.map((x) => {
      if (x.entity !== 'role_permissions') return x;
      const load: RestoreSink['load'] = (tx, rows, ctx) => {
        if (rows.some((r) => r.role_id === roleId)) batches++;
        return x.load(tx, rows, ctx);
      };
      return { ...x, load };
    });
    const report = await restore(s, id, counted);
    expect(batches, 'the role must be in two batches').toBe(2);
    expect(report.attention.role_permissions_left_out).toEqual({
      count: 3,
      ids: [roleId],
      roles: [
        {
          roleId,
          name: `Billing desk ${s.tag}`,
          permissions: ['export.run', 'revenue.view', 'sensitive_data.view'],
        },
      ],
    });
  });

  it('a role that stands without its permissions and nobody knows why: nothing is added, and the role is listed; its name is on the screen only, not in the ticket list and not in an audit row', async () => {
    const { s, id, roleId, name } = await clinic('old-half');
    await wipe.query('delete from iam.role_permission where role_id = $1', [roleId]);
    await maintenance(s.tenantId);
    for (let i = 0; i < 2; i++) {
      const report = await restore(s, id);
      expect(await permissionsOf(roleId)).toEqual([]);
      expect(report.leftOut.role_permissions).toBe(2);
      expect(report.attention.role_permissions_left_out).toEqual({
        count: 2,
        ids: [roleId],
        roles: [{ roleId, name, permissions: ['export.run', 'revenue.view'] }],
      });
      const forTheTicket = checkLines(report.attention).join('\n');
      expect(forTheTicket).toContain(`role ${roleId}: export.run, revenue.view`);
      expect(forTheTicket).not.toContain(name);
      expect(screenOnlyLines(report.attention).join('\n')).toContain(`role ${roleId} = "${name}"`);
    }
    const audits = await root.query(
      'select count(*)::int as n from platform.audit_log where tenant_id = $1 and data::text like $2',
      [s.tenantId, `%${name}%`],
    );
    expect(audits.rows[0].n).toBe(0);
  });

  it('a permission taken away after the export stays away when the role itself is lost later, also when it was given again in between; the role is listed', async () => {
    const { s, id, roleId, name } = await clinic('lost-later');
    await admin(s, removePermissionFromRole, roleId, 'revenue.view');
    await admin(s, removePermissionFromRole, roleId, 'export.run');
    clock.advance(1000);
    await admin(s, addPermissionToRole, roleId, 'export.run');
    await loseRole(roleId);
    await maintenance(s.tenantId);
    // the file may write the role's uuid in capitals: still the same role, still not given back
    const key = await exportFileKey(rig.files, s.tenantId, id, 'role_permissions.jsonl');
    const body = Buffer.from(
      (await rig.files.get(s.tenantId, key)).toString('utf8').replaceAll(roleId, roleId.toUpperCase()),
    );
    expect(body.toString('utf8')).toContain(roleId.toUpperCase());
    await rig.files.delete(s.tenantId, key);
    await rig.files.put(s.tenantId, key, body);
    await resignManifest(s.tenantId, id, (m) => ({
      ...m,
      files: m.files.map((f) =>
        f.entity === 'role_permissions'
          ? { ...f, sha256: createHash('sha256').update(body).digest('hex') }
          : f,
      ),
    }));
    const report = await restore(s, id);
    expect(await permissionsOf(roleId)).toEqual([]);
    expect(report.perEntity.roles).toBe(1);
    expect(report.leftOut.role_permissions).toBe(2);
    expect(report.attention.role_permissions_left_out?.roles).toEqual([
      { roleId, name, permissions: ['export.run', 'revenue.view'] },
    ]);
    // the next run finds the role there: what was given again and is missing is still listed, what stayed away is not
    const again = await restore(s, id);
    expect(again.attention.role_permissions_left_out?.roles).toEqual([
      { roleId, name, permissions: ['export.run'] },
    ]);
  });
});

// ====================================================================================================================
describe('a wait that runs out', () => {
  it('another command holds the clinic: refused by name, nothing of that step is written, and the same command finishes later; a cancel says the same', async () => {
    const s = await world('wait');
    await everyEntity(s);
    const { id } = await takeExport(s);
    const to = (await emptyTarget('wait')).tenantId;
    await maintenance(s.tenantId);
    await maintenance(to);
    const before = await held(to);
    const impatient = new Database({ ...t.config, statementTimeoutMs: 2_000 });
    const input = { fromTenantId: s.tenantId, toTenantId: to, confirm: true, ...OPS };
    const other = await t.raw('postgres');
    const otherPid = (await other.query('select pg_backend_pid() as pid')).rows[0].pid as number;
    /** runs a command that must be refused, and looks who it waited for: only the other session's lock may be the cause */
    const refused = async (command: Promise<unknown>, expected: object) => {
      let ended = false;
      let waitedForOther = false;
      const outcome = command.then(
        () => 'not refused',
        (e: unknown) => e,
      );
      void outcome.then(() => {
        ended = true;
      });
      while (!ended) {
        const r = await root.query(
          'select 1 from pg_stat_activity where datname = current_database() and $1::int = any(pg_blocking_pids(pid))',
          [otherPid],
        );
        waitedForOther ||= r.rows.length > 0;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await outcome).toMatchObject(expected);
      expect(waitedForOther, 'it waited for the other session').toBe(true);
    };
    try {
      await other.query('begin');
      await other.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`tenant-load:${to}`]);
      await refused(moveTenant({ ...deps(), db: impatient }, { ...input, exportId: id }), {
        code: 'waited_too_long',
        sqlstate: '57014',
      });
      expect(await held(to)).toEqual(before);
      await other.query('rollback');
      // the row a cancel must change is held by somebody else
      await other.query('begin');
      await other.query('select 1 from platform.tenant where id = $1 for update', [to]);
      await refused(cancelMove({ db: impatient, clock }, input), { code: 'waited_too_long' });
      await other.query('rollback');
    } finally {
      await other.query('rollback');
      await impatient.close();
    }
    expect((await moveTenant(deps(), { ...input, exportId: id })).marked).toBe(true);
  });
});

// ====================================================================================================================
describe('a data step reads only what is loaded before it', () => {
  it('a step that reads a later stage, its own stage or an unknown entity type is refused before anything is written, and the old clinic stays open', async () => {
    const s = await world('step-order');
    const { id } = await takeExport(s);
    const schema = Number((await root.query('select platform.schema_version() as v')).rows[0].v);
    await resignManifest(s.tenantId, id, (m) => ({ ...m, schema_version: schema - 1 }));
    const to = (await emptyTarget('step-order')).tenantId;
    await maintenance(s.tenantId);
    await maintenance(to);
    await proofOfEarlierExport(t.db, s.tenantId, id);
    const before = [await everything(s.tenantId), await everything(to)];
    const stage = (entity: string) => SINKS.find((x) => x.entity === entity)?.stage ?? -1;
    expect(stage('consents')).toBeGreaterThan(stage('contacts'));
    const move = (entity: string, feed: DataMigrationStep['feed'], reads: string[]) =>
      moveTenant(
        {
          ...deps(),
          dataMigrations: [{ name: 'test.reads', since: schema, entity, feed, reads, apply: async () => [] }],
        },
        { fromTenantId: s.tenantId, exportId: id, toTenantId: to, confirm: true, ...OPS },
      );
    for (const reads of ['consents', 'contacts', 'no_such_entity'])
      await expect(move('contacts', 'contact', [reads])).rejects.toThrow('must load in an earlier stage');
    expect([await everything(s.tenantId), await everything(to)]).toEqual(before);
    expect((await move('consents', 'consent', ['contacts'])).marked).toBe(true);
  });
});

// ====================================================================================================================
describe('the connections that only hold history (M12-04)', () => {
  const FIRST = 'whatsapp_conversations';
  /** the connection row, its thread and what hangs on it are gone, as after a disaster */
  const loseConnection = async (tenantId: string) => {
    for (const table of [
      'inbound.message_attempt',
      'inbound.whatsapp_consent',
      'inbound.whatsapp_conversation',
      'inbound.whatsapp_template',
      'inbound.whatsapp_connection',
    ])
      await wipe.query(`delete from ${table} where tenant_id = $1`, [tenantId]);
    await wipe.query("delete from inbound.route where tenant_id = $1 and system = 'whatsapp'", [tenantId]);
  };
  const historyOnly = (id: string) => [`${id} removed +971500000000 disconnected history:here:${id}`];
  const threads = async (tenantId: string) =>
    (
      await root.query('select count(*)::int as n from inbound.whatsapp_conversation where tenant_id = $1', [
        tenantId,
      ])
    ).rows[0].n as number;
  /** the process dies when the threads are loaded; `before` may be changed, and runs first */
  const dyingAfterBefore = (change?: (before: NonNullable<RestoreSink['before']>) => RestoreSink['before']) =>
    dyingAt(FIRST).map((s) => {
      const before = s.entity === FIRST && s.before && change?.(s.before);
      return before ? { ...s, before } : s;
    });

  it('a move that stopped right after they were written: the next run uses them; what was refused before the old clinic was closed is still asked of the second run', async () => {
    const s = await world('history-move');
    const { connectionId } = await everyEntity(s);
    const { id } = await takeExport(s);
    await resignManifest(s.tenantId, id, (m) => ({
      ...m,
      waiting: { whatsapp: 1, meta_leads: 0, website_forms: 0 },
    }));
    const to = (await emptyTarget('history-move')).tenantId;
    await maintenance(s.tenantId);
    await maintenance(to);
    const move = (acceptWaiting: boolean, sinks?: readonly RestoreSink[]) =>
      moveTenant(deps(sinks), {
        fromTenantId: s.tenantId,
        exportId: id,
        toTenantId: to,
        confirm: true,
        acceptWaiting,
        ...OPS,
      });
    await proofOfEarlierExport(t.db, s.tenantId, id);
    const untouched = [await everything(s.tenantId), await everything(to)];
    await expect(move(false)).rejects.toMatchObject({ code: 'messages_waiting' });
    expect([await everything(s.tenantId), await everything(to)]).toEqual(untouched);

    await expect(move(true, dyingAfterBefore())).rejects.toThrow(`stopped at ${FIRST}`);
    expect(await connectionsOf(to)).toEqual(historyOnly(connectionId));
    expect(await threads(to)).toBe(0);
    const half = await everything(to);
    await expect(move(false)).rejects.toMatchObject({ code: 'messages_waiting' });
    expect(await everything(to)).toEqual(half);

    // the target is not "in use" because of them, and they are not written twice
    expect((await move(true)).marked).toBe(true);
    expect(await connectionsOf(to)).toEqual(historyOnly(connectionId));
    expect(await threads(to)).toBe(1);
  });

  it('the clinic was opened and closed again before they are written, or right after the check: the run begins again, so no comparison with Unite counts without it; opened and left open: the load stops', async () => {
    for (const when of ['before', 'after'] as const) {
      const s = await world(`history-stay-${when}`);
      const { connectionId } = await everyEntity(s);
      const { id } = await takeExport(s);
      await loseConnection(s.tenantId);
      await maintenance(s.tenantId);
      const restore = (sinks?: readonly RestoreSink[]) =>
        restoreTenant(deps(sinks), { tenantId: s.tenantId, exportId: id, confirm: true, ...OPS });
      const openedAndClosed = async (close: boolean) => {
        await normal(s.tenantId);
        if (close) await maintenance(s.tenantId);
      };
      const dies = (close: boolean) =>
        dyingAfterBefore((before) => async (db, c) => {
          if (when === 'before') await openedAndClosed(close);
          await before(db, {
            ...c,
            stillAllowed: async () => {
              await c.stillAllowed();
              if (when === 'after') await openedAndClosed(close);
            },
          });
        });
      await expect(restore(dies(true))).rejects.toThrow(`stopped at ${FIRST}`);
      expect(await connectionsOf(s.tenantId)).toEqual(historyOnly(connectionId));
      expect(
        (await unfinishedRestores(t.db, s.tenantId)).map((u) => u.exportId),
        when,
      ).toEqual([id]);

      await expect(restore(dies(false))).rejects.toMatchObject({ code: 'not_in_maintenance' });
      await maintenance(s.tenantId);
      expect((await restore()).marked).toBe(true);
      expect(await connectionsOf(s.tenantId)).toEqual(historyOnly(connectionId));
      expect(await threads(s.tenantId)).toBe(1);
      expect(await unfinishedRestores(t.db, s.tenantId)).toEqual([]);
    }
  });

  it('a restore in place that is given up leaves them where they are, as no live connection', async () => {
    const s = await world('history-given-up');
    const { connectionId } = await everyEntity(s);
    const { id } = await takeExport(s);
    await loseConnection(s.tenantId);
    await maintenance(s.tenantId);
    await expect(
      restoreTenant(deps(dyingAfterBefore()), { tenantId: s.tenantId, exportId: id, confirm: true, ...OPS }),
    ).rejects.toThrow(`stopped at ${FIRST}`);
    const [open] = await unfinishedRestores(t.db, s.tenantId);
    await abandonRestore(t.db, { tenantId: s.tenantId, runId: open?.runId as string, confirm: true, ...OPS });
    expect(await unfinishedRestores(t.db, s.tenantId)).toEqual([]);
    expect(await connectionsOf(s.tenantId)).toEqual(historyOnly(connectionId));
    // the database never lets one be switched on
    await expect(
      root.query("update inbound.whatsapp_connection set status = 'active' where id = $1", [connectionId]),
    ).rejects.toThrow();
  });

  it('M12-06b, the whole way of a clinic with every group filled: export, move, the new clinic opens, and the old one is deleted with nothing left', async () => {
    const s = await world('whole-way');
    await everyEntity(s);
    // what no load writes, so everyEntity has none of it
    const client = await registerClient(t.db, s.tenant, { permissions: ['webhooks.manage'] });
    const endpoint = uuidv7();
    await root.query(
      `insert into platform.webhook_endpoint
         (tenant_id, id, service_client_id, name, url, host, signature_scheme, state_changed_at, created_at, updated_at)
       values ($1, $2, $3, 'n', 'https://hooks.example.com/', 'hooks.example.com', 'v2a', $4, $4, $4)`,
      [s.tenantId, endpoint, client.id, clock.now()],
    );
    await root.query(
      `insert into platform.webhook_subscription (tenant_id, endpoint_id, resource_type, change_type) values ($1, $2, 'contact', 'updated')`,
      [s.tenantId, endpoint],
    );
    const { id, manifest } = await takeExport(s);
    const filled = [...new Set(EXPORT_SOURCES.flatMap((x) => (x.table ? [x.table] : [])))];
    type Row = { key: string; name: string | null };
    /** each row by its key; the name only makes a failure readable */
    const rowsIn = async (tenantId: string) => {
      const out: Record<string, Row[]> = {};
      for (const table of filled)
        out[table] = (
          await root.query<Row>(
            `select (select coalesce(jsonb_object_agg(a.attname, to_jsonb(x) -> a.attname::text), '{}')::text
                       from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any (i.indkey)
                      where i.indrelid = '${table}'::regclass and i.indisprimary and a.attname <> 'tenant_id') as key,
                    coalesce(to_jsonb(x) ->> 'name', to_jsonb(x) ->> 'label', to_jsonb(x) ->> 'key', to_jsonb(x) ->> 'code') as name
               from ${table} x where x.tenant_id = $1 order by 1`,
            [tenantId],
          )
        ).rows;
      return out;
    };
    await rowsOfExport(s.tenantId, id, manifest);
    const before = await rowsIn(s.tenantId);
    expect(filled.filter((table) => before[table]?.length === 0)).toEqual([]);
    const { tenantId: to } = await emptyTarget('whole-way');
    // its first admin, the starter workflows and the like: not from the old clinic
    const own = await rowsIn(to);
    await maintenance(s.tenantId);
    await maintenance(to);
    const report = await moveTenant(deps(), {
      fromTenantId: s.tenantId,
      exportId: id,
      toTenantId: to,
      confirm: true,
      ...OPS,
    });
    expect(report.marked).toBe(true);
    // the opening as an operator does it: only the release of the number and the Page is a bare record (move-connections.test.ts has it)
    const tools = buildRuntime(clock);
    registerRestoreRebuildKinds(tools.registry);
    await nothingToRelease(t.db, clock, to);
    await readUniteBeforeReopen(
      uniteReadDeps({
        db: t.db,
        clock,
        runtime: tools,
        config: {
          unite: { sandboxUrl: 'https://unite.invalid', productionUrl: undefined },
          retention: { fingerprintRootKey: undefined },
        } as never,
      }),
      { tenantId: to, confirm: true, ...OPS },
    );
    await setUpReminders(setUpRemindersDeps({ db: t.db, clock, registry: tools.registry }), {
      tenantId: to,
      confirm: true,
      ...OPS,
    });
    const open = (accept: { acceptNotOnUnite?: string[]; acceptEntriesLeft?: boolean }) =>
      endMaintenance(t.db, { tenantId: to, reason: 'move', ...OPS, clock, registry, ...accept });
    const refused = await open({ acceptEntriesLeft: true }).catch((e) => e);
    expect(refused).toMatchObject({ code: 'location_not_on_unite' });
    await open({ acceptEntriesLeft: true, acceptNotOnUnite: refused.ids });
    const moved = await rowsIn(to);

    // every group arrived, but for what the report says stays behind and what names the Unite connection, which nobody made here
    const HISTORY = ['inbound.whatsapp_connection', 'inbound.route'];
    const staysBehind = [
      ...filled.filter(
        (table) =>
          !HISTORY.includes(table) &&
          EXPORT_SOURCES.every((x) => x.table !== table || report.notRestored[x.entity] !== undefined),
      ),
      'platform.booking_external_link',
      'platform.unite_doctor_map',
      'platform.unite_visit_type_map',
      'platform.sync_attention_item',
      'platform.external_operation',
      // a person's number in Unite
      'contact.external_ref',
      // one row, which the new clinic has from its first day and keeps: looked at below
      'platform.field_settings',
    ];
    const missing = (from: Row[], here: Row[]) => {
      const known = new Set(here.map((r) => r.key));
      return from.filter((r) => !known.has(r.key));
    };
    const cameTo = (table: string) => missing(moved[table] ?? [], own[table] ?? []);
    expect(filled.filter((table) => !HISTORY.includes(table) && cameTo(table).length === 0).sort()).toEqual(
      staysBehind.sort(),
    );
    const freeText = await root.query<{ free_text_default: string }>(
      'select free_text_default from platform.field_settings where tenant_id = any($1::uuid[])',
      [[s.tenantId, to]],
    );
    expect(freeText.rows).toHaveLength(2);
    expect(new Set(freeText.rows.map((r) => r.free_text_default)).size).toBe(
      report.attention.field_default_differs || report.attention.field_default_stricter ? 2 : 1,
    );
    // no group arrived in part: every row of the old clinic is looked for by its key, without an exception for what the new one had.
    // An audit row cannot keep its id in a move: the id alone is the key, across all tenants. So the load derives a new one from the new
    // clinic and the old id (auditSink), and each old row is looked for by that. Two are left out, written in the old clinic after the
    // export: `tenant.moved_out` by the move itself, and the proof of the export by the helper of this test (support/move.ts; the real
    // command writes it before the export begins)
    const auditRows = (
      await root.query<Row>(
        `select jsonb_build_object('id', md5($2::uuid::text || ':' || id::text)::uuid)::text as key, action as name
           from platform.audit_log where tenant_id = $1 and action not in ('tenant.moved_out', 'tenant.move_export_requested')`,
        [s.tenantId, to],
      )
    ).rows;
    expect(auditRows.length).toBe(before['platform.audit_log']?.length ?? 0);
    const lost = filled
      .filter((table) => !HISTORY.includes(table) && !staysBehind.includes(table))
      .flatMap((table) =>
        missing(table === 'platform.audit_log' ? auditRows : (before[table] ?? []), moved[table] ?? []).map(
          (r) => `${table} ${r.key} ${r.name}`,
        ),
      );
    expect(lost).toEqual([]);
    // the number and the Page came only as the rows that hold the history of the threads and leads: nothing is connected
    expect(HISTORY.filter((table) => cameTo(table).length === 0)).toEqual([]);
    const live = await root.query(
      `select 'route' as what from inbound.route where tenant_id = $1 and status <> 'disconnected'
       union all select 'number' from inbound.whatsapp_connection where tenant_id = $1 and (status <> 'removed' or secret_ref is not null)
       union all select 'page' from inbound.meta_page_connection where tenant_id = $1`,
      [to],
    );
    expect(live.rows).toEqual([]);

    const actor = { tenantId: s.tenantId, ...OPS, clock };
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    const { exportId } = await exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: s.membershipId,
      permissions: catalogue,
      registry,
    });
    await drain();
    const written = await t.db.withTenant(s.tenantId, (tx) => readExport(tx, exportId));
    const { waitUntil } = await confirmReceipt(t.db, {
      ...actor,
      sha256: manifestDigest(written?.manifest as ExportManifest),
      files: rig.files,
    });
    // an export of today leaves out these things only (M15-S7: the WhatsApp tracking columns until min is 108; M15-DEL1: the
    // names history keeps of a deleted setting; M15-S111: saved WhatsApp media and the Meta ad names; M15-IX group A: the inbox
    // setup of teams, chat tags, automatic sharing and availability; groups B and C, the notes, quick replies and AI set-up,
    // joined the export in format 19), and the clinic is asked about nothing else
    const asked = (await notInConfirmedExport(t.db, s.tenantId)).map((c) => c.code);
    expect(asked).toEqual([
      'message_contents',
      'emergency_access_notes',
      'whatsapp_tracking',
      'deleted_setting_names',
      'message_media',
      'inbox_setup',
    ]);
    const secrets = new InMemorySecretStore();
    await deleteTenant(t.db, {
      ...actor,
      clock: new TestClock(new Date(waitUntil.getTime() + 1000).toISOString()),
      files: rig.files,
      secrets,
      // M16 C0: the world's working ad connections name a token: the real step of the deletion forgets them first (nothing is in the
      // store here, which counts as gone); without it the deletion is refused by name. M15-IX group C: the same for the AI key the
      // world saved (step ai_keys)
      outside: offboardingOutsideSteps({
        db: t.db,
        clock,
        registry,
        secrets,
        publicBaseUrl: 'https://crm.example.test',
      }).filter((x) => x.system === 'ad_result_connections' || x.system === 'ai_keys'),
      acceptNotExported: asked,
    });
    const after = await rowsIn(s.tenantId);
    expect(filled.filter((table) => after[table]?.length !== 0)).toEqual([]);
    expect(await rowsIn(to), 'the new clinic').toEqual(moved);
  }, 120_000);

  it('a cancelled move: the target can only be offboarded, and its deletion removes them', async () => {
    const s = await world('history-cancelled');
    const { connectionId } = await everyEntity(s);
    const { id } = await takeExport(s);
    const { tenantId: to, membershipId } = await emptyTarget('history-cancelled');
    await maintenance(s.tenantId);
    await maintenance(to);
    const input = { fromTenantId: s.tenantId, toTenantId: to, confirm: true, ...OPS };
    await expect(moveTenant(deps(dyingAfterBefore()), { ...input, exportId: id })).rejects.toThrow(
      `stopped at ${FIRST}`,
    );
    await cancelMove({ db: t.db, clock }, input);
    expect(await connectionsOf(to)).toEqual(historyOnly(connectionId));

    const actor = { tenantId: to, ...OPS, clock };
    await requestOffboarding(t.db, actor);
    await freezeTenant(t.db, actor);
    const { exportId } = await exportForOffboarding(t.db, {
      ...actor,
      adminMembershipId: membershipId,
      permissions: catalogue,
      registry,
    });
    await drain();
    const written = await t.db.withTenant(to, (tx) => readExport(tx, exportId));
    const { waitUntil } = await confirmReceipt(t.db, {
      ...actor,
      sha256: manifestDigest(written?.manifest as ExportManifest),
      files: rig.files,
    });
    const later = new TestClock(new Date(waitUntil.getTime() + 1000).toISOString());
    await deleteTenant(t.db, {
      ...actor,
      clock: later,
      files: rig.files,
      secrets: new InMemorySecretStore(),
      outside: [],
      acceptNotExported: (await notInConfirmedExport(t.db, to)).map((c) => c.code),
    });
    expect(await connectionsOf(to)).toEqual([]);
    expect((await root.query('select state from platform.tenant where id = $1', [to])).rows[0].state).toBe(
      'deleted',
    );
  });

  it('a sink whose rows are written with their parent may not have owners or a preparation of its own: refused at the start', () => {
    const child = SINKS.find((s) => s.into) as RestoreSink;
    const withIt = (more: Partial<RestoreSink>) =>
      RESTORE_SINKS.map((s) => (s.entity === child.entity ? { ...s, ...more } : s));
    expect(() => checkSinks(withIt({}))).not.toThrow();
    expect(() => checkSinks(withIt({ owners: () => () => ({ people: [], senders: [] }) as never }))).toThrow(
      child.entity,
    );
    expect(() => checkSinks(withIt({ before: async () => {} }))).toThrow(child.entity);
  });
});
