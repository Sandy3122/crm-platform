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
import { type ContactCtx, createContact, eraseContact } from '../src/modules/contact/index.ts';
import {
  CLICK_ID_PURGE_BATCH,
  CLICK_ID_PURGE_SOON_MS,
  createInquiry,
  ensureClickIdPurge,
  hasLeadOfMetaLead,
  type InquiryCtx,
  inquiryErasureHook,
  purgeClickIds,
} from '../src/modules/inquiry/index.ts';
import { OTHER_CLICK_IDS, STANDARD_URL_VALUES } from '../src/modules/inquiry/visit.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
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

const OTHER = 'inquiry.touch_click_id';
/** a lead whose visit carries a kept `msclkid` (and a UTM value), clicked `ageMs` ago; `google` adds a gclid too */
async function plantOther(tn: Tenant, ageMs: number, o: { google?: boolean; name?: string } = {}) {
  const n = ++seq;
  const name = o.name ?? 'msclkid';
  return t.db.withTenant(tn.tenantId, async (tx) => {
    const p = await createContact(ctx(tx) as ContactCtx, {
      name: `Other Click ${n}`,
      locationId: tn.locationIds[0] as string,
    });
    const i = await createInquiry(ctx(tx), {
      contactId: p.id,
      locationId: tn.locationIds[0] as string,
      visit: {
        visitorId: `v_other_${n}`,
        first: {
          at: clock.now(),
          page: 'https://shop.example.com/other',
          values: { utm_source: 'bing', [name]: `OtherClick${n}` },
        },
        keep: new Set([...STANDARD_URL_VALUES, ...OTHER_CLICK_IDS]),
        ...(o.google ? { clickIds: { gclid: `GclidOther${n}` } } : {}),
        clickedAt: new Date(clock.now().getTime() - ageMs),
      },
    } as never);
    return { id: i.id, value: `OtherClick${n}` };
  });
}
const others = async (id: string) =>
  (await pg.query(`select name, value, clicked_at from ${OTHER} where inquiry_id = $1 order by name`, [id]))
    .rows as {
    name: string;
    value: string;
    clicked_at: Date;
  }[];

// M16-03a: the click ids of the eleven other platforms (msclkid, ttclid, ...) are kept in inquiry.touch_click_id with their click time and
// deleted 90 days after the click, as the seven of M16-02 are. One list of the eleven names for the code and for both database checks.
describe('the click ids of other platforms', () => {
  const utm = async (id: string) =>
    (
      await pg.query(`select value from inquiry.touch_value where inquiry_id = $1 and name = 'utm_source'`, [
        id,
      ])
    ).rows;
  const left = async (tenantId: string) =>
    (await pg.query(`select count(*)::int as n from ${OTHER} where tenant_id = $1`, [tenantId])).rows[0]
      .n as number;

  it('a click id of another platform goes at exactly 90 days from its click, a millisecond short stays, and the UTM values of the visit stay', async () => {
    const a = await tenant('other ids');
    const old = await plantOther(a, 91 * DAY);
    const edge = await plantOther(a, 90 * DAY);
    const nearly = await plantOther(a, 90 * DAY - 1);
    const young = await plantOther(a, 10 * DAY);
    for (const x of [old, edge, nearly, young]) {
      expect(await others(x.id), `planted ${x.id}`).toHaveLength(1); // the control: it is there before the run
      expect((await others(x.id))[0]?.name).toBe('msclkid');
    }
    // no google click id on any of these leads: the run must still be armed, because of the other platform's id alone
    expect(await arm(a.tenantId)).toBe(true);
    await drain();
    expect([await others(old.id), await others(edge.id)]).toEqual([[], []]);
    expect([(await others(nearly.id)).length, (await others(young.id)).length]).toEqual([1, 1]);
    expect((await others(nearly.id))[0]?.value).toBe(nearly.value);
    for (const x of [old, edge, nearly, young])
      expect(await utm(x.id), `UTM value of ${x.id}`).toEqual([{ value: 'bing' }]);
    // the visit itself stays, as for the seven
    for (const x of [old, edge]) expect(await touchRows(x.id)).toBeGreaterThanOrEqual(1);
  });

  it('every one of the eleven names is deleted, each at its own click time; a Google lead with an old msclkid loses both kinds in one run', async () => {
    const a = await tenant('all eleven');
    const planted = [];
    for (const name of OTHER_CLICK_IDS) planted.push(await plantOther(a, 100 * DAY, { name }));
    const both = await plantOther(a, 100 * DAY, { google: true });
    expect(await left(a.tenantId)).toBe(OTHER_CLICK_IDS.length + 1);
    await arm(a.tenantId);
    await drain();
    expect(await left(a.tenantId)).toBe(0);
    expect(await cleared(both.id)).toBe(true);
  });

  it('works in batches with the other kinds, and a full batch comes back in minutes', {
    timeout: 120_000,
  }, async () => {
    const a = await tenant('other batches');
    const lead = await plantOther(a, 1 * DAY);
    // real leads (a click id row needs its lead): 92 old leads x the 11 names = 1012 rows, a few more than one batch
    const per = OTHER_CLICK_IDS.length;
    const leadsNeeded = Math.ceil((CLICK_ID_PURGE_BATCH + 3) / per);
    await t.db.withTenant(a.tenantId, async (tx) => {
      for (let k = 0; k < leadsNeeded; k++) {
        const p = await createContact(ctx(tx) as ContactCtx, {
          name: `Bulk Click ${k}`,
          locationId: a.locationIds[0] as string,
        });
        await createInquiry(ctx(tx), {
          contactId: p.id,
          locationId: a.locationIds[0] as string,
          visit: {
            visitorId: `v_bulk_${k}`,
            first: {
              at: clock.now(),
              values: Object.fromEntries(OTHER_CLICK_IDS.map((n) => [n, `bulk-${n}-${k}`])),
            },
            keep: new Set([...STANDARD_URL_VALUES, ...OTHER_CLICK_IDS]),
            clickedAt: new Date(clock.now().getTime() - 100 * DAY),
          },
        } as never);
      }
    });
    const old = leadsNeeded * per;
    expect(await left(a.tenantId)).toBe(old + 1);
    await arm(a.tenantId);
    await drain();
    expect(await left(a.tenantId)).toBe(old - CLICK_ID_PURGE_BATCH + 1); // a full batch went; the rest of the old ones and the young one are left
    clock.advance(CLICK_ID_PURGE_SOON_MS + 1000);
    await drain();
    expect(await left(a.tenantId)).toBe(1);
    expect((await others(lead.id))[0]?.name).toBe('msclkid');
  });

  it("one business's run leaves another business's old ones alone", async () => {
    const a = await tenant('other mine');
    const b = await tenant('other theirs');
    const mine = await plantOther(a, 100 * DAY);
    const theirs = await plantOther(b, 100 * DAY);
    await arm(a.tenantId);
    await drain();
    expect(await others(mine.id)).toEqual([]);
    expect(await others(theirs.id), 'B was not armed: its id is still there').toHaveLength(1);
    await arm(b.tenantId);
    await drain();
    expect(await others(theirs.id)).toEqual([]);
  });

  it('is cleared for a business that moved out, and not for an ordinary one held in maintenance', async () => {
    const moved = await tenant('other moved');
    const held = await tenant('other held');
    const inMoved = await plantOther(moved, 100 * DAY);
    const inHeld = await plantOther(held, 100 * DAY);
    await arm(moved.tenantId);
    await arm(held.tenantId);
    const MAINT = "mode = 'maintenance', maintenance_since = now()";
    await pg.query(`update platform.tenant set ${MAINT}, moved_out_at = now(), moved_to = $2 where id = $1`, [
      moved.tenantId,
      uuidv7(),
    ]);
    await pg.query(`update platform.tenant set ${MAINT} where id = $1`, [held.tenantId]);
    await arm(moved.tenantId);
    await drain();
    expect(await others(inMoved.id)).toEqual([]);
    expect(await others(inHeld.id)).toHaveLength(1);
  });

  it('one list of the eleven names: the code, the touch_click_id check and the touch_value check all hold exactly it', async () => {
    expect([...OTHER_CLICK_IDS].sort()).toEqual(
      [
        'msclkid',
        'ttclid',
        'twclid',
        'li_fat_id',
        'dclid',
        'yclid',
        'srsltid',
        'epik',
        'sccid',
        'irclickid',
        'rdt_cid',
      ].sort(),
    );
    const namesIn = async (table: string, constraint?: string) => {
      const defs = (
        await pg.query(
          `select conname, pg_get_constraintdef(oid) as def from pg_constraint
            where conrelid = $1::regclass and contype = 'c' and ($2::text is null or conname = $2)`,
          [table, constraint ?? null],
        )
      ).rows as { conname: string; def: string }[];
      const holding = defs.filter((d) => d.def.includes('msclkid'));
      expect(holding, `${table}: exactly one check holds the list`).toHaveLength(1);
      return [...(holding[0]?.def.matchAll(/'([a-z_]+)'::text/g) ?? [])].map((m) => m[1] as string).sort();
    };
    expect(await namesIn(OTHER)).toEqual([...OTHER_CLICK_IDS].sort());
    expect(await namesIn('inquiry.touch_value', 'touch_value_no_other_click_id')).toEqual(
      [...OTHER_CLICK_IDS].sort(),
    );
    // none of the four standard click names or the seven of M16-02 is in the list: they have their own place
    for (const n of ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp', 'ctwa_clid'])
      expect(OTHER_CLICK_IDS).not.toContain(n);
  });
});

// M16-03a (isolation audit): the 90-day deletion and an erasure take the same rows (the click ids of other platforms of one person's
// leads). They must not wait for each other in a circle (40P01), and a lead that something else holds is skipped, not waited for.
// Deterministic: a held lock stops the two where each has taken its first row, and the locks are released by the test. Real
// connections, the real erasure and the real deletion function; nothing waits for luck.
describe('the deletion and an erasure at the same moment', () => {
  const KEYS = fingerprintKeys(Buffer.alloc(32, 9));
  const ALL = new Grants(
    ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage', 'inquiries.view'].map(
      (permission) => ({ permission, scope: { type: 'tenant' as const } }),
    ),
  );
  const cutoff = () => new Date(clock.now().getTime() - 90 * DAY);
  /** one person with two leads, each with an old msclkid (and the identifier row every lead with a visit has) */
  async function twoLeads(tn: Tenant, reverse: boolean) {
    const n = ++seq;
    return t.db.withTenant(tn.tenantId, async (tx) => {
      const p = await createContact(ctx(tx) as ContactCtx, {
        name: `Two Leads ${n}`,
        locationId: tn.locationIds[0] as string,
      });
      const leads: string[] = [];
      for (const k of [1, 2]) {
        const i = await createInquiry(ctx(tx), {
          contactId: p.id,
          locationId: tn.locationIds[0] as string,
          visit: {
            visitorId: `v_two_${n}_${k}`,
            first: {
              at: clock.now(),
              page: 'https://shop.example.com/two',
              values: { msclkid: `Two${n}Click${k}` },
            },
            keep: new Set([...STANDARD_URL_VALUES, ...OTHER_CLICK_IDS]),
            // older than 90 days either way; `reverse` turns the click-time order of the two around
            clickedAt: new Date(clock.now().getTime() - (reverse === (k === 1) ? 95 : 100) * DAY),
          },
        } as never);
        leads.push(i.id);
      }
      return { contactId: p.id, leads };
    });
  }
  /**
   * Which of two rows a statement meets first depends on the plan (the order of the primary key, of the click time, or of the
   * place in the table). So the same four stops are made with the rows laid out two ways: lead 1 first everywhere, and lead 1
   * last in the table and by click time (its row is written again at the end of the table, with the later click). Whatever order
   * each of the two follows, in one of the eight cases they follow different ones.
   */
  async function layOut(person: { leads: string[] }, reverse: boolean) {
    if (!reverse) return;
    await pg.query(
      `with d as (delete from inquiry.touch_click_id where inquiry_id = $1 returning *)
       insert into inquiry.touch_click_id select * from d`,
      [person.leads[0]],
    );
  }
  const rowsLeft = async (tenantId: string) =>
    (await pg.query('select count(*)::int as n from inquiry.touch_click_id where tenant_id = $1', [tenantId]))
      .rows[0].n as number;
  /** backends of this database that wait for a lock */
  const waiting = async () =>
    (
      await pg.query(
        `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      )
    ).rows[0].n as number;
  async function until(what: string, test: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`gave up waiting for ${what}`);
  }
  const erase = (tn: Tenant, contactId: string) =>
    t.db.withTenant(tn.tenantId, (tx) =>
      eraseContact(ctx(tx) as ContactCtx, contactId, {
        keys: KEYS,
        grants: ALL,
        hooks: [inquiryErasureHook],
      }),
    );
  const sweep = (tn: Tenant) => t.db.withTenant(tn.tenantId, (tx) => purgeClickIds(tx, cutoff()));
  const code = (r: PromiseSettledResult<unknown>) =>
    r.status === 'rejected' ? ((r.reason as { code?: string }).code ?? String(r.reason)) : 'ok';

  // Any difference in the order the two take the two rows is a circle in one of these four: a held row stops whoever comes first at
  // the other one, the second one takes its first row behind it, and the release lets the first one go on.
  it.each([
    ['the first lead held, the erasure first', 0, 'erase', false],
    ['the first lead held, the deletion first', 0, 'sweep', false],
    ['the second lead held, the erasure first', 1, 'erase', false],
    ['the second lead held, the deletion first', 1, 'sweep', false],
    ['rows laid out the other way: the first lead held, the erasure first', 0, 'erase', true],
    ['rows laid out the other way: the first lead held, the deletion first', 0, 'sweep', true],
    ['rows laid out the other way: the second lead held, the erasure first', 1, 'erase', true],
    ['rows laid out the other way: the second lead held, the deletion first', 1, 'sweep', true],
  ] as const)(
    '%s: neither fails, the erasure ends and nothing is left after the next deletion',
    async (_name, held, first, reverse) => {
      const a = await tenant('circle');
      const person = await twoLeads(a, reverse);
      await layOut(person, reverse);
      const bystander = await plantOther(a, 100 * DAY); // another person's old click id: the deletion has more than these two
      expect(await rowsLeft(a.tenantId)).toBe(3);
      const holder = await t.raw('postgres');
      await holder.query('begin');
      const one = await holder.query(
        'select 1 from inquiry.touch_click_id where inquiry_id = $1 for update',
        [person.leads[held]],
      );
      expect(one.rowCount, 'the held row is there').toBe(1);
      const state: Record<string, boolean> = { erase: false, sweep: false };
      const go = (what: 'erase' | 'sweep') => {
        const run = what === 'erase' ? erase(a, person.contactId) : sweep(a);
        return run.finally(() => {
          state[what] = true;
        });
      };
      const second = first === 'erase' ? 'sweep' : 'erase';
      const results: Record<string, Promise<unknown>> = {};
      results[first] = go(first);
      await until(
        `the ${first} to wait for the held row`,
        async () => (await waiting()) >= 1 || state[first] === true,
      );
      results[second] = go(second);
      await until(
        `the ${second} to wait or end`,
        async () => (await waiting()) >= 2 || state[second] === true,
      );
      await holder.query('commit'); // the held row is let go: whoever waits goes on
      const [e, s] = await Promise.allSettled([results.erase, results.sweep]);
      expect([code(e), code(s)], 'a circle ends one of them with 40P01').toEqual(['ok', 'ok']);
      // the erasure ended: the person's lead rows and click ids are gone; the next deletion leaves nothing of anybody's
      expect(
        (
          await pg.query(
            'select count(*)::int as n from inquiry.first_touch_identifier where inquiry_id = any($1)',
            [person.leads],
          )
        ).rows[0].n,
      ).toBe(0);
      for (let i = 0; i < 3; i++) if (!(await sweep(a)).more) break;
      expect(await rowsLeft(a.tenantId)).toBe(0);
      expect(await others(bystander.id)).toEqual([]);
    },
    60_000,
  );

  it('a lead that something holds while the deletion runs is skipped: the deletion ends normally, the rest goes, and the next one takes the held lead', async () => {
    const a = await tenant('skip');
    const held = await plantOther(a, 100 * DAY);
    const free = await plantOther(a, 100 * DAY);
    const holder = await t.raw('postgres');
    await holder.query('begin');
    // what an erasure or a merge holds of a lead while it works on it: the lead and its identifier row (not the click id rows
    // themselves: the application may not lock those)
    await holder.query('select 1 from inquiry.inquiry where id = $1 for update', [held.id]);
    await holder.query('select 1 from inquiry.first_touch_identifier where inquiry_id = $1 for update', [
      held.id,
    ]);
    const r = await Promise.race([
      sweep(a).then((x) => ({ x })),
      new Promise<{ x: 'waited' }>((done) => setTimeout(() => done({ x: 'waited' }), 15_000)),
    ]);
    expect(r.x, 'the deletion did not wait for the held lead').not.toBe('waited');
    expect(r.x).toMatchObject({ purged: 1, more: true }); // only the free lead; the skipped one is still due, so it comes back soon
    expect(await others(free.id)).toEqual([]);
    expect(await others(held.id), 'the held lead was not touched').toHaveLength(1);
    await holder.query('commit');
    expect(await sweep(a)).toMatchObject({ purged: 1, more: false });
    expect(await others(held.id)).toEqual([]);
  }, 60_000);
});
