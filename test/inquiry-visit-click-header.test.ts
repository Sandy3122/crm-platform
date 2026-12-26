// M16-08b part 2: the header `Click-Ids-Kept` of GET /v1/inquiries/{id}/visit (api/openapi.yaml): the names of the click ids a lead
// holds now, each with the day (UTC) its 90-day deletion takes it, never an id. Real PostgreSQL 18 through the real composed server.
// Proved: the header names the kept ids with their day and the ids are nowhere in the answer; a person without the right, and
// another business, get the usual refusal without the header, while the owning business still reads it (so it is not "nothing").
// Not covered: the exact day for the WhatsApp click id or a lead without a click time (click-kept.ts unit rules); the oasdiff gate
// (GitHub CI: the header is an added response header, not a breaking change).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeTenant } from './support/db.ts';
import { type Person, type Rig, startRig, type Tenant } from './support/tracking-routes-rig.ts';

const GCLID = 'GCLIDHEADERMARKERa1x9';
const MSCLKID = 'MSCLKIDHEADERMARKERb2y8';
const VISITOR = 'vis_header_marker_c3z7';
const CLICKED_AT = new Date('2026-12-20T10:00:00.000Z');
const UNTIL = new Date(CLICKED_AT.getTime() + 90 * 86_400_000).toISOString().slice(0, 10);

let rig: Rig;
let A: Tenant;
let B: Tenant;
let reader: Person;
let noInquiries: Person;
let readerB: Person;
let withClicks: string;
let withoutClicks: string;
let leadB: string;
const staff = uuidv7();
let seq = 0;

const cx = (tx: Parameters<Parameters<Rig['t']['db']['withTenant']>[1]>[0]): InquiryCtx =>
  ({
    tx,
    clock: rig.clock,
    registry: rig.app.runtime.registry,
    bus: rig.app.runtime.bus,
    actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
async function lead(tenant: Tenant, visit: Record<string, unknown>): Promise<string> {
  const locationId = tenant.locationIds[0] as string;
  return rig.t.db.withTenant(tenant.tenantId, async (tx) => {
    const p = await createContact(cx(tx) as ContactCtx, {
      name: `Header Person ${++seq}`,
      locationId,
    });
    const i = await createInquiry(cx(tx), {
      contactId: p.id,
      locationId,
      sourceCategory: 'website',
      visit,
    } as never);
    return i.id as string;
  });
}
const getVisit = (who: Person, id: string) => rig.send('GET', who.cookie, `/v1/inquiries/${id}/visit`);

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'Header A', 'AE');
  B = await makeTenant(rig.t.db, 'Header B', 'IN');
  const base = ['locations.view', 'contacts.view', 'inquiries.view'];
  reader = await rig.member(A.tenantId, base);
  noInquiries = await rig.member(A.tenantId, ['locations.view', 'contacts.view']);
  readerB = await rig.member(B.tenantId, base);
  const settings = await rig.member(A.tenantId, ['locations.view', 'tracking.manage']);
  // the business keeps the click id of another platform (otherwise it is not stored)
  const kept = await rig.send('POST', settings.cookie, '/v1/tracking/url-values', { name: 'msclkid' });
  expect([200, 201]).toContain(kept.status);
  withClicks = await lead(A, {
    visitorId: VISITOR,
    first: { at: CLICKED_AT, page: 'https://shop.example.com/landing', values: { utm_source: 'google' } },
    clickIds: { gclid: GCLID, msclkid: MSCLKID },
    clickedAt: CLICKED_AT,
    keep: new Set(['utm_source', 'msclkid']),
  });
  withoutClicks = await lead(A, {
    visitorId: VISITOR,
    first: { at: CLICKED_AT, page: 'https://shop.example.com/landing', values: { utm_source: 'google' } },
  });
  leadB = await lead(B, {
    visitorId: 'vis_header_other_business',
    first: { at: CLICKED_AT, page: 'https://b.example.com/page', values: { utm_source: 'b' } },
  });
}, 120_000);
afterAll(async () => rig?.stop());

describe('header Click-Ids-Kept on the visit of a lead', () => {
  it('names each kept click id with the day its deletion takes it, and the id itself is nowhere in the answer; a lead without one has no header', async () => {
    const res = await getVisit(reader, withClicks);
    expect(res.status).toBe(200);
    const header = res.headers.get('click-ids-kept') ?? '';
    const items = header.split(',').map((x) => x.trim());
    expect(items.map((x) => x.split(';')[0]).sort()).toEqual(['gclid', 'msclkid']);
    for (const item of items) expect(item, header).toMatch(new RegExp(`;until="${UNTIL}"$`));
    const everything = `${header}\n${[...res.headers.entries()].join('\n')}\n${await res.text()}`;
    for (const secret of [GCLID, MSCLKID, VISITOR]) expect(everything).not.toContain(secret);
    // the control: a lead without a click id answers 200 and has no header at all (the header is not always there)
    const none = await getVisit(reader, withoutClicks);
    expect(none.status).toBe(200);
    expect(none.headers.get('click-ids-kept')).toBeNull();
  });

  it('a person without the right to the lead, and another business, get the usual refusal without the header; the owning business still reads its own visit', async () => {
    const lead404 = await rig.send('GET', noInquiries.cookie, `/v1/inquiries/${withClicks}`);
    const refused = await getVisit(noInquiries, withClicks);
    expect(refused.status).toBe(lead404.status);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.headers.get('click-ids-kept')).toBeNull();
    expect(await refused.text()).not.toContain(GCLID);
    const foreign = await getVisit(readerB, withClicks);
    const unknown = await getVisit(readerB, uuidv7());
    expect(foreign.status).toBe(404);
    expect(foreign.headers.get('click-ids-kept')).toBeNull();
    expect(await foreign.text()).toBe(await unknown.text());
    expect((await getVisit(readerB, leadB)).status).toBe(200); // the control: business B reads its own
    expect((await getVisit(reader, withClicks)).headers.get('click-ids-kept')).not.toBeNull();
  });
});
