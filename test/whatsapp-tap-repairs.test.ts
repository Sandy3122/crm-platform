// M16-06b repairs L1, L2 and L3 (audit), written from the criteria before the repairs. Real PostgreSQL 18, the real inbox processor.
//   L1 a fault inside the fill of a LATER ad click never loses or delays the message: the message, its event and the chat's message
//      are as for a message without an ad; the fill is skipped from the third attempt (as the join of a code is)
//   L2 a later ad click whose send time is 90 days old or older writes no click id (and no click time) on the chat; one just under does
//   L3 a second visit with the same click ids and another click time joins without a fault: the visit and `joined_at` are the new
//      ones, the click ids and their click time stay
// Not covered: which other words of an old ad click are kept (the rule of 06a); the lead (other files).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { identifierOf, visitOf } from './support/chat-click.ts';
import {
  DAY,
  HOUR,
  type JoinRig,
  MIN,
  ORIGIN_SHOP,
  phone,
  plantFault,
  startJoinRig,
  type Tenant,
  tapOf,
  withCode,
} from './support/chat-join-rig.ts';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let siteA: Awaited<ReturnType<JoinRig['site']>>;

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  // "make leads from new WhatsApp chats" off (on by default since M15-S7-4): this file is about the join and the fill
  A = await rig.tenant('Tap Repairs A', 'AE', { chatLeads: false });
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP] });
}, 120_000);
afterAll(async () => rig?.stop());

const chatMust = async (from: string): Promise<string> => {
  const id = (
    await pg.query(
      'select conversation_id from inbound.whatsapp_conversation where tenant_id = $1 and contact_wa_id = $2',
      [A.tenantId, from],
    )
  ).rows[0]?.conversation_id;
  if (!id) throw new Error(`no chat for ${from}`);
  return id;
};
const referral = (n: string) => ({
  source_type: 'ad',
  source_id: `ad-repair-${n}`,
  ctwa_clid: `CtwaRepair${n}Quill`,
  source_url: `https://ads.example.com/repair-${n}`,
  headline: `Repair headline ${n}`,
});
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
const workOf = async (inboxId: string) =>
  (
    await pg.query(
      `select state, attempt from platform.work_item where kind = 'inbound.process_inbox' and ref_id = $1`,
      [inboxId],
    )
  ).rows[0] as { state: string; attempt: number } | undefined;
const processed = async (inboxId: string) =>
  (await pg.query('select processed from inbound.inbox where id = $1', [inboxId])).rows[0]
    ?.processed as boolean;
const messageCount = async (from: string) =>
  (
    await pg.query(
      `select count(*)::int as n from conversation.message_stub m join inbound.whatsapp_conversation w on w.conversation_id = m.conversation_id
        where w.tenant_id = $1 and w.contact_wa_id = $2`,
      [A.tenantId, from],
    )
  ).rows[0].n as number;

describe('L1: a fault while filling a later ad click never loses or delays the message', () => {
  it('a fault the savepoint can catch: done on the first attempt, the message and its event as for a message without an ad, the chat has no ad data; the next ad click fills it', async () => {
    const fault = await plantFault(pg, { name: 'adfill', table: 'conversation.conversation_identifier' });
    try {
      const from = phone();
      const control = phone();
      await rig.receive(A, { from, text: 'first, no ad' });
      await rig.receive(A, { from: control, text: 'first, no ad' });
      const chat = await chatMust(from);
      const controlChat = await chatMust(control);
      rig.clock.advance(HOUR);
      await fault.arm();
      let entry: { inboxId: string };
      try {
        entry = await rig.receive(A, { from, text: 'second, from an ad', referral: referral('one') });
        // the control: the same second message without an ad, at the same time, takes the same way
        await rig.receive(A, { from: control, text: 'second, from an ad' });
      } finally {
        await fault.disarm();
      }
      expect(await processed(entry.inboxId)).toBe(true);
      expect(await workOf(entry.inboxId), 'not delayed, not retried').toMatchObject({
        state: 'done',
        attempt: 1,
      });
      expect(await messagesOf(chat), 'both messages are on the thread').toEqual([
        { direction: 'inbound', body: 'first, no ad' },
        { direction: 'inbound', body: 'second, from an ad' },
      ]);
      expect(await eventTypesOf(chat), 'its event is as without a fault').toEqual(
        await eventTypesOf(controlChat),
      );
      expect(await identifierOf(pg, chat), 'the fill was undone alone').toBeUndefined();

      // no fault now: the next message of an ad click fills the chat (the fill was not burned)
      rig.clock.advance(HOUR);
      await rig.receive(A, { from, text: 'third, from the ad again', referral: referral('one') });
      expect(await identifierOf(pg, chat)).toMatchObject({ ctwa_clid: referral('one').ctwa_clid });
      // no ad click id in the log
      expect(rig.logged.join('\n')).not.toContain(referral('one').ctwa_clid);
    } finally {
      await fault.remove();
    }
  });

  it('a fault no savepoint can catch: attempts 1 and 2 leave the entry waiting, attempt 3 stores the message without the fill', async () => {
    const fault = await plantFault(pg, {
      name: 'adfillcommit',
      table: 'conversation.conversation_identifier',
      deferred: true,
    });
    try {
      const from = phone();
      await rig.receive(A, { from, text: 'first, no ad' });
      const chat = await chatMust(from);
      rig.clock.advance(HOUR);
      const entry = await rig.message(A, { from, text: 'second, from an ad', referral: referral('two') });
      await fault.arm();
      for (const attempt of [1, 2]) {
        for (let i = 0; i < 6 && (await workOf(entry.inboxId))?.attempt !== attempt; i++)
          await rig.pool('b').runOnce();
        expect(await workOf(entry.inboxId), `attempt ${attempt}`).toMatchObject({ attempt });
        expect(await processed(entry.inboxId), `after attempt ${attempt} nothing is stored`).toBe(false);
        expect(await messageCount(from)).toBe(1);
        rig.clock.advance(5 * MIN);
      }
      for (let i = 0; i < 6 && !(await processed(entry.inboxId)); i++) await rig.pool('b').runOnce();
      expect(await workOf(entry.inboxId), 'the third attempt finishes the item').toMatchObject({
        state: 'done',
        attempt: 3,
      });
      expect(await messageCount(from), 'the message arrives').toBe(2);
      expect(await identifierOf(pg, chat), 'without the fill').toBeUndefined();
      expect(await eventTypesOf(chat)).toContain('message.received');
    } finally {
      await fault.disarm();
      await fault.remove();
    }
  });
});

describe('L2: a later ad click that is 90 days old or older writes no click id on the chat', () => {
  it.each([
    [80, true],
    [89, true],
    [90, false],
    [91, false],
    [365, false],
  ] as const)('an ad click sent %i days ago: click id kept = %s', async (days, kept) => {
    const from = phone();
    const sent = new Date(rig.clock.now().getTime() - days * DAY);
    // the first message came a minute before it, without an ad
    await rig.receive(A, { from, text: 'first, no ad', at: new Date(sent.getTime() - MIN) });
    const chat = await chatMust(from);
    const ad = referral(`age${days}`);
    await rig.receive(A, { from, text: 'second, from an old ad', referral: ad, at: sent });
    const row = await identifierOf(pg, chat);
    if (kept) {
      expect(row, `${days} days`).toMatchObject({ ctwa_clid: ad.ctwa_clid });
      expect(row?.clicked_at?.toISOString(), 'the click time is the message time').toBe(sent.toISOString());
    } else {
      expect(row?.ctwa_clid ?? null, `${days} days: no click id`).toBeNull();
      expect(row?.clicked_at ?? null, `${days} days: no click time`).toBeNull();
      expect(JSON.stringify(row ?? {}), 'the id is nowhere in the row').not.toContain(ad.ctwa_clid);
    }
    // the message itself always arrives
    expect((await messagesOf(chat)).map((m) => m.body)).toEqual(['first, no ad', 'second, from an old ad']);
  });
});

describe('L3: a second visit with the same click ids and another click time joins without a fault', () => {
  /** the tap just made, its stored visit replaced as an older script made it: a click id also among the URL values */
  async function tapWithUrlClick(visit: Record<string, unknown>) {
    const tapped = await tapOf(rig, siteA);
    expect(tapped.res.status).toBe(204);
    const r = await pg.query(
      `update inbound.whatsapp_tap set visit = $2::jsonb
        where tenant_id = $1 and (tenant_id, code_hash, created_at) in
              (select tenant_id, code_hash, created_at from inbound.whatsapp_tap where tenant_id = $1
                order by created_at desc, ctid desc limit 1)`,
      [A.tenantId, JSON.stringify(visit)],
    );
    expect(r.rowCount, 'planted: the stored visit is replaced').toBe(1);
    return tapped;
  }

  it('the visit and joined_at are the new ones; the click ids and their click time stay; the code is used up', async () => {
    const at = (ms: number) => new Date(rig.clock.now().getTime() + ms).toISOString();
    // the writer keeps the click ids of the visit first and adds one named among the URL values last; the database keeps the keys
    // shortest first: the same two ids come in two orders (a comparison of the texts says "other ids", and the table refuses to re-time them)
    const visitOf2 = (clickedAt: string, latestPage: string) => ({
      visitor_id: `v_same_ids_${Math.floor(Math.random() * 1e9)}`,
      first: {
        at: at(-3 * DAY),
        page: 'https://shop.example.com/same-first',
        values: { utm_source: 'google', fbc: 'fb.1.1700000000.SameClickQuill' },
      },
      latest: { at: at(-HOUR), page: latestPage, values: { utm_source: 'second' } },
      click_ids: { gclid: 'GclidSameClickQuill' },
      clicked_at: clickedAt,
    });
    const one = visitOf2(at(-3 * DAY), 'https://shop.example.com/first-page');
    const two = visitOf2(at(-DAY), 'https://shop.example.com/second-page');
    const from = phone();
    const first = await tapWithUrlClick(one);
    rig.clock.advance(2 * MIN);
    await rig.receive(A, { from, text: withCode(first.code) });
    const chat = await chatMust(from);
    const joinedOne = await visitOf(pg, chat);
    expect(joinedOne?.visit.visitor_id, 'the first visit is joined').toBe(one.visitor_id);
    expect(Object.keys(joinedOne?.click_ids ?? {}).sort(), 'planted: two click ids').toEqual([
      'fbc',
      'gclid',
    ]);
    expect(joinedOne?.clicked_at?.toISOString()).toBe(one.clicked_at);

    rig.clock.advance(HOUR);
    const second = await tapWithUrlClick(two);
    rig.clock.advance(2 * MIN);
    const secondSent = new Date(rig.clock.now().getTime() - MIN);
    const entry = await rig.receive(A, { from, text: withCode(second.code), at: secondSent });
    expect(await workOf(entry.inboxId), 'no fault, no retry').toMatchObject({ state: 'done', attempt: 1 });
    const joinedTwo = await visitOf(pg, chat);
    expect(joinedTwo?.visit.visitor_id, 'the new visit is there').toBe(two.visitor_id);
    expect(JSON.stringify(joinedTwo?.visit)).toContain('second-page');
    expect(joinedTwo?.joined_at.toISOString(), 'joined at the time the message was sent').toBe(
      secondSent.toISOString(),
    );
    expect(joinedTwo?.click_ids, 'the same click ids stay').toEqual(joinedOne?.click_ids);
    expect(joinedTwo?.clicked_at?.toISOString(), 'with their own click time').toBe(one.clicked_at);
    const left = (
      await pg.query('select count(*)::int as n from inbound.whatsapp_tap where tenant_id = $1', [A.tenantId])
    ).rows[0].n;
    expect(left, 'both codes are used up').toBe(0);
    expect(await messagesOf(chat)).toHaveLength(2);
  });
});
