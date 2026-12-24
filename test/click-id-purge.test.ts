// M16-02: click ids are deleted 90 days after the click (PADR-101 point 9; src/modules/inquiry, kind `inquiry.purge_click_ids`).
// The seven click ids (gclid, gbraid, wbraid, fbclid, fbc, fbp and the WhatsApp ctwa_clid) and the click time are emptied;
// the Meta lead id and the result seed stay, so a Meta lead that comes again is still recognised. The 90 days count from the
// CLICK, not from the day the lead was loaded; without a click time they count from the lead's first touch. Exactly 90 days
// old is deleted. Batches; a suspended business is cleared, one in maintenance waits; one business's run never touches another's.
// Modelled on test/raw-message-purge.test.ts. Real PostgreSQL, the platform clock in 2032. Synthetic data only.
//
// Names the builder must export from src/modules/inquiry/index.ts besides `ensureClickIdPurge(tx, registry, clock, correlationId)`
// (the shape of ensureFeedPurge, answers whether it armed a run): CLICK_ID_PURGE_BATCH and CLICK_ID_PURGE_SOON_MS.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeRuntime } from '../src/app/compose.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import {
  CLICK_ID_PURGE_BATCH,
  CLICK_ID_PURGE_SOON_MS,
  createInquiry,
  ensureClickIdPurge,
  hasLeadOfMetaLead,
  type InquiryCtx,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { WorkerPool, type WorkRegistry } from '../src/platform/work/index.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const KIND = 'inquiry.purge_click_ids';
const DAY = 86_400_000;
const clock = new TestClock('2032-03-01T08:00:00Z');
let registry: WorkRegistry;
let t: TestDb;
let pg: Client;
let pool: WorkerPool;
let seq = 0;
const COLUMNS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'ctwa_clid'] as const;

beforeAll(async () => {
  t = await createTestDb();
  pg = await t.raw('postgres');
  registry = composeRuntime(t.db, clock).registry;
  pool = new WorkerPool(t.db, registry, clock, {
    pool: 'b',
    workerId: 'clicks',
    concurrency: 1,
    random: () => 0,
  });
});
afterAll(async () => t?.dispose());

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
const tenant = async (label: string): Promise<Tenant> =>
  makeTenant(t.db, `Click purge ${label} ${++seq}`, 'AE');
const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

/** a lead whose click was `ageMs` ago (null: no click time is told), with all seven click ids, a Meta lead id and a visit */
async function plant(tn: Tenant, ageMs: number | null, name = 'Click Purge Lead') {
  const n = ++seq;
  return t.db.withTenant(tn.tenantId, async (tx) => {
    const p = await createContact(ctx(tx) as ContactCtx, {
      name: `${name} ${n}`,
      locationId: tn.locationIds[0] as string,
    });
    const i = await createInquiry(ctx(tx), {
      contactId: p.id,
      locationId: tn.locationIds[0] as string,
      identifiers: { ctwaClid: `CtwaPurge${n}`, metaLeadId: `lead${n}00777` },
      visit: {
        visitorId: `v_purge_${n}`,
        first: { at: clock.now(), page: 'https://shop.example.com/purge', values: { utm_source: 'purge' } },
        clickIds: {
          gclid: `GclidPurge${n}`,
          gbraid: `GbraidPurge${n}`,
          wbraid: `WbraidPurge${n}`,
          fbclid: `FbclidPurge${n}`,
          fbc: `fb.1.1.FbclidPurge${n}`,
          fbp: `fb.1.2.${n}`,
        },
        ...(ageMs === null ? {} : { clickedAt: new Date(clock.now().getTime() - ageMs) }),
      },
    } as never);
    return { id: i.id, metaLeadId: `lead${n}00777` };
  });
}
const row = async (id: string) =>
  (
    await pg.query(
      `select ctwa_clid, gclid, gbraid, wbraid, fbclid, fbc, fbp, clicked_at, meta_lead_id, result_seed
         from inquiry.first_touch_identifier where inquiry_id = $1`,
      [id],
    )
  ).rows[0];
const hasIds = async (id: string) => (await row(id)).gclid !== null;
const cleared = async (id: string) => {
  const r = await row(id);
  return [...COLUMNS, 'clicked_at'].every((c) => r[c] === null);
};
const intact = async (id: string) => {
  const r = await row(id);
  return COLUMNS.every((c) => r[c] !== null) && r.clicked_at !== null;
};
const arm = (tenantId: string) =>
  t.db.withTenant(tenantId, (tx) => ensureClickIdPurge(tx, registry, clock, uuidv7()));
async function drain() {
  for (let i = 0; i < 20; i++) if ((await pool.runOnce()).length === 0) return;
}
const items = async (tenantId: string) =>
  (
    await pg.query(
      `select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = $2 and state in ('ready', 'claimed')`,
      [tenantId, KIND],
    )
  ).rows[0].n as number;
const touchRows = async (id: string) =>
  (await pg.query('select count(*)::int as n from inquiry.touch where inquiry_id = $1', [id])).rows[0]
    .n as number;

describe('the 90-day deletion of click ids', () => {
  it('counts from the click: 91 days and exactly 90 days are emptied, a millisecond short and young ones stay; the Meta lead id, the seed and the visit stay', async () => {
    const a = await tenant('a');
    const old = await plant(a, 91 * DAY); // the lead came today; the click was long ago (a load of an old export looks like this)
    const edge = await plant(a, 90 * DAY);
    const nearly = await plant(a, 90 * DAY - 1);
    const young = await plant(a, 10 * DAY);
    const seeds = { old: (await row(old.id)).result_seed, edge: (await row(edge.id)).result_seed };
    expect(seeds.old).toMatch(/^[0-9a-f]{64}$/);
    for (const x of [old, edge, nearly, young]) expect(await intact(x.id), x.id).toBe(true); // planted
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect([await cleared(old.id), await cleared(edge.id)]).toEqual([true, true]);
    expect([await intact(nearly.id), await intact(young.id)]).toEqual([true, true]);
    // what stays on an emptied row
    expect((await row(old.id)).meta_lead_id).toBe(old.metaLeadId);
    expect((await row(old.id)).result_seed).toBe(seeds.old);
    expect((await row(edge.id)).result_seed).toBe(seeds.edge);
    expect(await touchRows(old.id)).toBe(1); // the touch of the visit is still there
    // a Meta lead that comes again is still recognised
    expect(await t.db.withTenant(a.tenantId, (tx) => hasLeadOfMetaLead(tx, old.metaLeadId))).toBe(true);
    expect(await t.db.withTenant(a.tenantId, (tx) => hasLeadOfMetaLead(tx, nearly.metaLeadId))).toBe(true);
    // the day after, the one a millisecond short is due as well; the young one is not
    clock.advance(DAY + 60_000);
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect([await cleared(nearly.id), await intact(young.id)]).toEqual([true, true]);
  });

  it('without a click time the days count from the lead first touch: told nothing, and stored without a click time (an old export)', async () => {
    const a = await tenant('no click time');
    const fresh = await plant(a, null);
    expect(await arm(a.tenantId)).toBe(false);
    // a lead that an old export brought back: no click time stored, its first touch 100 days old (the immutability triggers off)
    const stale = await plant(a, 1 * DAY);
    const recent = await plant(a, 1 * DAY);
    await pg.query('set session_replication_role = replica');
    await pg.query('update inquiry.first_touch_identifier set clicked_at = null where inquiry_id = any($1)', [
      [stale.id, recent.id],
    ]);
    await pg.query('update inquiry.first_touch set captured_at = $2 where inquiry_id = $1', [
      stale.id,
      new Date(clock.now().getTime() - 100 * DAY),
    ]);
    await pg.query('update inquiry.first_touch set captured_at = $2 where inquiry_id = $1', [
      recent.id,
      new Date(clock.now().getTime() - 80 * DAY),
    ]);
    await pg.query('set session_replication_role = default');
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect(await cleared(stale.id)).toBe(true);
    expect((await row(recent.id)).gclid).not.toBeNull(); // 80 days from its first touch
    await pg.query('delete from inquiry.first_touch_identifier where inquiry_id = $1', [recent.id]); // it would be due later
    expect((await row(stale.id)).meta_lead_id).toBe(stale.metaLeadId);
    // the new lead without a click time: it ages out 90 days after it came, not before
    expect(await hasIds(fresh.id)).toBe(true);
    clock.advance(90 * DAY - 1);
    expect(await arm(a.tenantId)).toBe(false);
    expect(await hasIds(fresh.id)).toBe(true);
    clock.advance(1);
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect(await cleared(fresh.id)).toBe(true);
  });

  it("one business's run never touches another's, and the other is cleared by its own run", async () => {
    const a = await tenant('own');
    const b = await tenant('other');
    const mine = await plant(a, 100 * DAY);
    const theirs = await plant(b, 100 * DAY);
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect(await cleared(mine.id)).toBe(true);
    expect(await intact(theirs.id)).toBe(true);
    expect(await arm(b.tenantId)).toBe(true);
    await drain();
    expect(await cleared(theirs.id)).toBe(true);
  });

  it('works in batches: a full one comes back in minutes', async () => {
    const a = await tenant('batches');
    await pg.query('set session_replication_role = replica'); // the leads behind the rows are not what is tested here
    await pg.query(
      `insert into inquiry.first_touch_identifier (tenant_id, inquiry_id, gclid, clicked_at)
       select $1, gen_random_uuid(), 'bulk-' || g, $2 from generate_series(1, $3::int) g`,
      [a.tenantId, new Date(clock.now().getTime() - 100 * DAY), CLICK_ID_PURGE_BATCH + 3],
    );
    await pg.query('set session_replication_role = default');
    const left = async () =>
      (
        await pg.query(
          'select count(*)::int as n from inquiry.first_touch_identifier where tenant_id = $1 and gclid is not null',
          [a.tenantId],
        )
      ).rows[0].n;
    await arm(a.tenantId);
    await drain();
    expect(await left()).toBe(3);
    clock.advance(CLICK_ID_PURGE_SOON_MS + 1000);
    await drain();
    expect(await left()).toBe(0);
  });

  it('runs for a suspended business and waits for one in maintenance', async () => {
    const s = await tenant('suspended');
    const m = await tenant('maintenance');
    const inS = await plant(s, 100 * DAY);
    const inM = await plant(m, 100 * DAY);
    await arm(s.tenantId);
    await arm(m.tenantId);
    await pg.query(`update platform.tenant set state = 'suspended' where id = $1`, [s.tenantId]);
    await pg.query(
      `update platform.tenant set mode = 'maintenance', maintenance_since = now() where id = $1`,
      [m.tenantId],
    );
    await drain();
    expect(await cleared(inS.id)).toBe(true);
    expect(await intact(inM.id)).toBe(true);
    await pg.query(`update platform.tenant set mode = 'normal', maintenance_since = null where id = $1`, [
      m.tenantId,
    ]);
    clock.advance(DAY);
    await drain();
    expect(await cleared(inM.id)).toBe(true);
  });

  it('arms nothing when nothing is due, one item however often it is asked, and a second arm on the same day adds nothing', async () => {
    const a = await tenant('arming');
    await plant(a, 3 * DAY);
    expect(await arm(a.tenantId)).toBe(false);
    const due = await plant(a, 95 * DAY);
    expect(await arm(a.tenantId)).toBe(true);
    expect(await arm(a.tenantId)).toBe(false);
    expect(await items(a.tenantId)).toBe(1);
    await drain();
    expect(await cleared(due.id)).toBe(true);
    // something else becomes due the same day: not before the next day
    const next = await plant(a, 96 * DAY);
    expect(await arm(a.tenantId)).toBe(false);
    expect(await items(a.tenantId)).toBe(0);
    clock.advance(DAY + 60_000);
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect(await cleared(next.id)).toBe(true);
  });

  it('the composed runtime knows the kind: pool b, held in maintenance, runs while suspended, a dead-letter owner and an expiry', () => {
    const kind = composeRuntime(t.db, clock).registry.get(KIND);
    expect(kind).toMatchObject({
      name: KIND,
      pool: 'b',
      pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true },
    });
    expect(kind.deadLetterOwner).toBeTruthy();
    expect(kind.expiry).toBeDefined();
  });
});

// M16-02: a business that was moved to another tenant never opens again, so its click ids cannot wait for that (as M12-07 does
// for raw messages: src/platform/inbound/raw-purge.ts, test/raw-message-purge.test.ts)
describe('a business that moved out', () => {
  const set = async (id: string, what: string) =>
    expect((await pg.query(`update platform.tenant set ${what} where id = $1`, [id])).rowCount).toBe(1);
  const MAINTENANCE = "mode = 'maintenance', maintenance_since = now()";
  const MOVED = `moved_out_at = now(), moved_to = '${uuidv7()}'`;
  const FROZEN = "state = 'offboarding', mode = 'normal', maintenance_since = null, offboarding_step = 2";
  /** a lead with no click time stored (as after an old export), first seen `days` ago */
  async function plantNoClickTime(tn: Tenant, days: number) {
    const l = await plant(tn, 1 * DAY);
    await pg.query('set session_replication_role = replica');
    await pg.query('update inquiry.first_touch_identifier set clicked_at = null where inquiry_id = $1', [
      l.id,
    ]);
    await pg.query('update inquiry.first_touch set captured_at = $2 where inquiry_id = $1', [
      l.id,
      new Date(clock.now().getTime() - days * DAY),
    ]);
    await pg.query('set session_replication_role = default');
    return l;
  }
  const both = async (tn: Tenant) => ({
    timed: await plant(tn, 100 * DAY),
    untimed: await plantNoClickTime(tn, 100),
  });
  const bothCleared = async (x: { timed: { id: string }; untimed: { id: string } }) => [
    await cleared(x.timed.id),
    await cleared(x.untimed.id),
  ];

  it('is cleared in maintenance and while offboarding, with and without a click time; an ordinary business in either state is not touched', async () => {
    const moved = await tenant('moved');
    const leaving = await tenant('moved leaving');
    const closed = await tenant('ordinary maintenance');
    const offboarded = await tenant('ordinary offboarding');
    const asked = await tenant('ordinary, offboarding asked for');
    await set(moved.tenantId, `${MAINTENANCE}, ${MOVED}`);
    await set(leaving.tenantId, `${FROZEN}, ${MOVED}`);
    await set(closed.tenantId, MAINTENANCE);
    await set(offboarded.tenantId, FROZEN);
    await set(asked.tenantId, 'offboarding_step = 1'); // still works: cleared daily
    const mine = { moved: await both(moved), leaving: await both(leaving) };
    const theirs = { closed: await both(closed), offboarded: await both(offboarded) };
    const working = await both(asked);
    const youngMoved = await plant(moved, 10 * DAY);
    expect(await arm(moved.tenantId)).toBe(true);
    expect(await arm(leaving.tenantId)).toBe(true);
    expect(await arm(offboarded.tenantId)).toBe(false); // only a moved-out business is armed while offboarding
    await arm(closed.tenantId);
    expect(await arm(asked.tenantId)).toBe(true);
    await drain();
    expect(await bothCleared(mine.moved)).toEqual([true, true]);
    expect(await bothCleared(mine.leaving)).toEqual([true, true]);
    expect(await bothCleared(working)).toEqual([true, true]);
    for (const x of [theirs.closed, theirs.offboarded]) {
      expect(await intact(x.timed.id)).toBe(true); // held, as before
      expect((await row(x.untimed.id)).gclid).not.toBeNull();
    }
    expect(await intact(youngMoved.id)).toBe(true);
    // the Meta lead id stays here too
    expect((await row(mine.moved.timed.id)).meta_lead_id).toBe(mine.moved.timed.metaLeadId);
  });

  it("an item armed before the move is released by the next hourly check, a dead worker's too; after a cancelled move it waits again", async () => {
    const a = await tenant('armed before');
    const b = await tenant('dead worker');
    const c = await tenant('cancelled');
    const [inA, inB, inC] = [await plant(a, 100 * DAY), await plant(b, 100 * DAY), await plant(c, 100 * DAY)];
    await arm(a.tenantId);
    await arm(b.tenantId);
    await pg.query(
      `update platform.work_item set state = 'claimed', attempt = 1, claimed_by = 'gone', claimed_at = $2, lease_until = $2 where tenant_id = $1 and kind = $3`,
      [b.tenantId, new Date(clock.now().getTime() - 60_000), KIND],
    );
    for (const x of [a, b, c]) await set(x.tenantId, `${MAINTENANCE}, ${MOVED}`);
    await drain();
    expect([await cleared(inA.id), await cleared(inB.id)]).toEqual([false, false]); // held until the check
    await arm(a.tenantId);
    await arm(b.tenantId);
    await arm(c.tenantId);
    await set(c.tenantId, 'moved_out_at = null, moved_to = null'); // the move is cancelled before the item runs
    await drain();
    expect([await cleared(inA.id), await cleared(inB.id), await intact(inC.id)]).toEqual([true, true, true]);
  });

  it('once its deletion has begun nothing is armed or cleared', async () => {
    const a = await tenant('deleting');
    const inA = await plant(a, 100 * DAY);
    await set(a.tenantId, `${FROZEN}, ${MOVED}`);
    await set(a.tenantId, 'offboarding_step = 5');
    expect(await arm(a.tenantId)).toBe(false);
    expect(await items(a.tenantId)).toBe(0);
    await drain();
    expect(await intact(inA.id)).toBe(true);
  });
});
