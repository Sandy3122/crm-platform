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
// Not covered: the lead from a chat (S7-4); the script (S7-2); schema 107 (no test database of 107 exists).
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
    // the same id again, from another person: nothing left to join
    const second = await message(A, `${id} Hello again`);
    expect(await visitOf(pg, second.chat)).toBeUndefined();
    expect(await marksOf(second.chat)).toBeUndefined();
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

describe('isolation', () => {
  it("another business's visit of the same id never joins and is not used up; its own message joins it", async () => {
    const id = newId();
    const visitB = await siteTap(siteB, id);
    rig.clock.advance(2 * MIN);
    const inA = await message(A, `${id} hello`);
    expect(await visitOf(pg, inA.chat), "B's visit is not A's").toBeUndefined();
    expect(await marksOf(inA.chat)).toBeUndefined();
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
