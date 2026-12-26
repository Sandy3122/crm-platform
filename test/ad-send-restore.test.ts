// M16-11b, the box "after a restore to before a send, the same event gets the same event id, and the simulator counts one", end to
// end: a result is sent and counted, the business is restored to before that send, a person switches sending on again, the same event
// comes. Real worker, real PostgreSQL 18, a simulated platform that lives through the restore (a platform never forgets).
//
// The restore is modelled with the module's own restore functions (the ones its restore sinks call: `asRestored`,
// `switchOffAfterRestore`, `endOpenAfterRestore`) on a database rewound to the snapshot, plus `last_restore_at`. The whole export and
// restore pipeline (files, stages, reports) has its own tests (restore-*.test.ts) and is not run here.
//   A. the snapshot held the result still waiting: it loads ended `restored`; nothing leaves, also after a person switches sending on
//      and the same event comes again. The rule that stops it: a finished record is kept by a new event for the same lead and target.
//   B. the snapshot was taken before the event: the lead is rewound, the event comes again after the restore: it carries the SAME
//      event id (the seed is part of the export) and the platform counts one (Meta within 48 hours, Google always). A seed that is NOT
//      the same gives another id and the platform counts two (mutation: the test would notice).
//   C. a result that was already sent when the snapshot was taken loads as it was and protects against a second send.
// Not covered: WhatsApp (the platform never removes a repeat there, so an event sent again after a restore would be counted again;
// the fixture of a WhatsApp lead cannot be won again here); the real export and restore pipeline.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  asRestored,
  endOpenAfterRestore,
  putAdResult,
  switchOffAfterRestore,
} from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  business,
  connect,
  counted,
  disconnect,
  type Kind,
  MINUTE,
  mode,
  move,
  newLead,
  type Ready,
  ready,
  rowOf,
  rule,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
  word,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-08-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

type Json = Record<string, unknown>;
const snapshotOf = async (x: Ready): Promise<Json[]> =>
  (
    await root.query(
      'select row_to_json(t) as j from adresult.ad_result t where tenant_id = $1 order by id',
      [x.w.tn.tenantId],
    )
  ).rows.map((q) => q.j as Json);

/** The business as the snapshot held it: its result rows loaded the way the restore loads them, the sending switched off. */
async function restore(x: Ready, snapshot: Json[]): Promise<void> {
  const tenantId = x.w.tn.tenantId;
  clock.advance(MINUTE);
  const now = clock.now();
  await root.query('delete from adresult.ad_result where tenant_id = $1', [tenantId]);
  for (const s of snapshot)
    await root.query(
      'insert into adresult.ad_result select * from json_populate_record(null::adresult.ad_result, $1::json)',
      [JSON.stringify(asRestored(s, now))],
    );
  await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [tenantId, now]);
  await t.db.withTenant(tenantId, async (tx) => {
    await switchOffAfterRestore(tx, now);
    await endOpenAfterRestore(tx, now);
  });
  clock.advance(MINUTE);
}

/** The lead is put back where it stood before its last move (the snapshot was taken before the event). */
async function rewindLead(x: Ready): Promise<void> {
  const last = (
    await root.query(
      'select id, from_stage_id from inquiry.stage_change where inquiry_id = $1 order by changed_at desc, id desc limit 1',
      [x.leadId],
    )
  ).rows[0] as { id: string; from_stage_id: string };
  await root.query('delete from inquiry.stage_change where id = $1', [last.id]);
  await root.query(
    `update inquiry.inquiry
        set stage_id = $2,
            outcome = (select category from inquiry.stage where id = $2),
            outcome_reason = null,
            closed_at = case when (select category from inquiry.stage where id = $2) = 'open' then null else closed_at end
      where id = $1`,
    [x.leadId, last.from_stage_id],
  );
}

const received = (x: Ready, platform: Ready['platform']) =>
  simOf(r, x.w, platform)
    .controls.received()
    .map((m) => m.message.eventId);

describe('after a restore to before a send', () => {
  it('A: the snapshot held the result waiting: it loads ended `restored`; switching sending on again and the same event again send nothing and count stays one', async () => {
    const x = await ready(r, 'restore-waiting', { event: 'won' });
    const sim = simOf(r, x.w, 'meta');
    const snapshot = await snapshotOf(x);
    expect(snapshot[0]).toMatchObject({ state: 'waiting', event_id: x.eventId });
    await connect(r, x.w, 'meta');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
    expect(counted(sim, x)).toBe(1);

    await restore(x, snapshot);
    expect(await rowOf(r, x.rowId)).toMatchObject({
      state: 'not_sent',
      reason: 'restored',
      event_id: x.eventId,
    });
    await tick(r, 10 * MINUTE);
    expect(sim.controls.requests(), 'sending is off after a restore: nothing leaves').toBe(1);

    // a person switches sending on again, and the same event comes (the lead goes back and wins again)
    await mode(r, x.w, 'meta', 'live');
    clock.advance(MINUTE);
    await move(r, x.w, x.leadId, 'booked');
    clock.advance(MINUTE);
    await move(r, x.w, x.leadId, 'won');
    await settle(r);
    await tick(r, 2 * 60 * MINUTE);
    // what the consumer does with the same event, asked straight: the finished record is kept as it is
    const kept = await t.db.withTenant(x.w.tn.tenantId, (tx) =>
      putAdResult(tx, clock.now(), {
        inquiryId: x.leadId,
        platform: 'meta',
        channel: 'main',
        target: x.target,
        event: 'won',
        occurredAt: clock.now(),
        state: 'waiting',
        nextAttemptAt: clock.now(),
      }),
    );
    expect(kept).toMatchObject({ outcome: 'kept', state: 'not_sent', reason: 'restored' });
    await tick(r, 2 * 60 * MINUTE);
    expect(sim.controls.requests(), 'a finished record is kept by the new event: nothing leaves').toBe(1);
    expect(counted(sim, x), 'the platform still counts one').toBe(1);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'not_sent', reason: 'restored' });
    expect(
      (await root.query('select 1 from adresult.ad_result where inquiry_id = $1', [x.leadId])).rows,
      'still one record for the lead',
    ).toHaveLength(1);
  });

  it('A (mutation): without the switch-off a restore leaves sending on from before, and a person who only repeats "live" changes nothing: the old moment still counts as off', async () => {
    const x = await ready(r, 'restore-still-live', { event: 'won' });
    const sim = simOf(r, x.w, 'meta');
    const since = (
      await root.query("select live_since from adresult.setting where tenant_id = $1 and platform = 'meta'", [
        x.w.tn.tenantId,
      ])
    ).rows[0].live_since as Date;
    // the restore happened after the business went live and before this lead: a setting an older export held
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      x.w.tn.tenantId,
      new Date(since.getTime() + 30_000),
    ]);
    clock.advance(2 * MINUTE);
    await mode(r, x.w, 'meta', 'live'); // the same mode again: the moment of going live is kept
    const first = await connect(r, x.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(sim.controls.requests(), 'live since before the restore counts as off').toBe(0);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'not_sent', reason: 'switched_off' });
    // going off and live again is the new choice: a result that happens after it goes
    await disconnect(r, x.w, first.id); // the business switches off (a person's choice) ...
    clock.advance(MINUTE);
    await mode(r, x.w, 'meta', 'live'); // ... and live again: the new moment of going live
    clock.advance(MINUTE);
    const again = await ready(r, 'restore-still-live-2', { w: x.w });
    await connect(r, x.w, 'meta');
    await settle(r);
    await until(r, async () => (await rowOf(r, again.rowId)).state === 'accepted', {
      stepMs: 31_000,
      max: 10,
    });
    expect(counted(sim, again)).toBe(1);
  });

  it.each([
    ['meta', 'meta' as Kind],
    ['google', 'google' as Kind],
  ])(
    'B (%s): the snapshot was taken before the event: the same event after the restore carries the SAME event id and the platform counts one',
    async (_n, kind) => {
      const x = await ready(r, `restore-before-${kind}`, { kind, event: 'won' });
      const sim = simOf(r, x.w, x.platform);
      await connect(r, x.w, x.platform);
      await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
      expect(counted(sim, x)).toBe(1);
      expect(received(x, x.platform)).toEqual([x.eventId]);

      // the business is rewound to before the win: no record, the lead where it was; sending is off
      await rewindLead(x);
      await restore(x, []);
      expect(
        (await root.query('select 1 from adresult.ad_result where inquiry_id = $1', [x.leadId])).rows,
      ).toHaveLength(0);
      // a person switches sending on again, and the lead wins again (the same event)
      await mode(r, x.w, x.platform, 'live');
      clock.advance(MINUTE);
      await move(r, x.w, x.leadId, 'won');
      await settle(r);
      await until(r, async () => (await rowOf(r, await newRowId(x))).state === 'accepted', {
        stepMs: 31_000,
        max: 10,
      });
      expect(received(x, x.platform), 'both requests carry the same event id').toEqual([
        x.eventId,
        x.eventId,
      ]);
      expect(counted(sim, x), 'the platform counts one').toBe(1);
      expect(sim.controls.requests()).toBe(2);
    },
  );

  it('B (mutation): a seed that is not the restored one gives another event id and the platform counts two', async () => {
    const x = await ready(r, 'restore-new-seed', { event: 'won' });
    const sim = simOf(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
    await rewindLead(x);
    await restore(x, []);
    await root.query('update inquiry.first_touch_identifier set result_seed = $2 where inquiry_id = $1', [
      x.leadId,
      'ab'.repeat(32),
    ]);
    await mode(r, x.w, 'meta', 'live');
    clock.advance(MINUTE);
    await move(r, x.w, x.leadId, 'won');
    await settle(r);
    await until(r, async () => (await rowOf(r, await newRowId(x))).state === 'accepted', {
      stepMs: 31_000,
      max: 10,
    });
    const ids = received(x, 'meta');
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(x.eventId);
    expect(counted(sim, x) + counted(sim, { ...x, eventId: ids[1] as string })).toBe(2);
  });

  it('C: a result that was already sent when the snapshot was taken loads as it was and the same event again sends nothing', async () => {
    const x = await ready(r, 'restore-after-send', { event: 'won' });
    const sim = simOf(r, x.w, 'meta');
    await connect(r, x.w, 'meta');
    await until(r, async () => (await rowOf(r, x.rowId)).state === 'accepted', { stepMs: 31_000, max: 10 });
    const snapshot = await snapshotOf(x);
    await restore(x, snapshot);
    expect(await rowOf(r, x.rowId)).toMatchObject({ state: 'accepted', event_id: x.eventId });
    await mode(r, x.w, 'meta', 'live');
    clock.advance(MINUTE);
    await move(r, x.w, x.leadId, 'booked');
    clock.advance(MINUTE);
    await move(r, x.w, x.leadId, 'won');
    await settle(r);
    await tick(r, 2 * 60 * MINUTE);
    expect(sim.controls.requests(), 'the sent record protects against a second send').toBe(1);
    expect(counted(sim, x)).toBe(1);
  });
});

describe('after a move: only the business that moved in can send', () => {
  it('the old business sends nothing; the new one, switched on again by a person with its own connection, sends a new result once and the result it was moved with does not leave', async () => {
    const old = await ready(r, 'move-from');
    const oldSim = simOf(r, old.w, 'meta');

    // the new business: a lead and a result from before the move in, then the move in (a restore time, every platform off)
    const to = await business(r, 'move-to');
    await mode(r, to, 'meta', 'live');
    clock.advance(MINUTE);
    const target = `Lead${word()}`;
    await rule(r, to, { platform: 'meta', event: 'lead_received', target, waitMinutes: 0 });
    clock.advance(MINUTE);
    const carried = await newLead(r, to, { click: 'meta' });
    await root.query('update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1', [
      carried.id,
      '4000000000000001',
    ]);
    await settle(r); // no connection yet: the result waits
    const carriedRow = (
      await root.query('select id from adresult.ad_result where inquiry_id = $1', [carried.id])
    ).rows[0].id as string;
    clock.advance(MINUTE);
    await root.query('update platform.tenant set moved_out_at = $2, moved_to = $3 where id = $1', [
      old.w.tn.tenantId,
      clock.now(),
      to.tn.tenantId,
    ]);
    await connect(r, old.w, 'meta'); // its connection works, its rows wait
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      to.tn.tenantId,
      clock.now(),
    ]);
    await t.db.withTenant(to.tn.tenantId, (tx) => switchOffAfterRestore(tx, clock.now()));
    clock.advance(MINUTE);
    // a person switches sending on again in the new business and connects it
    await mode(r, to, 'meta', 'live');
    clock.advance(MINUTE);
    const toSim = simOf(r, to, 'meta');
    await connect(r, to, 'meta');
    const fresh = await newLead(r, to, { click: 'meta' });
    await root.query('update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1', [
      fresh.id,
      '4000000000000002',
    ]);
    await settle(r);
    await tick(r, 10 * MINUTE);
    const freshRow = (await root.query('select * from adresult.ad_result where inquiry_id = $1', [fresh.id]))
      .rows[0] as { id: string; state: string; event_id: string };
    expect(freshRow.state, 'the new business sends its new result').toBe('accepted');
    expect(toSim.controls.counted(target, freshRow.event_id)).toBe(1);
    expect(toSim.controls.requests(), 'once').toBe(1);
    expect(await rowOf(r, carriedRow), 'the result it was moved with does not leave').toMatchObject({
      state: 'not_sent',
      reason: 'restored',
    });
    // the old business: its connection works, its rows wait, nothing leaves
    await tick(r, 2 * 60 * MINUTE);
    expect(oldSim.controls.requests(), 'the business that moved out sends nothing').toBe(0);
    expect(await rowOf(r, old.rowId)).toMatchObject({ state: 'waiting', attempts: 0 });
  });
});

/** the record of the lead after the restore (there is one) */
async function newRowId(x: Ready): Promise<string> {
  const rows = (await root.query('select id from adresult.ad_result where inquiry_id = $1', [x.leadId])).rows;
  if (rows.length !== 1) throw new Error(`the lead has ${rows.length} records after the restore`);
  return rows[0].id as string;
}
