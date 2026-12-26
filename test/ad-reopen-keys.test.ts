// M16-12a part 2b: rows that ended `no_click_id` open again when the business switches the hashed phone or e-mail ON
// (`reopenNoClickIdRows`, called by `setAdResultSwitches`), and the age limit of a hash-only result. Real worker on real PostgreSQL 18.
//   * which rows: never tried (`first_attempt_at` empty, no attempt), Meta/Google main way, inside the platform's window, at or after
//     go-live (test mode: after test was switched on) and after the last restore. Never one that was tried, counted, refused, ended for
//     another reason, or that belongs to WhatsApp
//   * when they go: due at the later of now and `occurred_at` + the rule's waiting time (test mode: now); only while the mode is test
//     or live; every opened row passes the full check again (opted out, no key left: it ends again)
//   * switching on twice opens nothing twice; the pace keeps the flood slow (20 a minute per business)
//   * Google: a hash-only result is too old after 63 days (a click id keeps its own 90-day limit)
// Not covered: the wake of the sender by the route (the wake commit of M16-12b); the hourly sender check picks the rows up meanwhile.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setAdResultSwitches } from '../src/modules/adresult/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { type Keyed, keyed } from './support/ad-keys.ts';
import {
  actx,
  connect,
  DAY,
  HOUR,
  MINUTE,
  mode,
  rowOf,
  type SenderRig,
  senderRig,
  settle,
  simOf,
  tick,
  until,
} from './support/ad-sender.ts';
import { say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2033-10-10T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = senderRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const switchOn = (
  x: { w: Keyed['w']; platform: Keyed['platform'] },
  patch: { phone?: boolean; email?: boolean },
) =>
  t.db.withTenant(x.w.tn.tenantId, (tx) =>
    setAdResultSwitches(actx(r, tx), x.platform, {
      ...(patch.phone !== undefined ? { sendPhoneHash: patch.phone } : {}),
      ...(patch.email !== undefined ? { sendEmailHash: patch.email } : {}),
    }),
  );
/** a lead with a phone whose switch is off: its row ends no_click_id */
const ended = async (label: string, o: Parameters<typeof keyed>[2] = {}) => {
  const x = await keyed(r, label, { phone: true, ...o });
  expect(await rowOf(r, x.rowId as string), 'the fixture: no key switched on yet').toMatchObject({
    state: 'not_sent',
    reason: 'no_click_id',
  });
  return x;
};

describe('which rows open', () => {
  it('a never-tried no_click_id row opens when the phone switch goes on; it is due now; the row keeps its event id', async () => {
    const x = await ended('reopen-basic');
    const before = await rowOf(r, x.rowId as string);
    await switchOn(x, { phone: true });
    const row = await rowOf(r, x.rowId as string);
    expect(row).toMatchObject({ state: 'waiting', reason: null, attempts: 0, first_attempt_at: null });
    expect(row.event_id).toBe(before.event_id);
    expect((row.next_attempt_at as Date).getTime()).toBeLessThanOrEqual(clock.now().getTime());
    await connect(r, x.w, 'meta');
    await until(r, async () => (await rowOf(r, x.rowId as string)).state === 'accepted', {
      stepMs: 31_000,
      max: 12,
    });
    expect(simOf(r, x.w, 'meta').controls.requests()).toBe(1);
  });

  it('the e-mail switch opens rows of people with an e-mail only', async () => {
    const a = await ended('reopen-email', { email: true });
    const b = await ended('reopen-email-b', { phone: true });
    await switchOn(a, { email: true });
    await switchOn(b, { email: true });
    expect((await rowOf(r, a.rowId as string)).state).toBe('waiting');
    // b has a phone only: opened by the e-mail switch it passes the check again and ends again, with no request
    await connect(r, b.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(await rowOf(r, b.rowId as string)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
    expect(simOf(r, b.w, 'meta').controls.requests()).toBe(0);
  });

  it('not the rows that were tried, accepted or refused, ended for another reason, or belong to WhatsApp', async () => {
    const x = await ended('reopen-not');
    const sent = await keyed(r, 'reopen-not', { like: x, phone: true, click: 'meta' }); // a click id: goes the normal way
    await connect(r, x.w, 'meta');
    await tick(r, 10 * MINUTE);
    // a row that ended for another reason (the person's own no): not one of the rows a switch opens
    const optedOut = await keyed(r, 'reopen-not', { like: x, phone: true });
    await root.query(
      `update adresult.ad_result set reason = 'opted_out' where id = $1 and state = 'not_sent'`,
      [optedOut.rowId],
    );
    const wa = await ended('reopen-wa');
    await root.query(`update adresult.ad_result set channel = 'whatsapp' where id = $1`, [wa.rowId]);
    const tried = await ended('reopen-tried');
    // a row of the same shape that was tried before ends the same way: never reopened (inserted as a final row of a tried lead)
    await root.query(
      `update adresult.ad_result set attempts = 1, first_attempt_at = $2, last_attempt_at = $2, state = 'unknown'
        where id = $1`,
      [tried.rowId, new Date(clock.now().getTime() - HOUR)],
    );
    const snapshot = async (id: string) => (await rowOf(r, id)).state;
    const before = [await snapshot(sent.rowId as string), await snapshot(optedOut.rowId as string)];
    for (const k of [x, wa, tried]) await switchOn(k, { phone: true });
    expect(await snapshot(wa.rowId as string), 'WhatsApp never').toBe('not_sent');
    expect(await snapshot(tried.rowId as string), 'tried: never').toBe('unknown');
    expect(await snapshot(sent.rowId as string)).toBe(before[0]);
    expect(await snapshot(optedOut.rowId as string)).toBe(before[1]);
    expect((await rowOf(r, x.rowId as string)).state).toBe('waiting');
  });

  it('only inside the platform window, at or after go-live and after the last restore', async () => {
    const old = await ended('reopen-window-old');
    const early = await ended('reopen-window-early');
    const restored = await ended('reopen-window-restored');
    const fine = await ended('reopen-window-fine');
    // a result older than Meta's window (7 days)
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [
      old.rowId,
      new Date(clock.now().getTime() - 8 * DAY),
    ]);
    // a result from before the business went live
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [
      early.rowId,
      new Date(clock.now().getTime() - 3 * HOUR),
    ]);
    await root.query(
      `update adresult.setting set live_since = $2 where tenant_id = $1 and platform = 'meta'`,
      [early.w.tn.tenantId, new Date(clock.now().getTime() - HOUR)],
    );
    // a result from before the last restore
    await root.query(`update platform.tenant set last_restore_at = $2 where id = $1`, [
      restored.w.tn.tenantId,
      new Date(clock.now().getTime() + MINUTE),
    ]);
    clock.advance(2 * MINUTE);
    for (const k of [old, early, restored, fine]) await switchOn(k, { phone: true });
    expect((await rowOf(r, old.rowId as string)).state, 'too old').toBe('not_sent');
    expect((await rowOf(r, early.rowId as string)).state, 'before go-live').toBe('not_sent');
    expect((await rowOf(r, restored.rowId as string)).state, 'before the restore').toBe('not_sent');
    expect((await rowOf(r, fine.rowId as string)).state, 'control').toBe('waiting');
  });

  it('only while the mode is test or live: with the platform off, switching the key on opens nothing', async () => {
    const x = await ended('reopen-off');
    await mode(r, x.w, 'meta', 'off');
    await switchOn(x, { phone: true });
    expect((await rowOf(r, x.rowId as string)).state).not.toBe('waiting');
  });

  it('switching on twice opens nothing twice; off and on again finds only the rows still no_click_id', async () => {
    const x = await ended('reopen-twice');
    await connect(r, x.w, 'meta');
    await switchOn(x, { phone: true });
    await tick(r, 10 * MINUTE);
    expect((await rowOf(r, x.rowId as string)).state).toBe('accepted');
    const sim = simOf(r, x.w, 'meta');
    expect(sim.controls.requests()).toBe(1);
    await switchOn(x, { phone: false });
    await switchOn(x, { phone: true });
    await switchOn(x, { phone: true });
    await tick(r, HOUR);
    expect(sim.controls.requests(), 'the accepted row is never opened again').toBe(1);
    expect((await rowOf(r, x.rowId as string)).state).toBe('accepted');
  });
});

describe('when they go', () => {
  it("at the later of now and the time of the event plus the rule's waiting time", async () => {
    const old = await ended('reopen-wait', { waitMinutes: 60 });
    // the rule waits an hour. `old` happened almost three hours ago: due now. `recent` happened ten minutes ago: due when its hour is up.
    clock.advance(2 * HOUR + 50 * MINUTE);
    const recent = await keyed(r, 'reopen-wait', { like: old, phone: true });
    clock.advance(10 * MINUTE);
    const now = clock.now();
    await switchOn(old, { phone: true });
    const first = await rowOf(r, old.rowId as string);
    const second = await rowOf(r, recent.rowId as string);
    const rows = [first, second];
    expect(rows.map((x) => x.state)).toEqual(['waiting', 'waiting']);
    expect((first.next_attempt_at as Date).getTime(), 'the hour is long over: now').toBe(now.getTime());
    const happened = new Date(
      (await root.query('select occurred_at from adresult.ad_result where id = $1', [recent.rowId])).rows[0]
        .occurred_at,
    ).getTime();
    expect(happened, 'the fixture: ten minutes ago').toBeGreaterThanOrEqual(now.getTime() - 11 * MINUTE);
    expect((second.next_attempt_at as Date).toISOString(), 'its own hour is not over').toBe(
      new Date(happened + 60 * MINUTE).toISOString(),
    );
  });

  it('test mode: due now whatever the rule waits', async () => {
    const x = await ended('reopen-test-mode', { waitMinutes: 120 });
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [
      x.rowId,
      new Date(clock.now().getTime() - 5 * MINUTE),
    ]);
    await mode(r, x.w, 'meta', 'test');
    clock.advance(MINUTE);
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [x.rowId, clock.now()]);
    const now = clock.now();
    await switchOn(x, { phone: true });
    const row = await rowOf(r, x.rowId as string);
    expect(row.state).toBe('waiting');
    expect(
      (row.next_attempt_at as Date).getTime(),
      "test mode ignores the rule's waiting time",
    ).toBeLessThanOrEqual(now.getTime());
  });

  it('every opened row passes the whole check again: a person who said no ends opted out; a person whose number was removed ends no_click_id again', async () => {
    const said = await ended('reopen-recheck');
    await say({ t, clock, registry: r.runtime.registry }, said.w.tn, said.contactId, 'no');
    await switchOn(said, { phone: true });
    await connect(r, said.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(simOf(r, said.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, said.rowId as string)).toMatchObject({ state: 'not_sent', reason: 'opted_out' });
    const gone = await ended('reopen-recheck-2');
    await root.query(`delete from contact.contact_point_link where contact_id = $1 and tenant_id = $2`, [
      gone.contactId,
      gone.w.tn.tenantId,
    ]);
    await switchOn(gone, { phone: true });
    await connect(r, gone.w, 'meta');
    await tick(r, 10 * MINUTE);
    expect(simOf(r, gone.w, 'meta').controls.requests()).toBe(0);
    expect(await rowOf(r, gone.rowId as string)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
  });
});

describe('the flood stays slow', () => {
  it('30 rows opened at once (30 rules for one lead): at most 20 requests in the first minute of the business, and all 30 go once in the end', async () => {
    const x = await ended('reopen-flood', { extraRules: 29 });
    const ids = (
      await root.query('select id from adresult.ad_result where inquiry_id = $1', [x.leadId])
    ).rows.map((q) => q.id as string);
    expect(ids, 'the fixture: one row for every rule').toHaveLength(30);
    await connect(r, x.w, 'meta');
    await switchOn(x, { phone: true });
    const sim = simOf(r, x.w, 'meta');
    // the pace is a spacing (20 a minute is one request every three seconds): the clock moves in steps of three seconds
    for (let s = 0; s < 19; s++) await tick(r, 3_000);
    expect(sim.controls.requests(), 'one business, 57 seconds').toBeLessThanOrEqual(20);
    expect(sim.controls.requests()).toBeGreaterThan(0);
    await until(r, async () => sim.controls.requests() >= 30, { stepMs: 3_000, max: 200 });
    await settle(r);
    const states = (
      await root.query(
        'select state, count(*)::int as n from adresult.ad_result where inquiry_id = $1 group by 1',
        [x.leadId],
      )
    ).rows;
    expect(states).toEqual([{ state: 'accepted', n: 30 }]);
    expect(sim.controls.requests(), 'each once').toBe(30);
  });
});

describe('a hash-only Google result is too old after 63 days', () => {
  it('62 days: sent. 64 days: ends too_old, nothing leaves. With a click id the 90-day limit stays', async () => {
    const young = await keyed(r, 'g63-young', { platform: 'google', phone: true, switches: { phone: true } });
    const aged = await keyed(r, 'g63-old', { platform: 'google', phone: true, switches: { phone: true } });
    const withId = await keyed(r, 'g63-id', {
      platform: 'google',
      phone: true,
      click: 'google',
      switches: { phone: true },
    });
    const at = (days: number) => new Date(clock.now().getTime() - days * DAY);
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [young.rowId, at(62)]);
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [aged.rowId, at(64)]);
    await root.query(`update adresult.ad_result set occurred_at = $2 where id = $1`, [withId.rowId, at(64)]);
    // the lead's click time is older than the event for the click id: fresh enough for Google's 90 days
    for (const k of [young, aged, withId]) {
      await root.query(
        `update adresult.setting set live_since = $2 where tenant_id = $1 and platform = 'google'`,
        [k.w.tn.tenantId, at(100)],
      );
      await connect(r, k.w, 'google');
    }
    await tick(r, 10 * MINUTE);
    expect((await rowOf(r, young.rowId as string)).state).toBe('accepted');
    expect(await rowOf(r, aged.rowId as string)).toMatchObject({ state: 'not_sent', reason: 'too_old' });
    expect(simOf(r, aged.w, 'google').controls.requests()).toBe(0);
    expect((await rowOf(r, withId.rowId as string)).state, 'a click id keeps the 90-day limit').toBe(
      'accepted',
    );
    void settle;
  });
});
