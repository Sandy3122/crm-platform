// M15-L5 (PADR-106): the three Lead log gaps, through the real composed API and the one erasure path. Written from the task's rules:
//   * an erased person's lead is no longer linked by the log: the entry keeps its outcome, loses `inquiry_id` and `contact_new`,
//     in the erasure's transaction (the Inquiry module's erasure hook);
//   * a Meta lead that was already here links that lead, like a made one, only for a viewer who may see the lead
//     (`visibleInquiryIds`: its Location); a viewer without that Location sees the row with no `lead_id`;
//   * the detail shows the ad campaign, ad set and ad ids a made lead keeps; M15-S111: from schema 111 also the campaign, ad
//     set and ad names Meta returned with the lead (written once with the lead), only for a viewer who may see it.
// Real PostgreSQL 18, synthetic data only. The Meta entry is planted as processing leaves it (the intake's `already_here` answer
// with its lead is checked in test/tracking-intake.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact, eraseContact } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx, inquiryErasureHook } from '../src/modules/inquiry/index.ts';
import type { TenantTx } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { type Json, type Rig, type Side, startRig } from './support/ad-result-routes-rig.ts';

const LOG = '/v1/lead-log';
const KEYS = fingerprintKeys(Buffer.alloc(32, 7));
const ERASE_ALL = new Grants(
  [
    'contacts.erase',
    'retention_hold.view',
    'retention.manage',
    'health_data.view',
    'sensitive_data.view',
  ].map((permission) => ({ permission, scope: { type: 'tenant' as const } })),
);

let r: Rig;
let seq = 0;
/** a synthetic Meta-style numeric id, unique in the run */
const digits = () => `9420${Date.now()}${String(++seq).padStart(4, '0')}`;
let A: Side;

const ctxOf = (tx: TenantTx) =>
  ({
    tx,
    clock: r.clock,
    registry: r.runtime.registry,
    actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx;

/** a person with a lead at a Location, its first touch holding Meta ad ids (and, when given, the ad names) */
async function metaLead(
  s: Side,
  locationId: string,
  names?: { campaignName: string; adsetName: string; adName: string },
) {
  return r.t.db.withTenant(s.tn.tenantId, async (tx) => {
    const c = await createContact(ctxOf(tx), { name: `Synthetic Log Gap ${uuidv7().slice(-6)}`, locationId });
    const i = await createInquiry(ctxOf(tx) as InquiryCtx, {
      contactId: c.id,
      locationId,
      sourceCategory: 'meta_ads',
      campaignId: '120200000000000001',
      adsetId: '120200000000000002',
      adId: '120200000000000003',
      ...(names ?? {}),
      identifiers: { metaLeadId: digits() },
    });
    return { contactId: c.id, inquiryId: i.id };
  });
}

/** a Meta lead entry as processing leaves it: processed, with its outcome and the lead it made or found */
async function plantEntry(s: Side, o: { outcome: 'created' | 'already_here'; inquiryId: string }) {
  const id = uuidv7();
  const route = uuidv7();
  const received = new Date(r.clock.now().getTime() - 60_000);
  await r.root.query(
    `insert into inbound.route (tenant_id, id, system, external_id) values ($1, $2, 'meta_leadgen', $3)`,
    [s.tn.tenantId, route, `page-${route.slice(-12)}`],
  );
  await r.root.query(
    `insert into inbound.inbox (id, tenant_id, route_id, system, vendor_event_id, event_type, payload, received_at,
                                processed, processed_at, lead_outcome, inquiry_id, contact_new)
     values ($1, $2, $3, 'meta_leadgen', $4, 'leadgen', '{}', $5, true, $5, $6, $7, $8)`,
    [
      id,
      s.tn.tenantId,
      route,
      digits(),
      received,
      o.outcome,
      o.inquiryId,
      o.outcome === 'created' ? true : null,
    ],
  );
  return id;
}

const inboxRow = async (id: string) =>
  (await r.root.query('select lead_outcome, inquiry_id, contact_new from inbound.inbox where id = $1', [id]))
    .rows[0] as { lead_outcome: string; inquiry_id: string | null; contact_new: boolean | null };

const rowOf = async (cookie: string, id: string) => {
  const list = await r.call(cookie, 'GET', LOG);
  expect(list.status, list.text).toBe(200);
  return (list.json.data as Json[]).find((x) => x.id === id);
};

beforeAll(async () => {
  r = await startRig();
  A = await r.side('Lead log gaps A');
}, 180_000);
afterAll(async () => r?.stop());

describe('erasure and the log', () => {
  it("erasing the person clears the entry's lead and new-customer mark in the same transaction; the outcome stays, another person's entry keeps its link", async () => {
    const gone = await metaLead(A, A.w.locationId);
    const kept = await metaLead(A, A.w.locationId);
    const goneEntry = await plantEntry(A, { outcome: 'created', inquiryId: gone.inquiryId });
    const keptEntry = await plantEntry(A, { outcome: 'created', inquiryId: kept.inquiryId });
    expect((await rowOf(A.admin, goneEntry)).lead_id).toBe(gone.inquiryId);

    await r.t.db.withTenant(A.tn.tenantId, (tx) =>
      eraseContact(ctxOf(tx), gone.contactId, { keys: KEYS, grants: ERASE_ALL, hooks: [inquiryErasureHook] }),
    );

    expect(await inboxRow(goneEntry)).toEqual({
      lead_outcome: 'created',
      inquiry_id: null,
      contact_new: null,
    });
    const after = await rowOf(A.admin, goneEntry);
    expect(after.lead_id).toBeNull();
    expect(after.customer_new).toBeNull();
    const detail = await r.call(A.admin, 'GET', `${LOG}/${goneEntry}`);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.json.row.lead_id).toBeNull();
    expect(detail.json.attribution.campaign_id).toBeNull();
    // the other person is untouched
    expect((await inboxRow(keptEntry)).inquiry_id).toBe(kept.inquiryId);
    expect((await rowOf(A.admin, keptEntry)).lead_id).toBe(kept.inquiryId);
  });
});

describe('a Meta lead that was already here', () => {
  it('links the existing lead for a viewer who may see it, and shows no lead_id to a viewer without its Location', async () => {
    const l = await metaLead(A, A.w.locationId);
    const entry = await plantEntry(A, { outcome: 'already_here', inquiryId: l.inquiryId });
    const allowed = (
      await A.as(['integrations.view'], { at: { locationId: A.w.locationId, perms: ['inquiries.view'] } })
    ).cookie;
    const elsewhere = (
      await A.as(['integrations.view'], { at: { locationId: A.w.location2, perms: ['inquiries.view'] } })
    ).cookie;

    const seen = await rowOf(allowed, entry);
    expect(seen.result).toBe('lead_linked');
    expect(seen.lead_id).toBe(l.inquiryId);
    const d1 = await r.call(allowed, 'GET', `${LOG}/${entry}`);
    expect(d1.json.row.lead_id).toBe(l.inquiryId);

    const hidden = await rowOf(elsewhere, entry);
    expect(hidden, 'the row is shown either way').toBeDefined();
    expect(hidden.result).toBe('lead_linked');
    expect(hidden.lead_id).toBeNull();
    const d2 = await r.call(elsewhere, 'GET', `${LOG}/${entry}`);
    expect(d2.status, d2.text).toBe(200);
    expect(d2.json.row.lead_id).toBeNull();
    // the lead's attribution goes with the link: none for the viewer who may not see the lead
    expect(d2.json.attribution.campaign_id).toBeNull();
  });
});

describe('campaign', () => {
  it('the detail shows the ad campaign, ad set and ad ids the lead keeps; names stay null (none is kept)', async () => {
    const l = await metaLead(A, A.w.locationId);
    const entry = await plantEntry(A, { outcome: 'created', inquiryId: l.inquiryId });
    const d = await r.call(A.admin, 'GET', `${LOG}/${entry}`);
    expect(d.status, d.text).toBe(200);
    expect(d.json.attribution).toMatchObject({
      campaign_id: '120200000000000001',
      ad_set_id: '120200000000000002',
      ad_id: '120200000000000003',
      campaign_name: null,
      ad_set_name: null,
      ad_name: null,
    });
  });
});

describe('M15-S111: Meta ad names', () => {
  it('a Meta lead that came with its campaign, ad set and ad names keeps them on its first touch, and the detail shows them to a viewer who may see the lead, not to one elsewhere', async () => {
    const l = await metaLead(A, A.w.locationId, {
      campaignName: 'Synthetic Spring Campaign',
      adsetName: 'Synthetic Ad Set',
      adName: 'Synthetic Ad 1',
    });
    const kept = (
      await r.root.query(
        'select campaign_name, adset_name, ad_name from inquiry.first_touch where inquiry_id = $1',
        [l.inquiryId],
      )
    ).rows[0];
    expect(kept).toEqual({
      campaign_name: 'Synthetic Spring Campaign',
      adset_name: 'Synthetic Ad Set',
      ad_name: 'Synthetic Ad 1',
    });
    const entry = await plantEntry(A, { outcome: 'created', inquiryId: l.inquiryId });
    const allowed = (
      await A.as(['integrations.view'], { at: { locationId: A.w.locationId, perms: ['inquiries.view'] } })
    ).cookie;
    const d = await r.call(allowed, 'GET', `${LOG}/${entry}`);
    expect(d.status, d.text).toBe(200);
    expect(d.json.attribution).toMatchObject({
      campaign_name: 'Synthetic Spring Campaign',
      ad_set_name: 'Synthetic Ad Set',
      ad_name: 'Synthetic Ad 1',
      campaign_id: '120200000000000001',
    });
    const elsewhere = (
      await A.as(['integrations.view'], { at: { locationId: A.w.location2, perms: ['inquiries.view'] } })
    ).cookie;
    const hidden = await r.call(elsewhere, 'GET', `${LOG}/${entry}`);
    expect(hidden.status, hidden.text).toBe(200);
    expect(hidden.json.attribution.campaign_name).toBeNull();
    expect(hidden.json.attribution.ad_name).toBeNull();
  });
});
