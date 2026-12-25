// M16-03b part 1 (PADR-018, 052, 101): GET /v1/inquiries/{id}/visit, the visit of one lead, over HTTP on real PostgreSQL 18 through
// the real composed server and the contract (`api/openapi.yaml`, schema `InquiryVisit`). Written from the task's criteria and the
// approved plan. The settings routes are in test/tracking-routes.test.ts. Synthetic data only.
//
// What it proves
//   * the answer: first and latest touch as stored (page and referring site cleaned, the URL values with their labels), each null when
//     the lead came without one; it matches the contract; it is not cached
//   * isolation: another business's lead, an unknown id and a malformed id answer the same 404; a lead at a Location the person may
//     not see answers it too; a held person's lead answers it without retention_hold.view, and a holder's read is audited; the
//     business that owns the lead still reads it, so none of this passes by seeing nothing; a person without inquiries.view is refused
//     exactly as the lead route refuses them
//   * privacy: no click id (ours or another platform's) and no visitor id is in any answer of the visit, the lead, the lists or the
//     tracking settings, in any log line, audit row, change-feed entry, event or stored idempotent answer; the page and the URL value
//     are in the visit of that one lead and nowhere else
// The route adds no Problem code (404 and 403 exist), and a new path is not a breaking change for the oasdiff gate in GitHub CI.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact } from '../src/modules/contact/index.ts';
import { createInquiry, type InquiryCtx } from '../src/modules/inquiry/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { makeTenant } from './support/db.ts';
import { type Person, type Rig, rowsHolding, startRig, type Tenant } from './support/tracking-routes-rig.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const matches = (name: string, value: unknown) => {
  const validate = ajv.compile({ ...spec.components.schemas[name], components: spec.components });
  if (!validate(value)) throw new Error(`${name} invalid: ${JSON.stringify(validate.errors)}`);
  return true;
};

// what is planted: every one of these must stay out of every answer other than its own place in the database
const CLICK_IDS = {
  gclid: 'GCLIDPLANTEDa1x9',
  fbclid: 'FBCLIDPLANTEDa1x9',
  fbc: 'fb.1.1700000000000.FBCPLANTEDa1x9',
  fbp: 'fb.1.1700000000000.FBPPLANTEDa1x9',
  msclkid: 'MSCLKIDPLANTEDa1x9',
};
const VISITOR = 'vis_planted_a1x9';
const PAGE = 'https://shop.example.com/planted-landing-page';
const REFERRER = 'https://www.google.example.com/planted-search';
const LATEST_PAGE = 'https://shop.example.com/planted-booking-page';
const VALUE = 'planted-theme-a1x9';
const SECRETS = [...Object.values(CLICK_IDS), VISITOR];
const AT = new Date('2026-12-20T10:00:00.000Z');
const AT_LATEST = new Date('2026-12-22T11:30:00.000Z');

let rig: Rig;
let A: Tenant;
let B: Tenant;
let L2: string;
let reader: Person; // inquiries.view tenant-wide
let holder: Person; // + retention_hold.view and retention.manage
let l2Only: Person; // inquiries.view at the second Location only
let noInquiries: Person;
let settings: Person; // tracking.manage
let readerB: Person;
let leadA: string; // the planted lead, Location 1
let leadAFirstOnly: string;
let leadPlain: string; // no visit at all
let leadL2: string;
let leadHeld: string;
let leadB: string;
const staff = uuidv7();

const cx = (tx: Parameters<Parameters<Rig['t']['db']['withTenant']>[1]>[0]): InquiryCtx =>
  ({
    tx,
    clock: rig.clock,
    registry: rig.app.runtime.registry,
    bus: rig.app.runtime.bus,
    actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

let seq = 0;
async function lead(tenant: Tenant, locationId: string, visit?: Record<string, unknown>) {
  const name = `Visit Route Person ${++seq}`;
  return rig.t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = cx(tx);
    const p = await createContact(c as ContactCtx, { name, locationId });
    const i = await createInquiry(c, {
      contactId: p.id,
      locationId,
      ...(visit ? { sourceCategory: 'website', visit } : {}),
    } as never);
    return { inquiryId: i.id as string, contactId: p.id as string };
  });
}
const plantedVisit = (extra: Record<string, unknown> = {}) => ({
  visitorId: VISITOR,
  first: {
    at: AT,
    page: `${PAGE}?gclid=${CLICK_IDS.gclid}&x=1#frag`,
    referrer: `${REFERRER}?q=teeth`,
    values: { utm_source: 'google', utm_campaign: 'planted-campaign', ad_theme: VALUE },
  },
  latest: { at: AT_LATEST, page: LATEST_PAGE, referrer: PAGE, values: { utm_source: 'newsletter' } },
  clickIds: CLICK_IDS,
  keep: new Set(['utm_source', 'utm_campaign', 'ad_theme', 'msclkid']),
  ...extra,
});

const getVisit = (who: Person, id: string) => rig.send('GET', who.cookie, `/v1/inquiries/${id}/visit`);
const rows = (tenant: Tenant, q: ReturnType<typeof sql>) =>
  rig.t.db.withTenant(
    tenant.tenantId,
    async (tx) => (await q.execute(tx.db)).rows as Record<string, unknown>[],
  );

beforeAll(async () => {
  rig = await startRig();
  A = await makeTenant(rig.t.db, 'Visit route A', 'AE');
  B = await makeTenant(rig.t.db, 'Visit route B', 'IN');
  L2 = await rig.newLocation(A.tenantId, 'Visit route second place');
  const base = ['locations.view', 'contacts.view', 'inquiries.view'];
  reader = await rig.member(A.tenantId, base);
  holder = await rig.member(A.tenantId, [...base, 'retention_hold.view', 'retention.manage']);
  l2Only = await rig.member(A.tenantId, base, L2);
  noInquiries = await rig.member(A.tenantId, ['locations.view', 'contacts.view']);
  settings = await rig.member(A.tenantId, ['locations.view', 'tracking.manage']);
  readerB = await rig.member(B.tenantId, base);
  // the business names one of its URL values, so the visit can show a label
  const named = await rig.send('POST', settings.cookie, '/v1/tracking/url-values', {
    name: 'ad_theme',
    label: 'Ad theme',
  });
  expect(named.status).toBe(201);

  leadA = (await lead(A, A.locationIds[0] as string, plantedVisit())).inquiryId;
  leadAFirstOnly = (
    await lead(A, A.locationIds[0] as string, {
      visitorId: VISITOR,
      first: { at: AT, page: PAGE, values: { utm_source: 'google' } },
    })
  ).inquiryId;
  leadPlain = (await lead(A, A.locationIds[0] as string)).inquiryId;
  leadL2 = (
    await lead(
      A,
      L2,
      plantedVisit({
        first: { at: AT, page: 'https://l2.example.com/second-place-page', values: { utm_source: 'second' } },
      }),
    )
  ).inquiryId;
  const held = await lead(A, A.locationIds[0] as string, plantedVisit());
  leadHeld = held.inquiryId;
  const hold = await rig.send('POST', holder.cookie, `/v1/contacts/${held.contactId}/retention-hold`, {
    reason: 'dispute',
    review_on: '2027-06-01',
  });
  expect(hold.status).toBe(201);
  leadB = (
    await lead(B, B.locationIds[0] as string, {
      visitorId: 'vis_business_b_only',
      first: { at: AT, page: 'https://b.example.com/business-b-page', values: { utm_source: 'b_source' } },
    })
  ).inquiryId;
}, 120_000);
afterAll(async () => rig?.stop());

describe('the visit of a lead', () => {
  it('answers the first and the latest touch as stored, with the labels the business gave, and is not cached', async () => {
    const res = await getVisit(reader, leadA);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control') ?? '').toContain('no-store');
    const body = await res.json();
    matches('InquiryVisit', body);
    const stored = await rows(
      A,
      sql`select kind, page, referrer, touched_at from inquiry.touch where inquiry_id = ${leadA}`,
    );
    expect(stored).toHaveLength(2);
    for (const kind of ['first', 'latest'] as const) {
      const row = stored.find((r) => r.kind === kind) as {
        page: string | null;
        referrer: string | null;
        touched_at: Date;
      };
      expect(body[kind], kind).toMatchObject({
        at: new Date(row.touched_at).toISOString(),
        page: row.page,
        referrer: row.referrer,
      });
    }
    // cleaned: no query, no fragment, and so no click id that was in the address
    expect(body.first.page).toBe(PAGE);
    expect(body.first.referrer).toBe(REFERRER);
    expect(body.latest.page).toBe(LATEST_PAGE);
    expect(body.first.values).toEqual(
      expect.arrayContaining([
        { name: 'ad_theme', label: 'Ad theme', value: VALUE },
        { name: 'utm_source', label: null, value: 'google' },
        { name: 'utm_campaign', label: null, value: 'planted-campaign' },
      ]),
    );
    expect(body.first.values).toHaveLength(3);
    expect(body.latest.values).toEqual([{ name: 'utm_source', label: null, value: 'newsletter' }]);
  });

  it('a lead that came without a visit answers first and latest null; one with only a first touch has a null latest', async () => {
    const none = await getVisit(reader, leadPlain);
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ first: null, latest: null });
    const firstOnly = await getVisit(reader, leadAFirstOnly);
    expect(firstOnly.status).toBe(200);
    const body = await firstOnly.json();
    matches('InquiryVisit', body);
    expect(body.first).toMatchObject({ page: PAGE });
    expect(body.latest).toBeNull();
  });

  it('a person without inquiries.view is refused exactly as the lead route refuses them', async () => {
    const lead = await rig.send('GET', noInquiries.cookie, `/v1/inquiries/${leadA}`);
    const visit = await getVisit(noInquiries, leadA);
    expect(lead.status).toBe(403);
    expect(visit.status).toBe(403);
    // and nothing of the visit is in the refusal
    expect(await visit.text()).not.toContain(PAGE);
  });
});

describe('isolation of the visit', () => {
  it("another business's lead, an unknown id and a malformed id answer the same 404; the business of the lead and the other business read their own", async () => {
    const foreign = await rig.whole(await getVisit(readerB, leadA));
    const unknown = await rig.whole(await getVisit(readerB, uuidv7()));
    const malformed = await rig.whole(await getVisit(readerB, 'not-an-id'));
    expect(foreign.status).toBe(404);
    expect(foreign).toEqual(unknown);
    expect(malformed).toEqual(unknown);
    expect(foreign.body).not.toContain(PAGE);
    // the other direction, and each business sees its own visit with its own values (so the 404 above is not "nothing is shown")
    const ofB = await (await getVisit(readerB, leadB)).json();
    expect(ofB.first).toMatchObject({
      page: 'https://b.example.com/business-b-page',
      values: [{ name: 'utm_source', label: null, value: 'b_source' }],
    });
    expect((await rig.whole(await getVisit(reader, leadB))).status).toBe(404);
    expect((await getVisit(reader, leadA)).status).toBe(200);
  });

  it('a lead at a Location the person may not see answers the same 404; at their own Location it is read', async () => {
    const hidden = await rig.whole(await getVisit(l2Only, leadA));
    const unknown = await rig.whole(await getVisit(l2Only, uuidv7()));
    expect(hidden.status).toBe(404);
    expect(hidden).toEqual(unknown);
    const own = await getVisit(l2Only, leadL2);
    expect(own.status).toBe(200);
    expect((await own.json()).first).toMatchObject({ page: 'https://l2.example.com/second-place-page' });
    // and the tenant-wide reader reads both
    expect((await getVisit(reader, leadL2)).status).toBe(200);
  });

  it("a held person's lead is 404 without retention_hold.view, like an unknown one; a holder reads it and the read is audited", async () => {
    const hidden = await rig.whole(await getVisit(reader, leadHeld));
    const unknown = await rig.whole(await getVisit(reader, uuidv7()));
    expect(hidden.status).toBe(404);
    expect(hidden).toEqual(unknown);
    const audits = async () =>
      (
        await rows(
          A,
          sql`select count(*)::int as n from platform.audit_log where action = 'inquiry.held_read' and entity_id = ${leadHeld}`,
        )
      )[0]?.n as number;
    const before = await audits();
    const held = await getVisit(holder, leadHeld);
    expect(held.status).toBe(200);
    expect((await held.json()).first).toMatchObject({ page: PAGE });
    expect(await audits()).toBeGreaterThan(before);
    // the person who is not held is read by the same reader without any audit of a held read
    const plainBefore = await audits();
    expect((await getVisit(reader, leadA)).status).toBe(200);
    expect(await audits()).toBe(plainBefore);
  });
});

describe('what a mapping may hide in the visit', () => {
  it('a URL value mapped to a field the reader may not see is left out of the visit, and nothing says so; a reader with the right sees it; another URL value stays for both', async () => {
    const C = await makeTenant(rig.t.db, 'Visit route mapped', 'AE');
    const base = ['locations.view', 'contacts.view', 'inquiries.view'];
    const plainReader = await rig.member(C.tenantId, base);
    const rightReader = await rig.member(C.tenantId, [...base, 'sensitive_data.view']);
    const boss = await rig.member(C.tenantId, ['locations.view', 'tracking.manage']);
    const field = await rig.t.db.withTenant(C.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        rig.clock,
        rig.app.permissions,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key: 'campaign_group',
          label: 'Campaign group',
          type: 'choice',
          permission: null,
          filterable: true,
          options: [{ label: 'Spring' }],
        },
      ),
    );
    const made = await rig.send('POST', boss.cookie, '/v1/tracking/value-maps', {
      url_name: 'utm_campaign',
      field_id: field.id,
      option_id: field.options[0]?.id,
      match: 'starts_with',
      pattern: 'planted',
    });
    expect(made.status).toBe(201);
    const { inquiryId } = await lead(C, C.locationIds[0] as string, plantedVisit());
    // before the field gets its right, both readers see the campaign
    for (const who of [plainReader, rightReader])
      expect(
        (await (await getVisit(who, inquiryId)).json()).first.values.map((v: { name: string }) => v.name),
      ).toContain('utm_campaign');
    const root = await rig.t.raw('postgres');
    await root.query(
      `update platform.field_definition set permission = 'sensitive_data.view', classification = 'sensitive' where id = $1`,
      [field.id],
    );

    const plain = await getVisit(plainReader, inquiryId);
    expect(plain.status).toBe(200);
    const plainText = await plain.text();
    const plainBody = JSON.parse(plainText);
    matches('InquiryVisit', plainBody);
    expect(plainBody.first.values.map((v: { name: string }) => v.name)).toEqual(['ad_theme', 'utm_source']);
    expect(plainText).not.toContain('utm_campaign');
    expect(plainText).not.toContain('planted-campaign');
    // the same answer as for a visit that never had the value: no placeholder, no marker
    expect(plainBody.first.values.every((v: { value: string | null }) => typeof v.value === 'string')).toBe(
      true,
    );

    const right = await (await getVisit(rightReader, inquiryId)).json();
    expect(right.first.values.map((v: { name: string }) => v.name)).toEqual([
      'ad_theme',
      'utm_campaign',
      'utm_source',
    ]);
    expect(right.first.values).toContainEqual({
      name: 'utm_campaign',
      label: null,
      value: 'planted-campaign',
    });
    // another URL value is there for both
    for (const body of [plainBody, right])
      expect(body.first.values).toContainEqual({ name: 'utm_source', label: null, value: 'google' });
  });
});

describe('privacy of the visit', () => {
  it("no answer of the visit carries a click id or the visitor id (ours or another platform's), not even as a key", async () => {
    for (const id of [leadA, leadAFirstOnly, leadPlain]) {
      const text = await (await getVisit(reader, id)).text();
      for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
      expect(text).not.toMatch(/visitor|clid|result_seed|meta_lead|ctwa|fbc|fbp/i);
    }
    // the planted visit really holds them, so the answers above did not pass by there being nothing to hide
    const ids = await rows(
      A,
      sql`select gclid, fbclid, fbc, fbp from inquiry.first_touch_identifier where inquiry_id = ${leadA}`,
    );
    expect(ids[0]).toMatchObject({
      gclid: CLICK_IDS.gclid,
      fbclid: CLICK_IDS.fbclid,
      fbc: CLICK_IDS.fbc,
      fbp: CLICK_IDS.fbp,
    });
    expect(
      await rows(A, sql`select name, value from inquiry.touch_click_id where inquiry_id = ${leadA}`),
    ).toEqual([expect.objectContaining({ name: 'msclkid', value: CLICK_IDS.msclkid })]);
    expect(
      (await rows(A, sql`select visitor_id from inquiry.touch where inquiry_id = ${leadA}`))[0],
    ).toMatchObject({ visitor_id: VISITOR });
  });

  it('the lead, the lists and the tracking settings carry none of the secrets, and neither the page nor the URL value of the visit', async () => {
    const paths = [
      [reader, `/v1/inquiries/${leadA}`],
      [reader, '/v1/inquiries?limit=200'],
      [reader, '/v1/inquiries/drill?limit=200'],
      [settings, '/v1/tracking/url-values'],
      [settings, '/v1/tracking/names-seen'],
      [settings, '/v1/tracking/value-maps'],
      [settings, '/v1/tracking/source-rules'],
      [settings, '/v1/tracking/websites'],
    ] as const;
    let looked = 0;
    for (const [who, path] of paths) {
      const res = await rig.send('GET', who.cookie, path);
      if (res.status === 404) continue; // a drill-down path that this build does not have: the others still run
      expect(res.status, path).toBe(200);
      const text = await res.text();
      looked++;
      for (const needle of [...SECRETS, PAGE, VALUE, 'planted-campaign', REFERRER])
        expect(text, `${path} holds ${needle}`).not.toContain(needle);
    }
    expect(looked).toBeGreaterThanOrEqual(7);
    // the list does show the lead, so it is not empty
    expect(
      (await (await rig.send('GET', reader.cookie, '/v1/inquiries?limit=200')).json()).data.map(
        (i: { id: string }) => i.id,
      ),
    ).toContain(leadA);
  });

  it('no log line, audit row, change-feed entry, event, work item or stored idempotent answer holds a secret, the page, the referring site or the URL value; they stay in the touch tables', async () => {
    // every read above has run; so have the lead creations and the settings writes
    for (const needle of [...SECRETS, PAGE, VALUE, REFERRER])
      expect(
        rig.logged.filter((l) => l.includes(needle)),
        needle,
      ).toEqual([]);
    const holders = await rowsHolding(
      rig.t,
      [...SECRETS, 'planted-landing-page', 'planted-theme-a1x9', 'planted-search', 'planted-campaign'],
      // the places the visit belongs: its touch rows, the identifiers of the first touch and the click ids kept apart
      (table) =>
        ![
          'inquiry.touch',
          'inquiry.touch_value',
          'inquiry.touch_click_id',
          'inquiry.first_touch_identifier',
        ].includes(table),
    );
    expect(holders).toEqual({});
  });
});
