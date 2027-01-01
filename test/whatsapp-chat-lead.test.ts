// M15-S7 S7-4 (PADR-105; owner, 2026-12-30): a lead from a WhatsApp chat, and its New / Returning label. Through the public tap route
// and the REAL inbox processor and lead intake of the composed runtime (test/support/chat-join-rig.ts), on real PostgreSQL 18.
// Synthetic data only (made-up ids, the reserved phone range); time from the platform clock.
//
// Criteria proved here:
//   * the first message of a new chat makes ONE lead through the lead intake: the thread names it, its source is the website of the
//     matched visit (the visit, the site's own id go with it), the inbox entry notes `created`; no match: source `unknown`
//   * a person with an OPEN lead gets the chat linked to it: no second lead
//   * the switch off: no lead
//   * no duplicate: a redelivery, two messages of a new sender processed at the same moment (repeated), a fault on the first attempt
//   * the label: `known_number` (the Contact existed), `same_visitor` with the earlier lead's id (the same website visitor, a new
//     phone; a hint, never a merge), `new`
//   * isolation: another business's lead with the same website visitor is never seen by the label
//   * erasure of the earlier lead leaves the hint pointer null (in the table and in the answer); the kind stays
//   * the answer gives the earlier lead's id only to a reader who may see that lead
// Review of 2026-12-31:
//   * owner amendment A: no OPEN lead = a new lead (a closed one gives "known number"); one lead per turn, never per message; a
//     later message links the chat to the person's open lead
//   * never while the business is suspended (M1), never for STOP, never for an erased number (`erased` noted)
//   * the marks and the label only on the single read by a person; a chat's only for a reader of its bodies there (M5, L8);
//     the earlier lead of a held person named only to who may see held people (L8)
//   * a form lead keeps its visit's checked marks and gets the label the same way (M6)
// M15-WA-M (owner, 2027-01-01): a photo or a voice note as the first message makes the lead exactly as a text does; a
// caption is the message body; the media link and id are kept nowhere but the raw inbox entry.
// Not covered: schema 107 (no test database of 107 exists); the screen (S7-5).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addContactPoint } from '../src/modules/contact/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { addWebsite, type WebsiteView } from '../src/platform/inbound/websites.ts';
import { setChatLeads } from '../src/platform/messaging/chat-leads.ts';
import {
  chatOf,
  contactOfChat,
  EDITOR,
  type JoinRig,
  type Json,
  MIN,
  newLead,
  newPerson,
  ORIGIN_SHOP,
  type Person,
  phone,
  plantFault,
  STAFF,
  scanTables,
  setUpLeads,
  startJoinRig,
  type Tenant,
  tapThenMessage,
} from './support/chat-join-rig.ts';
import { trackingCtx } from './support/tracking-rig.ts';

/** the first customer's shape (the `v_two_parts` preset) */
const PATTERN = '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b';

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let B: Tenant;
/** a business with the switch off */
let C: Tenant;
let siteA: WebsiteView;
let siteB: WebsiteView;
let codesA: WebsiteView;
let staffA: Person;
let staffB: Person;

let idSeq = 0;
/** a made-up id of the pattern's shape, one per call */
const newId = () => `v_cl${String(++idSeq).padStart(4, '0')}qz_lead${idSeq}`;

async function siteIdSite(tn: Tenant, name: string): Promise<WebsiteView> {
  return rig.t.db.withTenant(tn.tenantId, (tx) =>
    addWebsite(trackingCtx(tx, rig.clock), {
      name,
      allowedOrigins: [ORIGIN_SHOP],
      whatsapp: {
        mode: 'site_id',
        siteId: { source: 'local_storage', name: '_synthetic_vid', pattern: PATTERN },
      },
    }),
  );
}

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  A = await rig.tenant('Chat Lead A', 'AE');
  B = await rig.tenant('Chat Lead B', 'AE');
  C = await rig.tenant('Chat Lead C', 'AE');
  for (const tn of [A, B, C]) await setUpLeads(rig, tn);
  siteA = await siteIdSite(A, 'Site id A');
  siteB = await siteIdSite(B, 'Site id B');
  codesA = await rig.site(A, { name: 'Codes A' });
  staffA = await rig.member(A.tenantId, EDITOR);
  staffB = await rig.member(B.tenantId, EDITOR);
  await rig.t.db.withTenant(C.tenantId, (tx) => setChatLeads(tx, rig.clock, false, null));
}, 120_000);
afterAll(async () => rig?.stop());

/** POST {site_id, visit} to the website's tap route; the visit as sent */
async function siteTap(site: WebsiteView, id: string, visit: Json = rig.visit()): Promise<Json> {
  const res = await rig.tap(site.publicKey, {
    origin: ORIGIN_SHOP,
    raw: JSON.stringify({ site_id: id, visit }),
  });
  expect(res.status, res.body).toBe(204);
  return visit;
}
async function message(tn: Tenant, text: string, from = phone()) {
  const sent = await rig.receive(tn, { from, text });
  const chat = await chatOf(pg, tn, from);
  if (!chat) throw new Error('no chat after the message');
  return { ...sent, chat, from };
}
const leadsOfContact = async (contactId: string): Promise<string[]> =>
  (await pg.query('select id from inquiry.inquiry where contact_id = $1 order by id', [contactId])).rows.map(
    (r) => r.id as string,
  );
const leadOfChat = async (chat: string): Promise<string | null> =>
  (await pg.query('select inquiry_id from conversation.conversation where id = $1', [chat])).rows[0]
    ?.inquiry_id as string | null;
const lead = async (id: string) =>
  (
    await pg.query(
      `select f.source_category, i.site_visitor_id, i.whatsapp_ref, i.returning_kind, i.same_visitor_lead_id
         from inquiry.first_touch f join inquiry.first_touch_identifier i using (inquiry_id) where f.inquiry_id = $1`,
      [id],
    )
  ).rows[0] as {
    source_category: string;
    site_visitor_id: string | null;
    whatsapp_ref: string | null;
    returning_kind: string | null;
    same_visitor_lead_id: string | null;
  };
const touchVisitors = async (id: string): Promise<string[]> =>
  (await pg.query('select distinct visitor_id from inquiry.touch where inquiry_id = $1', [id])).rows.map(
    (r) => r.visitor_id as string,
  );
const outcomeOf = async (inboxId: string) =>
  (await pg.query('select lead_outcome from inbound.inbox where id = $1', [inboxId])).rows[0]?.lead_outcome as
    | string
    | null;
/** a person of the business with this phone (a Contact made before any chat) */
async function knownPerson(tn: Tenant, digits: string): Promise<string> {
  const id = await newPerson(rig, tn, 'Synthetic Known Person');
  await rig.t.db.withTenant(tn.tenantId, (tx) =>
    addContactPoint(rig.ctx(tx), id, { kind: 'phone', value: `+${digits}`, primary: true }),
  );
  return id;
}

describe('a new chat makes one lead', () => {
  it('with the website visit it matched by the site id: source, visit, the id, the thread linked, the entry noted', async () => {
    const id = newId();
    // no click id, so the standard source rule leaves the source as the website of the visit
    const visit = await siteTap(siteA, id, rig.visit({ click_ids: {} }));
    rig.clock.advance(2 * MIN);
    const r = await message(A, `${id} Hello, I would like a visit`);
    const person = await contactOfChat(pg, r.chat);
    const leads = await leadsOfContact(person);
    expect(leads, 'one lead').toHaveLength(1);
    const made = leads[0] as string;
    expect(await leadOfChat(r.chat), 'the thread names its lead').toBe(made);
    const row = await lead(made);
    expect(row.source_category, 'the website of the visit').toBe('website');
    expect(row.site_visitor_id, "the site's own id goes with the lead").toBe(id);
    expect(row.returning_kind).toBe('new');
    expect(await touchVisitors(made), 'the visit went with it').toEqual([visit.visitor_id]);
    expect(await outcomeOf(r.inboxId)).toBe('created');
    // the lead answer carries the marks and the label
    const res = await rig.send('GET', staffA, `/v1/inquiries/${made}`);
    const body = (await res.json()) as Json;
    expect(body.website_match).toEqual({ site_visitor_id: id, whatsapp_ref: null });
    expect(body.returning).toEqual({ kind: 'new', same_visitor_lead_id: null });
    // and so does the chat's
    const chat = (await (await rig.send('GET', staffA, `/v1/conversations/${r.chat}`)).json()) as Json;
    expect(chat.website_match).toEqual({ site_visitor_id: id, whatsapp_ref: null });
    expect(chat.returning).toEqual({ kind: 'new', same_visitor_lead_id: null });
    // the id is in no log line
    expect(rig.logged.join('\n')).not.toContain(id);
  });

  it('a code tap gives the lead its code; a chat that matched nothing has the source unknown', async () => {
    const tapped = await tapThenMessage(rig, A, codesA);
    const made = (await leadOfChat(tapped.chat)) as string;
    expect(made).not.toBeNull();
    expect((await lead(made)).whatsapp_ref).toBe(tapped.tapped.code);
    const plain = await message(A, 'Hello, do you open on Saturday?');
    const unknown = (await leadOfChat(plain.chat)) as string;
    expect(unknown, 'a lead all the same').not.toBeNull();
    expect((await lead(unknown)).source_category).toBe('unknown');
  });
});

describe('a message that is not text (M15-WA-M; owner, 2027-01-01)', () => {
  it('a photo as the first message makes the lead as a text does; its caption is the message, the media link is kept nowhere', async () => {
    const from = phone();
    const link = 'https://media.synthetic.invalid/signed/photo-link-wam1';
    const sent = await rig.receive(A, {
      from,
      media: {
        type: 'image',
        image: {
          id: 'media-id-synthetic-wam1',
          mime_type: 'image/jpeg',
          caption: 'Synthetic caption wam1',
          url: link,
        },
      },
    });
    const chat = await chatOf(pg, A, from);
    if (!chat) throw new Error('no chat after the photo');
    const made = await leadOfChat(chat);
    expect(made, 'a lead, exactly as for a text').not.toBeNull();
    expect(await leadsOfContact(await contactOfChat(pg, chat))).toHaveLength(1);
    expect(await outcomeOf(sent.inboxId)).toBe('created');
    const bodies = (
      await pg.query('select body from conversation.message_stub where conversation_id = $1', [chat])
    ).rows.map((r) => r.body as string | null);
    expect(bodies, 'the caption is the message on the thread').toEqual(['Synthetic caption wam1']);
    // the signed link and the media id are in no table but the raw inbox entry (blanked by the 30-day clearing)
    const hits = await scanTables(pg, [link, 'media-id-synthetic-wam1']);
    expect(Object.keys(hits).filter((t) => t !== 'inbound.inbox')).toEqual([]);
    expect(rig.logged.join('\n')).not.toContain('Synthetic caption wam1');
  });

  it('a voice note with no caption still makes the lead; its line on the thread has no body', async () => {
    const from = phone();
    await rig.receive(A, {
      from,
      media: { type: 'audio', audio: { id: 'media-id-synthetic-wam2', voice: true } },
    });
    const chat = await chatOf(pg, A, from);
    if (!chat) throw new Error('no chat after the voice note');
    expect(await leadOfChat(chat)).not.toBeNull();
    const rows = (
      await pg.query('select body from conversation.message_stub where conversation_id = $1', [chat])
    ).rows;
    expect(rows).toEqual([{ body: null }]);
  });
});

describe('an open lead gets the chat', () => {
  it('a person with an open lead: the chat is linked to it and no new lead is made', async () => {
    const from = phone();
    const person = await knownPerson(A, from);
    const open = await newLead(rig, A, person);
    const r = await message(A, 'Hello, about my visit', from);
    expect(await contactOfChat(pg, r.chat)).toBe(person);
    expect(await leadsOfContact(person), 'still one lead').toEqual([open]);
    expect(await leadOfChat(r.chat), 'linked to the open lead').toBe(open);
    expect(await outcomeOf(r.inboxId), 'logged as joined to the open lead').toBe('linked');
  });
});

describe('the switch', () => {
  it('off: a new chat makes no lead', async () => {
    const r = await message(C, 'Hello, I would like a visit');
    expect(await leadsOfContact(await contactOfChat(pg, r.chat))).toEqual([]);
    expect(await leadOfChat(r.chat)).toBeNull();
    expect(await outcomeOf(r.inboxId)).toBeNull();
  });
});

describe('never a duplicate', () => {
  it('the same message delivered twice makes one lead', async () => {
    const first = await message(A, 'Hello, I would like a visit');
    await rig.receive(A, {
      from: first.from,
      text: 'Hello, I would like a visit',
      id: first.wamid,
      vendorEventId: `${first.wamid}-redelivery`,
    });
    expect(await leadsOfContact(await contactOfChat(pg, first.chat))).toHaveLength(1);
  });

  it('two messages of a new sender processed at the same moment make one lead (repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      const from = phone();
      await rig.message(A, { from, text: 'Hello' });
      await rig.message(A, { from, text: 'I would like a visit' });
      await Promise.all(
        [rig.pool('b', `chat-race-${round}-1`), rig.pool('b', `chat-race-${round}-2`)].map((p) =>
          p.runOnce(),
        ),
      );
      await rig.run();
      const chat = await chatOf(pg, A, from);
      expect(chat, `round ${round}: one chat`).toBeDefined();
      const leads = await leadsOfContact(await contactOfChat(pg, chat as string));
      expect(leads, `round ${round}: one lead`).toHaveLength(1);
      expect(await leadOfChat(chat as string)).toBe(leads[0]);
    }
  });

  it('a fault while the lead is made: the entry retries and then makes exactly one lead', async () => {
    const fault = await plantFault(pg, { name: 'chat_lead', table: 'inquiry.inquiry' });
    try {
      await fault.arm();
      const from = phone();
      const entry = await rig.message(A, { from, text: 'Hello, I would like a visit' });
      await rig.pool('b').runOnce();
      const processed = async () =>
        (await pg.query('select processed from inbound.inbox where id = $1', [entry.inboxId])).rows[0]
          ?.processed;
      expect(await processed(), 'the first attempt is undone as a whole').toBe(false);
      await fault.disarm();
      rig.clock.advance(5 * MIN);
      for (let i = 0; i < 6 && !(await processed()); i++) await rig.pool('b').runOnce();
      expect(await processed()).toBe(true);
      const chat = (await chatOf(pg, A, from)) as string;
      expect(await leadsOfContact(await contactOfChat(pg, chat))).toHaveLength(1);
    } finally {
      await fault.disarm();
      await fault.remove();
    }
  });
});

describe('the New / Returning label', () => {
  it('known_number: the Contact existed before the chat', async () => {
    const from = phone();
    const person = await knownPerson(A, from);
    const r = await message(A, 'Hello', from);
    const made = (await leadOfChat(r.chat)) as string;
    expect(await leadsOfContact(person)).toEqual([made]);
    expect((await lead(made)).returning_kind).toBe('known_number');
  });

  it('same_visitor: a new phone with the site id of an earlier lead names that lead (never merged); new: neither', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const first = await message(A, `${id} Hello`);
    const earlier = (await leadOfChat(first.chat)) as string;
    rig.clock.advance(MIN);
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const second = await message(A, `${id} Hello from my other phone`);
    const later = (await leadOfChat(second.chat)) as string;
    expect(later).not.toBe(earlier);
    expect(await contactOfChat(pg, second.chat), 'a hint, never a merge').not.toBe(
      await contactOfChat(pg, first.chat),
    );
    expect(await lead(later)).toMatchObject({
      returning_kind: 'same_visitor',
      same_visitor_lead_id: earlier,
    });
    const body = (await (await rig.send('GET', staffA, `/v1/inquiries/${later}`)).json()) as Json;
    expect(body.returning).toEqual({ kind: 'same_visitor', same_visitor_lead_id: earlier });
  });

  it("same_visitor by the script's visitor id of an earlier lead's visit", async () => {
    const person = await newPerson(rig, A, 'Synthetic Form Person');
    const visit = rig.visit();
    const earlier = await newLead(rig, A, person, {
      visit: { visitorId: visit.visitor_id, first: { page: 'https://shop.example.com/' } },
    });
    const tapped = await tapThenMessage(rig, A, codesA, { visit });
    const later = (await leadOfChat(tapped.chat)) as string;
    expect(await lead(later)).toMatchObject({
      returning_kind: 'same_visitor',
      same_visitor_lead_id: earlier,
    });
  });

  it('the answer names the earlier lead only to a reader who may see it', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const first = await message(A, `${id} Hello`);
    const earlier = (await leadOfChat(first.chat)) as string;
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const later = (await leadOfChat((await message(A, `${id} Hi`)).chat)) as string;
    // the earlier lead moves to another Location; the reader sees leads at the first Location only
    const other = await rig.location(A, 'Synthetic Second Location');
    await pg.query('update inquiry.inquiry set location_id = $2 where id = $1', [earlier, other]);
    const here = A.locationIds[0] as string;
    const scoped = await rig.member(
      A.tenantId,
      STAFF.filter((p) => p !== 'inquiries.view'),
      [{ perms: ['inquiries.view'], locationId: here }],
    );
    const body = (await (await rig.send('GET', scoped, `/v1/inquiries/${later}`)).json()) as Json;
    expect(body.returning, 'the kind stays, the pointer is not shown').toEqual({
      kind: 'same_visitor',
      same_visitor_lead_id: null,
    });
  });
});

describe('isolation', () => {
  it("another business's lead with the same website visitor is never seen by the label", async () => {
    const id = newId();
    await siteTap(siteB, id);
    rig.clock.advance(2 * MIN);
    const inB = await message(B, `${id} Hello`);
    const leadB = (await leadOfChat(inB.chat)) as string;
    expect((await lead(leadB)).site_visitor_id).toBe(id);
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const inA = await message(A, `${id} Hello`);
    const leadA = (await leadOfChat(inA.chat)) as string;
    expect(await lead(leadA), "B's lead is not A's earlier lead").toMatchObject({
      returning_kind: 'new',
      same_visitor_lead_id: null,
    });
    // and B's reader never gets A's lead
    const res = await rig.send('GET', staffB, `/v1/inquiries/${leadA}`);
    expect(res.status).toBe(404);
  });
});

describe('erasure', () => {
  it('erasing the earlier lead leaves the hint pointer null; the kind stays', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const first = await message(A, `${id} Hello`);
    const earlier = (await leadOfChat(first.chat)) as string;
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const later = (await leadOfChat((await message(A, `${id} Hi`)).chat)) as string;
    expect((await lead(later)).same_visitor_lead_id, 'planted: the hint names the earlier lead').toBe(
      earlier,
    );

    const res = await rig.erase(staffA, await contactOfChat(pg, first.chat));
    expect(res.status, await res.clone().text()).toBe(202);
    for (let i = 0; i < 6; i++) {
      await rig.run();
      for (let k = 0; k < 20; k++) if ((await rig.pool('d').runOnce()).length === 0) break;
    }
    expect(await lead(later)).toMatchObject({ returning_kind: 'same_visitor', same_visitor_lead_id: null });
    const body = (await (await rig.send('GET', staffA, `/v1/inquiries/${later}`)).json()) as Json;
    expect(body.returning).toEqual({ kind: 'same_visitor', same_visitor_lead_id: null });
  });
});

// ---- review of 2026-12-31 -------------------------------------------------------------------------------------------------

/** a lead closed as won (planted as whatsapp-tap-lead.test.ts does: the rules of the table are off for this one statement) */
async function closeLead(id: string) {
  await pg.query('set session_replication_role = replica');
  try {
    await pg.query(
      "update inquiry.inquiry set outcome = 'won', closed_at = $2, outcome_reason = 'explicit' where id = $1",
      [id, rig.clock.now()],
    );
  } finally {
    await pg.query('set session_replication_role = default');
  }
}
const leadAnswer = async (who: Person, id: string) =>
  (await (await rig.send('GET', who, `/v1/inquiries/${id}`)).json()) as Json;
const chatAnswer = async (who: Person, id: string) =>
  (await (await rig.send('GET', who, `/v1/conversations/${id}`)).json()) as Json;

describe('no open lead = a new lead (owner, 2026-12-31: PADR-105 amendment A)', () => {
  it('a person whose only lead is closed gets a new lead "Returning: known number"; the chat names the new one', async () => {
    const from = phone();
    const person = await knownPerson(A, from);
    const old = await newLead(rig, A, person);
    await closeLead(old);
    const r = await message(A, 'Hello again, I would like another visit', from);
    const leads = await leadsOfContact(person);
    expect(leads, 'a second lead').toHaveLength(2);
    const made = leads.find((l) => l !== old) as string;
    expect(await leadOfChat(r.chat)).toBe(made);
    expect((await lead(made)).returning_kind).toBe('known_number');
    expect(await outcomeOf(r.inboxId)).toBe('created');
  });

  it('a later message on a chat whose lead was closed makes a new lead; one on a chat with an open lead makes none', async () => {
    const r = await message(A, 'Hello, first visit please');
    const person = await contactOfChat(pg, r.chat);
    const first = (await leadOfChat(r.chat)) as string;
    // the next message of the same turn: the chat already names an open lead
    const again = await rig.receive(A, { from: r.from, text: 'Thank you' });
    expect(await leadsOfContact(person), 'one lead per turn, not per message').toEqual([first]);
    expect(await outcomeOf(again.inboxId)).toBeNull();
    // the lead is closed (won); months later the customer writes again on the same chat
    await closeLead(first);
    rig.clock.advance(30 * 24 * 60 * MIN);
    const later = await rig.receive(A, { from: r.from, text: 'Hello, I need another visit' });
    const leads = await leadsOfContact(person);
    expect(leads).toHaveLength(2);
    const second = leads.find((l) => l !== first) as string;
    expect(await leadOfChat(r.chat), 'the chat names the new lead').toBe(second);
    expect((await lead(second)).returning_kind, 'known before this message').toBe('known_number');
    expect(await outcomeOf(later.inboxId)).toBe('created');
  });

  it('a later message whose person has another open lead links the chat to it', async () => {
    const r = await message(A, 'Hello');
    const person = await contactOfChat(pg, r.chat);
    const first = (await leadOfChat(r.chat)) as string;
    await closeLead(first);
    const open = await newLead(rig, A, person);
    await rig.receive(A, { from: r.from, text: 'About my booking' });
    expect(await leadOfChat(r.chat)).toBe(open);
    expect((await leadsOfContact(person)).sort()).toEqual([first, open].sort());
  });
});

describe('messages that never make a lead', () => {
  it('while the business is suspended: the message is stored, no lead (review M1, PADR-098)', async () => {
    await pg.query(
      "update platform.tenant set state = 'suspended', mode = 'normal', state_changed_at = now() where id = $1",
      [A.tenantId],
    );
    try {
      const r = await message(A, 'Hello, I would like a visit');
      expect(await leadOfChat(r.chat)).toBeNull();
      expect(await leadsOfContact(await contactOfChat(pg, r.chat))).toEqual([]);
      expect(await outcomeOf(r.inboxId)).toBeNull();
    } finally {
      await pg.query(
        "update platform.tenant set state = 'active', mode = 'normal', state_changed_at = now() where id = $1",
        [A.tenantId],
      );
    }
    // a control: the same business, active again, makes one
    const after = await message(A, 'Hello, I would like a visit');
    expect(await leadOfChat(after.chat)).not.toBeNull();
  });

  it('STOP as the first message makes no lead; the next real message does', async () => {
    const r = await message(A, 'STOP');
    expect(await leadOfChat(r.chat)).toBeNull();
    expect(await outcomeOf(r.inboxId)).toBeNull();
    const next = await rig.receive(A, { from: r.from, text: 'Sorry, I do want a visit' });
    expect(await leadOfChat(r.chat)).not.toBeNull();
    expect(await outcomeOf(next.inboxId)).toBe('created');
    // the lead is made (amendment A), but no automated message reaches the person: a plain message is no START, and the send
    // path checks the STOP when the send is asked for (send.ts, `stopForAll`: a STOP to any number of the business)
    const send = rig.app.runtime.messaging.send;
    if (!send) throw new Error('no send path in the runtime');
    const contactId = await contactOfChat(pg, r.chat);
    // the Location sends through the business's connection (the rig connects one but maps no Location)
    await pg.query(
      `insert into inbound.connection_location (tenant_id, connection_id, location_id)
       select $1, $2, $3 where not exists (select 1 from inbound.connection_location where location_id = $3)`,
      [A.tenantId, A.connId, A.locationIds[0]],
    );
    const gate = await rig.t.db.withTenant(A.tenantId, (tx) =>
      send.checkSend(tx, {
        category: 'transactional',
        locationId: A.locationIds[0] as string,
        contactId,
        senderKey: r.from,
        to: { kind: 'phone', digits: r.from },
        content: { kind: 'text', body: 'Thank you for your message' },
        automationWorkflowId: '00000000-0000-7000-8000-000000000001',
      }),
    );
    expect(gate).toEqual({ ok: false, code: 'opted_out' });
  });

  it('a new chat from an erased number makes no lead and notes "erased"', async () => {
    const first = await message(A, 'Hello');
    const res = await rig.erase(staffA, await contactOfChat(pg, first.chat));
    expect(res.status, await res.clone().text()).toBe(202);
    for (let i = 0; i < 6; i++) {
      await rig.run();
      for (let k = 0; k < 20; k++) if ((await rig.pool('d').runOnce()).length === 0) break;
    }
    // the second message is dated after the erasure, as a later one is
    rig.clock.advance(2 * MIN);
    const again = await rig.receive(A, { from: first.from, text: 'Hello, it is me again' });
    expect(await outcomeOf(again.inboxId)).toBe('erased');
    const chat = await chatOf(pg, A, first.from);
    if (chat) expect(await leadOfChat(chat)).toBeNull();
  });
});

describe('the website marks and the label only on the read of one record by a person (review M5)', () => {
  it('not in lists, not for an API client; on the single read', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const r = await message(A, `${id} Hello`);
    const made = (await leadOfChat(r.chat)) as string;
    expect((await leadAnswer(staffA, made)).website_match).toEqual({
      site_visitor_id: id,
      whatsapp_ref: null,
    });
    const person = await contactOfChat(pg, r.chat);
    const leads = (await (await rig.send('GET', staffA, `/v1/inquiries?contact_id=${person}`)).json()) as {
      data: Json[];
    };
    const row = leads.data.find((l) => l.id === made);
    expect(row, 'the lead is in the list').toBeDefined();
    expect(row && 'website_match' in row).toBe(false);
    expect(row && 'returning' in row).toBe(false);
    const chats = (await (
      await rig.send('GET', staffA, `/v1/conversations?contact_id=${person}`)
    ).json()) as {
      data: Json[];
    };
    const chatRow = chats.data.find((c) => c.id === r.chat);
    expect(chatRow, 'the chat is in the list').toBeDefined();
    expect(chatRow && 'website_match' in chatRow).toBe(false);
    expect(chatRow && 'returning' in chatRow).toBe(false);
    const client = await rig.client(A, STAFF);
    const asClient = await leadAnswer(client, made);
    expect(asClient.id).toBe(made);
    expect('website_match' in asClient).toBe(false);
    expect('returning' in asClient).toBe(false);
    const chatAsClient = await chatAnswer(client, r.chat);
    expect(chatAsClient.id).toBe(r.chat);
    expect('website_match' in chatAsClient).toBe(false);
  });

  it("a chat's marks and label only for a reader of its message bodies at its Location (audit L8)", async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const r = await message(A, `${id} Hello`);
    // the bodies right at another Location only: the chat reads, without the marks
    const other = await rig.location(A, 'Synthetic Bodies Elsewhere');
    const noBodies = await rig.member(
      A.tenantId,
      STAFF.filter((p) => p !== 'health_data.view'),
      [{ perms: ['health_data.view'], locationId: other }],
    );
    const seen = await chatAnswer(noBodies, r.chat);
    expect(seen.id).toBe(r.chat);
    expect('website_match' in seen).toBe(false);
    expect('returning' in seen).toBe(false);
    const full = await chatAnswer(staffA, r.chat);
    expect(full.website_match).toEqual({ site_visitor_id: id, whatsapp_ref: null });
    expect(full.returning).toEqual({ kind: 'new', same_visitor_lead_id: null });
  });

  it('the earlier lead of a held person is named only to a reader who may see held people (audit L8)', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const first = await message(A, `${id} Hello`);
    const earlier = (await leadOfChat(first.chat)) as string;
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const later = (await leadOfChat((await message(A, `${id} Hi`)).chat)) as string;
    await pg.query(
      `insert into platform.retention_hold (tenant_id, entity_type, record_id, reason, review_on, placed_at)
       values ($1, 'contact', $2, 'dispute', '2033-01-01', now())`,
      [A.tenantId, await contactOfChat(pg, first.chat)],
    );
    const noHolds = await rig.member(
      A.tenantId,
      STAFF.filter((p) => p !== 'retention_hold.view'),
    );
    expect((await leadAnswer(noHolds, later)).returning).toEqual({
      kind: 'same_visitor',
      same_visitor_lead_id: null,
    });
    expect((await leadAnswer(staffA, later)).returning).toEqual({
      kind: 'same_visitor',
      same_visitor_lead_id: earlier,
    });
  });
});

describe('two numbers of one person at the same moment (isolation review L1)', () => {
  it('make one lead, never two (repeated)', async () => {
    for (let round = 0; round < 3; round++) {
      const one = phone();
      const two = phone();
      const person = await knownPerson(A, one);
      await rig.t.db.withTenant(A.tenantId, (tx) =>
        addContactPoint(rig.ctx(tx), person, { kind: 'phone', value: `+${two}`, primary: false }),
      );
      await rig.message(A, { from: one, text: 'Hello from my first number' });
      await rig.message(A, { from: two, text: 'Hello from my second number' });
      await Promise.all(
        [rig.pool('b', `person-race-${round}-1`), rig.pool('b', `person-race-${round}-2`)].map((p) =>
          p.runOnce(),
        ),
      );
      await rig.run();
      const leads = await leadsOfContact(person);
      expect(leads, `round ${round}: one lead`).toHaveLength(1);
      for (const from of [one, two]) {
        const chat = await chatOf(pg, A, from);
        expect(chat && (await leadOfChat(chat)), `round ${round}: both chats name it`).toBe(leads[0]);
      }
    }
  });
});

describe('a form lead gets the website marks of its visit and the label (review M6)', () => {
  const formLead = (tn: Tenant, digits: string, visit: Record<string, unknown>) =>
    rig.t.db.withTenant(tn.tenantId, async (tx) => {
      const intake = rig.app.runtime.inbound.leads?.intake;
      if (!intake) throw new Error('no lead intake in the runtime');
      return intake.createLead({
        tx,
        registry: rig.app.runtime.registry,
        correlationId: uuidv7(),
        intake: {
          contact: {
            fullName: 'Synthetic Form Person',
            firstName: null,
            lastName: null,
            phone: `+${digits}`,
            email: null,
          },
          identified: true,
          inquiryFields: [],
          locationId: tn.locationIds[0] as string,
          locationFrom: 'default',
          consents: [],
          unmapped: [],
        },
        sourceCategory: 'website',
        channel: 'website',
        visit: visit as never,
        attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
        leadRef: `form-${digits}`,
        consentSource: 'website_form',
        submittedAt: rig.clock.now(),
      } as never);
    });

  it('the checked site id and code are kept; a new person with the id of an earlier chat lead is "same visitor"', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const chat = await message(A, `${id} Hello`);
    const earlier = (await leadOfChat(chat.chat)) as string;
    const made = await formLead(A, phone(), { siteVisitorId: id, whatsappRef: 'ABCDE-FGHJK' });
    expect(made.outcome).toBe('created');
    const inquiryId = (made as { inquiryId: string }).inquiryId;
    expect(await lead(inquiryId)).toMatchObject({
      site_visitor_id: id,
      whatsapp_ref: 'ABCDE-FGHJK',
      returning_kind: 'same_visitor',
      same_visitor_lead_id: earlier,
    });
    // a person known before the form: known_number; nothing of the visit: new
    const from = phone();
    await knownPerson(A, from);
    const known = (await formLead(A, from, {})) as { inquiryId: string };
    expect((await lead(known.inquiryId)).returning_kind).toBe('known_number');
    const fresh = (await formLead(A, phone(), {})) as { inquiryId: string };
    expect(await lead(fresh.inquiryId)).toMatchObject({ returning_kind: 'new', site_visitor_id: null });
  });

  it('a mark that fails its check is never stored, and the lead is still made', async () => {
    const { readVisitEnvelope, toLeadVisit } = await import('../src/platform/inbound/visit-envelope.ts');
    const read = readVisitEnvelope({
      site_visitor_id: 'a b<script>',
      whatsapp_ref: 'nope',
      visitor_id: 'v1',
    });
    expect(read.visit?.site_visitor_id).toBeUndefined();
    expect(read.visit?.whatsapp_ref).toBeUndefined();
    const ok = readVisitEnvelope({ site_visitor_id: 'v_mb1x2y3z_k3j', whatsapp_ref: ' abcde-fghjk ' });
    expect(toLeadVisit(ok.visit)).toMatchObject({
      siteVisitorId: 'v_mb1x2y3z_k3j',
      whatsappRef: 'ABCDE-FGHJK',
    });
    const made = (await formLead(A, phone(), { siteVisitorId: 'x', visitorId: 'v1' })) as {
      inquiryId: string;
    };
    expect((await lead(made.inquiryId)).site_visitor_id).toBeNull();
  });

  it("an id that is no id of the business's site_id websites is dropped (isolation review L2)", async () => {
    // well-formed, but not of the website's pattern
    const other = (await formLead(A, phone(), { siteVisitorId: 'abcdef-123456' })) as { inquiryId: string };
    expect((await lead(other.inquiryId)).site_visitor_id).toBeNull();
    // a business with no site_id website keeps no id at all
    const inC = (await formLead(C, phone(), { siteVisitorId: newId() })) as { inquiryId: string };
    expect(await lead(inC.inquiryId)).toMatchObject({ site_visitor_id: null, returning_kind: 'new' });
  });

  it('erasure leaves no id of a chat without a click, of its lead, or of a form lead (isolation review L4)', async () => {
    const chatId = newId();
    const formId = newId();
    // the id with no click recorded: on the chat and on its lead (amendment B)
    const chat = await message(A, `${chatId} Hello`);
    const chatLead = (await leadOfChat(chat.chat)) as string;
    expect((await lead(chatLead)).site_visitor_id).toBe(chatId);
    const form = (await formLead(A, phone(), { siteVisitorId: formId })) as {
      inquiryId: string;
      contactId: string;
    };
    expect((await lead(form.inquiryId)).site_visitor_id).toBe(formId);
    expect(Object.keys(await scanTables(pg, [chatId, formId])).length, 'planted').toBeGreaterThan(0);
    for (const person of [await contactOfChat(pg, chat.chat), form.contactId]) {
      const res = await rig.erase(staffA, person);
      expect(res.status, await res.clone().text()).toBe(202);
    }
    for (let i = 0; i < 6; i++) {
      await rig.run();
      for (let k = 0; k < 20; k++) if ((await rig.pool('d').runOnce()).length === 0) break;
    }
    expect(await scanTables(pg, [chatId, formId]), 'no table holds either id').toEqual({});
  });
});
