// M16-06b: a tap on a business's WhatsApp button, then the customer's message with its code: the visit is joined to the chat (server side).
// Through the public route and the REAL inbox processor (the composed runtime's own identity port), on real PostgreSQL 18, written from the
// task's criteria and the approved plan (.local/m16-plans/m16-06-plan.md, the parts on top win; m16-06a-repairs.md C6) before the code.
// Synthetic data only; time from the platform clock. The lead is in test/whatsapp-tap-lead.test.ts, erasure in test/whatsapp-tap-erasure.test.ts.
//
// Criteria proved here:
//   * a tap, then a message with its code: the chat has the visit with the kept values and the TIME OF THE CLICK (not of the message); the
//     code is used up; the message is on the thread exactly as the customer wrote it; the same message without the code changes nothing else
//   * the code is taken once: a redelivered message, two messages with one code at the same moment (real concurrency, repeated), a code
//     forwarded to another person; an unknown, used, 7 days old or mistyped code changes nothing (and burns no other tap); a code
//     among three candidates is found, case ignored, wherever it stands in the text
//   * time: expiry is judged by the time the message was SENT (never in the future): a message held till after the 7 days still joins
//   * a fault while joining never loses or delays the message (one attempt, event and thread as without it, the code not used up); a fault
//     that no savepoint can catch skips the join from the third attempt, so the message still arrives
//   * isolation: a code of business A in a message to business B (the same website domain) joins nothing in B and is not used up in A;
//     each business's own code still joins its own chat (so nothing passes by joining nothing)
//   * a click id 90 days old or older is not stored on the chat; a visit's values never hold click ids
//   * a later ad click goes to conversation_identifier (an empty place only) and never to the sender's first referral
//   * it works for a chat held for staff and while the business is suspended (the message arrives, no automation event)
// Not covered: the lead (other file); the script (06c); which words a business uses for the code; the attempt numbers of retries other
// than the one fault used; a message held in maintenance (the clock stands in for it).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addContactPoint, createContact } from '../src/modules/contact/index.ts';
import { CLICK_ID_NAMES } from '../src/platform/inbound/click-ids.ts';
import { visitOf } from './support/chat-click.ts';
import {
  DAY,
  type Fault,
  HOUR,
  type JoinRig,
  MIN,
  mistype,
  newCode,
  ORIGIN_SHOP,
  phone,
  plantFault,
  startJoinRig,
  type Tenant,
  tapOf,
  tapsOf,
  withCode,
} from './support/chat-join-rig.ts';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let B: Tenant;
let siteA: Awaited<ReturnType<JoinRig['site']>>;
let siteB: Awaited<ReturnType<JoinRig['site']>>;

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  // "make leads from new WhatsApp chats" off (on by default since M15-S7-4): this file is about the join and the fill
  A = await rig.tenant('Tap Join A', 'AE', { chatLeads: false });
  B = await rig.tenant('Tap Join B', 'IN', { chatLeads: false });
  // the same website domain in both businesses
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP], name: 'Join Site A' });
  siteB = await rig.site(B, { origins: [ORIGIN_SHOP], name: 'Join Site B' });
}, 120_000);
afterAll(async () => rig?.stop());

const chatOf = async (tn: Tenant, from: string): Promise<string | undefined> =>
  (
    await pg.query(
      'select conversation_id from inbound.whatsapp_conversation where tenant_id = $1 and contact_wa_id = $2',
      [tn.tenantId, from],
    )
  ).rows[0]?.conversation_id;
const chatMust = async (tn: Tenant, from: string): Promise<string> => {
  const id = await chatOf(tn, from);
  if (!id) throw new Error(`no chat for ${from}`);
  return id;
};
const messagesOf = async (chat: string) =>
  (
    await pg.query(
      'select direction, body from conversation.message_stub where conversation_id = $1 order by sent_at, id',
      [chat],
    )
  ).rows as { direction: string; body: string | null }[];
const eventTypesOf = async (chat: string) =>
  (
    await pg.query('select type from platform.business_event where entity_id = $1 order by type', [chat])
  ).rows.map((r) => r.type as string);
/** everything about a chat that "changes nothing" is measured by: the same as a chat that never had a code */
const fingerprint = async (chat: string) => {
  const c = (
    await pg.query(
      'select version, first_touch, identity_state, status from conversation.conversation where id = $1',
      [chat],
    )
  ).rows[0];
  return {
    version: c.version as number,
    firstTouch: c.first_touch,
    identity: c.identity_state as string,
    status: c.status as string,
    directions: (await messagesOf(chat)).map((m) => m.direction),
    events: await eventTypesOf(chat),
    visit: await visitOf(pg, chat),
    identifiers: (
      await pg.query('select 1 from conversation.conversation_identifier where conversation_id = $1', [chat])
    ).rowCount,
  };
};
const workOf = async (inboxId: string) =>
  (
    await pg.query(
      `select state, attempt from platform.work_item where kind = 'inbound.process_inbox' and ref_id = $1`,
      [inboxId],
    )
  ).rows[0] as { state: string; attempt: number } | undefined;
const clean = () =>
  pg.query('delete from inbound.whatsapp_tap where tenant_id = any($1)', [[A.tenantId, B.tenantId]]);
const processed = async (inboxId: string) =>
  (await pg.query('select processed from inbound.inbox where id = $1', [inboxId])).rows[0]
    ?.processed as boolean;

/** a tap, a short wait, and the first message of a new sender with the code */
async function tapThenMessage(
  tn: Tenant,
  site: typeof siteA,
  o: { from?: string; text?: (code: string) => string; visit?: object; code?: string } = {},
) {
  const from = o.from ?? phone();
  const tapped = await tapOf(rig, site, {
    ...(o.code ? { code: o.code } : {}),
    ...(o.visit ? { visit: o.visit } : {}),
  });
  expect(tapped.res.status, tapped.res.body).toBe(204);
  rig.clock.advance(2 * MIN);
  const text = (o.text ?? withCode)(tapped.code);
  const sent = await rig.receive(tn, { from, text });
  return { from, text, tapped, ...sent, chat: await chatMust(tn, from) };
}

describe('a tap, then a message with its code', () => {
  it('the chat gets the visit with the kept values and the time of the CLICK; the code is used up; the message is on the thread exactly as sent', async () => {
    const at = (ms: number) => new Date(rig.clock.now().getTime() + ms).toISOString();
    const visit = rig.visit({
      first: {
        at: at(-3 * DAY),
        page: 'https://shop.example.com/offer-first',
        values: { utm_source: 'google', utm_campaign: 'spring_join', zz_unkept: 'nobody-keeps-this' },
      },
      latest: { at: at(-HOUR), page: 'https://shop.example.com/book', values: { utm_source: 'newsletter' } },
      click_ids: { gclid: 'GclidJoinOneQuill' },
      clicked_at: at(-DAY),
    });
    const r = await tapThenMessage(A, siteA, { visit });
    expect(await tapsOf(pg, A.tenantId), 'the code is used up: the row is gone').toBe(0);
    const v = await visitOf(pg, r.chat);
    expect(v, 'the chat has the visit').toBeDefined();
    expect(v?.visit.visitor_id).toBe(visit.visitor_id);
    const stored = v?.visit as { first: { values: unknown }; latest: { values: unknown } };
    expect(stored.first.values).toMatchObject({
      utm_source: 'google',
      utm_campaign: 'spring_join',
    });
    expect(stored.latest.values).toMatchObject({ utm_source: 'newsletter' });
    expect(JSON.stringify(v), 'a name nobody keeps is not stored').not.toContain('nobody-keeps-this');
    expect(v?.click_ids).toEqual({ gclid: 'GclidJoinOneQuill' });
    // the time of the click is the visit's own: neither the message's time nor the processing time
    expect(v?.clicked_at).toEqual(new Date(visit.clicked_at));
    expect(v?.clicked_at?.getTime(), 'a day before the message, not its time').toBeLessThan(
      rig.clock.now().getTime() - 12 * HOUR,
    );
    // the message is exactly as the customer wrote it (the code line stays), one inbound message, no reply of ours
    expect(await messagesOf(r.chat)).toEqual([{ direction: 'inbound', body: r.text }]);
    expect(r.text).toContain(r.tapped.code);
    // the chat's own first touch is never written by a join
    expect((await fingerprint(r.chat)).firstTouch).toEqual({});
  });

  it('the same message from a sender WITHOUT the code changes nothing else: same version, same events, no visit; the tap of someone else stays', async () => {
    await clean();
    const other = await tapOf(rig, siteA);
    rig.clock.advance(2 * MIN);
    const withIt = await tapThenMessage(A, siteA);
    const without = phone();
    await rig.receive(A, { from: without, text: 'Hello, I want to book a visit' });
    const a = await fingerprint(withIt.chat);
    const b = await fingerprint(await chatMust(A, without));
    expect(a.visit).toBeDefined();
    expect(b.visit).toBeUndefined();
    // M15-S7 decision 13: the join writes the used code on the chat's identifier row (`whatsapp_ref`); nothing else differs
    expect(a.identifiers, 'the code join adds the identifier row with the code').toBe(1);
    expect(b.identifiers).toBe(0);
    expect({ ...a, visit: undefined, identifiers: undefined }).toEqual({
      ...b,
      visit: undefined,
      identifiers: undefined,
    });
    expect(await tapsOf(pg, A.tenantId, siteA.id), 'only the tap whose code arrived is used up').toBe(1);
    expect(other.code).toBeDefined();
  });

  it('the code is found anywhere in the text, in any case, with no word before it, among at most three candidates', async () => {
    const found = [
      (c: string) => `Ref: ${c}`,
      (c: string) => c.toLowerCase(),
      (c: string) => `Hola, quiero una cita\n\nCode: ${c.toLowerCase()} thanks`,
      (c: string) => `${mistype(newCode())} ${mistype(newCode())} ${c}`, // the third candidate
    ];
    for (const [i, text] of found.entries()) {
      const r = await tapThenMessage(A, siteA, { text });
      expect(await visitOf(pg, r.chat), `shape ${i}`).toBeDefined();
    }
    // a fourth candidate is not looked at (an abuse limit of the plan): the real code stays
    await clean();
    const bad = () => newCode();
    const r = await tapThenMessage(A, siteA, { text: (c) => `${bad()} ${bad()} ${bad()} ${c}` });
    expect(await visitOf(pg, r.chat), 'not found after three candidates').toBeUndefined();
    expect(await tapsOf(pg, A.tenantId, siteA.id), 'and not used up').toBe(1);
    expect(r.text).toContain(r.tapped.code);
    await clean();
  });
});

describe('the code is taken once', () => {
  it('the same message delivered twice joins once: the visit row, the thread and the events are as after the first delivery', async () => {
    const first = await tapThenMessage(A, siteA);
    const before = { visit: await visitOf(pg, first.chat), fp: await fingerprint(first.chat) };
    expect(before.visit).toBeDefined();
    // a redelivery the inbox does not catch (another vendor event id for the same provider message id)
    const again = await rig.receive(A, {
      from: first.from,
      text: first.text,
      id: first.wamid,
      vendorEventId: `${first.wamid}-redelivery`,
    });
    expect(await processed(again.inboxId)).toBe(true);
    expect(await visitOf(pg, first.chat), 'the joined row is the same row').toEqual(before.visit);
    expect(await fingerprint(first.chat)).toEqual(before.fp);
    expect(await messagesOf(first.chat)).toHaveLength(1);
  });

  it('a code forwarded to another person joins nothing for them; the first chat keeps its visit; their message arrives unchanged', async () => {
    const mine = await tapThenMessage(A, siteA);
    const friend = phone();
    rig.clock.advance(MIN);
    await rig.receive(A, { from: friend, text: mine.text });
    const friendChat = await chatMust(A, friend);
    expect(await visitOf(pg, friendChat), 'the friend got no visit').toBeUndefined();
    expect((await visitOf(pg, mine.chat))?.visit.visitor_id).toBe(mine.tapped.visit.visitor_id);
    expect(await messagesOf(friendChat)).toEqual([{ direction: 'inbound', body: mine.text }]);
  });

  it('two messages with one code at the same moment: exactly one chat gets the visit, both messages arrive, the item ends done (repeated)', async () => {
    for (let round = 0; round < 8; round++) {
      const tapped = await tapOf(rig, siteA);
      rig.clock.advance(2 * MIN);
      const senders = [phone(), phone(), phone()];
      const entries = [];
      for (const from of senders) entries.push(await rig.message(A, { from, text: withCode(tapped.code) }));
      // three pools of one claim three items at once, so the three messages run at the same moment
      await Promise.all(
        [
          rig.pool('b', `race-${round}-1`),
          rig.pool('b', `race-${round}-2`),
          rig.pool('b', `race-${round}-3`),
        ].map((p) => p.runOnce()),
      );
      await rig.run();
      const chats = await Promise.all(senders.map((s) => chatMust(A, s)));
      const joined = (await Promise.all(chats.map((c) => visitOf(pg, c)))).filter(Boolean);
      expect(joined, `round ${round}: exactly one join`).toHaveLength(1);
      expect(joined[0]?.visit.visitor_id).toBe(tapped.visit.visitor_id);
      for (const [i, c] of chats.entries()) {
        expect(
          (await messagesOf(c)).map((m) => m.body),
          `round ${round}: message ${i} arrived`,
        ).toEqual([withCode(tapped.code)]);
        expect((await workOf((entries[i] as { inboxId: string }).inboxId))?.state).toBe('done');
      }
      expect(await tapsOf(pg, A.tenantId, siteA.id), `round ${round}: the code is gone`).toBe(0);
    }
  });
});

describe('a code that is not good changes nothing', () => {
  /** the control: a chat that never had a code, made by a message at the same time */
  async function control() {
    const from = phone();
    await rig.receive(A, { from, text: 'Hello, I want to book a visit' });
    return fingerprint(await chatMust(A, from));
  }

  it('an unknown code, a mistyped code and a code from another business: the message arrives, nothing else changes, and the real tap is NOT used up', async () => {
    await clean();
    const real = await tapOf(rig, siteA);
    rig.clock.advance(2 * MIN);
    const base = await control();
    const foreign = await tapOf(rig, siteB);
    const cases: [string, string][] = [
      ['unknown', newCode()],
      ['mistyped', mistype(real.code)],
      ["another business's", foreign.code],
    ];
    for (const [name, code] of cases) {
      const from = phone();
      const text = withCode(code);
      await rig.receive(A, { from, text });
      const chat = await chatMust(A, from);
      expect({ ...(await fingerprint(chat)) }, name).toEqual(base);
      expect(await messagesOf(chat), name).toEqual([{ direction: 'inbound', body: text }]);
    }
    expect(await tapsOf(pg, A.tenantId, siteA.id), 'the real tap stays').toBe(1);
    expect(await tapsOf(pg, B.tenantId, siteB.id), "B's tap stays").toBe(1);
    // the real tap still joins: the cases above did not spend it
    const mine = phone();
    await rig.receive(A, { from: mine, text: withCode(real.code) });
    expect(await visitOf(pg, await chatMust(A, mine))).toBeDefined();
    await clean();
  });

  it('a used code and a code 7 days old change nothing; one just under 7 days old joins (the check can say yes)', async () => {
    const base = await control();
    const used = await tapThenMessage(A, siteA);
    const second = phone();
    await rig.receive(A, { from: second, text: used.text });
    expect({ ...(await fingerprint(await chatMust(A, second))), visit: undefined }, 'used').toEqual({
      ...base,
      visit: undefined,
    });

    // old: the message is SENT 7 days and a second after the tap
    const old = await tapOf(rig, siteA);
    const tapTime = rig.clock.now();
    rig.clock.set(new Date(tapTime.getTime() + 7 * DAY + 2_000));
    const oldFrom = phone();
    await rig.receive(A, {
      from: oldFrom,
      text: withCode(old.code),
      at: new Date(tapTime.getTime() + 7 * DAY + 1_000),
    });
    expect(await visitOf(pg, await chatMust(A, oldFrom)), '7 days and a second old').toBeUndefined();
    expect(await messagesOf(await chatMust(A, oldFrom))).toEqual([
      { direction: 'inbound', body: withCode(old.code) },
    ]);

    // just under: sent 6 days 23 hours 59 minutes after the tap
    const fresh = await tapOf(rig, siteA);
    const t1 = rig.clock.now();
    rig.clock.set(new Date(t1.getTime() + 7 * DAY - MIN));
    const freshFrom = phone();
    await rig.receive(A, {
      from: freshFrom,
      text: withCode(fresh.code),
      at: new Date(t1.getTime() + 7 * DAY - 2 * MIN),
    });
    expect(await visitOf(pg, await chatMust(A, freshFrom)), 'just under 7 days').toBeDefined();
  });

  it('a message held until after the 7 days still joins by the time it was SENT; one that claims to be sent in the future is judged as sent now', async () => {
    // held: sent 1 hour after the tap, processed 8 days later (the row is still there: nobody has deleted it)
    const held = await tapOf(rig, siteA);
    const t0 = rig.clock.now();
    rig.clock.set(new Date(t0.getTime() + HOUR));
    const heldFrom = phone();
    await rig.message(A, {
      from: heldFrom,
      text: withCode(held.code),
      at: new Date(t0.getTime() + 30 * MIN),
    });
    rig.clock.set(new Date(t0.getTime() + 8 * DAY));
    await rig.run();
    expect(await visitOf(pg, await chatMust(A, heldFrom)), 'judged by the time it was sent').toBeDefined();

    // claims the future: capped at now, which is after the 7 days
    const future = await tapOf(rig, siteA);
    const t1 = rig.clock.now();
    rig.clock.set(new Date(t1.getTime() + 8 * DAY));
    const futureFrom = phone();
    await rig.receive(A, {
      from: futureFrom,
      text: withCode(future.code),
      at: new Date(t1.getTime() + 100 * DAY),
    });
    expect(
      await visitOf(pg, await chatMust(A, futureFrom)),
      'a time in the future is never believed',
    ).toBeUndefined();
    // the same claim, processed within the 7 days: capped at now, which is fresh
    const soon = await tapOf(rig, siteA);
    const t2 = rig.clock.now();
    rig.clock.set(new Date(t2.getTime() + HOUR));
    const soonFrom = phone();
    await rig.receive(A, {
      from: soonFrom,
      text: withCode(soon.code),
      at: new Date(t2.getTime() + 100 * DAY),
    });
    expect(await visitOf(pg, await chatMust(A, soonFrom))).toBeDefined();
    await pg.query('delete from inbound.whatsapp_tap where tenant_id = $1', [A.tenantId]);
  });
});

describe('a fault while joining never loses or delays the message', () => {
  let fault: Fault;
  beforeAll(async () => {
    fault = await plantFault(pg, { name: 'visit', table: 'conversation.conversation_visit' });
  });
  afterAll(async () => fault.remove());

  it('the message is stored and the item is done on its first attempt, the event is as without a fault, nothing is joined, and the code is not used up', async () => {
    await clean();
    const tapped = await tapOf(rig, siteA);
    rig.clock.advance(2 * MIN);
    const from = phone();
    const okFrom = phone();
    await fault.arm();
    let entry: { inboxId: string };
    try {
      entry = await rig.receive(A, { from, text: withCode(tapped.code) });
      // the control: a message without a code, in the same time, takes the same way (so the fault is the join's)
      await rig.receive(A, { from: okFrom, text: 'Hello, I want to book a visit' });
    } finally {
      await fault.disarm();
    }
    const chat = await chatMust(A, from);
    expect(await processed(entry.inboxId), 'processed').toBe(true);
    expect(await workOf(entry.inboxId), 'on the first attempt: not delayed, not retried').toMatchObject({
      state: 'done',
      attempt: 1,
    });
    expect(await messagesOf(chat), 'the message is on the thread').toEqual([
      { direction: 'inbound', body: withCode(tapped.code) },
    ]);
    expect(await visitOf(pg, chat), 'the join was undone alone').toBeUndefined();
    expect(await tapsOf(pg, A.tenantId, siteA.id), 'the code is not used up').toBe(1);
    expect({ ...(await fingerprint(chat)), visit: undefined }).toEqual({
      ...(await fingerprint(await chatMust(A, okFrom))),
      visit: undefined,
    });
    // the same code in a later message, without the fault, joins
    await rig.receive(A, { from, text: `again ${withCode(tapped.code)}` });
    expect(await visitOf(pg, chat)).toBeDefined();
    // no code and no visit in the log
    for (const secret of [tapped.code, tapped.visit.visitor_id, tapped.visit.click_ids.gclid])
      expect(rig.logged.join('\n'), secret).not.toContain(secret);
  });
});

describe('a fault no savepoint can catch: from the third attempt the join is skipped and the message arrives', () => {
  it('attempts 1 and 2 leave the entry waiting (nothing stored), attempt 3 stores the message without the join; the code is not used up', async () => {
    const commitFault = await plantFault(pg, {
      name: 'commit',
      table: 'conversation.conversation_visit',
      deferred: true,
    });
    try {
      await clean();
      const tapped = await tapOf(rig, siteA);
      rig.clock.advance(2 * MIN);
      const from = phone();
      const entry = await rig.message(A, { from, text: withCode(tapped.code) });
      await commitFault.arm();
      const state = async () => ({
        processed: await processed(entry.inboxId),
        messages: await pg
          .query(
            `select count(*)::int as n from conversation.message_stub m join inbound.whatsapp_conversation w on w.conversation_id = m.conversation_id
              where w.tenant_id = $1 and w.contact_wa_id = $2`,
            [A.tenantId, from],
          )
          .then((r) => r.rows[0].n as number),
      });
      for (const attempt of [1, 2]) {
        for (let i = 0; i < 6 && (await workOf(entry.inboxId))?.attempt !== attempt; i++)
          await rig.pool('b').runOnce();
        expect(await workOf(entry.inboxId), `attempt ${attempt}`).toMatchObject({ attempt });
        expect(
          await state(),
          `after attempt ${attempt} nothing is stored (the whole entry is undone)`,
        ).toEqual({ processed: false, messages: 0 });
        rig.clock.advance(5 * MIN); // past the retry delay
      }
      for (let i = 0; i < 6 && !(await processed(entry.inboxId)); i++) await rig.pool('b').runOnce();
      expect(await workOf(entry.inboxId), 'the third attempt finishes the item').toMatchObject({
        state: 'done',
        attempt: 3,
      });
      expect(await state(), 'the message arrives').toEqual({ processed: true, messages: 1 });
      expect(await visitOf(pg, await chatMust(A, from)), 'without the visit').toBeUndefined();
      expect(await tapsOf(pg, A.tenantId, siteA.id), 'the code is not used up').toBe(1);
    } finally {
      await commitFault.disarm();
      await commitFault.remove();
    }
  });
});

describe('isolation between businesses (the same website domain)', () => {
  it("a code of business A in a message to business B joins nothing and is not used up; each business's own code joins its own chat", async () => {
    await clean();
    const forA = await tapOf(rig, siteA);
    const forB = await tapOf(rig, siteB);
    rig.clock.advance(2 * MIN);
    const strayFrom = phone();
    await rig.receive(B, { from: strayFrom, text: withCode(forA.code) });
    const stray = await chatMust(B, strayFrom);
    expect(await visitOf(pg, stray), "A's code in B's chat").toBeUndefined();
    expect(await messagesOf(stray)).toEqual([{ direction: 'inbound', body: withCode(forA.code) }]);
    expect(await tapsOf(pg, A.tenantId, siteA.id), "A's code is not used up").toBe(1);
    expect(await tapsOf(pg, B.tenantId, siteB.id), "B's own tap is untouched").toBe(1);
    // and the other way round
    const strayA = phone();
    await rig.receive(A, { from: strayA, text: withCode(forB.code) });
    expect(await visitOf(pg, await chatMust(A, strayA)), "B's code in A's chat").toBeUndefined();
    expect(await tapsOf(pg, B.tenantId, siteB.id)).toBe(1);
    // controls: each business's own code joins its own chat, and only there
    const ownA = phone();
    const ownB = phone();
    await rig.receive(A, { from: ownA, text: withCode(forA.code) });
    await rig.receive(B, { from: ownB, text: withCode(forB.code) });
    expect((await visitOf(pg, await chatMust(A, ownA)))?.visit.visitor_id).toBe(forA.visit.visitor_id);
    expect((await visitOf(pg, await chatMust(B, ownB)))?.visit.visitor_id).toBe(forB.visit.visitor_id);
    const rows = await pg.query('select tenant_id, conversation_id from conversation.conversation_visit');
    for (const r of rows.rows) {
      const owner = (
        await pg.query('select tenant_id from conversation.conversation where id = $1', [r.conversation_id])
      ).rows[0]?.tenant_id;
      expect(owner, 'a visit is always in the business of its chat').toBe(r.tenant_id);
    }
  });
});

describe('what a joined visit may hold', () => {
  const walk = (v: unknown, visit: (key: string, parent: string) => void, parent = ''): void => {
    if (Array.isArray(v)) for (const x of v) walk(x, visit, parent);
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        visit(k, parent);
        walk(x, visit, k);
      }
  };

  it('a click id 90 days old or older is not stored on the chat (the rest of the visit is); one 80 days old is, with its own time', async () => {
    const at = (days: number) => new Date(rig.clock.now().getTime() - days * DAY).toISOString();
    const cases: [string, number, boolean][] = [
      ['80 days', 80, true],
      ['exactly 90 days', 90, false],
      ['91 days', 91, false],
      ['a year', 365, false],
    ];
    for (const [name, days, kept] of cases) {
      const gclid = `GclidAge${days}Quill`;
      const visit = rig.visit({ click_ids: { gclid }, clicked_at: at(days) });
      const r = await tapThenMessage(A, siteA, { visit });
      const v = await visitOf(pg, r.chat);
      expect(v?.visit.visitor_id, `${name}: the visit is joined`).toBe(visit.visitor_id);
      if (kept) {
        expect(v?.click_ids, name).toEqual({ gclid });
        expect(v?.clicked_at, name).toEqual(new Date(visit.clicked_at));
      } else {
        expect(v?.click_ids, name).toBeNull();
        expect(v?.clicked_at, name).toBeNull();
        expect(JSON.stringify(v), `${name}: no trace of the click id`).not.toContain(gclid);
      }
    }
  });

  it('a click id sent as a URL value is never a value of the visit, at any depth', async () => {
    const at = new Date(rig.clock.now().getTime() - DAY).toISOString();
    const planted = ['GclidAsValueQuill', 'FbclidAsValueQuill', 'CtwaAsValueQuill', 'MsclkidAsValueQuill'];
    const visit = rig.visit({
      first: {
        at,
        page: 'https://shop.example.com/offer',
        values: {
          utm_source: 'google',
          gclid: planted[0],
          fbclid: planted[1],
          ctwa_clid: planted[2],
          msclkid: planted[3],
        },
      },
      latest: { at, values: { utm_source: 'google', gclid: planted[0] } },
      click_ids: {},
    });
    const r = await tapThenMessage(A, siteA, { visit });
    const v = await visitOf(pg, r.chat);
    expect(v?.visit.visitor_id, 'the visit is joined').toBe(visit.visitor_id);
    const kept = v?.visit as { first: { values: Record<string, string> } };
    expect(kept.first.values.utm_source, 'the other values stay').toBe('google');
    walk(v?.visit, (key, parent) => {
      if (parent === 'values')
        expect(CLICK_ID_NAMES.has(key), `a click id name is a value: ${key}`).toBe(false);
    });
    expect(JSON.stringify(v?.visit)).not.toMatch(/AsValueQuill/);
  });
});

describe('a later ad click', () => {
  const referral = (n: string) => ({
    source_type: 'ad',
    source_id: `ad-later-${n}`,
    ctwa_clid: `CtwaLater${n}Quill`,
    source_url: `https://ads.example.com/later-${n}`,
    headline: `Later headline ${n}`,
  });
  const identifier = async (chat: string) =>
    (
      await pg.query(
        'select ctwa_clid, clicked_at, wa_source_url, wa_headline, wa_ad_id, wa_ad_type from conversation.conversation_identifier where conversation_id = $1',
        [chat],
      )
    ).rows[0];
  const senderOf = async (chat: string) =>
    (
      await pg.query(
        'select first_touch_referral as r, first_touch_at as at from inbound.whatsapp_conversation where conversation_id = $1',
        [chat],
      )
    ).rows[0] as {
      r: Record<string, string> | null;
      at: Date | null;
    };

  it("fills the chat's ad data when it has none, with the click time of THAT message; the sender's first referral and the chat's first touch never change; an ad that is there is never replaced", async () => {
    const from = phone();
    await rig.receive(A, { from, text: 'first, no ad' });
    const chat = await chatMust(A, from);
    const firstTouch = (await fingerprint(chat)).firstTouch;
    expect(await identifier(chat), 'no ad data yet').toBeUndefined();
    expect((await senderOf(chat)).r).toBeNull();

    rig.clock.advance(3 * HOUR);
    const sent = new Date(rig.clock.now().getTime() - 5 * MIN);
    await rig.receive(A, { from, text: 'second, from an ad', referral: referral('one'), at: sent });
    expect(await identifier(chat), 'a later ad click fills the chat').toMatchObject({
      ctwa_clid: referral('one').ctwa_clid,
      wa_source_url: 'https://ads.example.com/later-one',
      wa_headline: 'Later headline one',
      clicked_at: sent,
      wa_ad_id: 'ad-later-one',
      wa_ad_type: 'ad',
    });
    expect((await senderOf(chat)).r, "the sender's first referral stays empty").toBeNull();
    expect((await fingerprint(chat)).firstTouch, "the chat's first touch is never written").toEqual(
      firstTouch,
    );

    // a third message from another ad: the ad that is there stays
    rig.clock.advance(HOUR);
    await rig.receive(A, { from, text: 'third, another ad', referral: referral('two') });
    expect(await identifier(chat)).toMatchObject({
      ctwa_clid: referral('one').ctwa_clid,
      wa_headline: 'Later headline one',
      clicked_at: sent,
    });
    expect((await senderOf(chat)).r).toBeNull();
  });

  it("a first message with an ad keeps the sender's first referral; a later other ad changes neither it nor the chat (a control for the rule above)", async () => {
    const from = phone();
    const sent = new Date(rig.clock.now().getTime() - MIN);
    await rig.receive(A, { from, text: 'first, from an ad', referral: referral('first'), at: sent });
    const chat = await chatMust(A, from);
    const before = { id: await identifier(chat), sender: await senderOf(chat) };
    expect(before.id).toMatchObject({ ctwa_clid: referral('first').ctwa_clid, clicked_at: sent });
    expect(before.sender.r).toMatchObject({ ctwa_clid: referral('first').ctwa_clid });
    rig.clock.advance(HOUR);
    await rig.receive(A, { from, text: 'later, another ad', referral: referral('other') });
    expect(await identifier(chat)).toEqual(before.id);
    expect(await senderOf(chat)).toEqual(before.sender);
  });
});

describe('a chat held for staff and a business that is suspended', () => {
  it('a number two Contacts use gives a held chat, and the code joins it', async () => {
    const shared = phone();
    await rig.t.db.withTenant(A.tenantId, async (tx) => {
      for (const name of ['Held Join One', 'Held Join Two']) {
        const c = await createContact(rig.ctx(tx), { name, locationId: A.locationIds[0] as string });
        await addContactPoint(rig.ctx(tx), c.id, { kind: 'phone', value: `+${shared}`, primary: true });
      }
    });
    const r = await tapThenMessage(A, siteA, { from: shared });
    const held = (
      await pg.query('select identity_state from conversation.conversation where id = $1', [r.chat])
    ).rows[0];
    expect(held.identity_state).toBe('held_for_staff');
    expect((await visitOf(pg, r.chat))?.visit.visitor_id).toBe(r.tapped.visit.visitor_id);
  });

  it('while the business is suspended the message is stored and the visit is joined, and no automation event comes out of it', async () => {
    const tapped = await tapOf(rig, siteA); // the tap is made while the business is active: only the message arrives suspended
    rig.clock.advance(2 * MIN);
    await pg.query(
      "update platform.tenant set state = 'suspended', mode = 'normal', state_changed_at = now() where id = $1",
      [A.tenantId],
    );
    try {
      const from = phone();
      const text = withCode(tapped.code);
      await rig.receive(A, { from, text });
      const chat = await chatMust(A, from);
      expect(await messagesOf(chat)).toEqual([{ direction: 'inbound', body: text }]);
      expect(await visitOf(pg, chat), 'joined while suspended').toBeDefined();
      expect(await eventTypesOf(chat), 'no message.received while suspended').not.toContain(
        'message.received',
      );
    } finally {
      await pg.query(
        "update platform.tenant set state = 'active', mode = 'normal', state_changed_at = now() where id = $1",
        [A.tenantId],
      );
    }
  });
});
