// M16-06b: erasing a person removes the visit, the code and the click ids that came with their WhatsApp tap, also when a message with a
// code arrives at that moment (PADR-029, 042; plan .local/m16-plans/m16-06-plan.md, "Life cycle of the data"). The real erasure route
// (`POST /v1/contacts/{id}/erasure`, with every module's hook and the message erasure), the real inbox processor with the erasure
// check a worker has, the public tap route, on real PostgreSQL 18. Synthetic data only; time from the platform clock.
//
// Criteria proved here:
//   * after the erasure of a person whose tap was joined and whose chat was linked to a lead, no table of the business holds their visitor
//     id, click ids, pages, URL values or code; a bystander of the same business and a person of another business keep their visit (so the
//     scan can find it, and the erasure did not simply delete everything)
//   * a message with a code that arrives while the erasure runs (really concurrent, repeated): whichever goes first, nothing of the person's
//     visit is left behind in the chat, the lead or the touch tables. A tap that nobody used stays for its 7 days: it names nobody.
// Not covered: restore and move (the unused taps are not exported or loaded: test/chat-click-restore.test.ts); the 90-day deletion.
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { visitOf } from './support/chat-click.ts';
import {
  chatOf,
  contactOfChat,
  EDITOR,
  type JoinRig,
  MIN,
  newLead,
  ORIGIN_SHOP,
  type Person,
  phone,
  scanTables,
  setUpLeads,
  startJoinRig,
  type Tenant,
  tapOf,
  tapThenMessage,
  withCode,
} from './support/chat-join-rig.ts';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let B: Tenant;
let siteA: Awaited<ReturnType<JoinRig['site']>>;
let siteB: Awaited<ReturnType<JoinRig['site']>>;
let staffA: Person;

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  // "make leads from new WhatsApp chats" off (on by default since M15-S7-4): this file is about the join and the fill
  A = await rig.tenant('Tap Erasure A', 'AE', { chatLeads: false });
  B = await rig.tenant('Tap Erasure B', 'IN', { chatLeads: false });
  await setUpLeads(rig, A);
  await setUpLeads(rig, B);
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP] });
  siteB = await rig.site(B, { origins: [ORIGIN_SHOP] });
  staffA = await rig.member(A.tenantId, EDITOR);
}, 120_000);
afterAll(async () => rig?.stop());

const markers = (who: string) => ({
  visitor: `v_${who}_marker`,
  gclid: `Gclid${who}Marker`,
  fbclid: `Fbclid${who}Marker`,
  page: `${who}-page-marker`,
  campaign: `${who}campaignmarker`,
});
const visitOfWho = (who: string) => {
  const m = markers(who);
  const at = (ms: number) => new Date(rig.clock.now().getTime() + ms).toISOString();
  return rig.visit({
    visitor_id: m.visitor,
    first: {
      at: at(-2 * 86_400_000),
      page: `https://shop.example.com/${m.page}`,
      values: { utm_source: 'google', utm_campaign: m.campaign },
    },
    latest: {
      at: at(-3_600_000),
      page: `https://shop.example.com/${m.page}-latest`,
      values: { utm_source: 'newsletter' },
    },
    click_ids: { gclid: m.gclid, fbclid: m.fbclid },
    clicked_at: at(-86_400_000),
  });
};
const needlesOf = (who: string) => {
  const m = markers(who);
  return [m.visitor, m.gclid, m.fbclid, m.page, m.campaign];
};
const settle = async () => {
  for (let i = 0; i < 6; i++) {
    await rig.run();
    for (let k = 0; k < 20; k++) if ((await rig.pool('d').runOnce()).length === 0) break;
  }
};
const erase = async (who: Person, contactId: string) => {
  const r = await rig.erase(who, contactId);
  expect(r.status, await r.clone().text()).toBe(202);
  await settle();
};

describe('erasing a person whose tap was joined', () => {
  it('leaves no trace of the visit, the code, the click ids or the pages in the business; a bystander and another business keep theirs', async () => {
    const victimCode = 'Q7M2K-9XWTZ';
    const victim = await tapThenMessage(rig, A, siteA, { visit: visitOfWho('victim'), code: victimCode });
    const bystander = await tapThenMessage(rig, A, siteA, { visit: visitOfWho('bystander') });
    const elsewhere = await tapThenMessage(rig, B, siteB, { visit: visitOfWho('elsewhere') });
    const victimContact = await contactOfChat(pg, victim.chat);
    // the victim's chat is linked to a lead that took the visit
    const lead = await newLead(rig, A, victimContact);
    const ok = await rig.link(staffA, victim.chat, lead);
    expect(ok.status).toBe(200);
    const bystanderLead = await newLead(rig, A, await contactOfChat(pg, bystander.chat));
    expect((await rig.link(staffA, bystander.chat, bystanderLead)).status).toBe(200);
    // planted: the scan finds the victim's words in the chat, the lead's touch rows and the message
    const found = await scanTables(pg, [...needlesOf('victim'), victimCode]);
    expect(Object.keys(found)).toEqual(
      expect.arrayContaining([
        'conversation.conversation_visit',
        'inquiry.touch',
        'inquiry.touch_value',
        'inquiry.first_touch_identifier',
      ]),
    );

    await erase(staffA, victimContact);

    expect(
      await scanTables(pg, [...needlesOf('victim'), victimCode]),
      'nothing of the erased person is left in any table',
    ).toEqual({});
    expect(await visitOf(pg, victim.chat)).toBeUndefined();
    // the others keep theirs: the erasure did not delete the world
    expect((await visitOf(pg, bystander.chat))?.visit.visitor_id).toBe(markers('bystander').visitor);
    expect((await visitOf(pg, elsewhere.chat))?.visit.visitor_id).toBe(markers('elsewhere').visitor);
    expect(Object.keys(await scanTables(pg, needlesOf('bystander')))).toEqual(
      expect.arrayContaining(['conversation.conversation_visit', 'inquiry.touch']),
    );
    expect(Object.keys(await scanTables(pg, needlesOf('elsewhere')))).toContain(
      'conversation.conversation_visit',
    );
  });
});

describe('a message with a code arrives while the person is erased (really concurrent, repeated)', () => {
  it('whichever goes first, no visit of the person is left in the chat, the lead or the touch tables; the processing never fails', async () => {
    for (let round = 0; round < 6; round++) {
      const who = `race${round}`;
      const from = phone();
      await rig.receive(A, { from, text: 'first, no code' });
      const chat = (await chatOf(pg, A, from)) as string;
      const contact = await contactOfChat(pg, chat);
      const lead = await newLead(rig, A, contact);
      expect((await rig.link(staffA, chat, lead)).status).toBe(200); // so a join also fills the lead
      const tapped = await tapOf(rig, siteA, { visit: visitOfWho(who) });
      expect(tapped.res.status, `round ${round}: the tap`).toBe(204);
      expect(
        Object.keys(await scanTables(pg, [markers(who).visitor])),
        `round ${round}: the tap holds the visit`,
      ).toContain('inbound.whatsapp_tap');
      rig.clock.advance(2 * MIN);
      await rig.message(A, { from, text: withCode(tapped.code) });
      // the message is stored and due; the erasure and its processing start at the same moment
      const [erased, ran] = await Promise.allSettled([
        rig.erase(staffA, contact),
        rig.pool('b', `erase-race-${round}`).runOnce(),
      ]);
      expect(
        erased.status,
        `round ${round}: the erasure ${erased.status === 'rejected' ? String(erased.reason) : ''}`,
      ).toBe('fulfilled');
      if (erased.status === 'fulfilled')
        expect(erased.value.status, `round ${round}: ${await erased.value.clone().text()}`).toBe(202);
      expect(
        ran.status,
        `round ${round}: processing ${ran.status === 'rejected' ? String(ran.reason) : ''}`,
      ).toBe('fulfilled');
      await settle();

      expect(await visitOf(pg, chat), `round ${round}: no visit on the chat`).toBeUndefined();
      const hits = await scanTables(pg, needlesOf(who));
      // the one thing that may remain is a tap nobody used (the message was blanked before it could join): it names nobody and ends in 7 days
      expect(Object.keys(hits), `round ${round}: where the person's words are`).toEqual(
        Object.keys(hits).filter((t) => t === 'inbound.whatsapp_tap'),
      );
      // the lead holds none of it either way
      expect(
        (await pg.query('select 1 from inquiry.touch where inquiry_id = $1', [lead])).rowCount,
        `round ${round}: the lead's touches`,
      ).toBe(0);
    }
  });
});
