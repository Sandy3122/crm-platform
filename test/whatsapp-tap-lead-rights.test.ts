// M16-06b repair M1 (audit): who may FILL a lead from a chat. Linking a chat to a lead needs the right to work the chat
// (`conversations.manage`) and to see the lead (`inquiries.view`); it must NOT also let that person change the lead: what the chat
// hands to the lead (its visit, its WhatsApp ad data) is a change of the lead, so it needs `inquiries.manage` at the lead's Location
// (the rule of PATCH /v1/inquiries/{id}). Without that right the link is made and the lead stays exactly as it was. A customer's own
// message that joins a code is not a person's change and still fills an open lead. Real PostgreSQL 18, the real composed server,
// the real routes; staff (session) and API clients (bearer token). Synthetic data only; time from the platform clock.
//
// Criteria proved here:
//   * without the lead edit right (also with it at ANOTHER Location only), PATCH /v1/conversations/{id} and POST /v1/conversations
//     with `inquiry_id` make the link and leave the lead as it was: version, identifier row, touches, values, click ids, no feed
//     entry of the lead, no audit row of the lead, no `inquiry.click_ids_filled`; staff and API client alike
//   * with the right at the lead's Location the same calls fill it (so the checks above can fail)
//   * a customer's message that joins a code fills the lead of a chat that a person without the edit right linked
// Not covered: the other rights of the routes (tested with the conversation routes); the screen (06c).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  chatOf,
  contactOfChat,
  EDITOR,
  eventsOfLead,
  HOUR,
  type JoinRig,
  leadView,
  MIN,
  newLead,
  ORIGIN_SHOP,
  type Person,
  phone,
  STAFF,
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
let siteA: Awaited<ReturnType<JoinRig['site']>>;
let other: string;
const callers: Record<string, Person> = {};

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  // "make leads from new WhatsApp chats" off (on by default since M15-S7-4): this file is about the join and the fill
  A = await rig.tenant('Tap Rights A', 'AE', { chatLeads: false });
  await setUpLeads(rig, A);
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP] });
  other = await rig.location(A, 'Tap Rights second');
  const elsewhere = [{ perms: ['inquiries.manage'], locationId: other }];
  callers['staff without the edit right'] = await rig.member(A.tenantId, STAFF);
  callers['staff with the edit right at another Location only'] = await rig.member(
    A.tenantId,
    STAFF,
    elsewhere,
  );
  callers['API client without the edit right'] = await rig.client(A, STAFF);
  callers['API client with the edit right at another Location only'] = await rig.client(A, STAFF, elsewhere);
  callers['staff with the edit right'] = await rig.member(A.tenantId, EDITOR);
  callers['API client with the edit right'] = await rig.client(A, EDITOR);
}, 120_000);
afterAll(async () => rig?.stop());

const withoutRight = [
  'staff without the edit right',
  'staff with the edit right at another Location only',
  'API client without the edit right',
  'API client with the edit right at another Location only',
];
const withRight = ['staff with the edit right', 'API client with the edit right'];
const referral = (n: string) => ({
  source_type: 'ad',
  source_id: `ad-rights-${n}`,
  ctwa_clid: `CtwaRights${n}Quill`,
  source_url: `https://ads.example.com/rights-${n}`,
  headline: `Rights headline ${n}`,
});

/** a chat with a website visit AND WhatsApp ad data, and an open lead of the same person at the first Location */
async function scenario(n: string) {
  const r = await tapThenMessage(rig, A, siteA, { referral: referral(n) });
  const lead = await newLead(rig, A, await contactOfChat(pg, r.chat), { sourceCategory: 'google_ads' });
  return { ...r, lead, ref: referral(n) };
}
const feedOf = async (lead: string) =>
  Number(
    (await pg.query('select count(*)::int as n from platform.change_entry where entity_id = $1', [lead]))
      .rows[0].n,
  );
const auditOf = async (lead: string) =>
  Number(
    (await pg.query('select count(*)::int as n from platform.audit_log where entity_id = $1', [lead])).rows[0]
      .n,
  );
/** everything a fill would change on a lead, and the ways it would be told */
const stateOf = async (lead: string) => ({
  view: await leadView(pg, lead),
  feed: await feedOf(lead),
  audit: await auditOf(lead),
  events: await eventsOfLead(pg, lead),
});
const inquiryOfChat = async (chat: string) =>
  (await pg.query('select inquiry_id from conversation.conversation where id = $1', [chat])).rows[0]
    ?.inquiry_id as string | null;

describe('linking a chat to a lead without the right to change the lead', () => {
  it.each(withoutRight)('PATCH: %s links the chat and the lead stays exactly as it was', async (name) => {
    const who = callers[name] as Person;
    const s = await scenario(`p${name.length}x${Math.floor(Math.random() * 1e6)}`);
    expect((await stateOf(s.lead)).view.touches, 'planted: a lead with nothing of its own').toEqual([]);
    const before = await stateOf(s.lead);
    const res = await rig.link(who, s.chat, s.lead);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await inquiryOfChat(s.chat), 'the link is made').toBe(s.lead);
    expect(await stateOf(s.lead), 'the lead is as it was').toEqual(before);
    expect(
      (await eventsOfLead(pg, s.lead)).filter((t) => t === 'inquiry.click_ids_filled'),
      'no click-id notice',
    ).toEqual([]);
  });

  it.each(withoutRight)(
    'POST: %s makes a chat for the lead and the lead stays exactly as it was',
    async (name) => {
      const who = callers[name] as Person;
      const s = await scenario(`q${name.length}x${Math.floor(Math.random() * 1e6)}`);
      const before = await stateOf(s.lead);
      const res = await rig.send('POST', who, '/v1/conversations', {
        channel: 'whatsapp',
        contact_id: await contactOfChat(pg, s.chat),
        location_id: A.locationIds[0],
        inquiry_id: s.lead,
        identifiers: {
          ctwa_clid: `CtwaRightsPost${Math.floor(Math.random() * 1e9)}Quill`,
          wa_source_url: 'https://ads.example.com/rights-post',
          wa_headline: 'Rights post headline',
        },
      });
      expect(res.status, await res.clone().text()).toBe(201);
      const made = ((await res.json()) as { id: string }).id;
      expect(await inquiryOfChat(made), 'the thread names the lead').toBe(s.lead);
      expect(await stateOf(s.lead), 'the lead is as it was').toEqual(before);
    },
  );
});

describe('with the right to change the lead the same calls fill it (so the checks above can fail)', () => {
  it.each(withRight)('PATCH: %s fills the lead from the chat', async (name) => {
    const who = callers[name] as Person;
    const s = await scenario(`pe${name.length}x${Math.floor(Math.random() * 1e6)}`);
    const before = await stateOf(s.lead);
    const res = await rig.link(who, s.chat, s.lead);
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await stateOf(s.lead);
    expect(after.view.version, 'one change').toBe(before.view.version + 1);
    expect(after.view.touches.map((t) => t.visitor_id)).toEqual([
      s.tapped.visit.visitor_id,
      s.tapped.visit.visitor_id,
    ]);
    expect(after.view.identifier?.gclid).toBe(s.tapped.visit.click_ids.gclid);
    expect(after.view.identifier?.ctwa_clid, 'the ad data came too').toBe(s.ref.ctwa_clid);
    expect(after.view.identifier?.wa_headline).toBe(s.ref.headline);
    expect(after.feed, 'the change is in the feed').toBeGreaterThan(before.feed);
    expect(after.audit).toBeGreaterThan(before.audit);
    expect(after.view.firstTouch, 'the first source never changes').toEqual(before.view.firstTouch);
  });

  it.each(withRight)('POST: %s makes a chat for the lead and the lead gets its ad data', async (name) => {
    const who = callers[name] as Person;
    const s = await scenario(`qe${name.length}x${Math.floor(Math.random() * 1e6)}`);
    const before = await stateOf(s.lead);
    const clid = `CtwaRightsPost${Math.floor(Math.random() * 1e9)}Quill`;
    const res = await rig.send('POST', who, '/v1/conversations', {
      channel: 'whatsapp',
      contact_id: await contactOfChat(pg, s.chat),
      location_id: A.locationIds[0],
      inquiry_id: s.lead,
      identifiers: {
        ctwa_clid: clid,
        wa_source_url: 'https://ads.example.com/rights-post',
        wa_headline: 'Rights post headline',
      },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const after = await stateOf(s.lead);
    expect(after.view.identifier?.ctwa_clid, 'the thread gave its ad data').toBe(clid);
    expect(after.view.version).toBe(before.view.version + 1);
  });
});

describe("a customer's message that joins a code still fills the lead", () => {
  it('a chat linked by a person without the edit right: the lead stays as it was, then the code arrives and the lead gets the visit', async () => {
    const who = callers['staff without the edit right'] as Person;
    const from = phone();
    await rig.receive(A, { from, text: 'first, no code' });
    const chat = (await chatOf(pg, A, from)) as string;
    const lead = await newLead(rig, A, await contactOfChat(pg, chat), { sourceCategory: 'google_ads' });
    const before = await stateOf(lead);
    expect((await rig.link(who, chat, lead)).status).toBe(200);
    expect(await stateOf(lead), 'nothing to give yet, and no right: as it was').toEqual(before);

    const tapped = await tapOf(rig, siteA);
    rig.clock.advance(2 * MIN);
    await rig.receive(A, { from, text: withCode(tapped.code) });
    const after = await stateOf(lead);
    expect(
      after.view.touches.map((t) => t.visitor_id),
      "the customer's own message filled it",
    ).toEqual([tapped.visit.visitor_id, tapped.visit.visitor_id]);
    expect(after.view.identifier?.gclid).toBe(tapped.visit.click_ids.gclid);
    expect(after.view.version).toBe(before.view.version + 1);
    expect(after.view.firstTouch).toEqual(before.view.firstTouch);
    // the notice of a click id filled is not a business event
    for (const t of after.events.slice(before.events.length)) expect(t).toBe('inquiry.click_ids_filled');
    rig.clock.advance(HOUR);
  });
});
