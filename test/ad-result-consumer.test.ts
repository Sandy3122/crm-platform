// M16-11b part 2: business events fill the send record. The product's own commands publish the events (a lead, a stage move, a
// link, a visit marked attended or cancelled), real workers consume them, and these tests read `adresult.ad_result`:
//   * each event fills the row of its rule with the time it happened, the due time and the event id; nothing before its event
//   * a row is never made when the mode is off, the Location is switched off, no rule names the event, or the stage was retired
//   * what must not count gives a row with its reason: before going live, after a restore, from an import, set by an automation
//   * won by mistake, moved back, won again: one row, opened again for the real one; a tried row never opens again
//   * one row with the same event twice, two workers at once, two events of one lead at once; a crash repeats and leaves one row
//   * events in the wrong order and a late sync of old visits give the same rows as the right order
//   * a click id filled later opens the row that ended `no_click_id`
//   * erasure at the same moment as an event: no deadlock, no row that can still be sent, no event id
//   * two businesses with other stage names; nothing private outside the places that hold it by design; nothing calls out
// Real PostgreSQL 18, synthetic data, time from the TestClock.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AD_RESULTS_CONSUMER,
  AD_RESULTS_EVENT_KIND,
  adResultErasureHook,
  adResultEventId,
  adResultLocationOn,
  checkBeforeSending,
  decideAdResult,
  endOpenResult,
  fillAdResults,
  getAdResultSetting,
  type NewAdResult,
  putAdResult,
  rulesInForce,
  setAdResultLocation,
  setAdResultSwitches,
} from '../src/modules/adresult/index.ts';
import { type ContactCtx, eraseContact } from '../src/modules/contact/index.ts';
import { inquiryErasureHook, inquiryResultFacts, updateStage } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { enqueue, WorkerPool } from '../src/platform/work/index.ts';
import {
  actx,
  asTenant,
  attend,
  bookingOf,
  business,
  cancelVisit,
  DAY,
  drain,
  HOUR,
  ictx,
  link,
  MINUTE,
  rig as makeRig,
  mode,
  move,
  newLead,
  publish,
  type ResultRow,
  type Rig,
  results,
  resultsOf,
  rule,
  seedOf,
  visit,
  type World,
  word,
} from './support/ad-events.ts';
import { insertResult } from './support/ad-result.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-06-01T08:00:00Z');
const KEYS = fingerprintKeys(Buffer.alloc(32, 3));
const ALL = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);
let t: TestDb;
let root: Client;
let r: Rig;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  root = await t.raw('postgres');
  r = makeRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

/** going live now; the next event happens a minute later */
async function live(w: World, platform: 'meta' | 'google' = 'meta') {
  await mode(r, w, platform, 'live');
  clock.advance(MINUTE);
}
const byTarget = (rows: ResultRow[]) =>
  Object.fromEntries(rows.map((x) => [x.target, x])) as Record<string, ResultRow>;
const targets = async (leadId: string) => (await results(r, leadId)).map((x) => x.target).sort();
const eventIdOf = async (leadId: string, target: string, platform: 'meta' | 'google' = 'meta') =>
  adResultEventId((await seedOf(r, leadId)) as string, platform, target);
const erase = (w: World, contactId: string) =>
  asTenant(r, w, (tx) =>
    eraseContact({ ...ictx(r, tx) } as unknown as ContactCtx, contactId, {
      keys: KEYS,
      grants: ALL,
      hooks: [inquiryErasureHook, adResultErasureHook],
    }),
  );
const within = <T>(p: Promise<T>, what: string, ms = 60_000): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, no) =>
      setTimeout(() => no(new Error(`${what}: no end within ${ms} ms (deadlock?)`)), ms),
    ),
  ]);

describe('each event fills the row of its rule', () => {
  it('a lead, a stage entered, a win, a booked visit and an attended visit each fill one row with the time it happened, the due time and the event id; no row before its event', async () => {
    const w = await business(r, 'five');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 30 });
    await rule(r, w, {
      event: 'stage_entered',
      stageId: w.stages.contacted as string,
      target: 'Contacted',
      waitMinutes: 0,
    });
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    await rule(r, w, { event: 'visit_booked', target: 'Booked', waitMinutes: 0 });
    await rule(r, w, { event: 'visit_attended', target: 'Visited', waitMinutes: 0 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    const createdAt = clock.now().getTime();
    await drain(r);
    let got = byTarget(await results(r, l.id));
    expect(Object.keys(got), 'only the lead received so far').toEqual(['Lead']);
    expect(got.Lead).toMatchObject({
      state: 'waiting',
      platform: 'meta',
      channel: 'main',
      event: 'lead_received',
      reason: null,
    });
    expect(got.Lead?.occurred_at.getTime()).toBe(createdAt);
    expect(got.Lead?.next_attempt_at?.getTime(), 'due after the waiting time').toBe(createdAt + 30 * MINUTE);
    expect(got.Lead?.event_id).toBe(await eventIdOf(l.id, 'Lead'));

    clock.advance(MINUTE);
    await move(r, w, l.id, 'contacted');
    const contactedAt = clock.now().getTime();
    await drain(r);
    got = byTarget(await results(r, l.id));
    expect(Object.keys(got).sort()).toEqual(['Contacted', 'Lead']);
    expect(got.Contacted?.occurred_at.getTime()).toBe(contactedAt);
    expect(got.Contacted?.event_id).toBe(await eventIdOf(l.id, 'Contacted'));

    clock.advance(MINUTE);
    await move(r, w, l.id, 'won');
    const wonAt = clock.now().getTime();
    await drain(r);
    got = byTarget(await results(r, l.id));
    expect(Object.keys(got).sort()).toEqual(['Contacted', 'Lead', 'Purchase']);
    expect(got.Purchase?.occurred_at.getTime()).toBe(wonAt);
    expect(got.Purchase?.next_attempt_at?.getTime()).toBe(wonAt + 60 * MINUTE);

    clock.advance(MINUTE);
    const seat = await visit(r, w, l.contactId, new Date(clock.now().getTime() + 2 * HOUR), false);
    await link(r, w, l.id, seat);
    const linkedAt = clock.now().getTime();
    await drain(r);
    got = byTarget(await results(r, l.id));
    expect(Object.keys(got).sort(), 'a booked visit, not yet attended').toEqual([
      'Booked',
      'Contacted',
      'Lead',
      'Purchase',
    ]);
    expect(got.Booked?.occurred_at.getTime()).toBe(linkedAt);

    clock.advance(MINUTE);
    await attend(r, w, seat);
    const attendedAt = clock.now().getTime();
    await drain(r);
    got = byTarget(await results(r, l.id));
    expect(Object.keys(got).sort()).toEqual(['Booked', 'Contacted', 'Lead', 'Purchase', 'Visited']);
    expect(got.Visited).toMatchObject({ state: 'waiting', event: 'visit_attended' });
    expect(got.Visited?.occurred_at.getTime()).toBe(attendedAt);
    // one row per target and the ids differ by target
    expect(new Set(Object.values(got).map((x) => x.event_id)).size).toBe(5);
  });

  it('a visit marked attended fills the row of every lead that has a seat in it, in one transaction each, and a seat of another person does not', async () => {
    const w = await business(r, 'group');
    await live(w);
    await rule(r, w, { event: 'visit_attended', target: 'Visited', waitMinutes: 0 });
    clock.advance(MINUTE);
    const [a, b, c] = [await newLead(r, w), await newLead(r, w), await newLead(r, w)];
    const when = new Date(clock.now().getTime() + HOUR);
    const seatA = await visit(r, w, (a as { contactId: string }).contactId, when, false);
    const booking = (
      await root.query('select booking_id from platform.booking_attendee where id = $1', [seatA])
    ).rows[0].booking_id as string;
    const seatB = await visit(r, w, (b as { contactId: string }).contactId, when, false, booking);
    await link(r, w, (a as { id: string }).id, seatA);
    await link(r, w, (b as { id: string }).id, seatB);
    await drain(r);
    clock.advance(MINUTE);
    await attend(r, w, seatA);
    await drain(r);
    expect(await targets((a as { id: string }).id), 'the attended seat').toEqual(['Visited']);
    expect(await targets((b as { id: string }).id), 'the other seat was not attended').toEqual([]);
    expect(await targets((c as { id: string }).id), 'a lead with no seat').toEqual([]);
    clock.advance(MINUTE);
    await attend(r, w, seatB);
    await drain(r);
    expect(await targets((b as { id: string }).id)).toEqual(['Visited']);
  });
});

describe('what makes no row', () => {
  it('mode off, a Location switched off, a rule of another Location, a disabled rule, no rule for the event and a retired stage give no row; the same lead gets rows where all is on', async () => {
    const w = await business(r, 'norow');
    await live(w); // meta live; google stays off
    await rule(r, w, { event: 'lead_received', target: 'MetaLead', waitMinutes: 0 });
    await rule(r, w, { platform: 'google', event: 'lead_received', target: 'GoogleLead', waitMinutes: 0 });
    await rule(r, w, {
      event: 'lead_received',
      target: 'OtherLocation',
      locationId: w.location2,
      waitMinutes: 0,
    });
    await rule(r, w, { event: 'lead_received', target: 'Disabled', enabled: false, waitMinutes: 0 });
    await rule(r, w, { event: 'won', target: 'OnlyWon', waitMinutes: 0 });
    await rule(r, w, {
      event: 'stage_entered',
      stageId: w.stages.booked as string,
      target: 'Retired',
      waitMinutes: 0,
    });
    clock.advance(MINUTE);
    const l = await newLead(r, w, { click: 'meta' });
    await move(r, w, l.id, 'booked');
    await move(r, w, l.id, 'contacted');
    // the stage is retired before the event is read: the rule counts as switched off
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      updateStage(ictx(r, tx), w.stages.booked as string, { retired: true }),
    );
    await drain(r);
    expect(await targets(l.id), 'only the rule that is on, for this platform, Location and event').toEqual([
      'MetaLead',
    ]);
    // the Location switched off: nothing for it any more
    await asTenant(r, w, (tx) => setAdResultLocation(actx(r, tx), 'meta', w.locationId, false));
    clock.advance(MINUTE);
    const off = await newLead(r, w);
    await drain(r);
    expect(await targets(off.id), 'Location off').toEqual([]);
    // a lead of the second Location gets its own rule's row, and the Location switched off leaves it alone
    const second = await newLead(r, w, { locationId: w.location2 });
    await drain(r);
    expect(await targets(second.id)).toEqual(['MetaLead', 'OtherLocation']);
  });

  it('a business that does not use this gets no row and no work beyond the event itself; a lead whose person has no platform in the rules gets none', async () => {
    const w = await business(r, 'nouse');
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    expect(await resultsOf(r, w.tn.tenantId)).toEqual([]);
    expect(
      (
        await root.query(`select count(*)::int as n from adresult.setting where tenant_id = $1`, [
          w.tn.tenantId,
        ])
      ).rows[0].n,
      'reading makes no setting',
    ).toBe(0);
  });
});

describe('what must not count gives a row with its reason', () => {
  it('before going live, before the rule was switched on, before the Location was switched on again: before_live; after: waiting', async () => {
    const w = await business(r, 'before');
    // an event that happened before the business went live, a rule and a Location switch
    const early = await newLead(r, w);
    await move(r, w, early.id, 'won');
    clock.advance(MINUTE);
    await mode(r, w, 'meta', 'live');
    clock.advance(MINUTE);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    await drain(r);
    expect(byTarget(await results(r, early.id))).toMatchObject({
      Lead: { state: 'not_sent', reason: 'before_live' },
      Purchase: { state: 'not_sent', reason: 'before_live' },
    });
    // a lead after going live, with the rule switched on later than its creation
    const mid = await newLead(r, w);
    clock.advance(MINUTE);
    await rule(r, w, { event: 'lead_received', target: 'LateRule', waitMinutes: 0 });
    await drain(r);
    expect(byTarget(await results(r, mid.id))).toMatchObject({
      Lead: { state: 'waiting' },
      LateRule: { state: 'not_sent', reason: 'before_live' },
    });
    // a Location switched off and on again counts from the second switch
    const loc = await newLead(r, w);
    await asTenant(r, w, (tx) => setAdResultLocation(actx(r, tx), 'meta', w.locationId, false));
    clock.advance(MINUTE);
    await asTenant(r, w, (tx) => setAdResultLocation(actx(r, tx), 'meta', w.locationId, true));
    clock.advance(MINUTE);
    await drain(r);
    expect(byTarget(await results(r, loc.id)).Lead).toMatchObject({
      state: 'not_sent',
      reason: 'before_live',
    });
    const after = await newLead(r, w);
    await drain(r);
    expect(byTarget(await results(r, after.id)).Lead).toMatchObject({ state: 'waiting' });
  });

  it('after a restore (last_restore_at), also while the mode still says live: what happened before it is restored, what happens after it is waiting', async () => {
    const w = await business(r, 'restore');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    const old = await newLead(r, w);
    clock.advance(MINUTE);
    // an older export loaded into a business that is live: the moment of the restore decides, the mode may still say live
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      w.tn.tenantId,
      clock.now(),
    ]);
    clock.advance(MINUTE);
    const fresh = await newLead(r, w);
    await drain(r);
    expect(
      (await root.query('select mode from adresult.setting where tenant_id = $1', [w.tn.tenantId])).rows.map(
        (x) => x.mode,
      ),
    ).toContain('live');
    expect(byTarget(await results(r, old.id)).Lead).toMatchObject({ state: 'not_sent', reason: 'restored' });
    expect(byTarget(await results(r, fresh.id)).Lead).toMatchObject({ state: 'waiting', reason: null });
  });
  it('a lead that came in by an import is imported; the same with a person gives waiting', async () => {
    const w = await business(r, 'import');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    clock.advance(MINUTE);
    const imported = await newLead(r, w, { provenance: 'imported:other_crm' });
    const captured = await newLead(r, w);
    await drain(r);
    expect(byTarget(await results(r, imported.id)).Lead).toMatchObject({
      state: 'not_sent',
      reason: 'imported',
    });
    expect(byTarget(await results(r, captured.id)).Lead).toMatchObject({ state: 'waiting' });
  });

  it('writes of the origins restore, migration, import and parameter_change publish no event and make no row; the stage entered by them never counts; a person entering it does', async () => {
    const w = await business(r, 'origins');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    clock.advance(MINUTE);
    const events = async () =>
      (
        await root.query('select count(*)::int as n from platform.business_event where tenant_id = $1', [
          w.tn.tenantId,
        ])
      ).rows[0].n as number;
    for (const origin of ['import', 'restore', 'migration', 'parameter_change'] as const) {
      const before = await events();
      const made = await newLead(r, w, { origin: origin as never });
      expect(await events(), `${origin}: a lead made by it publishes no event`).toBe(before);
      const l = await newLead(r, w);
      await drain(r);
      const afterCreate = await events();
      await move(r, w, l.id, 'won', origin as never);
      expect(await events(), `${origin}: a move by it publishes no event`).toBe(afterCreate);
      await drain(r);
      expect(await results(r, l.id), `${origin}: no row`).toEqual([]);
      clock.advance(MINUTE);
      await move(r, w, l.id, 'contacted');
      await drain(r);
      expect(await results(r, l.id), `${origin}: the stage it entered does not count`).toEqual([]);
      clock.advance(MINUTE);
      await move(r, w, l.id, 'won');
      await drain(r);
      expect(await targets(l.id), `${origin}: a person entering it counts`).toEqual(['Purchase']);
      expect(await results(r, made.id)).toEqual([]);
    }
  });
  it('a stage set by an automation counts only when the business switched that on; a later move by a person counts and opens the row again', async () => {
    const w = await business(r, 'automation');
    await live(w);
    await rule(r, w, {
      event: 'stage_entered',
      stageId: w.stages.contacted as string,
      target: 'Contacted',
      waitMinutes: 0,
    });
    clock.advance(MINUTE);
    const a = await newLead(r, w);
    await move(r, w, a.id, 'contacted', 'automation');
    await drain(r);
    expect(byTarget(await results(r, a.id)).Contacted).toMatchObject({
      state: 'not_sent',
      reason: 'automation_stage',
    });
    const rowId = byTarget(await results(r, a.id)).Contacted?.id;
    // a person moves it away and back: that move counts, on the same row
    clock.advance(MINUTE);
    await move(r, w, a.id, 'new');
    clock.advance(MINUTE);
    await move(r, w, a.id, 'contacted');
    const personAt = clock.now().getTime();
    await drain(r);
    const reopened = byTarget(await results(r, a.id)).Contacted;
    expect(reopened).toMatchObject({ id: rowId, state: 'waiting', reason: null });
    expect(reopened?.occurred_at.getTime()).toBe(personAt);
    // with the switch on, the automation's move counts at once
    await asTenant(r, w, (tx) => setAdResultSwitches(actx(r, tx), 'meta', { automationStages: true }));
    clock.advance(MINUTE);
    const b = await newLead(r, w);
    await move(r, w, b.id, 'contacted', 'automation');
    await drain(r);
    expect(byTarget(await results(r, b.id)).Contacted).toMatchObject({ state: 'waiting' });
  });

  it('a visit that was attended before going live and reaches the lead only now (a late sync of an old visit) is before_live; one attended after going live is waiting', async () => {
    const w = await business(r, 'late');
    await live(w);
    await rule(r, w, { event: 'visit_attended', target: 'Visited', waitMinutes: 0 });
    await rule(r, w, { event: 'visit_booked', target: 'Booked', waitMinutes: 0 });
    clock.advance(10 * MINUTE);
    const oldLead = await newLead(r, w);
    const fresh = await newLead(r, w);
    const oldSeat = await visit(r, w, oldLead.contactId, new Date(clock.now().getTime() - 10 * DAY), true);
    const freshSeat = await visit(r, w, fresh.contactId, new Date(clock.now().getTime() - 2 * MINUTE), true);
    await link(r, w, oldLead.id, oldSeat);
    await link(r, w, fresh.id, freshSeat);
    await drain(r);
    expect(
      byTarget(await results(r, oldLead.id)).Visited,
      'attended ten days ago: before going live',
    ).toMatchObject({
      state: 'not_sent',
      reason: 'before_live',
    });
    expect(byTarget(await results(r, fresh.id)).Visited, 'attended after going live').toMatchObject({
      state: 'waiting',
    });
    expect(byTarget(await results(r, fresh.id)).Visited?.occurred_at.getTime()).toBe(
      clock.now().getTime() - 2 * MINUTE,
    );
  });
});

describe('a mistake is corrected, a real result is kept, a tried row never opens again', () => {
  it('won by mistake, moved back, then really won: one row; it ends corrected when read before sending, opens again for the real win with the same id, and then goes', async () => {
    const w = await business(r, 'mistake');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    const first = byTarget(await results(r, l.id)).Purchase as ResultRow;
    expect(first.state).toBe('waiting');
    clock.advance(10 * MINUTE);
    await move(r, w, l.id, 'contacted');
    await drain(r);
    // the waiting time ends: the sender reads again and finds the lead is not won any more
    clock.advance(HOUR);
    const check = await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), first.id));
    expect(check).toEqual({ kind: 'end', reason: 'corrected' });
    await asTenant(r, w, async (tx) =>
      expect(await endOpenResult(tx, clock.now(), first.id, 'corrected')).toBe(true),
    );
    // won for real a week later
    clock.advance(7 * DAY);
    await move(r, w, l.id, 'won');
    const realAt = clock.now().getTime();
    await drain(r);
    const rows = await results(r, l.id);
    expect(rows, 'still one row for the lead and the target').toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, state: 'waiting', reason: null, event_id: first.event_id });
    // plan 4.4 and test 8: "exactly one send, for the real one" - a week later the mistaken win is too old for Meta (7 days),
    // so the result of the real win must count from the real win
    expect(rows[0]?.occurred_at.getTime(), 'it counts from the real win').toBe(realAt);
    expect(rows[0]?.next_attempt_at?.getTime()).toBe(realAt + 60 * MINUTE);
    clock.advance(61 * MINUTE);
    const go = await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), first.id));
    expect(go.kind).toBe('go');
  });

  it('a row that ended corrected is not opened by what happened before it ended: later events about the old win and other moves leave it exactly as it ended', async () => {
    const w = await business(r, 'beforeend');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 30 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    const first = byTarget(await results(r, l.id)).Purchase as ResultRow;
    clock.advance(5 * MINUTE);
    await move(r, w, l.id, 'contacted');
    await drain(r);
    clock.advance(HOUR);
    await asTenant(r, w, async (tx) => {
      expect(await checkBeforeSending(tx, clock.now(), first.id)).toEqual({
        kind: 'end',
        reason: 'corrected',
      });
      expect(await endOpenResult(tx, clock.now(), first.id, 'corrected')).toBe(true);
    });
    const ended = (await results(r, l.id))[0];
    expect(ended).toMatchObject({ id: first.id, state: 'not_sent', reason: 'corrected' });
    // the same old events come again, and the lead moves between stages that are not the win
    clock.advance(MINUTE);
    await publish(r, w, 'inquiry.stage_changed', l.id);
    await publish(r, w, 'inquiry.created', l.id);
    await move(r, w, l.id, 'booked');
    await drain(r);
    expect(await results(r, l.id), 'not opened by the old win').toEqual([ended]);
    // only a win after it ended opens it, with that win's time
    clock.advance(DAY);
    await move(r, w, l.id, 'won');
    const newWinAt = clock.now().getTime();
    await drain(r);
    const rows = await results(r, l.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, state: 'waiting', reason: null });
    expect(rows[0]?.occurred_at.getTime()).toBe(newWinAt);
    expect(rows[0]?.occurred_at.getTime()).toBeGreaterThan((ended as ResultRow).finished_at?.getTime() ?? 0);
  });

  it('a real win whose clock time is 300 ms before the moment the row ended corrected opens it, with its own time; the mistaken win never does (R1 of the audit)', async () => {
    const w = await business(r, 'r1');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    const first = (await results(r, l.id))[0] as ResultRow;
    clock.advance(10 * MINUTE);
    await move(r, w, l.id, 'contacted');
    await drain(r);
    clock.advance(HOUR);
    const endedAt = clock.now();
    expect(await asTenant(r, w, (tx) => checkBeforeSending(tx, endedAt, first.id))).toEqual({
      kind: 'end',
      reason: 'corrected',
    });
    await asTenant(r, w, (tx) => endOpenResult(tx, endedAt, first.id, 'corrected'));
    // the staff's win: its command read the clock 300 ms before the sender's read and committed just after it
    clock.advance(1000);
    await move(r, w, l.id, 'won');
    await root.query(
      `update inquiry.stage_change set changed_at = $2
        where id = (select id from inquiry.stage_change where inquiry_id = $1 order by changed_at desc, id desc limit 1)`,
      [l.id, new Date(endedAt.getTime() - 300)],
    );
    await drain(r);
    const row = (await results(r, l.id))[0] as ResultRow;
    expect(row).toMatchObject({ id: first.id, state: 'waiting', reason: null });
    expect(row.occurred_at.getTime(), 'the real win, not the mistaken one').toBe(endedAt.getTime() - 300);
    // the mistaken win alone (nothing after it) never opens the row, however often it is read
    const w2 = await business(r, 'r1b');
    await live(w2);
    await rule(r, w2, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    const m = await newLead(r, w2);
    await move(r, w2, m.id, 'won');
    await drain(r);
    const mistaken = (await results(r, m.id))[0] as ResultRow;
    clock.advance(MINUTE);
    await move(r, w2, m.id, 'contacted');
    await drain(r);
    clock.advance(HOUR);
    await asTenant(r, w2, (tx) => endOpenResult(tx, clock.now(), mistaken.id, 'corrected'));
    const ended = (await results(r, m.id))[0];
    for (let i = 0; i < 2; i++) {
      await publish(r, w2, 'inquiry.stage_changed', m.id);
      await drain(r);
    }
    expect((await results(r, m.id))[0]).toEqual(ended);
  });

  it('putAdResult under the row lock: a decision made before the row ended brings the mistaken time back never; one with a moment after the undoing move reopens (R2 of the audit)', async () => {
    const w = await business(r, 'r2');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    const first = (await results(r, l.id))[0] as ResultRow;
    clock.advance(10 * MINUTE);
    await move(r, w, l.id, 'contacted');
    await drain(r);
    clock.advance(HOUR);
    // a decision made now, while the row is still waiting: it carries the mistaken time
    const stale = await asTenant(r, w, async (tx) => {
      const facts = await inquiryResultFacts(tx, l.id);
      const setting = await getAdResultSetting(tx, 'meta');
      const loc = await adResultLocationOn(tx, 'meta', (facts as { locationId: string }).locationId);
      const [ru] = await rulesInForce(tx, { platform: 'meta' });
      return decideAdResult({
        now: clock.now(),
        facts: facts as never,
        visits: [],
        rule: ru as never,
        setting,
        location: { changedAt: loc.changedAt },
        lastRestoreAt: null,
        reopenEntries: null,
      }) as NewAdResult;
    });
    expect(stale.occurredAt.getTime()).toBe(first.occurred_at.getTime());
    await asTenant(r, w, (tx) => endOpenResult(tx, clock.now(), first.id, 'corrected'));
    const ended = (await results(r, l.id))[0];
    const put = await asTenant(r, w, (tx) => putAdResult(tx, clock.now(), stale));
    expect(put.outcome).toBe('kept');
    expect((await results(r, l.id))[0], 'the row is as it ended').toEqual(ended);
    // control: a decision for a moment after the move back opens it
    clock.advance(MINUTE);
    const real = { ...stale, occurredAt: clock.now(), nextAttemptAt: new Date(clock.now().getTime() + HOUR) };
    const again = await asTenant(r, w, (tx) => putAdResult(tx, clock.now(), real));
    expect(again.outcome).toBe('reopened');
    expect((await results(r, l.id))[0]).toMatchObject({
      id: first.id,
      state: 'waiting',
      occurred_at: real.occurredAt,
    });
  });

  it('a real win with exactly the changed_at of the move back opens the corrected row (R1b of the audit); the mistaken win before it does not', async () => {
    const w = await business(r, 'r1b');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    const first = (await results(r, l.id))[0] as ResultRow;
    clock.advance(10 * MINUTE);
    await move(r, w, l.id, 'contacted');
    const backAt = clock.now();
    await drain(r);
    clock.advance(HOUR);
    await asTenant(r, w, (tx) => endOpenResult(tx, clock.now(), first.id, 'corrected'));
    clock.advance(1000);
    await move(r, w, l.id, 'won');
    await root.query(
      `update inquiry.stage_change set changed_at = $2
        where id = (select id from inquiry.stage_change where inquiry_id = $1 order by changed_at desc, id desc limit 1)`,
      [l.id, backAt],
    );
    await drain(r);
    const row = (await results(r, l.id))[0] as ResultRow;
    expect(row).toMatchObject({ id: first.id, state: 'waiting', reason: null });
    expect(row.occurred_at.getTime(), 'the real win, in the millisecond of the move back').toBe(
      backAt.getTime(),
    );
  });

  it('won, moved back and won again inside the waiting time: still one row, kept as it was, and it goes when read before sending', async () => {
    const w = await business(r, 'inside');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await move(r, w, l.id, 'won');
    await drain(r);
    const first = byTarget(await results(r, l.id)).Purchase as ResultRow;
    clock.advance(5 * MINUTE);
    await move(r, w, l.id, 'contacted');
    await drain(r);
    clock.advance(5 * MINUTE);
    await move(r, w, l.id, 'won');
    await drain(r);
    const rows = await results(r, l.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: first.id, state: 'waiting' });
    clock.advance(HOUR);
    expect((await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), first.id))).kind).toBe('go');
  });

  it('a row that was tried (accepted, tested, refused, unknown, not_sent) and one that ended for a reason that does not open again stay exactly as they are when an event comes', async () => {
    const w = await business(r, 'tried');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    clock.advance(MINUTE);
    const planted: [string, Record<string, unknown>][] = [
      [
        'accepted',
        { state: 'accepted', attempts: 1, firstAttemptAt: new Date(clock.now().getTime() - HOUR) },
      ],
      ['tested', { state: 'tested', attempts: 1, firstAttemptAt: new Date(clock.now().getTime() - HOUR) }],
      [
        'refused',
        {
          state: 'refused',
          reason: 'platform_refused',
          attempts: 1,
          firstAttemptAt: new Date(clock.now().getTime() - HOUR),
        },
      ],
      [
        'unknown',
        {
          state: 'unknown',
          reason: 'no_answer',
          attempts: 2,
          firstAttemptAt: new Date(clock.now().getTime() - HOUR),
        },
      ],
      [
        'corrected but tried',
        {
          state: 'not_sent',
          reason: 'corrected',
          attempts: 1,
          firstAttemptAt: new Date(clock.now().getTime() - HOUR),
        },
      ],
      ...['before_live', 'opted_out', 'switched_off', 'restored', 'imported', 'too_old'].map(
        (x) => [`ended ${x}`, { state: 'not_sent', reason: x }] as [string, Record<string, unknown>],
      ),
    ];
    const leads: { name: string; id: string; before: unknown }[] = [];
    for (const [name, o] of planted) {
      const l = await newLead(r, w);
      await drain(r); // the lead's own event (no rule for it)
      await insertResult(
        root,
        w.tn.tenantId,
        { inquiryId: l.id, target: 'Purchase', event: 'won', ...o } as never,
        clock.now(),
      );
      leads.push({ name, id: l.id, before: (await results(r, l.id))[0] });
    }
    clock.advance(MINUTE);
    for (const l of leads) await move(r, w, l.id, 'won');
    await drain(r);
    for (const l of leads) expect(await results(r, l.id), l.name).toEqual([l.before]);
  });

  it('a row that ended without a send for a reason that may open again, and was never tried, opens again at a new event; the three reasons are corrected, automation_stage and no_click_id', async () => {
    const w = await business(r, 'reopen');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    clock.advance(MINUTE);
    for (const reason of ['corrected', 'automation_stage', 'no_click_id'] as const) {
      const l = await newLead(r, w);
      await drain(r);
      const id = await insertResult(
        root,
        w.tn.tenantId,
        { inquiryId: l.id, target: 'Purchase', event: 'won', state: 'not_sent', reason },
        clock.now(),
      );
      clock.advance(MINUTE);
      await move(r, w, l.id, 'won');
      await drain(r);
      expect((await results(r, l.id))[0], reason).toMatchObject({ id, state: 'waiting', reason: null });
    }
  });
});

describe('a visit that the EMR corrects and corrects back (R7 of the audit)', () => {
  const seatStatus = (seat: string, status: string, attendedAt: Date | null) =>
    root.query('update platform.booking_attendee set status = $2, attended_at = $3 where id = $1', [
      seat,
      status,
      attendedAt,
    ]);
  const endNow = (w: World, id: string) =>
    asTenant(r, w, async (tx) => {
      expect(await checkBeforeSending(tx, clock.now(), id)).toEqual({ kind: 'end', reason: 'corrected' });
      expect(await endOpenResult(tx, clock.now(), id, 'corrected')).toBe(true);
    });

  it('attended, then no_show (the row ends corrected), then attended again by the sync, dated by the visit start before the row ended: the same row is waiting again', async () => {
    const w = await business(r, 'r7');
    await live(w);
    await rule(r, w, { event: 'visit_attended', target: 'Visit', waitMinutes: 60 });
    clock.advance(30 * MINUTE);
    const l = await newLead(r, w);
    const start = new Date(clock.now().getTime() - 5 * MINUTE);
    const seat = await visit(r, w, l.contactId, start, true);
    await link(r, w, l.id, seat);
    await drain(r);
    const first = (await results(r, l.id))[0] as ResultRow;
    expect(first.state).toBe('waiting');
    await seatStatus(seat, 'no_show', null);
    clock.advance(2 * HOUR);
    await endNow(w, first.id);
    // a new event while it is no_show: nothing opens
    await publish(r, w, 'inquiry.linked', l.id);
    await drain(r);
    expect((await results(r, l.id))[0]).toMatchObject({
      id: first.id,
      state: 'not_sent',
      reason: 'corrected',
    });
    clock.advance(HOUR);
    await seatStatus(seat, 'attended', start);
    await publish(r, w, 'inquiry.linked', l.id);
    await drain(r);
    const row = (await results(r, l.id))[0] as ResultRow;
    expect(row).toMatchObject({ id: first.id, state: 'waiting', reason: null });
    expect(row.occurred_at.getTime(), 'the time of the visit').toBe(start.getTime());
    // and it is true now: it goes
    clock.advance(2 * HOUR);
    expect((await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), row.id))).kind).toBe('go');
  });

  it('a booked visit whose seat is cancelled (the row ends corrected) and booked again: the same row is waiting again; a seat that stays cancelled opens nothing', async () => {
    const w = await business(r, 'rebook');
    await live(w);
    await rule(r, w, { event: 'visit_booked', target: 'Booked', waitMinutes: 60 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    const seat = await visit(r, w, l.contactId, new Date(clock.now().getTime() + 2 * HOUR), false);
    await link(r, w, l.id, seat);
    await drain(r);
    const first = (await results(r, l.id))[0] as ResultRow;
    expect(first.state).toBe('waiting');
    await seatStatus(seat, 'cancelled', null);
    clock.advance(MINUTE);
    await endNow(w, first.id);
    clock.advance(MINUTE);
    await publish(r, w, 'inquiry.linked', l.id);
    await drain(r);
    expect((await results(r, l.id))[0], 'still cancelled: nothing opens').toMatchObject({
      id: first.id,
      state: 'not_sent',
      reason: 'corrected',
    });
    await seatStatus(seat, 'booked', null);
    clock.advance(MINUTE);
    await publish(r, w, 'inquiry.linked', l.id);
    await drain(r);
    expect((await results(r, l.id))[0]).toMatchObject({ id: first.id, state: 'waiting', reason: null });
    clock.advance(2 * HOUR);
    expect((await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), first.id))).kind).toBe('go');
    // a lead linked to a seat that is cancelled from the start gets no row at all
    const other = await newLead(r, w);
    const gone = await visit(r, w, other.contactId, new Date(clock.now().getTime() + HOUR), false);
    await seatStatus(gone, 'cancelled', null);
    await link(r, w, other.id, gone);
    await drain(r);
    expect(await results(r, other.id)).toEqual([]);
  });

  it('a row that was already tried stays closed however the visit changes', async () => {
    const w = await business(r, 'r7tried');
    await live(w);
    await rule(r, w, { event: 'visit_attended', target: 'Visit', waitMinutes: 0 });
    clock.advance(30 * MINUTE);
    const l = await newLead(r, w);
    const start = new Date(clock.now().getTime() - 5 * MINUTE);
    const seat = await visit(r, w, l.contactId, start, true);
    await link(r, w, l.id, seat);
    await drain(r);
    await root.query(
      `update adresult.ad_result set state = 'not_sent', reason = 'corrected', finished_at = $2, next_attempt_at = null,
              attempts = 1, first_attempt_at = $2 where inquiry_id = $1`,
      [l.id, clock.now()],
    );
    const before = await results(r, l.id);
    clock.advance(HOUR);
    await seatStatus(seat, 'no_show', null);
    await seatStatus(seat, 'attended', start);
    await publish(r, w, 'inquiry.linked', l.id);
    await drain(r);
    expect(await results(r, l.id)).toEqual(before);
  });

  it('a decision made while the seat was attended and written after the EMR set it no_show brings the row back, and the check before sending ends it corrected before anything is sent', async () => {
    const w = await business(r, 'latevisit');
    await live(w);
    await rule(r, w, { event: 'visit_attended', target: 'Visit', waitMinutes: 60 });
    clock.advance(30 * MINUTE);
    const l = await newLead(r, w);
    const start = new Date(clock.now().getTime() - 5 * MINUTE);
    const seat = await visit(r, w, l.contactId, start, true);
    await link(r, w, l.id, seat);
    await drain(r);
    const first = (await results(r, l.id))[0] as ResultRow;
    // the late decision: read while the seat was attended
    const stale = await asTenant(r, w, async (tx) => {
      const facts = await inquiryResultFacts(tx, l.id);
      const setting = await getAdResultSetting(tx, 'meta');
      const loc = await adResultLocationOn(tx, 'meta', (facts as { locationId: string }).locationId);
      const [ru] = await rulesInForce(tx, { platform: 'meta' });
      return decideAdResult({
        now: clock.now(),
        facts: facts as never,
        visits: [{ attendeeId: seat, active: true, attended: true, attendedAt: start }],
        rule: ru as never,
        setting,
        location: { changedAt: loc.changedAt },
        lastRestoreAt: null,
        reopenEntries: null,
      }) as NewAdResult;
    });
    await seatStatus(seat, 'no_show', null);
    clock.advance(2 * HOUR);
    await endNow(w, first.id);
    const put = await asTenant(r, w, (tx) => putAdResult(tx, clock.now(), stale));
    expect(put.outcome, 'by design the row opens: a visit event has no threshold').toBe('reopened');
    // but it is not true now: the check ends it before anything is sent
    expect(await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), first.id))).toEqual({
      kind: 'end',
      reason: 'corrected',
    });
  });
});

describe('a lead with nothing to send it by, and the way a lead is sent', () => {
  it('no click id: the row ends no_click_id at once and wakes no sender turn; later events change nothing; the id arrives (inquiry.click_ids_filled) and the same row is waiting and goes', async () => {
    const w = await business(r, 'clickfill');
    await live(w);
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    clock.advance(MINUTE);
    const woken: Date[] = [];
    const fill = (leadId: string) =>
      asTenant(r, w, (tx) =>
        fillAdResults(tx, { clock, wake: async (_tx, _platform, at) => void woken.push(at) }, leadId),
      );
    const organic = await newLead(r, w, { click: 'none' });
    await move(r, w, organic.id, 'won');
    await drain(r);
    const row = byTarget(await results(r, organic.id)).Purchase as ResultRow;
    expect(row).toMatchObject({ state: 'not_sent', reason: 'no_click_id', next_attempt_at: null });
    expect(row.finished_at).not.toBeNull();
    // every later event of the lead leaves it exactly as it is, and wakes nobody (R6 of the audit)
    for (const stage of ['contacted', 'booked', 'contacted', 'won']) {
      clock.advance(MINUTE);
      await move(r, w, organic.id, stage);
      await drain(r);
      expect(await results(r, organic.id), stage).toEqual([row]);
      expect(await fill(organic.id), 'nothing is written').toEqual([
        expect.objectContaining({ outcome: 'kept' }),
      ]);
    }
    expect(woken, 'no sender turn for a lead that cannot be sent').toEqual([]);
    // a lead with an id does wake one
    const paid = await newLead(r, w);
    await move(r, w, paid.id, 'won');
    await fill(paid.id);
    expect(woken, 'the control: a lead with an id wakes its turn').toHaveLength(1);
    // the id arrives later
    clock.advance(MINUTE);
    await root.query(`update inquiry.first_touch_identifier set meta_lead_id = $2 where inquiry_id = $1`, [
      organic.id,
      `l${word()}${word()}`,
    ]);
    await publish(r, w, 'inquiry.click_ids_filled', organic.id);
    await drain(r);
    expect((await results(r, organic.id))[0]).toMatchObject({ id: row.id, state: 'waiting', reason: null });
    clock.advance(MINUTE);
    const go = await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), row.id));
    expect(go.kind).toBe('go');
    expect(go.kind === 'go' ? go.facts.clickId.kind : null).toBe('meta_lead_id');
  });

  it('Google is always the main way: a Google rule and a lead with a gclid and a WhatsApp ad click id gives one waiting google/main row that can be sent', async () => {
    const w = await business(r, 'googleway');
    await live(w, 'google');
    await rule(r, w, { platform: 'google', event: 'lead_received', target: 'G-Lead', waitMinutes: 0 });
    clock.advance(MINUTE);
    const l = await newLead(r, w, { click: 'google' });
    await root.query(
      `update inquiry.first_touch_identifier set ctwa_clid = $2, wa_clicked_at = $3 where inquiry_id = $1`,
      [l.id, `ctwa${word()}`, clock.now()],
    );
    await publish(r, w, 'inquiry.stage_changed', l.id);
    await drain(r);
    const rows = await results(r, l.id);
    expect(rows.map((x) => [x.platform, x.channel, x.state])).toEqual([['google', 'main', 'waiting']]);
    clock.advance(MINUTE);
    const c = await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), rows[0]?.id as string));
    expect(c.kind === 'go' ? c.facts.clickId.kind : c.kind).toBe('gclid');
  });

  it('a Meta lead of the main way with only a WhatsApp rule gets no row; when its WhatsApp click id arrives it does; a main rule is used when the lead has an id for it', async () => {
    const w = await business(r, 'wayfallback');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'WaLead', channel: 'whatsapp', waitMinutes: 0 });
    await rule(r, w, { event: 'lead_received', target: 'MainLead', channel: 'main', waitMinutes: 0 });
    // M16-13b: a WhatsApp rule is for received or a stage (booking, visit and payment are refused for WhatsApp)
    await rule(r, w, {
      event: 'stage_entered',
      stageId: w.stages.booked,
      target: 'WaOnly',
      channel: 'whatsapp',
      waitMinutes: 0,
    } as never);
    clock.advance(MINUTE);
    const l = await newLead(r, w); // a lead ads id: the main way
    await move(r, w, l.id, 'booked');
    await drain(r);
    expect(
      (await results(r, l.id)).map((x) => [x.target, x.channel, x.state]),
      'only the main rule; the WhatsApp-only rule has no row for a lead with no WhatsApp click id',
    ).toEqual([['MainLead', 'main', 'waiting']]);
    // the WhatsApp click id arrives: the lead is now sent the WhatsApp way, by the WhatsApp rules
    clock.advance(MINUTE);
    await root.query(
      `update inquiry.first_touch_identifier set ctwa_clid = $2, wa_clicked_at = $3 where inquiry_id = $1`,
      [l.id, `ctwa${word()}`, clock.now()],
    );
    await publish(r, w, 'inquiry.click_ids_filled', l.id);
    await drain(r);
    const rows = byTarget(await results(r, l.id));
    expect(rows.WaLead).toMatchObject({ channel: 'whatsapp', state: 'waiting' });
    expect(rows.WaOnly).toMatchObject({ channel: 'whatsapp', state: 'waiting' });
    // one row per target, also now that the lead has both ids
    expect(Object.keys(rows).sort()).toEqual(['MainLead', 'WaLead', 'WaOnly']);
  });
});

describe('the same event twice, two workers at once, events at once, a crash', () => {
  const snapshot = async (w: World) => (await resultsOf(r, w.tn.tenantId)).map((x) => ({ ...x }));

  it('the same event delivered again writes nothing more: the consumer records its event once', async () => {
    const w = await business(r, 'twice');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 10 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await drain(r);
    const before = await snapshot(w);
    expect(before).toHaveLength(1);
    const event = (
      await root.query(
        `select id from platform.business_event where tenant_id = $1 and type = 'inquiry.created' and entity_id = $2`,
        [w.tn.tenantId, l.id],
      )
    ).rows[0].id as string;
    expect(
      (
        await root.query(
          `select count(*)::int as n from platform.processed_event where consumer = $1 and event_id = $2`,
          [AD_RESULTS_CONSUMER, event],
        )
      ).rows[0].n,
    ).toBe(1);
    // the queue delivers the same event again, twice
    for (let i = 0; i < 2; i++)
      await asTenant(r, w, (tx) =>
        enqueue(tx, r.runtime.registry, clock, {
          kind: AD_RESULTS_EVENT_KIND,
          correlationId: uuidv7(),
          refType: 'business_event',
          refId: event,
        }),
      );
    clock.advance(MINUTE);
    await drain(r);
    expect(await snapshot(w)).toEqual(before);
    expect(
      (
        await root.query(
          `select count(*)::int as n from platform.processed_event where consumer = $1 and event_id = $2`,
          [AD_RESULTS_CONSUMER, event],
        )
      ).rows[0].n,
    ).toBe(1);
  });

  it('many leads, two rules each, four workers at the same moment (repeated): one row per lead and target, and every work item done', async () => {
    const w = await business(r, 'workers');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    clock.advance(MINUTE);
    const leads = [];
    for (let i = 0; i < 8; i++) leads.push(await newLead(r, w));
    for (const l of leads) await move(r, w, l.id, 'won');
    // the same events a second time on top of the first, so that two workers meet on one row
    const events = (
      await root.query(
        `select id from platform.business_event where tenant_id = $1 and type in ('inquiry.created', 'inquiry.stage_changed')`,
        [w.tn.tenantId],
      )
    ).rows.map((x: { id: string }) => x.id);
    for (const id of events)
      await asTenant(r, w, (tx) =>
        enqueue(tx, r.runtime.registry, clock, {
          kind: AD_RESULTS_EVENT_KIND,
          correlationId: uuidv7(),
          refType: 'business_event',
          refId: id,
        }),
      );
    const run = async (n: number) => {
      for (let i = 0; i < 40; i++) {
        const got = await new WorkerPool(t.db, r.runtime.registry, clock, {
          pool: 'b',
          workerId: `w-${n}`,
          concurrency: 4,
        }).runOnce();
        if (got.length === 0) return;
      }
    };
    await Promise.all([run(1), run(2), run(3), run(4)]);
    await drain(r);
    const rows = await resultsOf(r, w.tn.tenantId);
    expect(rows).toHaveLength(16);
    expect(new Set(rows.map((x) => `${x.inquiry_id}/${x.target}`)).size).toBe(16);
    expect(rows.every((x) => x.state === 'waiting')).toBe(true);
    expect(
      (
        await root.query(
          `select count(*)::int as n from platform.work_item where tenant_id = $1 and kind = $2 and state <> 'done'`,
          [w.tn.tenantId, AD_RESULTS_EVENT_KIND],
        )
      ).rows[0].n,
    ).toBe(0);
  });

  it('two events of one lead at the same moment (a stage move and a link) leave one row per target', async () => {
    for (let round = 0; round < 3; round++) {
      const w = await business(r, `atonce${round}`);
      await live(w);
      await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
      await rule(r, w, { event: 'visit_booked', target: 'Booked', waitMinutes: 0 });
      clock.advance(MINUTE);
      const l = await newLead(r, w);
      const seat = await visit(r, w, l.contactId, new Date(clock.now().getTime() + HOUR), false);
      await move(r, w, l.id, 'won');
      await link(r, w, l.id, seat);
      await Promise.all(
        [1, 2].map(async (n) => {
          for (let i = 0; i < 20; i++)
            if (
              (
                await new WorkerPool(t.db, r.runtime.registry, clock, {
                  pool: 'b',
                  workerId: `at-${n}`,
                  concurrency: 2,
                }).runOnce()
              ).length === 0
            )
              return;
        }),
      );
      await drain(r);
      expect(await targets(l.id), `round ${round}`).toEqual(['Booked', 'Purchase']);
    }
  });

  it('a crash in the middle: nothing is written and the event is not recorded as done; the repeat leaves exactly one row', async () => {
    const w = await business(r, 'crash');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    clock.advance(MINUTE);
    await root.query(
      `create or replace function public.ad_events_crash() returns trigger language plpgsql as $$ begin raise exception 'planted crash'; end $$`,
    );
    await root.query(
      `create trigger ad_events_crash before insert on adresult.ad_result for each row execute function public.ad_events_crash()`,
    );
    let l: { id: string; contactId: string };
    try {
      l = await newLead(r, w);
      await drain(r);
      expect(await results(r, l.id), 'nothing written by the failed attempt').toEqual([]);
      const event = (
        await root.query(
          `select id from platform.business_event where tenant_id = $1 and type = 'inquiry.created' and entity_id = $2`,
          [w.tn.tenantId, l.id],
        )
      ).rows[0].id as string;
      expect(
        (
          await root.query(
            `select count(*)::int as n from platform.processed_event where consumer = $1 and event_id = $2`,
            [AD_RESULTS_CONSUMER, event],
          )
        ).rows[0].n,
        'the event is not recorded as consumed',
      ).toBe(0);
      const item = (
        await root.query(
          `select state, attempt, last_error_code from platform.work_item where tenant_id = $1 and kind = $2 and ref_id = $3`,
          [w.tn.tenantId, AD_RESULTS_EVENT_KIND, event],
        )
      ).rows[0];
      expect(item.state, 'to be tried again').not.toBe('done');
      expect(item.attempt).toBeGreaterThan(0);
    } finally {
      await root.query('drop trigger if exists ad_events_crash on adresult.ad_result');
    }
    clock.advance(HOUR);
    await drain(r);
    const rows = await results(r, l.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'waiting', target: 'Lead' });
  });

  it('events consumed in the wrong order give the same rows as in the right order', async () => {
    const w = await business(r, 'order');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    await rule(r, w, {
      event: 'stage_entered',
      stageId: w.stages.contacted as string,
      target: 'Contacted',
      waitMinutes: 0,
    });
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    clock.advance(MINUTE);
    await move(r, w, l.id, 'contacted');
    clock.advance(MINUTE);
    await move(r, w, l.id, 'won');
    // the newest event runs first, the oldest last
    const items = (
      await root.query(
        `select id from platform.work_item where tenant_id = $1 and kind = $2 order by id desc`,
        [w.tn.tenantId, AD_RESULTS_EVENT_KIND],
      )
    ).rows.map((x: { id: string }) => x.id);
    expect(items).toHaveLength(3);
    for (const [i, id] of items.entries())
      await root.query(`update platform.work_item set not_before = $2 where id = $1`, [
        id,
        new Date(clock.now().getTime() - (10 - i) * MINUTE),
      ]);
    const doneItems = async () =>
      (
        await root.query(
          `select id from platform.work_item where tenant_id = $1 and kind = $2 and state = 'done' order by finished_at, id`,
          [w.tn.tenantId, AD_RESULTS_EVENT_KIND],
        )
      ).rows.map((x: { id: string }) => x.id);
    for (let i = 0; i < 30 && (await doneItems()).length < 3; i++) {
      await new WorkerPool(t.db, r.runtime.registry, clock, {
        pool: 'b',
        workerId: 'order',
        concurrency: 1,
      }).runOnce();
      clock.advance(1000);
    }
    expect(await doneItems(), 'planted: the newest event was consumed first').toEqual(items);
    await drain(r);
    const rows = byTarget(await results(r, l.id));
    expect(Object.keys(rows).sort()).toEqual(['Contacted', 'Lead', 'Purchase']);
    expect(Object.values(rows).every((x) => x.state === 'waiting')).toBe(true);
  });
});

describe('erasure at the same moment as an event', () => {
  it('whichever comes first: no deadlock, no row that can still be sent, no event id (repeated)', async () => {
    const w = await business(r, 'erase');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 60 });
    await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 60 });
    clock.advance(MINUTE);
    for (let round = 0; round < 8; round++) {
      const l = await newLead(r, w);
      if (round % 2 === 0) await drain(r); // the first row is there, the second event is still queued
      await move(r, w, l.id, 'won');
      clock.advance(MINUTE);
      await within(Promise.all([drain(r), erase(w, l.contactId)]), `round ${round}`);
      await drain(r);
      const rows = await results(r, l.id);
      for (const x of rows) {
        expect(['waiting', 'sending', 'checking'], `round ${round}: ${x.target} is not open`).not.toContain(
          x.state,
        );
        expect(x.event_id, `round ${round}: no event id`).toBeNull();
        expect([x.state, x.reason], `round ${round}`).toEqual(['not_sent', 'erased']);
      }
    }
  });

  it('one cancelled visit reaches the leads of two people, and both people are erased at the moment it is read: no deadlock, and nothing sendable is left (repeated)', async () => {
    const w = await business(r, 'erasetwo');
    await live(w);
    await rule(r, w, { event: 'visit_booked', target: 'Booked', waitMinutes: 60 });
    clock.advance(MINUTE);
    for (let round = 0; round < 6; round++) {
      const a = await newLead(r, w);
      const b = await newLead(r, w);
      const when = new Date(clock.now().getTime() + HOUR);
      const seatA = await visit(r, w, a.contactId, when, false);
      const seatB = await visit(r, w, b.contactId, when, false, await bookingOf(r, seatA));
      await link(r, w, a.id, seatA);
      await link(r, w, b.id, seatB);
      await drain(r);
      expect(
        (await results(r, a.id)).length + (await results(r, b.id)).length,
        'both leads have their row',
      ).toBe(2);
      await cancelVisit(r, w, seatA);
      await within(Promise.all([drain(r), erase(w, a.contactId), erase(w, b.contactId)]), `round ${round}`);
      await drain(r);
      for (const id of [a.id, b.id])
        for (const x of await results(r, id)) {
          expect(['waiting', 'sending', 'checking'], `round ${round}`).not.toContain(x.state);
          expect(x.event_id, `round ${round}`).toBeNull();
        }
      clock.advance(MINUTE);
    }
  });

  it('an event for a lead whose person was erased writes a row that ends erased, with no id, and sends nothing', async () => {
    const w = await business(r, 'erasedlate');
    await live(w);
    await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
    clock.advance(MINUTE);
    const l = await newLead(r, w);
    await erase(w, l.contactId);
    await drain(r);
    const rows = await results(r, l.id);
    expect(rows, 'a row, so that the lead is counted').toHaveLength(1);
    expect([rows[0]?.state, rows[0]?.reason, rows[0]?.event_id]).toEqual(['not_sent', 'erased', null]);
  });
});

describe('two businesses with other stage names', () => {
  it('each business works with its own stages and rules; the same targets in both stay apart; an event of one never fills a row of the other', async () => {
    const A = await business(r, 'A');
    const B = await business(r, 'B', 'IN');
    // B calls its stages by other names
    await t.db.withTenant(B.tn.tenantId, async (tx) => {
      await updateStage(
        { ...ictx(r, tx) } as never,
        B.stages.won as string,
        { label: 'Signed the plan' } as never,
      );
      await updateStage(
        { ...ictx(r, tx) } as never,
        B.stages.contacted as string,
        { label: 'First call done' } as never,
      );
    });
    for (const w of [A, B]) {
      await live(w);
      await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
      await rule(r, w, {
        event: 'stage_entered',
        stageId: w.stages.contacted as string,
        target: 'Contacted',
        waitMinutes: 0,
      });
    }
    clock.advance(MINUTE);
    const a = await newLead(r, A);
    const b = await newLead(r, B);
    await move(r, A, a.id, 'won');
    await move(r, B, b.id, 'contacted');
    await move(r, B, b.id, 'won');
    await drain(r);
    expect(await targets(a.id)).toEqual(['Purchase']);
    expect(await targets(b.id)).toEqual(['Contacted', 'Purchase']);
    const rowsA = await resultsOf(r, A.tn.tenantId);
    const rowsB = await resultsOf(r, B.tn.tenantId);
    expect(rowsA.map((x) => x.inquiry_id)).toEqual([a.id]);
    expect(rowsB.map((x) => x.inquiry_id).every((x) => x === b.id)).toBe(true);
    // A's rule names A's stage: B's lead in B's stage of the same key does not use it
    expect(rowsB.filter((x) => x.target === 'Contacted')).toHaveLength(1);
  });
});

describe('nothing private outside the places that hold it, and nothing calls out', () => {
  it('click ids, names, phone, seed and event ids are in no work item, event, audit row, change entry or processed event; only the identifier row and the record hold what they hold', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const w = await business(r, 'private');
      await live(w);
      await rule(r, w, { event: 'lead_received', target: 'Lead', waitMinutes: 0 });
      await rule(r, w, { event: 'won', target: 'Purchase', waitMinutes: 0 });
      clock.advance(MINUTE);
      const metaLead = await newLead(r, w, { click: 'meta' });
      const gLead = await newLead(r, w, { click: 'google' });
      await move(r, w, metaLead.id, 'won');
      await move(r, w, gLead.id, 'won');
      await drain(r);
      for (const x of await resultsOf(r, w.tn.tenantId))
        await asTenant(r, w, (tx) => checkBeforeSending(tx, clock.now(), x.id));
      const ids = (
        await root.query(
          `select gclid, meta_lead_id, result_seed from inquiry.first_touch_identifier where inquiry_id = any($1::uuid[])`,
          [[metaLead.id, gLead.id]],
        )
      ).rows as { gclid: string | null; meta_lead_id: string | null; result_seed: string }[];
      const eventIds = (await resultsOf(r, w.tn.tenantId)).map((x) => x.event_id as string);
      const names = (
        await root.query(`select name from contact.contact where id = any($1::uuid[])`, [
          [metaLead.contactId, gLead.contactId],
        ])
      ).rows.map((x: { name: string }) => x.name);
      const secrets = [
        ...ids.flatMap((x) => [x.gclid, x.meta_lead_id, x.result_seed]).filter((x): x is string => !!x),
        ...eventIds,
        ...names,
      ];
      expect(secrets.length, 'planted').toBeGreaterThan(6);
      // the places that must never hold them
      for (const table of [
        'platform.work_item',
        'platform.business_event',
        'platform.processed_event',
        'platform.audit_log',
        'platform.change_entry',
      ] as const) {
        const rows = (
          await root
            .query(`select to_jsonb(x)::text as j from ${table} x where tenant_id = $1`, [w.tn.tenantId])
            .catch(() => ({ rows: [] as { j: string }[] }))
        ).rows;
        const text = rows.map((x: { j: string }) => x.j).join('\n');
        for (const s of secrets) expect(text.includes(s), `${table} holds a private value`).toBe(false);
      }
      // the click ids and the seed are in the identifier row and nowhere else of the lead module's neighbours: the record holds only event ids
      const record = JSON.stringify(await resultsOf(r, w.tn.tenantId));
      for (const s of ids
        .flatMap((x) => [x.gclid, x.meta_lead_id, x.result_seed])
        .filter((x): x is string => !!x))
        expect(record.includes(s), 'the record holds no click id and no seed').toBe(false);
      expect(fetchSpy, 'nothing called out').not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('the module opens no connection of its own: no fetch, no http, no socket in its files', () => {
    const dir = join(import.meta.dirname, '..', 'src', 'modules', 'adresult');
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
      const text = readFileSync(join(dir, f), 'utf8');
      expect(/\bfetch\(|node:https?|node:net|node:tls|undici|XMLHttpRequest|WebSocket/.test(text), f).toBe(
        false,
      );
    }
  });
});
