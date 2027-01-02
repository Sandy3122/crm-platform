// M15-S7 S7-3 (PADR-105, accepted 2026-12-30): a website that puts its own visitor id in the WhatsApp message. The click is stored
// under a keyed fingerprint of (website, id) and the customer's message with that id joins the newest visit recorded before it, once.
// Through the public tap route and the REAL inbox processor of the composed runtime (test/support/chat-join-rig.ts), on real
// PostgreSQL 18. Synthetic data only (made-up ids of the first customer's shape); time from the platform clock.
//
// Criteria proved here:
//   * a `site_id` tap stores only the keyed fingerprint (HMAC under the tenant's erasure key), never the id; at most 3 per id, the
//     newest kept; a website in another mode stores nothing (the same 204); the live check notes the click and the match
//   * a message with the id joins the newest visit recorded before it, once (a second message with the id joins nothing); the chat
//     gets the visit, its script visitor id and the id itself; a visit recorded after the message (beyond the grace) is not taken
//   * an edited message (the id in the middle) still joins; a message with no id behaves as before (no visit, no identifier row)
//   * isolation: another business's visit of the same id never joins, and is not used up; its own message still joins it
//   * the hourly purge removes expired site visits and keeps the others
//   * erasure removes the id from the chat and the person's unused visits of that id; a bystander's visit stays
//   * the 2-minute grace after the message; an expired visit is not joined; two messages with one id at once: one joins
//   * a join the chat refuses (an older message) undoes the take: the visit stays and the live check does not move
//   * owner, 2026-12-31 (PADR-105 amendment B): an id with no click recorded is still put on the chat and its lead
// Not covered: the script (S7-2); schema 107 (no test database of 107 exists).
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeWhatsAppTaps } from '../src/platform/inbound/tap-purge.ts';
import { addWebsite, type WebsiteView } from '../src/platform/inbound/websites.ts';
import { siteIdHash } from '../src/platform/inbound/whatsapp-site-visits.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { visitOf } from './support/chat-click.ts';
import {
  chatOf,
  contactOfChat,
  DAY,
  EDITOR,
  type JoinRig,
  MIN,
  ORIGIN_SHOP,
  type Person,
  phone,
  scanTables,
  setUpLeads,
  startJoinRig,
  type Tenant,
} from './support/chat-join-rig.ts';
import { trackingCtx } from './support/tracking-rig.ts';

/** the first customer's shape (the `v_two_parts` preset) */
const PATTERN = '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b';
/** the rig's erasure key (startJoinRig: 32 bytes of 7) */
const KEYS = fingerprintKeys(Buffer.alloc(32, 7));

let rig: JoinRig;
let pg: Client;
let A: Tenant;
let B: Tenant;
let siteA: WebsiteView;
let siteB: WebsiteView;
let markedA: WebsiteView;
let staffA: Person;

let idSeq = 0;
/** a made-up id of the pattern's shape, one per call */
const newId = () => `v_mb${String(++idSeq).padStart(4, '0')}xz_abc${idSeq}`;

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
  A = await rig.tenant('Site Visit A', 'AE');
  B = await rig.tenant('Site Visit B', 'IN');
  await setUpLeads(rig, A);
  siteA = await siteIdSite(A, 'Site id A');
  siteB = await siteIdSite(B, 'Site id B');
  markedA = await rig.site(A, { name: 'Marked A' });
  staffA = await rig.member(A.tenantId, EDITOR);
}, 120_000);
afterAll(async () => rig?.stop());

/** POST {site_id, visit} to the website's tap route */
async function siteTap(site: WebsiteView, id: string, visit = rig.visit()) {
  const res = await rig.tap(site.publicKey, {
    origin: ORIGIN_SHOP,
    raw: JSON.stringify({ site_id: id, visit }),
  });
  expect(res.status, res.body).toBe(204);
  return visit;
}
const rowsOf = async (tn: Tenant, site: WebsiteView, id: string) =>
  (
    await pg.query(
      'select id_hash, visit, created_at, expires_at from inbound.whatsapp_site_visit where tenant_id = $1 and id_hash = $2 order by created_at',
      [tn.tenantId, siteIdHash(KEYS.forTenant(tn.tenantId), site.id, id)],
    )
  ).rows as { id_hash: Buffer; visit: { visitor_id?: string }; created_at: Date; expires_at: Date }[];
const marksOf = async (chat: string) =>
  (
    await pg.query(
      'select site_visitor_id, whatsapp_ref from conversation.conversation_identifier where conversation_id = $1',
      [chat],
    )
  ).rows[0] as { site_visitor_id: string | null; whatsapp_ref: string | null } | undefined;
const visitorOf = async (chat: string) =>
  (
    await pg.query('select visitor_id from conversation.conversation_visit where conversation_id = $1', [
      chat,
    ])
  ).rows[0]?.visitor_id as string | null | undefined;
async function message(tn: Tenant, text: string, from = phone(), at?: Date) {
  await rig.receive(tn, { from, text, ...(at ? { at } : {}) });
  const chat = await chatOf(pg, tn, from);
  if (!chat) throw new Error('no chat after the message');
  return { chat, from };
}

describe('a click on a website in site_id mode', () => {
  it('stores only the keyed fingerprint, keeps the 3 newest, and notes the click', async () => {
    const id = newId();
    const visits = [];
    for (let i = 0; i < 4; i++) {
      visits.push(await siteTap(siteA, id));
      rig.clock.advance(MIN);
    }
    const rows = await rowsOf(A, siteA, id);
    expect(rows, 'at most 3 per id').toHaveLength(3);
    expect(
      rows.map((r) => r.visit.visitor_id),
      'the oldest went',
    ).toEqual(visits.slice(1).map((v) => v.visitor_id));
    const oldest = rows[0] as (typeof rows)[number];
    expect(oldest.id_hash).toHaveLength(32);
    expect(oldest.expires_at.getTime(), 'kept 7 days').toBe(oldest.created_at.getTime() + 7 * DAY);
    // the id itself is in no table and no log line
    expect(await scanTables(pg, [id])).toEqual({});
    expect(rig.logged.join('\n')).not.toContain(id);
    const site = (
      await pg.query('select last_whatsapp_click_at from inbound.website where id = $1', [siteA.id])
    ).rows[0];
    expect(site?.last_whatsapp_click_at, 'the live check saw the click').not.toBeNull();
  });

  it('an id the pattern refuses moves only the refused time; it is in no table; a website in another mode notes nothing (isolation review L3)', async () => {
    const site = await siteIdSite(A, 'Site id refusals');
    const marked = await rig.site(A, { name: 'Marked refusals' });
    const columns = async (id: string) =>
      (
        await pg.query(
          'select last_whatsapp_click_at, last_whatsapp_match_at, last_whatsapp_refused_at, version from inbound.website where id = $1',
          [id],
        )
      ).rows[0];
    const before = await columns(site.id);
    const refused = 'not-of-the-pattern-123';
    await siteTap(site, refused);
    const after = await columns(site.id);
    expect(after?.last_whatsapp_refused_at, 'the refusal is noted').not.toBeNull();
    expect({ ...after, last_whatsapp_refused_at: null }).toEqual({
      ...before,
      last_whatsapp_refused_at: null,
    });
    expect(
      (
        await pg.query('select count(*)::int as n from inbound.whatsapp_site_visit where website_id = $1', [
          site.id,
        ])
      ).rows[0]?.n,
    ).toBe(0);
    expect(await scanTables(pg, [refused]), 'the refused id is in no table').toEqual({});
    expect(rig.logged.join('\n')).not.toContain(refused);
    const markedBefore = await columns(marked.id);
    await siteTap(marked, newId());
    expect(await columns(marked.id), 'another mode notes nothing').toEqual(markedBefore);
  });

  it('a website in another mode stores nothing for a site id (the same 204)', async () => {
    const id = newId();
    await siteTap(markedA, id);
    const n = (
      await pg.query('select count(*)::int as n from inbound.whatsapp_site_visit where website_id = $1', [
        markedA.id,
      ])
    ).rows[0]?.n;
    expect(n).toBe(0);
  });
});

describe('a message with the id', () => {
  it('joins the newest visit recorded before it, once; the chat gets the id and the visitor id', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(MIN);
    const newest = await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const first = await message(A, `${id} Hello, I want to book a visit`);
    const v = await visitOf(pg, first.chat);
    expect(v?.visit.visitor_id, 'the newest visit').toBe(newest.visitor_id);
    expect(await visitorOf(first.chat)).toBe(newest.visitor_id);
    expect((await marksOf(first.chat))?.site_visitor_id).toBe(id);
    expect(await rowsOf(A, siteA, id), 'taken: every visit of the id up to the message').toHaveLength(0);
    const site = (
      await pg.query('select last_whatsapp_match_at from inbound.website where id = $1', [siteA.id])
    ).rows[0];
    expect(site?.last_whatsapp_match_at, 'the live check saw the match').not.toBeNull();
    // the same id again, from another person: nothing left to join; the id alone is still marked (owner, 2026-12-31: B)
    const second = await message(A, `${id} Hello again`);
    expect(await visitOf(pg, second.chat)).toBeUndefined();
    expect(await marksOf(second.chat)).toEqual({ site_visitor_id: id, whatsapp_ref: null });
  });

  it('an edited message with the id in the middle still joins', async () => {
    const id = newId();
    const visit = await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const r = await message(A, `Hi, I saw your offer (${id}) and would like a visit on Monday`);
    expect((await visitOf(pg, r.chat))?.visit.visitor_id).toBe(visit.visitor_id);
    expect((await marksOf(r.chat))?.site_visitor_id).toBe(id);
  });

  it('a visit recorded after the message (beyond the grace) is not taken and stays', async () => {
    const id = newId();
    const sentAt = new Date(rig.clock.now().getTime() - 10 * MIN);
    await siteTap(siteA, id);
    const r = await message(A, `${id} hello`, phone(), sentAt);
    expect(await visitOf(pg, r.chat)).toBeUndefined();
    expect(await rowsOf(A, siteA, id)).toHaveLength(1);
  });

  it('a message with no id behaves as before: no visit, no identifier row, the waiting visits stay', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const r = await message(A, 'Hello, I want to book a visit');
    expect(await visitOf(pg, r.chat)).toBeUndefined();
    expect(await marksOf(r.chat)).toBeUndefined();
    expect(await rowsOf(A, siteA, id)).toHaveLength(1);
  });
});

describe('the id is not kept in the message the staff read (M15-IB, owner 2027-01-01)', () => {
  const bodiesOf = async (chat: string) =>
    (
      await pg.query(
        "select body from conversation.message_stub where conversation_id = $1 and direction = 'inbound' order by sent_at",
        [chat],
      )
    ).rows.map((r: { body: string | null }) => r.body);

  it('a leading id that joined its visit is cut from the saved body; the match works as before', async () => {
    const id = newId();
    const visit = await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const r = await message(A, `${id} Hi, I would like to book an appointment. Ref: 13WV5-74TM3`);
    expect(await bodiesOf(r.chat)).toEqual(['Hi, I would like to book an appointment. Ref: 13WV5-74TM3']);
    expect((await visitOf(pg, r.chat))?.visit.visitor_id, 'the match works as before').toBe(visit.visitor_id);
    expect((await marksOf(r.chat))?.site_visitor_id).toBe(id);
  });

  it('a body with no id at its start, or an id in the middle, is saved as it came', async () => {
    const id = newId();
    const plain = await message(A, 'Hello, I want to book a visit');
    expect(await bodiesOf(plain.chat)).toEqual(['Hello, I want to book a visit']);
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const middle = await message(A, `Hi (${id}) see you Monday`);
    expect(await bodiesOf(middle.chat)).toEqual([`Hi (${id}) see you Monday`]);
  });

  it("isolation: another business's click of the id never cuts this business's text", async () => {
    const id = newId();
    await siteTap(siteB, id);
    rig.clock.advance(2 * MIN);
    const r = await message(A, `${id} hello`);
    expect(await bodiesOf(r.chat)).toEqual([`${id} hello`]);
    expect(await visitOf(pg, r.chat)).toBeUndefined();
  });

  it('a loose pattern never costs a customer their first word: only an id a click vouches for is cut', async () => {
    const C = await rig.tenant('Site Visit C', 'AE');
    const loose = await rig.t.db.withTenant(C.tenantId, (tx) =>
      addWebsite(trackingCtx(tx, rig.clock), {
        name: 'Loose C',
        allowedOrigins: [ORIGIN_SHOP],
        whatsapp: {
          mode: 'site_id',
          siteId: { source: 'local_storage', name: '_synthetic_vid', pattern: '\\b\\d{6,12}\\b' },
        },
      }),
    );
    const r = await message(C, '123456 is my order number');
    expect(await bodiesOf(r.chat)).toEqual(['123456 is my order number']);
    // the same shape with a click recorded for it is the website's id: cut
    await siteTap(loose, '987654321');
    rig.clock.advance(2 * MIN);
    const clicked = await message(C, '987654321 hello');
    expect(await bodiesOf(clicked.chat)).toEqual(['hello']);
  });

  it('a redelivered message joins nothing the second time and is saved once', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const from = phone();
    const first = await rig.receive(A, { from, text: `${id} hello` });
    const chat = await chatOf(pg, A, from);
    if (!chat) throw new Error('no chat after the message');
    const visit = await visitOf(pg, chat);
    rig.clock.advance(MIN);
    await siteTap(siteA, id); // a newer click of the id, waiting
    rig.clock.advance(2 * MIN);
    await rig.receive(A, {
      from,
      text: `${id} hello`,
      id: first.wamid,
      vendorEventId: `${first.wamid}-again`,
    });
    expect(await bodiesOf(chat)).toEqual(['hello']);
    expect(await rowsOf(A, siteA, id), 'the newer click is not used up').toHaveLength(1);
    expect((await visitOf(pg, chat))?.visit.visitor_id).toBe(visit?.visit.visitor_id);
  });
});

describe('the time of the visit, and two messages at once (review L4)', () => {
  it('a visit recorded within 2 minutes after the message joins; one recorded 3 minutes after does not', async () => {
    const id = newId();
    const sentAt = new Date(rig.clock.now().getTime() - MIN);
    const visit = await siteTap(siteA, id); // recorded one minute after the message was sent: within the grace
    const r = await message(A, `${id} hello`, phone(), sentAt);
    expect((await visitOf(pg, r.chat))?.visit.visitor_id).toBe(visit.visitor_id);
    const late = newId();
    const before = new Date(rig.clock.now().getTime() - 3 * MIN);
    await siteTap(siteA, late);
    const r2 = await message(A, `${late} hello`, phone(), before);
    expect(await visitOf(pg, r2.chat)).toBeUndefined();
    expect(await rowsOf(A, siteA, late)).toHaveLength(1);
  });

  it('a visit past its 7 days is never joined, even before the purge ran', async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(7 * DAY + MIN);
    const r = await message(A, `${id} hello`);
    expect(await visitOf(pg, r.chat)).toBeUndefined();
  });

  it('two messages with the same id processed at the same moment: exactly one joins the visit', async () => {
    for (let round = 0; round < 3; round++) {
      const id = newId();
      await siteTap(siteA, id);
      rig.clock.advance(2 * MIN);
      const one = phone();
      const two = phone();
      await rig.message(A, { from: one, text: `${id} hello` });
      await rig.message(A, { from: two, text: `${id} hi there` });
      await Promise.all(
        [rig.pool('b', `site-race-${round}-1`), rig.pool('b', `site-race-${round}-2`)].map((p) =>
          p.runOnce(),
        ),
      );
      await rig.run();
      const chats = [await chatOf(pg, A, one), await chatOf(pg, A, two)];
      const joined = [];
      for (const chat of chats) if (chat && (await visitOf(pg, chat))) joined.push(chat);
      expect(joined, `round ${round}: one join`).toHaveLength(1);
      expect(await rowsOf(A, siteA, id)).toHaveLength(0);
    }
  });

  it('a join the chat refuses (a message older than the visit it already has) leaves the visit and the live check alone', async () => {
    const from = phone();
    const older = newId();
    const newer = newId();
    const start = rig.clock.now().getTime();
    await siteTap(siteA, older);
    rig.clock.advance(MIN);
    await siteTap(siteA, newer);
    rig.clock.advance(10 * MIN);
    const first = await message(A, `${newer} hello`, from);
    expect((await marksOf(first.chat))?.site_visitor_id).toBe(newer);
    const matchAt = async () =>
      (await pg.query('select last_whatsapp_match_at from inbound.website where id = $1', [siteA.id])).rows[0]
        ?.last_whatsapp_match_at as Date | null;
    const seen = await matchAt();
    rig.clock.advance(2 * MIN); // past the once-a-minute limit of the live check
    // a message the customer sent before the first one, delivered late, carrying the older id
    await message(A, `${older} hello`, from, new Date(start + 5 * MIN));
    expect(await rowsOf(A, siteA, older), 'the refused join did not use the visit up').toHaveLength(1);
    expect(await matchAt(), 'no match noted for a join that did not happen').toEqual(seen);
    expect((await marksOf(first.chat))?.site_visitor_id, 'the chat keeps its id').toBe(newer);
  });
});

describe('the id with no click recorded (owner, 2026-12-31: PADR-105 amendment B)', () => {
  it('goes on the chat and its new lead; the label still finds the earlier lead of the same id', async () => {
    const id = newId();
    // no tap at all: an ad blocker, no consent, or a site that opens WhatsApp its own way
    const first = await message(A, `${id} Hello, I want to book a visit`);
    expect(await visitOf(pg, first.chat)).toBeUndefined();
    expect(await marksOf(first.chat)).toEqual({ site_visitor_id: id, whatsapp_ref: null });
    const lead = (
      await pg.query('select inquiry_id from conversation.conversation where id = $1', [first.chat])
    ).rows[0]?.inquiry_id as string;
    expect(lead, 'a lead was made (chat leads are on by default)').toBeTruthy();
    const ids = (
      await pg.query(
        `select i.site_visitor_id, i.returning_kind, f.source_category
           from inquiry.first_touch_identifier i join inquiry.first_touch f on f.inquiry_id = i.inquiry_id
          where i.inquiry_id = $1`,
        [lead],
      )
    ).rows[0];
    expect(ids).toMatchObject({ site_visitor_id: id, returning_kind: 'new', source_category: 'website' });
    // the same id from another number: a new person, the same website visitor
    const second = await message(A, `${id} Hi again`);
    const lead2 = (
      await pg.query('select inquiry_id from conversation.conversation where id = $1', [second.chat])
    ).rows[0]?.inquiry_id as string;
    const label = (
      await pg.query(
        'select returning_kind, same_visitor_lead_id from inquiry.first_touch_identifier where inquiry_id = $1',
        [lead2],
      )
    ).rows[0];
    expect(label).toEqual({ returning_kind: 'same_visitor', same_visitor_lead_id: lead });
    // the id is never logged
    expect(rig.logged.join('\n')).not.toContain(id);
  });

  it('a website in another mode does not mark an id-shaped text', async () => {
    // a business with no site_id website marks nothing
    const C = await rig.tenant('Site Visit C', 'AE');
    await rig.site(C, { name: 'Marked C' });
    const r = await message(C, `${newId()} hello`);
    expect(await marksOf(r.chat)).toBeUndefined();
  });
});

describe('isolation', () => {
  it("another business's visit of the same id never joins and is not used up; its own message joins it", async () => {
    const id = newId();
    const visitB = await siteTap(siteB, id);
    rig.clock.advance(2 * MIN);
    const inA = await message(A, `${id} hello`);
    expect(await visitOf(pg, inA.chat), "B's visit is not A's").toBeUndefined();
    // A's own website has the same pattern: the id alone is A's chat's (amendment B), nothing of B's comes with it
    expect(await marksOf(inA.chat)).toEqual({ site_visitor_id: id, whatsapp_ref: null });
    expect(await rowsOf(B, siteB, id), "B's visit stays").toHaveLength(1);
    const inB = await message(B, `${id} hello`);
    expect((await visitOf(pg, inB.chat))?.visit.visitor_id).toBe(visitB.visitor_id);
    expect(await rowsOf(B, siteB, id)).toHaveLength(0);
  });
});

describe('the hourly purge', () => {
  it('removes expired site visits and keeps the others', async () => {
    const old = newId();
    await siteTap(siteA, old);
    rig.clock.advance(7 * DAY + MIN);
    const fresh = newId();
    await siteTap(siteA, fresh);
    const r = await rig.t.db.withTenant(A.tenantId, (tx) => purgeWhatsAppTaps(tx, rig.clock.now()));
    expect(r.purged).toBeGreaterThanOrEqual(1);
    expect(await rowsOf(A, siteA, old), 'expired: gone').toHaveLength(0);
    expect(await rowsOf(A, siteA, fresh), 'in time: kept').toHaveLength(1);
  });
});

describe('erasure', () => {
  it("clears the id from the chat and the person's unused visits of it; a bystander's visit stays", async () => {
    const id = newId();
    await siteTap(siteA, id);
    rig.clock.advance(2 * MIN);
    const victim = await message(A, `${id} hello`);
    expect((await marksOf(victim.chat))?.site_visitor_id, 'planted: the chat has the id').toBe(id);
    // a later click with the same id waits for a message that never comes
    rig.clock.advance(MIN);
    await siteTap(siteA, id);
    expect(await rowsOf(A, siteA, id), 'planted: an unused visit of the id').toHaveLength(1);
    const bystanderId = newId();
    await siteTap(siteA, bystanderId);

    const res = await rig.erase(staffA, await contactOfChat(pg, victim.chat));
    expect(res.status, await res.clone().text()).toBe(202);
    for (let i = 0; i < 6; i++) {
      await rig.run();
      for (let k = 0; k < 20; k++) if ((await rig.pool('d').runOnce()).length === 0) break;
    }

    expect(await marksOf(victim.chat), 'the identifier row is gone').toBeUndefined();
    expect(await visitOf(pg, victim.chat)).toBeUndefined();
    expect(await rowsOf(A, siteA, id), "the person's unused visit is gone").toHaveLength(0);
    expect(await scanTables(pg, [id]), 'the id is in no table').toEqual({});
    expect(await rowsOf(A, siteA, bystanderId), "a bystander's visit stays").toHaveLength(1);
  });
});
