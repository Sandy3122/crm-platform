// M16-13b and M16-13c: results of WhatsApp ad leads and of website leads that came from a Meta ad, end to end. Real worker pools on
// real PostgreSQL 18, the product's own Meta wiring (`metaAdSenders` through productRig) and the fake of Meta in place of the network.
// Written from the criteria of TASKS-M16 (M16-13b, M16-13c) and the outline .local/m16-plans/m16-13bc-outline.md. Made-up data only.
//   * a WhatsApp ad lead that becomes qualified sends one event over its own WhatsApp connection, with the click id and the WhatsApp
//     account; a WhatsApp ad lead without a click id sends none and ends `no_click_id`
//   * a WhatsApp send whose answer is lost is never sent a second time: it ends `unknown` / `no_answer`
//   * booking, visit and payment are refused for a WhatsApp rule (`event` / `whatsapp_not_possible`); received and a stage are taken
//   * test mode never sends a WhatsApp result (Meta would count it live): it waits, uses no attempt, and the page warns
//   * two businesses: each one's chat, WhatsApp account, dataset and token go only to its own request
//   * website leads go only with the switch on and only with a stored Meta click; the request has exactly the non-web fields, never a
//     page, an address, a browser name, an IP address or a word of the visit
import type { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  connectAdPlatform,
  getAdResultSetting,
  listAdConnections,
  listAdRules,
  platformWarnings,
  setAdResultMode,
  setAdResultSwitches,
  updateAdRule,
} from '../src/modules/adresult/index.ts';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { letters } from './support/ad-connection.ts';
import { ictx } from './support/ad-events.ts';
import { productRig } from './support/ad-meta-product.ts';
import { insertRule } from './support/ad-result.ts';
import {
  actx,
  business,
  depsOf,
  HOUR,
  MINUTE,
  mode,
  move,
  rule,
  type SenderRig,
  settle,
  tick,
  until,
  type World,
} from './support/ad-sender.ts';
import { say } from './support/ad-sharing.ts';
import { createTestDb, type TestDb } from './support/db.ts';
import { DATASETS, type MetaFake, metaFake, WABA } from './support/meta-events-fake.ts';

const clock = new TestClock('2036-07-01T08:00:00Z');
let t: TestDb;
let root: Client;
let r: SenderRig;
let fake: MetaFake;
beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  root = await t.raw('postgres');
  r = productRig(t, root, clock, () => fake);
}, 120_000);
afterAll(async () => t?.dispose());
beforeEach(() => {
  fake = metaFake(clock);
});
afterEach(() => {
  fake.assertClean();
  fake.uninstall();
});

let seq = 0;
const made = (prefix: string) => `${prefix}${letters(12)}${++seq}`;

/** a business that is live for Meta (what happens from now on may be sent) */
async function live(label: string): Promise<World> {
  const w = await business(r, label);
  await mode(r, w, 'meta', 'live');
  clock.advance(MINUTE);
  return w;
}

/** a Meta connection of the business with its own token (the product's own steps; it wakes the sender) */
async function plug(
  w: World,
  purpose: 'results' | 'test' | 'whatsapp',
  accountId: string,
  waAccountId = WABA,
): Promise<{ token: string }> {
  const token = `tok${letters(30)}`;
  await connectAdPlatform(
    depsOf(r, w),
    { platform: 'meta', purpose, accountId, ...(purpose === 'whatsapp' ? { waAccountId } : {}) },
    token,
  );
  return { token };
}

const PAGE = '/offers/crown-replacement?doctor=synthetic';
const TREATMENT = 'crown replacement';
const clickAt = () => new Date(clock.now().getTime() - HOUR);

/** a lead: a WhatsApp ad's (with or without its click id), a website visit with a Meta click, or neither */
async function lead(
  w: World,
  o: { ctwa?: string; whatsappAd?: boolean; fbclid?: string; at?: Date } = {},
): Promise<{ id: string; contactId: string }> {
  return t.db.withTenant(w.tn.tenantId, async (tx) => {
    const c = ictx(r, tx);
    const k = await createContact(c as unknown as ContactCtx, {
      name: `Synthetic Chat Person ${letters(6)}`,
      locationId: w.locationId,
    });
    const i = await createInquiry(c, {
      contactId: k.id,
      locationId: w.locationId,
      ...(o.whatsappAd ? { sourceCategory: 'whatsapp_ad' } : {}),
      ...(o.ctwa ? { identifiers: { ctwaClid: o.ctwa } } : {}),
      ...(o.fbclid
        ? {
            visit: {
              clickIds: { fbclid: o.fbclid },
              clickedAt: o.at ?? clickAt(),
              first: {
                page: PAGE,
                referrer: 'https://synthetic.example.com/',
                values: { utm_content: TREATMENT },
              },
            },
          }
        : {}),
    } as never);
    return { id: i.id, contactId: k.id };
  });
}

interface RowView {
  state: string;
  reason: string | null;
  channel: string;
  attempts: number;
}
const rowOfLead = async (leadId: string): Promise<RowView | undefined> =>
  (
    await root.query(
      'select state, reason, channel, attempts from adresult.ad_result where inquiry_id = $1',
      [leadId],
    )
  ).rows[0] as RowView | undefined;

/** the event requests that reached the fake: dataset, token and the one event */
const events = () =>
  fake.calls
    .filter((c) => c.method === 'POST' && /\/events$/.test(c.url.split('?')[0] ?? ''))
    .map((c) => {
      const form = new URLSearchParams(c.body ?? '');
      return {
        dataset: /\/(\d+)\/events/.exec(c.url)?.[1] ?? '',
        token: form.get('access_token') ?? '',
        event: (JSON.parse(form.get('data') ?? '[]') as Record<string, unknown>[])[0] ?? {},
        body: c.body ?? '',
        url: c.url,
      };
    });

describe('M16-13b: WhatsApp ad leads', () => {
  it('a WhatsApp ad lead that becomes qualified sends one event with its click id and WhatsApp account; one without a click id sends none and says so', async () => {
    const w = await live('wa-qualified');
    await rule(r, w, {
      platform: 'meta',
      channel: 'whatsapp',
      event: 'stage_entered',
      stageId: w.stages.contacted,
      target: 'QualifiedLead',
    } as never);
    clock.advance(MINUTE);
    const c = await plug(w, 'whatsapp', DATASETS.whatsapp);
    const ctwa = made('ARAsynthCtwa');
    const withClick = await lead(w, { ctwa, whatsappAd: true });
    const noClick = await lead(w, { whatsappAd: true });
    await move(r, w, withClick.id, 'contacted');
    await move(r, w, noClick.id, 'contacted');
    await until(r, async () => (await rowOfLead(withClick.id))?.state === 'accepted', {
      stepMs: 31_000,
      max: 12,
    });
    await tick(r, 2 * HOUR);

    const sent = events();
    expect(sent, 'one event for the qualified lead, none for the chat without a click id').toHaveLength(1);
    expect(sent[0]?.dataset).toBe(DATASETS.whatsapp);
    expect(sent[0]?.token).toBe(c.token);
    expect(sent[0]?.event).toMatchObject({
      event_name: 'QualifiedLead',
      action_source: 'business_messaging',
      messaging_channel: 'whatsapp',
    });
    expect(sent[0]?.event.user_data).toEqual({ whatsapp_business_account_id: WABA, ctwa_clid: ctwa });
    expect(sent[0]?.body).not.toMatch(/lead_id|event_source|"em"|"ph"/);
    expect(await rowOfLead(withClick.id)).toMatchObject({ channel: 'whatsapp', state: 'accepted' });
    expect(await rowOfLead(noClick.id)).toMatchObject({
      channel: 'whatsapp',
      state: 'not_sent',
      reason: 'no_click_id',
    });
  });

  it('an answer that was lost is never sent again: the result ends unknown / no_answer after one request', async () => {
    const w = await live('wa-lost');
    await rule(r, w, {
      platform: 'meta',
      channel: 'whatsapp',
      event: 'lead_received',
      target: 'LeadSubmitted',
    });
    clock.advance(MINUTE);
    const l = await lead(w, { ctwa: made('ARAsynthLost'), whatsappAd: true });
    fake.will({ kind: 'lose' });
    await plug(w, 'whatsapp', DATASETS.whatsapp);
    await until(r, async () => fake.requests() >= 1, { stepMs: 31_000, max: 12 });
    for (let i = 0; i < 6; i++) await tick(r, 6 * HOUR);
    expect(fake.requests(), 'Meta removes no repeats for WhatsApp: a second request would count twice').toBe(
      1,
    );
    expect(await rowOfLead(l.id)).toMatchObject({ state: 'unknown', reason: 'no_answer' });
  });

  it('booking, visit and payment are refused for a WhatsApp rule with a reason; received and a stage are taken', async () => {
    const w = await business(r, 'wa-events');
    for (const event of ['visit_booked', 'visit_attended', 'won'] as const) {
      const e = await rule(r, w, { platform: 'meta', channel: 'whatsapp', event, target: 'Purchase' }).then(
        () => null,
        (x: unknown) => x as { code?: string; extra?: { errors?: unknown } },
      );
      expect(e?.code, event).toBe('bad_request');
      expect(e?.extra?.errors, event).toEqual([{ field: 'event', code: 'whatsapp_not_possible' }]);
    }
    await expect(
      rule(r, w, { platform: 'meta', channel: 'whatsapp', event: 'lead_received', target: 'LeadSubmitted' }),
    ).resolves.toMatchObject({ channel: 'whatsapp' });
    await expect(
      rule(r, w, {
        platform: 'meta',
        channel: 'whatsapp',
        event: 'stage_entered',
        stageId: w.stages.contacted,
        target: 'QualifiedLead',
      } as never),
    ).resolves.toMatchObject({ channel: 'whatsapp' });
    // the main way keeps every event
    await expect(rule(r, w, { platform: 'meta', event: 'won', target: 'Purchase' })).resolves.toMatchObject({
      channel: 'main',
    });
  });

  it('test mode never sends a WhatsApp result: it waits with no attempt, and the page warns', async () => {
    const w = await business(r, 'wa-test');
    await mode(r, w, 'meta', 'test');
    clock.advance(MINUTE);
    await rule(r, w, {
      platform: 'meta',
      channel: 'whatsapp',
      event: 'lead_received',
      target: 'LeadSubmitted',
    });
    clock.advance(MINUTE);
    await plug(w, 'test', DATASETS.test);
    await plug(w, 'whatsapp', DATASETS.whatsapp);
    const l = await lead(w, { ctwa: made('ARAsynthTest'), whatsappAd: true });
    for (let i = 0; i < 4; i++) await tick(r, HOUR);
    expect(fake.requests(), 'nothing reaches Meta: a WhatsApp test would count live').toBe(0);
    expect(await rowOfLead(l.id)).toMatchObject({ state: 'waiting', attempts: 0, channel: 'whatsapp' });
    const warnings = await t.db.withTenant(w.tn.tenantId, async (tx) =>
      platformWarnings('meta', await getAdResultSetting(tx, 'meta'), await listAdConnections(tx), {
        sendingAvailable: true,
        lastRestoreAt: null,
        now: clock.now(),
        rules: await listAdRules(tx),
      }),
    );
    expect(warnings).toContain('whatsapp_no_test');
    expect(warnings).not.toContain('no_connection_whatsapp');
    // going live: what waited in test mode happened before going live, so it ends `before_live` and never reaches Meta
    clock.advance(MINUTE);
    // as the product's route does it: the mode change wakes the sender
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      setAdResultMode({ ...actx(r, tx), wake: depsOf(r, w).wake }, 'meta', 'live'),
    );
    for (let i = 0; i < 3; i++) await tick(r, HOUR);
    expect(fake.requests()).toBe(0);
    expect(await rowOfLead(l.id)).toMatchObject({ state: 'not_sent', reason: 'before_live', attempts: 0 });
  });

  it('a WhatsApp ad lead without a click id whose person said no to sharing ends opted_out, not no_click_id', async () => {
    const w = await live('wa-optout');
    await rule(r, w, {
      platform: 'meta',
      channel: 'whatsapp',
      event: 'stage_entered',
      stageId: w.stages.contacted,
      target: 'QualifiedLead',
    } as never);
    clock.advance(MINUTE);
    const l = await lead(w, { whatsappAd: true });
    await say({ t, clock, registry: r.runtime.registry }, w.tn, l.contactId, 'no');
    await move(r, w, l.id, 'contacted');
    await settle(r);
    expect(await rowOfLead(l.id)).toMatchObject({
      channel: 'whatsapp',
      state: 'not_sent',
      reason: 'opted_out',
    });
    expect(fake.requests()).toBe(0);
  });

  it('an older WhatsApp rule for booking, visit or payment can still be edited; changing an event to one of those is refused', async () => {
    const w = await business(r, 'wa-old-rule');
    const old = await insertRule(
      root,
      w.tn.tenantId,
      { channel: 'whatsapp', event: 'won', target: 'Purchase' },
      clock.now(),
    );
    const edited = await t.db.withTenant(w.tn.tenantId, (tx) =>
      updateAdRule(actx(r, tx), old, { target: 'PurchaseRenamed', waitMinutes: 30 }),
    );
    expect(edited).toMatchObject({ event: 'won', channel: 'whatsapp', target: 'PurchaseRenamed' });
    const fresh = await rule(r, w, {
      platform: 'meta',
      channel: 'whatsapp',
      event: 'lead_received',
      target: 'LeadSubmitted',
    });
    for (const event of ['visit_booked', 'visit_attended', 'won'] as const) {
      const e = await t.db
        .withTenant(w.tn.tenantId, (tx) => updateAdRule(actx(r, tx), fresh.id, { event }))
        .then(
          () => null,
          (x: unknown) => x as { code?: string; extra?: { errors?: unknown } },
        );
      expect(e?.extra?.errors, event).toEqual([{ field: 'event', code: 'whatsapp_not_possible' }]);
    }
  });

  it("two businesses: each one's chat, WhatsApp account, dataset and token reach only its own request", async () => {
    const a = await live('wa-iso-a');
    const b = await live('wa-iso-b');
    for (const w of [a, b])
      await rule(r, w, {
        platform: 'meta',
        channel: 'whatsapp',
        event: 'lead_received',
        target: 'LeadSubmitted',
      });
    clock.advance(MINUTE);
    const dsB = '600000000000013';
    const wabaB = '700000000000002';
    const ca = await plug(a, 'whatsapp', DATASETS.whatsapp, WABA);
    const cb = await plug(b, 'whatsapp', dsB, wabaB);
    const ctwaA = made('ARAsynthA');
    const ctwaB = made('ARAsynthB');
    const la = await lead(a, { ctwa: ctwaA, whatsappAd: true });
    const lb = await lead(b, { ctwa: ctwaB, whatsappAd: true });
    await until(
      r,
      async () =>
        (await rowOfLead(la.id))?.state === 'accepted' && (await rowOfLead(lb.id))?.state === 'accepted',
      { stepMs: 31_000, max: 12 },
    );
    const sent = events();
    expect(sent).toHaveLength(2);
    const toA = sent.find((e) => e.dataset === DATASETS.whatsapp);
    const toB = sent.find((e) => e.dataset === dsB);
    expect(toA?.token).toBe(ca.token);
    expect(toA?.event.user_data).toEqual({ whatsapp_business_account_id: WABA, ctwa_clid: ctwaA });
    expect(toB?.token).toBe(cb.token);
    expect(toB?.event.user_data).toEqual({ whatsapp_business_account_id: wabaB, ctwa_clid: ctwaB });
    expect(toA?.body).not.toContain(ctwaB);
    expect(toB?.body).not.toContain(ctwaA);
  });
});

describe('M16-13c: website leads that came from a Meta ad', () => {
  it('only with the switch on and only with a stored Meta click; exactly the non-web fields, no page, address, IP or visit word', async () => {
    const w = await live('web-leads');
    await rule(r, w, { platform: 'meta', event: 'lead_received', target: 'Lead' });
    clock.advance(MINUTE);
    const fbclid = made('IwARsynth');
    const at = clickAt();
    const web = await lead(w, { fbclid, at });
    const none = await lead(w);
    await settle(r);
    // the switch is off at first: the website lead is not sent
    expect(await rowOfLead(web.id)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
    expect(await rowOfLead(none.id)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });

    await t.db.withTenant(w.tn.tenantId, (tx) =>
      setAdResultSwitches(actx(r, tx), 'meta', { sendWebsiteLeads: true }),
    );
    const before = (await root.query('select id from adresult.ad_result where inquiry_id = $1', [web.id]))
      .rows;
    const c = await plug(w, 'results', DATASETS.results);
    await until(r, async () => (await rowOfLead(web.id))?.state === 'accepted', { stepMs: 31_000, max: 12 });
    // the same row opened again (never a second one), and it sent exactly one fbc
    expect(
      (await root.query('select id from adresult.ad_result where inquiry_id = $1', [web.id])).rows,
    ).toEqual(before);
    await tick(r, HOUR);

    const sent = events();
    expect(sent, 'the lead without a Meta click is never sent').toHaveLength(1);
    expect(await rowOfLead(none.id)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
    expect(sent[0]?.dataset).toBe(DATASETS.results);
    expect(sent[0]?.token).toBe(c.token);
    const ev = sent[0]?.event ?? {};
    expect(Object.keys(ev).sort()).toEqual([
      'action_source',
      'event_id',
      'event_name',
      'event_time',
      'user_data',
    ]);
    expect(ev).toMatchObject({ action_source: 'system_generated', event_name: 'Lead' });
    expect(ev.user_data).toEqual({ fbc: `fb.1.${at.getTime()}.${fbclid}` });
    const body = decodeURIComponent(sent[0]?.body ?? '');
    for (const never of [
      PAGE,
      '/offers',
      'crown',
      'synthetic.example.com',
      'client_ip_address',
      'client_user_agent',
      'event_source_url',
      'event_source',
      'lead_id',
      'fbp',
    ])
      expect(body, never).not.toContain(never);
    expect(sent[0]?.url).not.toContain(fbclid);
  });

  it('switched off again: a website lead waiting to be sent does not leave', async () => {
    const w = await live('web-off');
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      setAdResultSwitches(actx(r, tx), 'meta', { sendWebsiteLeads: true }),
    );
    await rule(r, w, { platform: 'meta', event: 'lead_received', target: 'Lead', waitMinutes: 60 });
    clock.advance(MINUTE);
    const web = await lead(w, { fbclid: made('IwARsynthOff') });
    await settle(r);
    expect(await rowOfLead(web.id)).toMatchObject({ state: 'waiting' });
    await plug(w, 'results', DATASETS.results);
    await t.db.withTenant(w.tn.tenantId, (tx) =>
      setAdResultSwitches(actx(r, tx), 'meta', { sendWebsiteLeads: false }),
    );
    for (let i = 0; i < 3; i++) await tick(r, HOUR);
    expect(fake.requests()).toBe(0);
    expect(await rowOfLead(web.id)).toMatchObject({ state: 'not_sent', reason: 'no_click_id' });
  });
});
