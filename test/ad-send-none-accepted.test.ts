// M16-12a part 2b: the notice "nothing was accepted for a day" (`noneAcceptedCheck` in src/modules/adresult/daily.ts, called by the
// worker's hourly ad-results block). Real PostgreSQL 18, the real notice kind and mail outbox of the rig.
//   when: mode live; at least one result first tried more than 24 hours ago that is not still `checking`; nothing accepted in the last
//   24 hours; the connection active and its health ok (an expired or blocked connection has its own notices)
//   once per spell: the key holds the connection and the time of the last accepted result (or "never"); a new acceptance and a new
//   dry spell make a new notice; the hourly call can be made as often as the worker likes
//   never untrue: not for results still `checking`, not in test mode, not when nothing was tried, not when something was accepted
//   after the notice was queued and before it was sent
//   to the holders of the notice permission only, codes only
// Not covered: the text of the mail (wording), the Task text.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { noneAcceptedCheck } from '../src/modules/adresult/daily.ts';
import { setAdConnectionHealth, wakeAdResultSender } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  admin,
  business,
  connect,
  DAY,
  HOUR,
  MINUTE,
  mode,
  poolOf,
  ready,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
} from './support/ad-sender.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-11-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const KIND = 'ad_results_none_accepted';
const hourly = (w: { tn: { tenantId: string } }) =>
  t.db.withTenant(w.tn.tenantId, (tx) => noneAcceptedCheck(tx, r.reg, clock, uuidv7()));
const items = async (tenantId: string) =>
  (
    await root.query(
      `select dedupe_key from platform.work_item where tenant_id = $1 and kind = 'ad_results.notice' and dedupe_key like $2`,
      [tenantId, `${KIND}:%`],
    )
  ).rows.map((q) => q.dedupe_key as string);
const mailTo = (to: string) => r.mail.adminNotices.filter((m) => m.to === to && (m.kind as string) === KIND);

/**
 * A business whose first result was refused by the platform: tried, nothing accepted. Two more results are made too, waiting for a
 * later day (their time is ten days ahead); `release` makes one due and wakes the sender.
 */
async function dry(label: string) {
  const x = await ready(r, label);
  const spares = [await ready(r, label, { like: x }), await ready(r, label, { like: x })];
  for (const s of spares)
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      s.rowId,
      new Date(clock.now().getTime() + 10 * DAY),
    ]);
  const boss = await admin(r, x.w, label.replace(/[^a-z]/g, ''));
  const sim = simOf(r, x.w, 'meta');
  sim.controls.will({ kind: 'refuse', code: 'bad_value' });
  const conn = await connect(r, x.w, 'meta');
  await settle(r);
  expect((await rowOf(r, x.rowId)).state, 'the fixture: tried and refused').toBe('refused');
  const release = async (i: number) => {
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      spares[i]?.rowId,
      clock.now(),
    ]);
    await t.db.withTenant(x.w.tn.tenantId, (tx) => wakeAdResultSender(tx, r.reg, clock, 'meta', clock.now()));
    await tick(r, 10 * MINUTE);
  };
  return { x, boss, sim, conn, spares, release };
}

describe('the notice', () => {
  it('after more than 24 hours with a try and nothing accepted: told once, to the permission holders, whatever the number of hourly checks in the spell', async () => {
    const { x, boss } = await dry('none-once');
    clock.advance(25 * HOUR);
    expect(await hourly(x.w), 'one notice queued').toBe(1);
    await settle(r);
    expect(mailTo(boss), 'sent at once').toHaveLength(1);
    for (let i = 0; i < 70; i++) {
      clock.advance(HOUR);
      await hourly(x.w);
      await settle(r);
    }
    const kept = await items(x.w.tn.tenantId);
    expect(kept, `one notice for the whole spell (${kept.join(' | ')})`).toHaveLength(1);
    expect(mailTo(boss), 'and not again, 70 hours later').toHaveLength(1);
    expect(JSON.stringify(mailTo(boss)[0]), 'codes only').not.toMatch(/Lead[a-z]+|bad_value/);
  });

  it('not before 24 hours since the first try', async () => {
    const { x } = await dry('none-early');
    clock.advance(23 * HOUR);
    expect(await hourly(x.w)).toBe(0);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
    clock.advance(2 * HOUR);
    expect(await hourly(x.w)).toBe(1);
  });

  it('nothing was tried (rows waiting for a connection): no notice, however long', async () => {
    const x = await ready(r, 'none-untried');
    await mode(r, x.w, 'meta', 'live');
    clock.advance(3 * DAY);
    expect(await hourly(x.w)).toBe(0);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
  });

  it('test mode never', async () => {
    const { x } = await dry('none-test-mode');
    await mode(r, x.w, 'meta', 'test');
    clock.advance(2 * DAY);
    expect(await hourly(x.w)).toBe(0);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
  });

  it('something accepted in the last 24 hours: none; and none once an accepted result exists inside the day', async () => {
    const { x, spares, release } = await dry('none-accepted');
    clock.advance(26 * HOUR);
    await release(0);
    expect((await rowOf(r, spares[0]?.rowId as string)).state).toBe('accepted');
    clock.advance(HOUR);
    expect(await hourly(x.w), 'a result was accepted an hour ago').toBe(0);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
  });

  it('a new dry spell after an acceptance is a new notice (the key holds the time of the last accepted result)', async () => {
    const { x, boss, spares, release, sim } = await dry('none-spells');
    clock.advance(25 * HOUR);
    await hourly(x.w);
    const first = await items(x.w.tn.tenantId);
    expect(first).toHaveLength(1);
    await settle(r);
    expect(mailTo(boss), 'the first spell: told').toHaveLength(1);
    await release(0);
    expect((await rowOf(r, spares[0]?.rowId as string)).state).toBe('accepted');
    // the platform refuses again for a day: another spell
    sim.controls.willAlways({ kind: 'refuse', code: 'bad_value' });
    await release(1);
    expect((await rowOf(r, spares[1]?.rowId as string)).state).toBe('refused');
    clock.advance(26 * HOUR);
    await hourly(x.w);
    const all = await items(x.w.tn.tenantId);
    expect(all).toHaveLength(2);
    expect(new Set(all).size, 'two different keys').toBe(2);
    await settle(r);
    expect(mailTo(boss)).toHaveLength(2);
  });

  it('never untrue: results still `checking` (taken, not yet answered) do not count as tried-and-not-accepted', async () => {
    const x = await ready(r, 'none-checking', { kind: 'google' });
    await admin(r, x.w, 'nonechecking');
    const sim = simOf(r, x.w, 'google');
    sim.controls.will({ kind: 'take' });
    await connect(r, x.w, 'google');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state).toBe('checking');
    clock.advance(30 * HOUR);
    // the question is not asked in this test: the row is still checking when the hour comes
    expect(await hourly(x.w)).toBe(0);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
  });

  /** only the senders run (pool c), until the row is accepted: the queued notice stays queued meanwhile */
  const sendersOnly = async (rowId: string) => {
    for (let i = 0; i < 20 && (await rowOf(r, rowId)).state !== 'accepted'; i++) {
      await poolOf(r, 'c', `none-late-c-${i}`).runOnce();
      clock.advance(5_000);
    }
    expect((await rowOf(r, rowId)).state, 'the fixture: accepted between the queueing and the sending').toBe(
      'accepted',
    );
  };

  it('a result really tried after the refusals and accepted between the queueing and the sending withholds the mail (still true when sent)', async () => {
    const { x, boss, spares } = await dry('none-late');
    clock.advance(25 * HOUR);
    expect(await hourly(x.w)).toBe(1);
    const spare = spares[0]?.rowId as string;
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      spare,
      clock.now(),
    ]);
    await t.db.withTenant(x.w.tn.tenantId, (tx) => wakeAdResultSender(tx, r.reg, clock, 'meta', clock.now()));
    await sendersOnly(spare);
    await settle(r);
    expect(mailTo(boss), 'something was accepted since the refusals: not true any more').toHaveLength(0);
  });

  it('an acceptance recorded late for a result tried BEFORE the refusals does not drop the queued mail', async () => {
    const a = await ready(r, 'none-late-before', { kind: 'google' });
    const b = await ready(r, 'none-late-before', { kind: 'google', like: a });
    await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
      b.rowId,
      new Date(clock.now().getTime() + 2 * MINUTE),
    ]);
    const boss = await admin(r, a.w, 'nonelatebefore');
    const sim = simOf(r, a.w, 'google');
    sim.controls.will({ kind: 'take' });
    sim.controls.will({ kind: 'refuse', code: 'bad_value' });
    await connect(r, a.w, 'google');
    await settle(r);
    expect((await rowOf(r, a.rowId)).state, 'the fixture: A taken first').toBe('checking');
    await until(r, async () => (await rowOf(r, b.rowId)).state === 'refused', { stepMs: MINUTE, max: 30 });
    clock.advance(26 * HOUR);
    expect(await hourly(a.w), 'A is not an answer yet: B is refused and nothing was accepted').toBe(1);
    // now A's acceptance is recorded, between the queueing and the sending
    sim.controls.settleTaken();
    await sendersOnly(a.rowId);
    await settle(r);
    expect(mailTo(boss), 'A was tried before the refusals: the refusals still stand').toHaveLength(1);
  });

  it('an expired or blocked connection has its own notice: this one is not sent for it', async () => {
    const { x, conn } = await dry('none-expired');
    await t.db.withTenant(x.w.tn.tenantId, (tx) =>
      setAdConnectionHealth(tx, clock.now(), conn.id, 'access_expired', 'expired'),
    );
    clock.advance(26 * HOUR);
    expect(await hourly(x.w)).toBe(0);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
  });

  it('isolation: the dry business is told, the business that is fine is not', async () => {
    const dryOne = await dry('none-iso-a');
    const fine = await dry('none-iso-b');
    clock.advance(25 * HOUR);
    await fine.release(0); // accepted a moment ago: its day is not dry
    expect((await rowOf(r, fine.spares[0]?.rowId as string)).state).toBe('accepted');
    expect(await hourly(dryOne.x.w)).toBe(1);
    expect(await hourly(fine.x.w), 'the fine business had an acceptance inside the day').toBe(0);
    expect(await items(fine.x.w.tn.tenantId)).toEqual([]);
    expect(await items(dryOne.x.w.tn.tenantId)).toHaveLength(1);
  });
});

describe('the notice is never untrue about a quiet or a new business', () => {
  it('a quiet business: one result was accepted days ago and nothing was tried since: no notice, no mail', async () => {
    const x = await ready(r, 'none-quiet');
    const boss = await admin(r, x.w, 'nonequiet');
    await connect(r, x.w, 'meta');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state, 'the fixture: accepted').toBe('accepted');
    clock.advance(3 * DAY);
    expect(await hourly(x.w), 'the only try was the one that was accepted').toBe(0);
    clock.advance(DAY);
    expect(await hourly(x.w)).toBe(0);
    await settle(r);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
    expect(mailTo(boss)).toHaveLength(0);
  });

  it('a business that just went live with old test results: no notice, no mail', async () => {
    const w = await business(r, 'none-just-live');
    await mode(r, w, 'meta', 'test');
    r.clock.advance(MINUTE);
    const x = await ready(r, 'none-just-live', { w });
    const boss = await admin(r, x.w, 'nonejustlive');
    await connect(r, x.w, 'meta', 'test');
    await settle(r);
    expect((await rowOf(r, x.rowId)).state, 'the fixture: tried in test mode').toBe('tested');
    clock.advance(2 * DAY);
    await mode(r, x.w, 'meta', 'live');
    await connect(r, x.w, 'meta'); // the live connection: a quiet check would otherwise end for that reason
    clock.advance(2 * HOUR);
    expect(await hourly(x.w), 'the old tries were not live ones').toBe(0);
    clock.advance(10 * HOUR);
    expect(await hourly(x.w)).toBe(0);
    await settle(r);
    expect(await items(x.w.tn.tenantId)).toHaveLength(0);
    expect(mailTo(boss)).toHaveLength(0);
  });

  it('control: tried after going live and after the last acceptance, refused, more than 24 hours ago: the mail goes, once', async () => {
    const { x, boss, spares, release, sim } = await dry('none-control');
    await release(0);
    expect((await rowOf(r, spares[0]?.rowId as string)).state, 'the fixture: an acceptance').toBe('accepted');
    clock.advance(3 * DAY);
    sim.controls.willAlways({ kind: 'refuse', code: 'bad_value' });
    await release(1);
    expect(
      (await rowOf(r, spares[1]?.rowId as string)).state,
      'the fixture: tried after the acceptance',
    ).toBe('refused');
    expect(await hourly(x.w), 'tried a moment ago: not yet a day').toBe(0);
    clock.advance(26 * HOUR);
    expect(await hourly(x.w)).toBe(1);
    await settle(r);
    expect(mailTo(boss)).toHaveLength(1);
    expect(await hourly(x.w), 'once per spell').toBe(0);
  });

  it('a late acceptance: A tried first and its acceptance is recorded later through a status question; B and C tried after A, were refused, more than 24 hours ago: the notice goes, once', async () => {
    const a = await ready(r, 'none-late-accept', { kind: 'google' });
    const later = [
      await ready(r, 'none-late-accept', { kind: 'google', like: a }),
      await ready(r, 'none-late-accept', { kind: 'google', like: a }),
    ];
    for (const b of later)
      await root.query(`update adresult.ad_result set next_attempt_at = $2 where id = $1`, [
        b.rowId,
        new Date(clock.now().getTime() + 2 * MINUTE),
      ]);
    const boss = await admin(r, a.w, 'nonelateaccept');
    const sim = simOf(r, a.w, 'google');
    sim.controls.will({ kind: 'take' });
    sim.controls.will({ kind: 'refuse', code: 'bad_value' });
    sim.controls.will({ kind: 'refuse', code: 'bad_value' });
    await connect(r, a.w, 'google');
    await settle(r);
    expect((await rowOf(r, a.rowId)).state, 'the fixture: A is taken, not answered').toBe('checking');
    // B and C are tried after A's first attempt and refused
    await until(
      r,
      async () => {
        const states = await Promise.all(later.map(async (b) => (await rowOf(r, b.rowId)).state));
        return states.every((x) => x === 'refused');
      },
      { stepMs: MINUTE, max: 30 },
    );
    for (const b of later) expect((await rowOf(r, b.rowId)).state, 'the fixture: refused').toBe('refused');
    // more than a day later the platform answers A's question: accepted, recorded now
    clock.advance(26 * HOUR);
    sim.controls.settleTaken();
    await settle(r);
    expect((await rowOf(r, a.rowId)).state, 'the fixture: A accepted, recorded late').toBe('accepted');
    expect(
      await hourly(a.w),
      'the tries of B and C came after the first attempt of the accepted result',
    ).toBe(1);
    await settle(r);
    expect(mailTo(boss)).toHaveLength(1);
    expect(await hourly(a.w), 'once per spell').toBe(0);
  });
});
