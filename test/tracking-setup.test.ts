// M16-03a: the starting rows of what a business keeps of a visit (src/modules/inquiry/tracking-setup.ts; kind
// `inquiry.tracking_setup`). The nine standard UTM names and the four click names (gclid, gbraid, wbraid, fbclid) are rows of
// inquiry.url_value; gclid, gbraid and wbraid also get a starting source rule (Google Ads), fbclid none. A new business gets them
// at set-up; one made before M16 gets them from one work item that the worker's hourly check arms while a standard name is
// missing. Safe to run twice and at the same time; a name the business ignored stays ignored; a rule it deleted never returns;
// nothing here is a business event or a change-feed entry (origin parameter_change). Real PostgreSQL, the platform clock.
// Synthetic data only.
//
// The plan names the module `src/modules/inquiry/tracking-setup.ts` with `ensureTrackingRows(tx, clock, actor)` and
// `ensureTrackingSetup(tx, registry, clock, correlationId)` (the shape of ensureClickIdPurge: answers whether it armed a run).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { provisionTenantWithAdmin } from '../src/app/provision.ts';
import { ensureTrackingRows, ensureTrackingSetup } from '../src/modules/inquiry/tracking-setup.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { WorkerPool, type WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb, UAE_LOCATION } from './support/db.ts';

const KIND = 'inquiry.tracking_setup';
const UTM = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
];
const CLICK = ['gclid', 'gbraid', 'wbraid', 'fbclid'];
const clock = new TestClock('2026-12-24T09:00:00Z');
let t: TestDb;
let pg: Client;
let registry: WorkRegistry;
let pool: WorkerPool;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
  pool = new WorkerPool(t.db, registry, clock, {
    pool: 'd',
    workerId: 'tracking',
    concurrency: 1,
    random: () => 0,
  });
}, 90_000);
afterAll(async () => t?.dispose());

const tenant = (label: string) => makeTenant(t.db, `Tracking setup ${label} ${++seq}`, 'AE');
const actor = () => ({ actorType: 'system' as const, actorId: null, correlationId: uuidv7() });
const run = (tenantId: string) => t.db.withTenant(tenantId, (tx) => ensureTrackingRows(tx, clock, actor()));
const names = async (id: string) =>
  (await pg.query('select name from inquiry.url_value where tenant_id = $1 order by name', [id])).rows.map(
    (r: { name: string }) => r.name,
  );
const values = async (id: string) =>
  (
    await pg.query(
      'select name, state, standard, label, version from inquiry.url_value where tenant_id = $1 order by name',
      [id],
    )
  ).rows;
const rules = async (id: string) =>
  (
    await pg.query(
      'select url_name, match, pattern, category, standard from inquiry.source_rule where tenant_id = $1 order by url_name',
      [id],
    )
  ).rows;
const audits = async (id: string) =>
  (
    await pg.query(
      `select data from platform.audit_log where tenant_id = $1 and action = 'tracking.standard_values_added'`,
      [id],
    )
  ).rows.map((r: { data: { origin: string; count: number } }) => r.data);
const events = async (id: string) =>
  (
    await pg.query(
      `select (select count(*)::int from platform.business_event where tenant_id = $1) as events,
              (select count(*)::int from platform.change_entry where tenant_id = $1) as feed`,
      [id],
    )
  ).rows[0] as { events: number; feed: number };
const items = async (id: string, states = ['ready', 'claimed']) =>
  (
    await pg.query(
      'select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = $2 and state = any($3)',
      [id, KIND, states],
    )
  ).rows[0].n as number;
async function drain() {
  for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
}

describe('the starting rows', () => {
  it('a business without them gets the nine UTM names and four click names, kept, standard, and the three Google Ads rules', async () => {
    const a = await tenant('rows');
    expect(await names(a.tenantId), 'the test business starts without').toEqual([]);
    const before = await events(a.tenantId);
    await run(a.tenantId);
    expect(await names(a.tenantId)).toEqual([...UTM, ...CLICK].sort());
    for (const v of await values(a.tenantId))
      expect(v, v.name).toMatchObject({ state: 'kept', standard: true, label: null, version: 1 });
    expect(await rules(a.tenantId)).toEqual(
      ['gbraid', 'gclid', 'wbraid'].map((url_name) => ({
        url_name,
        match: 'present',
        pattern: null,
        category: 'google_ads',
        standard: true,
      })),
    );
    // origin parameter_change: one audit entry with the count, and no business event, no change-feed entry
    expect(await audits(a.tenantId)).toEqual([{ origin: 'parameter_change', count: 13 }]);
    expect(await events(a.tenantId)).toEqual(before);
  });

  it('a second run adds nothing: no row, no audit entry, no event; the first run is not repeated', async () => {
    const a = await tenant('twice');
    await run(a.tenantId);
    const [v, r, e] = [await values(a.tenantId), await rules(a.tenantId), await events(a.tenantId)];
    await run(a.tenantId);
    expect([await values(a.tenantId), await rules(a.tenantId), await events(a.tenantId)]).toEqual([v, r, e]);
    expect((await audits(a.tenantId)).reduce((n, d) => n + d.count, 0)).toBe(13);
  });

  it('two runs at the same time give one set (repeated on fresh businesses, so a lucky order does not pass)', async () => {
    for (let i = 0; i < 6; i++) {
      const a = await tenant(`race${i}`);
      const [x, y] = await Promise.allSettled([run(a.tenantId), run(a.tenantId)]);
      expect([x.status, y.status], `round ${i}`).toEqual(['fulfilled', 'fulfilled']);
      expect(await names(a.tenantId), `round ${i}`).toEqual([...UTM, ...CLICK].sort());
      expect((await rules(a.tenantId)).length, `round ${i}`).toBe(3);
      expect(
        (await audits(a.tenantId)).reduce((n, d) => n + d.count, 0),
        `round ${i}`,
      ).toBe(13);
    }
  });

  it('an ignored name stays ignored, an edited label stays, and a rule the business deleted does not come back', async () => {
    const a = await tenant('kept');
    await run(a.tenantId);
    await t.db.withTenant(a.tenantId, async (tx) => {
      await tx.db
        .updateTable('inquiry.url_value')
        .set({ state: 'ignored' })
        .where('name', '=', 'utm_term')
        .execute();
      await tx.db
        .updateTable('inquiry.url_value')
        .set({ label: 'Ad group' })
        .where('name', '=', 'utm_content')
        .execute();
      await tx.db.deleteFrom('inquiry.source_rule').where('url_name', '=', 'gbraid').execute();
    });
    const before = await values(a.tenantId);
    await run(a.tenantId);
    await run(a.tenantId);
    expect(await values(a.tenantId)).toEqual(before);
    expect((await values(a.tenantId)).find((v) => v.name === 'utm_term')).toMatchObject({ state: 'ignored' });
    expect((await values(a.tenantId)).find((v) => v.name === 'utm_content')).toMatchObject({
      label: 'Ad group',
    });
    expect((await rules(a.tenantId)).map((r) => r.url_name)).toEqual(['gclid', 'wbraid']);
  });

  it('only a missing name is added back, with its starting rule; a name that is there keeps what the business did with it', async () => {
    const a = await tenant('missing');
    await run(a.tenantId);
    await pg.query(
      `update inquiry.url_value set state = 'ignored' where tenant_id = $1 and name = 'utm_term'`,
      [a.tenantId],
    );
    // the rows of an older build: the name utm_id and the name gclid with its rule are not there at all
    await pg.query(`delete from inquiry.source_rule where tenant_id = $1 and url_name = 'gclid'`, [
      a.tenantId,
    ]);
    await pg.query(`delete from inquiry.url_value where tenant_id = $1 and name in ('utm_id', 'gclid')`, [
      a.tenantId,
    ]);
    await run(a.tenantId);
    expect(await names(a.tenantId)).toEqual([...UTM, ...CLICK].sort());
    expect((await values(a.tenantId)).find((v) => v.name === 'utm_term')).toMatchObject({ state: 'ignored' });
    expect((await rules(a.tenantId)).map((r) => r.url_name)).toEqual(['gbraid', 'gclid', 'wbraid']);
    expect((await audits(a.tenantId)).map((d) => d.count).sort((x, y) => x - y)).toEqual([2, 13]);
  });

  it("one business's run never writes into another's: each business has its own set", async () => {
    const a = await tenant('iso a');
    const b = await tenant('iso b');
    await run(a.tenantId);
    expect(await names(b.tenantId), 'B has none yet').toEqual([]);
    await run(b.tenantId);
    for (const x of [a, b]) {
      expect((await values(x.tenantId)).length, x.tenantId).toBe(13);
      expect((await rules(x.tenantId)).length, x.tenantId).toBe(3);
    }
    // seen as the business itself, through the application role (RLS)
    const own = await t.db.withTenant(a.tenantId, (tx) =>
      tx.db.selectFrom('inquiry.url_value').select('tenant_id').execute(),
    );
    expect(own).toHaveLength(13);
    expect(new Set(own.map((r) => r.tenant_id))).toEqual(new Set([a.tenantId]));
  });

  it('a business made by the operator path has the rows at once, with no work item and no run', async () => {
    const out = await provisionTenantWithAdmin(
      t.db,
      {
        name: `Tracking setup provisioned ${++seq}`,
        countryCode: 'AE',
        locations: [{ name: 'Provisioned main', ...UAE_LOCATION }],
        firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `admin-tracking-${seq}` },
      },
      clock,
    );
    expect(await names(out.tenantId)).toEqual([...UTM, ...CLICK].sort());
    expect((await rules(out.tenantId)).map((r) => r.url_name)).toEqual(['gbraid', 'gclid', 'wbraid']);
    expect(await items(out.tenantId, ['ready', 'claimed', 'done'])).toBe(0);
  });
});

describe('the work item for a business made before M16', () => {
  it('is armed while a standard name is missing, once (a second call leaves one item), and not when every name is there', async () => {
    const a = await tenant('arm');
    const arm = () => t.db.withTenant(a.tenantId, (tx) => ensureTrackingSetup(tx, registry, clock, uuidv7()));
    expect(await arm()).toBe(true);
    await arm();
    await arm();
    expect(await items(a.tenantId)).toBe(1);
    await drain();
    expect(await items(a.tenantId)).toBe(0);
    expect(await names(a.tenantId)).toEqual([...UTM, ...CLICK].sort());
    expect(await arm()).toBe(false); // nothing is missing any more
    expect(await items(a.tenantId)).toBe(0);
    // an ignored name is not a missing name
    await pg.query(`update inquiry.url_value set state = 'ignored' where tenant_id = $1`, [a.tenantId]);
    expect(await arm()).toBe(false);
    // a name that is gone is
    await pg.query(`delete from inquiry.url_value where tenant_id = $1 and name = 'utm_id'`, [a.tenantId]);
    expect(await arm()).toBe(true);
  });

  it('runs once for a business and writes the same rows and the same single audit entry as the direct run', async () => {
    const a = await tenant('job');
    await t.db.withTenant(a.tenantId, (tx) => ensureTrackingSetup(tx, registry, clock, uuidv7()));
    await drain();
    expect(await values(a.tenantId)).toHaveLength(13);
    expect(await rules(a.tenantId)).toHaveLength(3);
    expect(await audits(a.tenantId)).toEqual([{ origin: 'parameter_change', count: 13 }]);
    expect(await events(a.tenantId)).toEqual({ events: 0, feed: 0 });
  });

  it('is held while the business is in maintenance or suspended, and runs when that ends', async () => {
    for (const [hold, release] of [
      [`mode = 'maintenance', maintenance_since = now()`, `mode = 'normal', maintenance_since = null`],
      [`state = 'suspended'`, `state = 'active'`],
    ] as const) {
      const a = await tenant('held');
      await t.db.withTenant(a.tenantId, (tx) => ensureTrackingSetup(tx, registry, clock, uuidv7()));
      await pg.query(`update platform.tenant set ${hold} where id = $1`, [a.tenantId]);
      await drain();
      expect(await names(a.tenantId), hold).toEqual([]);
      expect(await items(a.tenantId), hold).toBe(1);
      await pg.query(`update platform.tenant set ${release} where id = $1`, [a.tenantId]);
      clock.advance(3_600_000);
      await drain();
      expect(await names(a.tenantId), release).toHaveLength(13);
    }
  });

  it('the composed runtime declares it: pool d, priority 3, no ordering key, never expires, 8 attempts, lease 60 s, timeout 30 s, platform operations', () => {
    const kind = composeRuntime(t.db, clock).registry.get(KIND);
    expect(kind).toMatchObject({
      name: KIND,
      pool: 'd',
      priority: 3,
      orderingKey: 'none',
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 8 },
      leaseMs: 60_000,
      timeoutMs: 30_000,
      deadLetterOwner: 'platform_operations',
    });
    expect(kind.expiry.kind).toBe('never');
  });
});
