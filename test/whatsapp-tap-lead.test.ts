// M16-06b: what a chat's joined visit and ad data do to the LEAD (PADR-018, 029, 052, 101). Linking a chat to a lead (the existing
// `PATCH /v1/conversations/{id}` with `inquiry_id`) copies the chat's visit and its WhatsApp ad data into the lead's EMPTY places, with the
// time of the CLICK; a join to a chat that already names an open lead does the same at once. Written from the task's criteria and the
// approved plan (.local/m16-plans/m16-06-plan.md, section 3 "Linking" and the parts on top; m16-06a-repairs.md C6) before the code. Real
// PostgreSQL 18, the real composed server, the real inbox processor, the real routes. Synthetic data only; time from the platform clock.
//
// Criteria proved here:
//   * tap, message with its code, link to a lead: the lead has the chat's source and campaign values, its visitor id, its click ids and
//     the time of the CLICK (neither the message's nor the day of linking); `inquiry.first_touch` is byte-identical; the lead's version
//     goes up once; no "new lead" event; linking again fills nothing more and changes no version
//   * a lead with its own visit or click keeps all of it (nothing of the chat's visit is mixed in, the lead's version does not move); the
//     two groups, WhatsApp ad data and website visit, are each all or nothing
//   * a chat's WhatsApp ad data (click id, address, headline, ad id and type, click time of the message) is copied likewise
//   * a click id 90 days old or older is not copied; one 80 days old is (the check can say yes)
//   * two chats of one person linked to one lead at the same moment (repeated): one wins, no mix, no 5xx, no deadlock
//   * a chat that already names an OPEN lead fills it when the code arrives; a closed lead is left alone; a fault while filling is undone
//     alone, the message still arrives on the first attempt and the code stays usable
//   * isolation: another business's lead or chat answers like an unknown one; each business's own link works (so nothing passes by seeing
//     nothing) and fills only from its own chat
//   * privacy: no code, visitor id, click id, page or URL value in any log line, change-feed row, audit row, event or work item; no visitor
//     id, click id or page in an API answer (planted values; found where they belong, so the scan can see)
// Not covered: the "Link to a lead" screen (06c); showing the visit to staff (M16-07); the 90-day deletion of the lead's copies (tested with
// the lead's other click ids in test/click-id-purge.test.ts and test/chat-click-purge.test.ts).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newChat, visitOf } from './support/chat-click.ts';
import {
  chatOf,
  contactOfChat,
  DAY,
  EDITOR,
  eventsOfLead,
  HOUR,
  type JoinRig,
  leadView,
  MIN,
  newLead,
  newPerson,
  ORIGIN_SHOP,
  type Person,
  phone,
  plantFault,
  setUpLeads,
  startJoinRig,
  type Tenant,
  tapOf,
  tapsOf,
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
let staffB: Person;

beforeAll(async () => {
  rig = await startJoinRig();
  pg = rig.pg;
  // "make leads from new WhatsApp chats" off (on by default since M15-S7-4): this file is about the join and the fill
  A = await rig.tenant('Tap Lead A', 'AE', { chatLeads: false });
  B = await rig.tenant('Tap Lead B', 'IN', { chatLeads: false });
  await setUpLeads(rig, A);
  await setUpLeads(rig, B);
  siteA = await rig.site(A, { origins: [ORIGIN_SHOP] });
  siteB = await rig.site(B, { origins: [ORIGIN_SHOP] });
  staffA = await rig.member(A.tenantId, EDITOR);
  staffB = await rig.member(B.tenantId, EDITOR);
}, 120_000);
afterAll(async () => rig?.stop());

const linked = async (who: Person, chat: string, lead: string | null) => {
  const r = await rig.link(who, chat, lead);
  expect(r.status, await r.clone().text()).toBe(200);
};
/** a time as ISO text, whether the row gave a Date or the text of to_jsonb */
const iso = (d: unknown) =>
  d === null || d === undefined ? 'none' : new Date(d as string | Date).toISOString();
const newTypes = async (lead: string, before: string[]) =>
  (await eventsOfLead(pg, lead)).slice(before.length);

describe('tap, message with its code, then the chat is linked to a lead', () => {
  it('the lead gets the source and campaign values, the visitor id, the click ids and the time of the CLICK; the first source is byte-identical; no new-lead event; again changes nothing', async () => {
    const visit = rig.visit();
    const r = await tapThenMessage(rig, A, siteA, { visit });
    expect(await visitOf(pg, r.chat), 'the chat has the visit').toBeDefined();
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat), {
      sourceCategory: 'google_ads',
      campaignId: 'cmp_first_source',
    });
    rig.clock.advance(3 * HOUR); // the day of linking is not the day of the click
    const before = await leadView(pg, lead);
    const eventsBefore = await eventsOfLead(pg, lead);
    expect(before.touches, 'a lead with no visit of its own').toEqual([]);
    expect(before.identifier?.gclid ?? null).toBeNull();

    await linked(staffA, r.chat, lead);
    const after = await leadView(pg, lead);
    expect(after.firstTouch, 'the first source is byte-identical').toEqual(before.firstTouch);
    expect(after.version, 'one change').toBe(before.version + 1);
    expect(after.touches.map((t) => [t.kind, t.visitor_id])).toEqual([
      ['first', visit.visitor_id],
      ['latest', visit.visitor_id],
    ]);
    expect(iso(after.touches[0]?.touched_at), 'the first touch has its own time').toBe(
      new Date(visit.first.at).toISOString(),
    );
    expect(after.touches[0]?.page).toBe(visit.first.page);
    const values = Object.fromEntries(after.values.map((v) => [`${v.kind}.${v.name}`, v.value]));
    expect(values).toMatchObject({
      'first.utm_source': 'google',
      'first.utm_campaign': visit.first.values.utm_campaign,
      'latest.utm_source': 'newsletter',
      'latest.utm_medium': 'email',
    });
    expect(after.identifier?.gclid).toBe(visit.click_ids.gclid);
    expect(
      iso(after.identifier?.clicked_at),
      'the time of the click, not of the message and not of the linking',
    ).toBe(new Date(visit.clicked_at).toISOString());
    const types = await newTypes(lead, eventsBefore);
    expect(types, 'no "new lead" event, so no automation starts again').not.toContain('inquiry.created');
    for (const t of types) expect(t, 'a non-business notice at most').toBe('inquiry.click_ids_filled');

    // taking the link away copies nothing back; linking again fills only what is still empty: nothing
    await linked(staffA, r.chat, null);
    expect(await leadView(pg, lead), 'unlinking changes nothing on the lead').toEqual(after);
    await linked(staffA, r.chat, lead);
    expect(await leadView(pg, lead), 'linking again fills nothing and moves no version').toEqual(after);
  });

  it('a chat with a visit that has no click id still fills the values; a chat without any visit changes nothing on the lead (version included)', async () => {
    const plain = await tapThenMessage(rig, A, siteA, {
      visit: rig.visit({ click_ids: undefined, clicked_at: undefined }),
    });
    const noVisit = phone();
    await rig.receive(A, { from: noVisit, text: 'no code here' });
    const noVisitChat = (await chatOf(pg, A, noVisit)) as string;
    const leadPlain = await newLead(rig, A, await contactOfChat(pg, plain.chat));
    const leadNone = await newLead(rig, A, await contactOfChat(pg, noVisitChat));
    const noneBefore = await leadView(pg, leadNone);
    await linked(staffA, plain.chat, leadPlain);
    await linked(staffA, noVisitChat, leadNone);
    expect((await leadView(pg, leadPlain)).touches).toHaveLength(2);
    expect((await leadView(pg, leadPlain)).identifier?.gclid ?? null).toBeNull();
    expect(await leadView(pg, leadNone), 'nothing to copy: nothing changes, no version').toEqual(noneBefore);
  });
});

describe('only empty places are filled, and the first source never changes', () => {
  it('a lead with its own visit keeps all of it, version and first source too; nothing of the chat is mixed in', async () => {
    const r = await tapThenMessage(rig, A, siteA);
    const own = {
      visitorId: 'v_own_visit',
      first: {
        at: new Date(rig.clock.now().getTime() - 5 * DAY),
        page: 'https://shop.example.com/own-first',
        values: { utm_source: 'own_source' },
      },
      clickIds: { gclid: 'GclidOwnLead' },
      clickedAt: new Date(rig.clock.now().getTime() - 5 * DAY),
    };
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat), { visit: own });
    const before = await leadView(pg, lead);
    expect(before.identifier?.gclid, 'planted: the lead has its own click id').toBe('GclidOwnLead');
    await linked(staffA, r.chat, lead);
    expect(await leadView(pg, lead), 'every row of the lead is as it was').toEqual(before);
  });

  it("a lead that has its own pages but no click id gets none of the chat's click ids or pages: the visit is one group", async () => {
    const r = await tapThenMessage(rig, A, siteA);
    expect(r.tapped.visit.click_ids, 'planted: the chat has click ids to offer').toBeDefined();
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat), {
      visit: {
        visitorId: 'v_own_pages_only',
        first: {
          at: new Date(rig.clock.now().getTime() - 5 * DAY),
          page: 'https://shop.example.com/own-pages',
          values: { utm_source: 'own_pages_source' },
        },
      },
    });
    const before = await leadView(pg, lead);
    expect(before.identifier?.gclid ?? null, 'planted: no click id of its own').toBeNull();
    expect(before.touches.length, 'planted: a page of its own').toBeGreaterThan(0);
    await linked(staffA, r.chat, lead);
    expect(await leadView(pg, lead), 'every row of the lead is as it was').toEqual(before);
  });

  it("a lead that has only its own click id gets none of the chat's visit: the group is all or nothing, never mixed", async () => {
    const r = await tapThenMessage(rig, A, siteA);
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat), {
      visit: {
        clickIds: { fbclid: 'FbclidOwnOnly' },
        clickedAt: new Date(rig.clock.now().getTime() - 2 * DAY),
      },
    });
    const before = await leadView(pg, lead);
    await linked(staffA, r.chat, lead);
    const after = await leadView(pg, lead);
    expect(after.touches, 'no touch is copied').toEqual([]);
    expect(
      after.identifier?.gclid ?? null,
      "the chat's click id is not copied next to the lead's own",
    ).toBeNull();
    expect(after.identifier?.fbclid).toBe('FbclidOwnOnly');
    expect(after).toEqual(before);
  });
});

describe("a chat's WhatsApp ad data", () => {
  const referral = (n: string) => ({
    source_type: 'ad',
    source_id: `ad-lead-${n}`,
    ctwa_clid: `CtwaLead${n}Quill`,
    source_url: `https://ads.example.com/lead-${n}`,
    headline: `Lead headline ${n}`,
  });

  it("is copied to the lead with the time the message was SENT; the lead's first source (its ad id included) never changes", async () => {
    const from = phone();
    const sentAt = new Date(rig.clock.now().getTime() - 2 * DAY);
    rig.clock.advance(MIN);
    await rig.receive(A, { from, text: 'from the ad', referral: referral('one'), at: sentAt });
    const chat = (await chatOf(pg, A, from)) as string;
    const lead = await newLead(rig, A, await contactOfChat(pg, chat), { sourceCategory: 'whatsapp_ad' });
    rig.clock.advance(3 * HOUR);
    const before = await leadView(pg, lead);
    await linked(staffA, chat, lead);
    const after = await leadView(pg, lead);
    expect(after.identifier).toMatchObject({
      ctwa_clid: referral('one').ctwa_clid,
      wa_source_url: 'https://ads.example.com/lead-one',
      wa_headline: 'Lead headline one',
      wa_ad_id: 'ad-lead-one',
      wa_ad_type: 'ad',
    });
    expect(iso(after.identifier?.wa_clicked_at), 'the click time of the message, not now').toBe(
      sentAt.toISOString(),
    );
    expect(after.firstTouch, 'first source byte-identical (its ad id stays empty)').toEqual(
      before.firstTouch,
    );
    expect(after.version).toBe(before.version + 1);
  });

  it("a lead that has any WhatsApp place filled gets none of the chat's (all or nothing); a click id is never changed into another", async () => {
    const from = phone();
    await rig.receive(A, { from, text: 'from another ad', referral: referral('two') });
    const chat = (await chatOf(pg, A, from)) as string;
    const contact = await contactOfChat(pg, chat);
    const own = await newLead(rig, A, contact, { identifiers: { waHeadline: 'Own headline' } });
    const ownClick = await newLead(rig, A, contact, { identifiers: { ctwaClid: 'CtwaOwnLeadClick' } });
    const beforeOwn = await leadView(pg, own);
    const beforeClick = await leadView(pg, ownClick);
    await linked(staffA, chat, own);
    expect(await leadView(pg, own), 'only a headline of its own: nothing is mixed in').toEqual(beforeOwn);
    await linked(staffA, chat, ownClick);
    expect(await leadView(pg, ownClick)).toEqual(beforeClick);
    expect((await leadView(pg, ownClick)).identifier?.ctwa_clid).toBe('CtwaOwnLeadClick');
  });
});

describe('a click id 90 days old or older is not copied', () => {
  it('the click ids of the chat (the visit and the WhatsApp click) of 80 days are copied, of 90 days exactly, 91 days and a year are not', async () => {
    for (const [name, days, copied] of [
      ['80 days', 80, true],
      ['exactly 90 days', 90, false],
      ['91 days', 91, false],
      ['a year', 365, false],
    ] as const) {
      const now = rig.clock.now();
      const clicked = new Date(now.getTime() - days * DAY);
      const person = await newPerson(rig, A, `Stale ${days}`);
      const chat = await newChat(pg, A, {
        createdAt: now,
        contactId: person,
        ctwaClid: `CtwaStale${days}`,
        clickedAt: clicked,
        waSourceUrl: 'https://ads.example.com/stale',
        waHeadline: 'Stale ad',
        visit: { clickIds: { gclid: `GclidStale${days}` }, clickedAt: clicked },
      });
      const lead = await newLead(rig, A, person);
      await linked(staffA, chat, lead);
      const v = await leadView(pg, lead);
      if (copied) {
        expect(v.identifier, name).toMatchObject({
          gclid: `GclidStale${days}`,
          ctwa_clid: `CtwaStale${days}`,
        });
        expect(iso(v.identifier?.clicked_at), name).toBe(clicked.toISOString());
        expect(iso(v.identifier?.wa_clicked_at), name).toBe(clicked.toISOString());
      } else {
        expect(v.identifier?.gclid ?? null, name).toBeNull();
        expect(v.identifier?.ctwa_clid ?? null, name).toBeNull();
        expect(v.identifier?.clicked_at ?? null, name).toBeNull();
        expect(v.identifier?.wa_clicked_at ?? null, name).toBeNull();
        expect(JSON.stringify(v), `${name}: no trace`).not.toMatch(/Stale(90|91|365)/);
      }
    }
  });
});

describe('two chats of one person linked to one lead at the same moment', () => {
  it('one wins, nothing is mixed, no 5xx, no deadlock (repeated)', async () => {
    for (let round = 0; round < 6; round++) {
      const now = rig.clock.now();
      const person = await newPerson(rig, A, `Race ${round}`);
      const mk = (tag: string) =>
        newChat(pg, A, {
          createdAt: now,
          contactId: person,
          noIdentifier: true,
          visit: {
            visit: {
              visitor_id: `v_race_${round}_${tag}`,
              first: {
                at: new Date(now.getTime() - DAY).toISOString(),
                page: `https://shop.example.com/race-${tag}`,
                values: { utm_source: `src_${tag}` },
              },
              latest: {
                at: new Date(now.getTime() - HOUR).toISOString(),
                page: `https://shop.example.com/race-latest-${tag}`,
                values: { utm_medium: `med_${tag}` },
              },
            },
            clickIds: { gclid: `GclidRace${round}${tag}` },
            clickedAt: new Date(now.getTime() - (tag === 'one' ? 2 : 3) * DAY),
          },
        });
      const [one, two] = [await mk('one'), await mk('two')];
      const lead = await newLead(rig, A, person);
      const before = await leadView(pg, lead);
      const answers = await Promise.all([rig.link(staffA, one, lead), rig.link(staffA, two, lead)]);
      expect(
        answers.map((a) => a.status),
        `round ${round}`,
      ).toEqual([200, 200]);
      const v = await leadView(pg, lead);
      expect(v.touches, `round ${round}: the lead was filled`).toHaveLength(2);
      const winner = v.touches[0]?.visitor_id?.endsWith('one') ? 'one' : 'two';
      expect(
        v.touches.map((t) => t.visitor_id),
        `round ${round}: both touches are one chat's`,
      ).toEqual([`v_race_${round}_${winner}`, `v_race_${round}_${winner}`]);
      expect(v.identifier?.gclid, `round ${round}: the click id is the same chat's`).toBe(
        `GclidRace${round}${winner}`,
      );
      expect(v.values.find((x) => x.name === 'utm_source')?.value, `round ${round}`).toBe(`src_${winner}`);
      expect(
        v.values.find((x) => x.name === 'utm_medium')?.value,
        `round ${round}: and its latest touch`,
      ).toBe(`med_${winner}`);
      expect(iso(v.identifier?.clicked_at), `round ${round}: and its click time`).toBe(
        new Date(now.getTime() - (winner === 'one' ? 2 : 3) * DAY).toISOString(),
      );
      expect(v.version, `round ${round}: filled once`).toBe(before.version + 1);
    }
  });
});

describe('a chat that already names an open lead', () => {
  it('fills the lead at once when the code arrives (the time of the click, the version once); a closed lead is left alone while the chat still gets the visit', async () => {
    const from = phone();
    await rig.receive(A, { from, text: 'first, no code' });
    const chat = (await chatOf(pg, A, from)) as string;
    const lead = await newLead(rig, A, await contactOfChat(pg, chat));
    await linked(staffA, chat, lead);
    const before = await leadView(pg, lead);
    const events = await eventsOfLead(pg, lead);
    const visit = rig.visit();
    rig.clock.advance(HOUR);
    const r = await tapThenMessage(rig, A, siteA, { from, visit });
    expect(await visitOf(pg, chat), 'the chat has the visit').toBeDefined();
    const after = await leadView(pg, lead);
    expect(after.touches.map((t) => t.visitor_id)).toEqual([visit.visitor_id, visit.visitor_id]);
    expect(after.identifier?.gclid).toBe(visit.click_ids.gclid);
    expect(iso(after.identifier?.clicked_at)).toBe(new Date(visit.clicked_at).toISOString());
    expect(after.version).toBe(before.version + 1);
    expect(after.firstTouch).toEqual(before.firstTouch);
    expect(await newTypes(lead, events)).not.toContain('inquiry.created');
    expect(r.text).toContain(r.tapped.code);

    // a closed lead: the visit joins the chat, the lead stays as it is
    const from2 = phone();
    await rig.receive(A, { from: from2, text: 'first, no code' });
    const chat2 = (await chatOf(pg, A, from2)) as string;
    const closed = await newLead(rig, A, await contactOfChat(pg, chat2));
    await linked(staffA, chat2, closed);
    await pg.query('set session_replication_role = replica');
    await pg.query(
      "update inquiry.inquiry set outcome = 'won', closed_at = $2, outcome_reason = 'explicit' where id = $1",
      [closed, rig.clock.now()],
    );
    await pg.query('set session_replication_role = default');
    const closedBefore = await leadView(pg, closed);
    const r2 = await tapThenMessage(rig, A, siteA, { from: from2 });
    expect(await visitOf(pg, chat2), 'the chat still gets the visit').toBeDefined();
    expect(await leadView(pg, closed), 'a closed lead is left alone').toEqual(closedBefore);
    expect(r2.chat).toBe(chat2);
  });

  it('a fault while filling the lead is undone alone: the message arrives on its first attempt, the chat and the lead are as before, and the code can be used again', async () => {
    const fault = await plantFault(pg, { name: 'touch', table: 'inquiry.touch' });
    try {
      const from = phone();
      await rig.receive(A, { from, text: 'first, no code' });
      const chat = (await chatOf(pg, A, from)) as string;
      const lead = await newLead(rig, A, await contactOfChat(pg, chat));
      await linked(staffA, chat, lead);
      const before = await leadView(pg, lead);
      await pg.query('delete from inbound.whatsapp_tap where tenant_id = $1', [A.tenantId]);
      const tapped = await tapOf(rig, siteA);
      rig.clock.advance(2 * MIN);
      await fault.arm();
      let entry: { inboxId: string };
      try {
        entry = await rig.receive(A, { from, text: withCode(tapped.code) });
      } finally {
        await fault.disarm();
      }
      const work = (
        await pg.query(
          `select state, attempt from platform.work_item where kind = 'inbound.process_inbox' and ref_id = $1`,
          [entry.inboxId],
        )
      ).rows[0];
      expect(work, 'done on the first attempt: not delayed').toMatchObject({ state: 'done', attempt: 1 });
      expect(
        (
          await pg.query(
            "select body from conversation.message_stub where conversation_id = $1 and direction = 'inbound' order by sent_at, id",
            [chat],
          )
        ).rows.map((r) => r.body),
      ).toEqual(['first, no code', withCode(tapped.code)]);
      expect(await visitOf(pg, chat), 'the chat has no half a join').toBeUndefined();
      expect(await leadView(pg, lead), 'the lead is as before').toEqual(before);
      expect(await tapsOf(pg, A.tenantId, siteA.id), 'the code is not used up').toBe(1);
      // without the fault the same code joins and fills
      await rig.receive(A, { from, text: `again ${withCode(tapped.code)}` });
      expect(await visitOf(pg, chat)).toBeDefined();
      expect((await leadView(pg, lead)).touches).toHaveLength(2);
    } finally {
      await fault.disarm();
      await fault.remove();
    }
  });
});

describe('isolation', () => {
  it("another business's lead or chat answers like an unknown one and nothing is copied; each business's own link works and fills only from its own chat", async () => {
    const a = await tapThenMessage(rig, A, siteA);
    const b = await tapThenMessage(rig, B, siteB);
    const leadA = await newLead(rig, A, await contactOfChat(pg, a.chat));
    const leadB = await newLead(rig, B, await contactOfChat(pg, b.chat));
    const viewA = await leadView(pg, leadA);
    const viewB = await leadView(pg, leadB);
    const unknown = async (id: string) => {
      const r = await rig.link(staffA, a.chat, id);
      return { status: r.status, code: (await r.json()).code };
    };
    // A's chat to B's lead, and an unknown lead id: the same answer
    const foreign = await unknown(leadB);
    expect(foreign.status).toBe(404);
    expect(foreign, "B's lead answers exactly like an unknown id").toEqual(
      await unknown('018f0000-0000-7000-8000-000000000000'),
    );
    // B's chat from A's session: like an unknown chat
    const r1 = await rig.send(
      'PATCH',
      staffA,
      `/v1/conversations/${b.chat}`,
      { inquiry_id: leadA },
      { 'if-match': '"1"' },
    );
    const r2 = await rig.send(
      'PATCH',
      staffA,
      '/v1/conversations/018f0000-0000-7000-8000-000000000001',
      { inquiry_id: leadA },
      { 'if-match': '"1"' },
    );
    expect([r1.status, (await r1.json()).code]).toEqual([r2.status, (await r2.json()).code]);
    expect(await leadView(pg, leadA)).toEqual(viewA);
    expect(await leadView(pg, leadB)).toEqual(viewB);
    // the controls: each business links its own chat and its own lead is filled from its own visit only
    await linked(staffA, a.chat, leadA);
    await linked(staffB, b.chat, leadB);
    const afterA = await leadView(pg, leadA);
    const afterB = await leadView(pg, leadB);
    expect(afterA.touches.map((t) => t.visitor_id)).toEqual([
      a.tapped.visit.visitor_id,
      a.tapped.visit.visitor_id,
    ]);
    expect(afterB.touches.map((t) => t.visitor_id)).toEqual([
      b.tapped.visit.visitor_id,
      b.tapped.visit.visitor_id,
    ]);
    expect(afterA.identifier?.gclid).toBe(a.tapped.visit.click_ids.gclid);
    expect(afterB.identifier?.gclid).toBe(b.tapped.visit.click_ids.gclid);
    expect(afterA.identifier?.gclid).not.toBe(afterB.identifier?.gclid);
  });
});

describe('privacy: nothing the visit says reaches a log, the feed, the audit log, an event or a work item', () => {
  it('planted code, visitor id, click ids and pages are found where they belong and nowhere else (privacy scan with planted values)', async () => {
    const mark = 'Quillmark77';
    const visit = rig.visit({
      visitor_id: `v_plant_${mark}`,
      first: {
        at: new Date(rig.clock.now().getTime() - 2 * DAY).toISOString(),
        page: `https://shop.example.com/plant-page-${mark}`,
        referrer: `https://referrer.example.com/plant-ref-${mark}`,
        values: { utm_source: 'google', utm_campaign: `plantcampaign${mark}` },
      },
      latest: {
        at: new Date(rig.clock.now().getTime() - HOUR).toISOString(),
        page: `https://shop.example.com/plant-latest-${mark}`,
        values: { utm_content: `plantcontent${mark}` },
      },
      click_ids: { gclid: `GclidPlant${mark}`, fbclid: `FbclidPlant${mark}` },
      clicked_at: new Date(rig.clock.now().getTime() - DAY).toISOString(),
    });
    const code = 'Z7Q2K-M9XWT';
    const r = await tapThenMessage(rig, A, siteA, { visit, code });
    const lead = await newLead(rig, A, await contactOfChat(pg, r.chat));
    await linked(staffA, r.chat, lead);
    // planted: the values are where they belong (the chat, the lead, the message), so a scan means something
    expect(JSON.stringify(await visitOf(pg, r.chat))).toContain(`plant-page-${mark}`);
    expect(JSON.stringify(await leadView(pg, lead))).toContain(`GclidPlant${mark}`);
    expect(
      (await pg.query('select body from conversation.message_stub where conversation_id = $1', [r.chat]))
        .rows[0].body,
    ).toContain(code);

    const read = async (path: string) => {
      const res = await rig.send('GET', staffA, path);
      return res.text();
    };
    const answers = [
      await read(`/v1/conversations/${r.chat}`),
      await read('/v1/conversations?limit=100'),
      await read(`/v1/inquiries/${lead}`),
      await read('/v1/inquiries?limit=100'),
    ];
    expect(answers[0]).toContain(r.chat);
    expect(answers[2]).toContain(lead);
    const messages = await read(`/v1/conversations/${r.chat}/messages`);
    const feed = (await pg.query("select (to_jsonb(c) - 'xid')::text as j from platform.change_entry c")).rows
      .map((x) => x.j)
      .join('\n');
    const audit = (await pg.query('select to_jsonb(a)::text as j from platform.audit_log a')).rows
      .map((x) => x.j)
      .join('\n');
    const events = (await pg.query('select to_jsonb(e)::text as j from platform.business_event e')).rows
      .map((x) => x.j)
      .join('\n');
    const work = (await pg.query('select to_jsonb(w)::text as j from platform.work_item w')).rows
      .map((x) => x.j)
      .join('\n');
    expect(feed).toContain(lead);
    expect(audit).toContain(lead);
    expect(events).toContain(r.chat);
    expect(work.length).toBeGreaterThan(0);
    const log = rig.logged.join('\n');
    expect(log.length).toBeGreaterThan(0);

    const secrets = [
      visit.visitor_id,
      visit.click_ids.gclid,
      visit.click_ids.fbclid,
      `plant-page-${mark}`,
      `plant-ref-${mark}`,
      `plant-latest-${mark}`,
    ];
    const values = [`plantcampaign${mark}`, `plantcontent${mark}`];
    const channels: [string, string, string[]][] = [
      ['log', log, [code, ...secrets, ...values]],
      ['feed', feed, [code, ...secrets, ...values]],
      ['audit', audit, [code, ...secrets, ...values]],
      ['events', events, [code, ...secrets, ...values]],
      ['work items', work, [code, ...secrets, ...values]],
      // the answers may show the message (it holds the code) but never the visit; the lead page of M16-07 may show URL values, not yet
      ['answers', answers.join('\n'), [...secrets]],
      ['message list', messages, [...secrets, ...values]],
    ];
    for (const [name, text, needles] of channels)
      for (const needle of needles) expect(text, `${name} holds ${needle}`).not.toContain(needle);
    expect(messages, 'the message list shows the message as it was sent').toContain(code);
  });
});
