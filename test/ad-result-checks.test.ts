// M16-11b part 2: everything read again just before a result is sent (plan 4.5). A waiting row is made the way the product makes it
// (a lead, the consumer), then one thing changes and `checkBeforeSending` must say what happens, in the plan's order:
//   erased, restored, switched off, before live, opted out (or "cannot be read": nothing sent, try again), corrected, too old,
//   no click id; a business in maintenance holds, a row that is not open is gone; when all is well it goes with its facts.
// Real PostgreSQL 18, synthetic data, time from the TestClock.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AD_RESULT_LIMITS,
  type AdPlatform,
  checkBeforeSending,
  chooseClickId,
  endOpenResult,
  removeAdRule,
  type SendCheck,
  setAdResultLocation,
  stillGoes,
} from '../src/modules/adresult/index.ts';
import { placeContactHold, releaseContactHold } from '../src/modules/contact/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import {
  actx,
  asTenant,
  business,
  DAY,
  drain,
  HOUR,
  MINUTE,
  rig as makeRig,
  mode,
  move,
  newLead,
  type Rig,
  results,
  rule,
  type World,
  word,
} from './support/ad-events.ts';
import { ctxOf, say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';

const clock = new TestClock('2032-07-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: Rig;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 6 });
  root = await t.raw('postgres');
  r = makeRig(t, root, clock);
}, 120_000);
afterAll(async () => t?.dispose());

const sharing = () => ({ t: r.t, clock: r.clock, registry: r.runtime.registry });

interface Ready {
  w: World;
  leadId: string;
  contactId: string;
  rowId: string;
  ruleId: string;
}
/**
 * A business that is live with one rule and one lead whose result is waiting. `event` decides the rule; `click` the id of the lead.
 */
async function ready(
  label: string,
  o: {
    platform?: AdPlatform;
    event?: 'lead_received' | 'won';
    click?: 'none' | 'meta' | 'google';
    wait?: number;
    clickedAt?: Date;
  } = {},
): Promise<Ready> {
  const platform = o.platform ?? 'meta';
  const w = await business(r, label);
  await mode(r, w, platform, 'live');
  clock.advance(MINUTE);
  const ru = await rule(r, w, {
    platform,
    event: o.event ?? 'lead_received',
    target: platform === 'meta' ? 'Lead' : `Conversion ${label}`,
    waitMinutes: o.wait ?? 0,
  });
  clock.advance(MINUTE);
  // made with the id of its platform, so that the consumer writes a waiting row; the id is taken away or swapped afterwards (a lead
  // without an id gets no waiting row from the consumer any more)
  const native = platform === 'meta' ? 'meta' : 'google';
  const l = await newLead(r, w, { click: native, ...(o.clickedAt ? { clickedAt: o.clickedAt } : {}) });
  if (o.event === 'won') await move(r, w, l.id, 'won');
  await drain(r);
  const rows = await results(r, l.id);
  expect(rows, 'the fixture has one waiting row').toHaveLength(1);
  expect(rows[0]?.state).toBe('waiting');
  if (o.click === 'none' || (o.click && o.click !== native))
    await root.query(
      `update inquiry.first_touch_identifier set meta_lead_id = null, gclid = $2, clicked_at = $3 where inquiry_id = $1`,
      [l.id, o.click === 'none' ? null : `Cj0swapped${word()}`, o.click === 'none' ? null : clock.now()],
    );
  clock.advance(MINUTE);
  return { w, leadId: l.id, contactId: l.contactId, rowId: rows[0]?.id as string, ruleId: ru.id };
}
const check = (x: Ready, deps?: Parameters<typeof checkBeforeSending>[3]): Promise<SendCheck> =>
  asTenant(r, x.w, (tx) => checkBeforeSending(tx, clock.now(), x.rowId, deps));
const rowOf = async (x: Ready) => (await results(r, x.leadId))[0];

describe('a result that is all right goes, with what the message needs', () => {
  it('Meta: the lead ads id is the way; Google: the gclid; the rule, the mode and the answer to sharing come with it', async () => {
    const m = await ready('gometa');
    const got = await check(m);
    expect(got.kind).toBe('go');
    if (got.kind !== 'go') return;
    expect(got.facts).toMatchObject({
      mode: 'live',
      contactId: m.contactId,
      sharing: 'none',
      clickId: { kind: 'meta_lead_id' },
      rule: { id: m.ruleId, target: 'Lead' },
      result: { id: m.rowId },
    });
    expect(got.facts.eventId).toBe((await rowOf(m))?.event_id);
    const g = await ready('gogoogle', { platform: 'google' });
    const gg = await check(g);
    expect(gg.kind === 'go' ? gg.facts.clickId.kind : gg.kind).toBe('gclid');
    // a check changes nothing
    expect((await rowOf(m))?.state).toBe('waiting');
    // an answer "yes" is carried as it is
    await say(sharing(), m.w.tn, m.contactId, 'yes');
    const yes = await check(m);
    expect(yes.kind === 'go' ? yes.facts.sharing : yes.kind).toBe('yes');
  });
});

describe('what ends the row, each with its reason', () => {
  it('erased: no seed any more (the person is erased) ends erased', async () => {
    const x = await ready('erased');
    await root.query('delete from inquiry.first_touch_identifier where inquiry_id = $1', [x.leadId]);
    expect(await check(x)).toEqual({ kind: 'end', reason: 'erased' });
  });

  it('restored: it happened before the last restore of the business', async () => {
    const x = await ready('restored');
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      x.w.tn.tenantId,
      clock.now(),
    ]);
    expect(await check(x)).toEqual({ kind: 'end', reason: 'restored' });
  });

  it('switched off: mode off, the Location off, the rule removed; a rule removed and added again by the same target still sends once', async () => {
    const a = await ready('offmode');
    await mode(r, a.w, 'meta', 'off');
    expect(await check(a)).toEqual({ kind: 'end', reason: 'switched_off' });

    const b = await ready('offloc');
    await asTenant(r, b.w, (tx) => setAdResultLocation(actx(r, tx), 'meta', b.w.locationId, false));
    expect(await check(b)).toEqual({ kind: 'end', reason: 'switched_off' });

    const c = await ready('offrule');
    await asTenant(r, c.w, (tx) => removeAdRule(actx(r, tx), c.ruleId));
    expect(await check(c)).toEqual({ kind: 'end', reason: 'switched_off' });
    // removed and added again with the same platform, event and target: found by target, so it still goes - once
    clock.advance(MINUTE);
    await rule(r, c.w, { event: 'lead_received', target: 'Lead' });
    expect((await check(c)).kind).toBe('go');
    expect(await results(r, c.leadId)).toHaveLength(1);

    // a rule of another event or target is not this row's rule
    const d = await ready('othertarget');
    await asTenant(r, d.w, (tx) => removeAdRule(actx(r, tx), d.ruleId));
    await rule(r, d.w, { event: 'lead_received', target: 'Purchase' });
    expect(await check(d)).toEqual({ kind: 'end', reason: 'switched_off' });
  });

  it('before live: the moment of going live is later than what happened', async () => {
    const x = await ready('beforelive');
    await root.query('update adresult.setting set live_since = $2 where tenant_id = $1 and platform = $3', [
      x.w.tn.tenantId,
      new Date(clock.now().getTime() + HOUR),
      'meta',
    ]);
    expect(await check(x)).toEqual({ kind: 'end', reason: 'before_live' });
  });

  it('opted out: a "no", a retention hold, also with an earlier "yes"; released, it goes again', async () => {
    const a = await ready('optout');
    await say(sharing(), a.w.tn, a.contactId, 'yes', new Date(clock.now().getTime() - 10 * MINUTE));
    expect((await check(a)).kind).toBe('go');
    await say(sharing(), a.w.tn, a.contactId, 'no');
    expect(await check(a)).toEqual({ kind: 'end', reason: 'opted_out' });

    const b = await ready('hold');
    await say(sharing(), b.w.tn, b.contactId, 'yes', new Date(clock.now().getTime() - 10 * MINUTE));
    await asTenant(r, b.w, (tx) =>
      placeContactHold(ctxOf(sharing(), tx), b.contactId, { reason: 'dispute', reviewOn: '2040-01-01' }),
    );
    expect(await check(b)).toEqual({ kind: 'end', reason: 'opted_out' });
    await asTenant(r, b.w, (tx) => releaseContactHold(ctxOf(sharing(), tx), b.contactId, 'resolved'));
    expect((await check(b)).kind).toBe('go');
  });

  it('when the answer to sharing cannot be read: nothing is sent and the row stays open (retry); an unreadable answer is never "yes"', async () => {
    const x = await ready('unreadable');
    const boom = async () => {
      throw new Error('the answer cannot be read');
    };
    expect(await check(x, { sharing: boom })).toEqual({ kind: 'retry' });
    expect((await rowOf(x))?.state, 'the row is left as it was').toBe('waiting');
    // the same lead with an answer "no" that cannot be read at the moment: still no send
    await say(sharing(), x.w.tn, x.contactId, 'no');
    expect(await check(x, { sharing: boom })).toEqual({ kind: 'retry' });
    // readable again: the real answer decides
    expect(await check(x)).toEqual({ kind: 'end', reason: 'opted_out' });
  });

  it('corrected: a won result of a lead that is not won any more; a stage result of a lead that went back; one that went forward or was lost after it is kept', async () => {
    const won = await ready('corrwon', { event: 'won' });
    expect((await check(won)).kind).toBe('go');
    await move(r, won.w, won.leadId, 'contacted');
    expect(await check(won)).toEqual({ kind: 'end', reason: 'corrected' });

    const st = await ready('corrstage');
    await mode(r, st.w, 'meta', 'live');
    clock.advance(MINUTE);
    const ru = await rule(r, st.w, {
      event: 'stage_entered',
      stageId: st.w.stages.booked as string,
      target: 'Booked',
    });
    expect(ru.id).toBeTruthy();
    clock.advance(MINUTE);
    const lead = await newLead(r, st.w);
    await move(r, st.w, lead.id, 'booked');
    await drain(r);
    const rows = await results(r, lead.id);
    const booked = rows.find((x) => x.target === 'Booked');
    expect(booked?.state).toBe('waiting');
    const asBooked = { ...st, leadId: lead.id, rowId: booked?.id as string };
    clock.advance(MINUTE);
    expect((await check(asBooked)).kind).toBe('go');
    await move(r, st.w, lead.id, 'won'); // forward: still true
    expect((await check(asBooked)).kind).toBe('go');
    // back before the stage: no longer true
    await move(r, st.w, lead.id, 'contacted');
    expect(await check(asBooked)).toEqual({ kind: 'end', reason: 'corrected' });
  });

  it('too old for the platform: Meta after 7 days, Google only after 90; a click older than 90 days', async () => {
    const m = await ready('oldmeta', { wait: 0 });
    clock.advance(AD_RESULT_LIMITS.meta.eventMaxAgeMs - 5 * MINUTE);
    expect((await check(m)).kind, 'just inside').toBe('go');
    clock.advance(10 * MINUTE);
    expect(await check(m)).toEqual({ kind: 'end', reason: 'too_old' });

    const g = await ready('oldgoogle', { platform: 'google' });
    clock.advance(8 * DAY);
    expect((await check(g)).kind, 'Google counts a result for 90 days').toBe('go');
    clock.advance(AD_RESULT_LIMITS.google.eventMaxAgeMs);
    expect(await check(g)).toEqual({ kind: 'end', reason: 'too_old' });

    const click = await ready('oldclick', {
      platform: 'google',
      clickedAt: new Date(clock.now().getTime() - 100 * DAY),
    });
    expect(await check(click)).toEqual({ kind: 'end', reason: 'too_old' });
  });

  it('no click id: a lead without one ends no_click_id; with only a Google id a Meta result has none either', async () => {
    const x = await ready('noclick', { click: 'none' });
    expect(await check(x)).toEqual({ kind: 'end', reason: 'no_click_id' });
    const y = await ready('wrongid', { click: 'google' });
    expect(await check(y)).toEqual({ kind: 'end', reason: 'no_click_id' });
  });
});

describe("the order of the checks is the plan's", () => {
  it('everything wrong at once says erased; mended from the top, each next reason follows: restored, switched off, before live, opted out, corrected, too old, no click id', async () => {
    const x = await ready('order', { event: 'won', click: 'none' });
    await root.query('delete from inquiry.first_touch_identifier where inquiry_id = $1', [x.leadId]);
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      x.w.tn.tenantId,
      clock.now(),
    ]);
    await mode(r, x.w, 'meta', 'off');
    await say(sharing(), x.w.tn, x.contactId, 'no');
    await move(r, x.w, x.leadId, 'contacted');
    clock.advance(8 * DAY);
    expect(await check(x)).toEqual({ kind: 'end', reason: 'erased' });

    const y = await ready('order2', { event: 'won', click: 'none' });
    await say(sharing(), y.w.tn, y.contactId, 'no');
    await move(r, y.w, y.leadId, 'contacted');
    clock.advance(8 * DAY);
    await mode(r, y.w, 'meta', 'off');
    await root.query('update platform.tenant set last_restore_at = $2 where id = $1', [
      y.w.tn.tenantId,
      clock.now(),
    ]);
    expect(await check(y)).toEqual({ kind: 'end', reason: 'restored' });
    await root.query('update platform.tenant set last_restore_at = null where id = $1', [y.w.tn.tenantId]);
    expect(await check(y)).toEqual({ kind: 'end', reason: 'switched_off' });
    await mode(r, y.w, 'meta', 'live'); // the moment of going live is now: what happened before is before_live
    expect(await check(y)).toEqual({ kind: 'end', reason: 'before_live' });
    await root.query('update adresult.setting set live_since = $2 where tenant_id = $1 and platform = $3', [
      y.w.tn.tenantId,
      new Date(clock.now().getTime() - 30 * DAY),
      'meta',
    ]);
    expect(await check(y)).toEqual({ kind: 'end', reason: 'opted_out' });
    clock.advance(MINUTE);
    await say(sharing(), y.w.tn, y.contactId, 'yes');
    expect(await check(y)).toEqual({ kind: 'end', reason: 'corrected' });
    await move(r, y.w, y.leadId, 'won');
    expect(await check(y)).toEqual({ kind: 'end', reason: 'too_old' });
    const limits = { meta: { eventMaxAgeMs: 30 * DAY, clickMaxAgeMs: 90 * DAY } };
    expect(await check(y, { limits })).toEqual({ kind: 'end', reason: 'no_click_id' });
  });
});

describe('a business that does not run, and a row that is not open', () => {
  it('maintenance or moved out: hold, nothing is closed; running again, it goes', async () => {
    const x = await ready('hold2');
    await root.query(`update platform.tenant set mode = 'maintenance' where id = $1`, [x.w.tn.tenantId]);
    expect(await check(x)).toEqual({ kind: 'hold' });
    expect((await rowOf(x))?.state).toBe('waiting');
    await root.query(`update platform.tenant set mode = 'normal' where id = $1`, [x.w.tn.tenantId]);
    expect((await check(x)).kind).toBe('go');
    const target = await business(r, 'moveto');
    await root.query('update platform.tenant set moved_out_at = $2, moved_to = $3 where id = $1', [
      x.w.tn.tenantId,
      clock.now(),
      target.tn.tenantId,
    ]);
    expect(await check(x)).toEqual({ kind: 'hold' });
    await root.query('update platform.tenant set moved_out_at = null, moved_to = null where id = $1', [
      x.w.tn.tenantId,
    ]);
    expect((await check(x)).kind).toBe('go');
  });

  it('a row that is done or unknown is gone; a row of another business is gone for this one and goes for its own', async () => {
    const a = await ready('gonea');
    const b = await ready('goneb');
    expect(await asTenant(r, b.w, (tx) => checkBeforeSending(tx, clock.now(), a.rowId))).toEqual({
      kind: 'gone',
    });
    expect(await asTenant(r, a.w, (tx) => checkBeforeSending(tx, clock.now(), b.rowId))).toEqual({
      kind: 'gone',
    });
    expect((await check(a)).kind, 'its own business sees it').toBe('go');
    expect((await check(b)).kind).toBe('go');
    expect(
      await asTenant(r, a.w, (tx) =>
        checkBeforeSending(tx, clock.now(), '00000000-0000-7000-8000-000000000000'),
      ),
    ).toEqual({ kind: 'gone' });
    expect(await asTenant(r, a.w, (tx) => checkBeforeSending(tx, clock.now(), 'not-an-id'))).toEqual({
      kind: 'gone',
    });
    await asTenant(r, a.w, (tx) => endOpenResult(tx, clock.now(), a.rowId, 'switched_off'));
    expect(await check(a)).toEqual({ kind: 'gone' });
  });
});

describe('right before the request, and ending an open row', () => {
  it('stillGoes: true while all is as read; false after a "no", after switching off, in maintenance, or when the mode changed', async () => {
    const x = await ready('still');
    const got = await check(x);
    if (got.kind !== 'go') throw new Error('fixture');
    const again = () => asTenant(r, x.w, (tx) => stillGoes(tx, got.facts));
    expect(await again()).toBe(true);
    expect(await asTenant(r, x.w, (tx) => stillGoes(tx, got.facts, { sharing: async () => 'no' }))).toBe(
      false,
    );
    expect(
      await asTenant(r, x.w, (tx) =>
        stillGoes(tx, got.facts, {
          sharing: async () => {
            throw new Error('unreadable');
          },
        }),
      ),
      'an answer that cannot be read is never yes',
    ).toBe(false);
    await root.query(`update platform.tenant set mode = 'maintenance' where id = $1`, [x.w.tn.tenantId]);
    expect(await again()).toBe(false);
    await root.query(`update platform.tenant set mode = 'normal' where id = $1`, [x.w.tn.tenantId]);
    expect(await again()).toBe(true);
    await mode(r, x.w, 'meta', 'test');
    expect(await again(), 'live became test: the facts are old').toBe(false);
    await mode(r, x.w, 'meta', 'off');
    expect(await again()).toBe(false);
  });

  it('endOpenResult ends only an open row (waiting or sending) and, with a turn, only that turn; a tried row is not touched', async () => {
    const x = await ready('end');
    expect(
      await asTenant(r, x.w, (tx) => endOpenResult(tx, clock.now(), x.rowId, 'corrected', { turn: 99 })),
    ).toBe(false);
    expect((await rowOf(x))?.state).toBe('waiting');
    expect(await asTenant(r, x.w, (tx) => endOpenResult(tx, clock.now(), x.rowId, 'corrected'))).toBe(true);
    expect(await rowOf(x)).toMatchObject({ state: 'not_sent', reason: 'corrected', next_attempt_at: null });
    expect(await asTenant(r, x.w, (tx) => endOpenResult(tx, clock.now(), x.rowId, 'opted_out'))).toBe(false);
    expect((await rowOf(x))?.reason, 'a row that has ended keeps its reason').toBe('corrected');
    // another business cannot end it
    const y = await ready('endother');
    expect(await asTenant(r, y.w, (tx) => endOpenResult(tx, clock.now(), x.rowId, 'opted_out'))).toBe(false);
    expect(await asTenant(r, y.w, (tx) => endOpenResult(tx, clock.now(), y.rowId, 'opted_out'))).toBe(true);
  });
});

describe('the id a platform counts a lead by', () => {
  const ids = (o: object) => ({
    gclid: null,
    gbraid: null,
    wbraid: null,
    fbclid: null,
    fbc: null,
    ctwaClid: null,
    metaLeadId: null,
    clickedAt: null,
    waClickedAt: null,
    ...o,
  });
  const at = new Date('2032-06-01T00:00:00Z');
  it('Meta: the lead ads id, then fbc, then one made from fbclid and the click time; WhatsApp: the ctwa click id; Google: gclid, gbraid, wbraid', () => {
    expect(chooseClickId('meta', 'main', ids({ metaLeadId: 'ml', fbc: 'fb.1.1.x', gclid: 'g' }))?.kind).toBe(
      'meta_lead_id',
    );
    // M16-13c: a website lead's Meta click only with the business's switch on
    const web = { phone: false, email: false, website: true };
    expect(chooseClickId('meta', 'main', ids({ fbc: 'fb.1.1.x', fbclid: 'x' }), web)).toMatchObject({
      kind: 'fbc',
      value: 'fb.1.1.x',
    });
    expect(chooseClickId('meta', 'main', ids({ fbclid: 'abc', clickedAt: at }), web)).toMatchObject({
      kind: 'fbc',
      value: `fb.1.${at.getTime()}.abc`,
    });
    expect(
      chooseClickId('meta', 'main', ids({ fbclid: 'abc' }), web),
      'no click time: no fbc can be made',
    ).toBeNull();
    expect(
      chooseClickId('meta', 'main', ids({ fbc: 'fb.1.1.x', fbclid: 'x', clickedAt: at })),
      'website leads switched off (the default): no fbc',
    ).toBeNull();
    expect(chooseClickId('meta', 'main', ids({ fbc: 'fb.1.1.x' }), { ...web, website: false })).toBeNull();
    expect(
      chooseClickId('meta', 'whatsapp', ids({ ctwaClid: 'w', metaLeadId: 'ml', waClickedAt: at })),
    ).toMatchObject({
      kind: 'ctwa_clid',
      value: 'w',
      clickedAt: at,
    });
    expect(chooseClickId('meta', 'whatsapp', ids({ metaLeadId: 'ml' }))).toBeNull();
    expect(chooseClickId('google', 'main', ids({ gclid: 'a', gbraid: 'b', wbraid: 'c' }))?.kind).toBe(
      'gclid',
    );
    expect(chooseClickId('google', 'main', ids({ gbraid: 'b', wbraid: 'c' }))?.kind).toBe('gbraid');
    expect(chooseClickId('google', 'main', ids({ wbraid: 'c' }))?.kind).toBe('wbraid');
    expect(chooseClickId('google', 'main', ids({ metaLeadId: 'ml', fbc: 'f' }))).toBeNull();
    expect(chooseClickId('google', 'whatsapp', ids({ gclid: 'a' }))).toBeNull();
    expect(chooseClickId('meta', 'main', null)).toBeNull();
  });
});

// the facts of a check are only in memory: the row itself and the logs hold no click id
describe('what a check leaves behind', () => {
  it('a check writes nothing: the work items, the audit log and the record are as before', async () => {
    const x = await ready('quiet');
    const count = async (table: string) =>
      (await root.query(`select count(*)::int as n from ${table} where tenant_id = $1`, [x.w.tn.tenantId]))
        .rows[0].n as number;
    const before = [
      await count('platform.work_item'),
      await count('platform.audit_log'),
      await count('adresult.ad_result'),
    ];
    for (let i = 0; i < 3; i++) await check(x);
    await check(x, { sharing: async () => 'no' });
    expect([
      await count('platform.work_item'),
      await count('platform.audit_log'),
      await count('adresult.ad_result'),
    ]).toEqual(before);
  });
});
