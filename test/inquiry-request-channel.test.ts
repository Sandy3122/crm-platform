// M16-08f F2a: `inquiry.first_touch.request_channel`, the way a lead's request came in. Written from the two top blocks of
// .local/m16-plans/m16-08f2-outline.md ("SPLIT" and "DECIDED ON POINT 2"), not from the code. Why it matters: a later answer to a
// new lead needs this column to be set (the person asked, by a form, a webhook or a Meta form), so a wrong value would send
// messages to old leads, to leads typed by staff or loaded through the public API.
//
// Real PostgreSQL 18, the composed API, the real worker, the platform clock (TestClock). Synthetic data only.
//   way in: website form -> `website`, incoming webhook -> `webhook`, Meta lead form -> `meta_form` (each with a control that
//     the lead is really there with its other facts); a second request of the same person is a new lead and changes nothing
//     of the first; a Meta lead delivered again makes no lead and changes nothing
//   "submitted at" of a webhook source: mapped -> used; later than the arrival -> the arrival, way in kept; missing, unreadable or without a
//     zone -> the arrival and NO way in (null), one log line with a code and never the value; not mapped -> the arrival time (the control); the settings warn while it is not mapped, the warning
//     is gone once it is, and switching on is never blocked
//   isolation of two businesses (each reads its own, none the other's; a write naming the other business is refused)
//   what the DATABASE enforces (and what only the code does): the values, no update by any application role
//   the schema version moves to 96
// Staff, public API, old rows, merge and erasure: test/inquiry-request-channel-api.test.ts. Export, restore, move: the group
// comparison of test/restore-forms-history.test.ts and test/support/restore-world.ts (both carry the column now).
//
// NAMES THE TESTS ASSUME (one place each; the plan names none of them):
//   the mapping of a webhook source's "submitted at" is kind `visit`, target `{part: 'submitted_at'}` (as the builder wrote it, see
//   submittedAt); the warning is read from the answer as any code that is not one of the four known ones (KNOWN_WARNINGS).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/platform/db/index.ts';
import { SUPPORTED_SCHEMA, schemaInRange } from '../src/platform/db/schema-version.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { HOSTED_FORM_ID, setFieldMapping } from '../src/platform/inbound/form-map-store.ts';
import { connectRoute, createHostedForm, storeInboxEntry } from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import {
  createSimulatedLeadAds,
  type Lead,
  type LeadAdsChannel,
  LeadAdsError,
} from '../src/platform/leadads/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { goodBody } from './support/hosted-form-rig.ts';
import {
  BASE,
  DAY,
  eventId,
  type Json,
  marker,
  phoneAE,
  type StaffRig,
  startStaffRig,
  type Who,
} from './support/lead-source-staff-rig.ts';

type Tenant = StaffRig['A'];
let rig: StaffRig;
let seq = 0;
beforeAll(async () => {
  rig = await startStaffRig();
  // the worker process gives the inbound pipeline its logger (src/app/worker.ts); this rig has no such process, so the same
  // wiring is done here, writing into the rig's own log lines
  rig.runtime.inbound.logger = createLogger({
    clock: rig.clock,
    destination: {
      write: (l: string) => {
        rig.logLines.push(l);
        return true;
      },
    } as never,
  });
  // Meta is played by the simulator; the composed intake stays as it is (it is what writes the column)
  const composed = rig.runtime.inbound.leads;
  if (!composed) throw new Error('the composed runtime has no lead wiring');
  rig.runtime.inbound.leads = {
    ...composed,
    resolve: async (r) => {
      const c = metaChannels.get(`${r.tenantId}:${r.routeId}`);
      if (!c) throw new LeadAdsError('auth_failed');
      return c;
    },
  };
}, 180_000);
afterAll(async () => rig?.stop());

const ORIGIN = 'https://clinic-a.example.com';
/** the mapping of a webhook source's "submitted at": a part of the visit, like the click time (a different shape is a change here only) */
const submittedAt = (path: string) => ({ path, kind: 'visit', target: { part: 'submitted_at' } });
const isSubmittedAt = (e: Json) => e.kind === 'visit' && e.target?.part === 'submitted_at';
/** the codes the settings of a source already warn with, before this task */
const KNOWN_WARNINGS = [
  'no_contact_field',
  'id_field_is_contact',
  'id_field_not_in_test',
  'no_test_received',
];

/** what first_touch says of one lead, read as the owner role (the rows as they are in the table) */
async function touchOf(leadId: string) {
  const r = await rig.pg.query(
    `select request_channel, provenance, first_touch_at, created_at as lead_created_at, source_category
       from inquiry.first_touch ft join inquiry.inquiry i on i.id = ft.inquiry_id and i.tenant_id = ft.tenant_id
      where ft.inquiry_id = $1`,
    [leadId],
  );
  return r.rows[0] as
    | {
        request_channel: string | null;
        provenance: string;
        first_touch_at: Date | null;
        lead_created_at: Date;
        source_category: string;
      }
    | undefined;
}
const channelOf = async (leadId: string) => (await touchOf(leadId))?.request_channel;
/** the one lead of this phone in this business, once the worker has made it */
async function onlyLead(tenant: Tenant, phone: string): Promise<string> {
  await rig.drain();
  const ids = await rig.leadsOf(tenant, phone);
  expect(ids, `one lead for ${phone}`).toHaveLength(1);
  return ids[0] as string;
}

// ---- the three ways in ----------------------------------------------------------------------------------------------------
async function websiteForm(tenant: Tenant) {
  const formKey = `key_${uuidv7().replaceAll('-', '')}`;
  await rig.t.db.withTenant(tenant.tenantId, async (tx) => {
    const formId = await createHostedForm(tx, {
      formKey,
      allowedOrigins: [ORIGIN],
      rateLimitPerMinute: 10_000,
      rateLimitPerSourcePerMinute: 1_000,
    });
    await setFieldMapping(
      tx,
      { hostedFormId: formId },
      HOSTED_FORM_ID,
      'phone',
      { kind: 'contact', field: 'phone' },
      rig.clock.now(),
    );
  });
  return { formKey };
}
async function submitWebsite(form: { formKey: string }, phone: string): Promise<void> {
  const res = await fetch(`${rig.base}/v1/public/forms/${encodeURIComponent(form.formKey)}/submissions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'x-forwarded-for': `100.64.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250) + 1}`,
    },
    body: JSON.stringify(goodBody({}, phone)),
  });
  expect(res.status, await res.text()).toBeLessThan(300);
}

interface Made {
  id: string;
  publicId: string;
  secret: string;
}
const locationOf = (who: Who) => who.tenant.locationIds[0] as string;
const etagOf = async (who: Who, id: string): Promise<string> =>
  (await rig.call(who, 'GET', `${BASE}/${id}`)).headers.get('etag') as string;
const contactMap = (path: string, field: string) => ({ path, kind: 'contact', target: { field } });
const USUAL = [
  contactMap('contact.phone', 'phone'),
  contactMap('contact.name', 'full_name'),
  contactMap('contact.email', 'email'),
];
const putMap = async (who: Who, id: string, mappings: Json[]) =>
  rig.call(who, 'PUT', `${BASE}/${id}/field-map`, { body: { mappings }, etag: await etagOf(who, id) });
const switchOn = async (who: Who, id: string) =>
  rig.call(who, 'PATCH', `${BASE}/${id}`, { body: { status: 'active' }, etag: await etagOf(who, id) });
/** a webhook source with the usual three paths (and `extra`), switched on unless `on` is false */
async function webhookSource(who: Who, extra: Json[] = [], on = true): Promise<Made> {
  const r = await rig.call(who, 'POST', BASE, {
    body: { name: `Request channel ${++seq}`, location_id: locationOf(who), source_category: 'referral' },
  });
  expect(r.status, r.text).toBe(201);
  const made = { id: r.json.source.id, publicId: r.json.source.public_id, secret: r.json.secret };
  const saved = await putMap(who, made.id, [...USUAL, ...extra]);
  expect(saved.status, saved.text).toBe(200);
  if (on) {
    const sw = await switchOn(who, made.id);
    expect(sw.status, sw.text).toBe(200);
  }
  return made;
}
async function deliver(m: Made, phone: string, over: Json = {}): Promise<void> {
  const r = await rig.deliver(m.publicId, m.secret, {
    event: { id: eventId() },
    contact: { name: 'Synthetic Tool Person', phone },
    ...over,
  });
  expect(r.status, r.text).toBe(202);
}

// Meta: the simulated lead-ads channel, played the way test/lead-processing.test.ts plays it, on this rig's composed runtime
const sim = () => metaSim;
let metaSim: ReturnType<typeof createSimulatedLeadAds>;
const metaChannels = new Map<string, LeadAdsChannel>();
let metaSeq = 0;
async function metaRoute(tenant: Tenant) {
  metaSim ??= createSimulatedLeadAds({ clock: rig.clock });
  const n = ++metaSeq;
  const page = `1410${String(n).padStart(3, '0')}`;
  const form = `2410${String(n).padStart(3, '0')}`;
  sim().controls.addForm({ pageId: page, formId: form });
  const routeId = await rig.t.db.withConnector(tenant.tenantId, (tx) =>
    connectRoute(tx, 'meta_leadgen', page),
  );
  metaChannels.set(`${tenant.tenantId}:${routeId}`, sim().channel);
  return { routeId, form };
}
const metaLead = (id: string, formId: string, phone: string, over: Partial<Lead> = {}): Lead => ({
  leadId: id,
  formId,
  createdAt: new Date(rig.clock.now().getTime() - 5 * 60_000),
  adId: '3410001',
  adsetId: '4410001',
  campaignId: '5410001',
  isOrganic: false,
  answers: [
    { key: 'full_name', values: ['Synthetic Meta Person'] },
    { key: 'phone_number', values: [phone] },
  ],
  consents: [],
  ...over,
});
/** what the webhook (or the sweep) stores: the pointer, then the processing item */
const arrive = (tenant: Tenant, routeId: string, leadId: string) =>
  rig.t.db.withTenant(tenant.tenantId, async (tx) => {
    const e = await storeInboxEntry(tx, {
      routeId,
      system: 'meta_leadgen',
      vendorEventId: leadId,
      eventType: 'leadgen',
      payload: { leadgen_id: leadId },
      source: 'webhook',
    });
    if (!e.duplicate) await enqueueInboxProcessing(tx, rig.runtime.registry, rig.clock, e.id, uuidv7());
    return e.id;
  });
async function metaLeadFor(tenant: Tenant, phone: string, over: Partial<Lead> = {}): Promise<string> {
  const { routeId, form } = await metaRoute(tenant);
  const id = `94${String(++metaSeq).padStart(6, '0')}${String(Date.now()).slice(-4)}`;
  sim().controls.addLead(metaLead(id, form, phone, over));
  await arrive(tenant, routeId, id);
  return onlyLead(tenant, phone);
}

// ====================================================================================================================================
describe('the way a request came in is written by the lead path, one value for each way in', () => {
  it('a website form -> website; control: the lead is there with its other facts', async () => {
    const form = await websiteForm(rig.A);
    const phone = phoneAE();
    await submitWebsite(form, phone);
    const lead = await onlyLead(rig.A, phone);
    const t = await touchOf(lead);
    expect(t?.request_channel).toBe('website');
    expect(t?.provenance, 'control: the lead is a captured one').toBe('captured');
    expect(t?.first_touch_at, 'and has its time of first touch').not.toBeNull();
  });

  it('an incoming webhook -> webhook; control: the lead is there with its category', async () => {
    const m = await webhookSource(rig.managerA);
    const phone = phoneAE();
    await deliver(m, phone);
    const lead = await onlyLead(rig.A, phone);
    const t = await touchOf(lead);
    expect(t?.request_channel).toBe('webhook');
    expect(t?.source_category, 'control: the source category of the webhook source').toBe('referral');
  });

  it('a Meta lead form -> meta_form; control: the lead is there with its attribution', async () => {
    const phone = phoneAE();
    const lead = await metaLeadFor(rig.A, phone);
    const t = await touchOf(lead);
    expect(t?.request_channel).toBe('meta_form');
    expect(t?.source_category, 'control: a Meta lead is a Meta ads lead').toBe('meta_ads');
  });

  it('a second request of the same person is a new lead and changes nothing of the first; a Meta lead delivered again makes no lead and changes nothing', async () => {
    const form = await websiteForm(rig.A);
    const hook = await webhookSource(rig.managerA);
    const phone = phoneAE();
    await submitWebsite(form, phone);
    const first = await onlyLead(rig.A, phone);
    expect(await channelOf(first)).toBe('website');
    const before = await touchOf(first);

    // the same person asks again, in another way: a second lead of its own, its own value, the first as it was
    await deliver(hook, phone);
    await rig.drain();
    const both = await rig.leadsOf(rig.A, phone);
    expect(both, 'two leads now').toHaveLength(2);
    const second = both.find((id) => id !== first) as string;
    expect(await channelOf(second)).toBe('webhook');
    expect(await touchOf(first), 'the first lead is exactly as it was').toEqual(before);

    // and a third time in the first way: a third lead, `website`, nothing of the others moves
    await submitWebsite(form, phone);
    await rig.drain();
    const three = await rig.leadsOf(rig.A, phone);
    expect(three).toHaveLength(3);
    expect(await channelOf(first)).toBe('website');
    expect(await channelOf(second)).toBe('webhook');

    // a Meta lead brought again (its entry lost, the lead kept: M12-05): no second lead, the value as it was
    const metaPhone = phoneAE();
    const { routeId, form: metaForm } = await metaRoute(rig.A);
    const leadId = `95${String(++metaSeq).padStart(6, '0')}${String(Date.now()).slice(-4)}`;
    sim().controls.addLead(metaLead(leadId, metaForm, metaPhone));
    const entry = await arrive(rig.A, routeId, leadId);
    const meta = await onlyLead(rig.A, metaPhone);
    expect(await channelOf(meta)).toBe('meta_form');
    const metaBefore = await touchOf(meta);
    await rig.pg.query('delete from inbound.inbox where id = $1', [entry]);
    await arrive(rig.A, routeId, leadId);
    await rig.drain();
    expect(await rig.leadsOf(rig.A, metaPhone), 'no second lead').toEqual([meta]);
    expect(await touchOf(meta)).toEqual(metaBefore);
  });
});

// ====================================================================================================================================
describe('"submitted at" of an incoming webhook', () => {
  const sentAt = submittedAt;
  /** the reason codes of the one log line a source says when it could not use a mapped time (its id and a code, never the value) */
  const fallbacks = (m: Made) =>
    rig.logLines
      .filter((l) => l.includes('inbound.lead_submitted_at_fallback') && l.includes(m.id))
      .map((l) => /"reason_code":"([a-z_]+)"/.exec(l)?.[1]);
  const body = (iso: unknown, marker2 = '') => ({ sent: { at: iso }, note: marker2 });

  it('mapped: the time it names dates the first touch, and a time we cannot trust leaves the lead with no way in (table of cases)', async () => {
    const m = await webhookSource(rig.managerA, [sentAt('sent.at'), sentAt('sent.alt')]);
    const arrival = rig.clock.now();
    const ago = (ms: number) => arrival.getTime() - ms;
    const iso = (ms: number) => new Date(ms).toISOString();
    const pad = (n: number) => String(n).padStart(2, '0');
    const day = new Date(ago(3 * DAY));
    const dateOnly = `${day.getUTCFullYear()}-${pad(day.getUTCMonth() + 1)}-${pad(day.getUTCDate())}`;
    const noZone = `${dateOnly}T10:30:00`;
    const secret = `zz-not-a-time-${marker('V')}`;
    type Case = {
      name: string;
      sent: Json; // the body's `sent` object
      at: number; // the first_touch_at it must get
      channel: 'webhook' | null;
      reason?: 'missing' | 'unreadable' | 'no_zone' | 'after_arrival';
    };
    const cases: Case[] = [
      // a time we can read: it dates the lead, the way in stays
      {
        name: 'ISO with Z, three days ago',
        sent: { at: iso(ago(3 * DAY)) },
        at: ago(3 * DAY),
        channel: 'webhook',
      },
      {
        name: 'ISO with an offset',
        sent: { at: `${new Date(ago(2 * DAY)).toISOString().slice(0, 19)}+00:00` },
        at: Math.floor(ago(2 * DAY) / 1000) * 1000,
        channel: 'webhook',
      },
      {
        name: 'unix seconds',
        sent: { at: String(Math.floor(ago(4 * DAY) / 1000)) },
        at: Math.floor(ago(4 * DAY) / 1000) * 1000,
        channel: 'webhook',
      },
      {
        name: 'unix seconds as a number',
        sent: { at: Math.floor(ago(4 * DAY) / 1000) },
        at: Math.floor(ago(4 * DAY) / 1000) * 1000,
        channel: 'webhook',
      },
      { name: 'unix milliseconds', sent: { at: String(ago(5 * DAY)) }, at: ago(5 * DAY), channel: 'webhook' },
      {
        name: 'a date alone is midnight UTC',
        sent: { at: dateOnly },
        at: Date.parse(`${dateOnly}T00:00:00Z`),
        channel: 'webhook',
      },
      // later than the arrival: the arrival counts, the way in is kept
      {
        name: 'later than the arrival',
        sent: { at: iso(arrival.getTime() + 5 * DAY) },
        at: arrival.getTime(),
        channel: 'webhook',
        reason: 'after_arrival',
      },
      // a time we cannot trust: the lead is made, dated at arrival, with NO way in (500 old leads must not look fresh)
      {
        name: 'date-time without a zone',
        sent: { at: noZone },
        at: arrival.getTime(),
        channel: null,
        reason: 'no_zone',
      },
      { name: 'missing from the body', sent: {}, at: arrival.getTime(), channel: null, reason: 'missing' },
      {
        name: 'text that is no time',
        sent: { at: secret },
        at: arrival.getTime(),
        channel: null,
        reason: 'unreadable',
      },
      {
        name: 'impossible date',
        sent: { at: '2026-13-45T99:00:00Z' },
        at: arrival.getTime(),
        channel: null,
        reason: 'unreadable',
      },
      { name: 'a word', sent: { at: 'tomorrow' }, at: arrival.getTime(), channel: null },
      { name: 'blank', sent: { at: '' }, at: arrival.getTime(), channel: null },
      { name: 'a boolean', sent: { at: true }, at: arrival.getTime(), channel: null },
      { name: 'a list', sent: { at: [iso(ago(DAY))] }, at: arrival.getTime(), channel: null },
      { name: 'an object', sent: { at: { a: 1 } }, at: arrival.getTime(), channel: null },
      // two mapped paths: a blank first one does not win over a good second one
      {
        name: 'blank first path, good second path',
        sent: { at: '', alt: iso(ago(6 * DAY)) },
        at: ago(6 * DAY),
        channel: 'webhook',
      },
      {
        name: 'good first path, blank second path',
        sent: { at: iso(ago(6 * DAY)), alt: '' },
        at: ago(6 * DAY),
        channel: 'webhook',
      },
    ];
    for (const c of cases) {
      const phone = phoneAE();
      await deliver(m, phone, { sent: c.sent });
      const lead = await onlyLead(rig.A, phone);
      const touch = await touchOf(lead);
      expect(touch?.first_touch_at?.getTime(), `${c.name}: first_touch_at`).toBe(c.at);
      expect(await channelOf(lead), `${c.name}: way in`).toBe(c.channel);
      expect(touch?.provenance, `${c.name}: the lead is made, captured`).toBe('captured');
      if (c.reason) {
        expect(fallbacks(m).at(-1), `${c.name}: the log line's code`).toBe(c.reason);
      }
      expect(fallbacks(m), `${c.name}: a line only for what could not be used`).toHaveLength(
        cases.slice(0, cases.indexOf(c) + 1).filter((x) => x.reason || x.channel === null).length,
      );
    }
    // no log line holds what the tool sent
    for (const v of [secret, noZone, 'tomorrow']) {
      expect(
        rig.logLines.filter((l) => l.includes(v)),
        `"${v}" is in no log line`,
      ).toEqual([]);
    }
  });

  it('a mapped path that never arrives: every delivery of the same source without the value gets no way in, while one with it keeps it (the control of the cases above)', async () => {
    const m = await webhookSource(rig.managerA, [sentAt('sent.at')]);
    const arrival = rig.clock.now();
    const [withTime, without] = [phoneAE(), phoneAE()];
    await deliver(m, withTime, { sent: { at: new Date(arrival.getTime() - DAY).toISOString() } });
    await deliver(m, without);
    expect(await channelOf(await onlyLead(rig.A, withTime))).toBe('webhook');
    expect(await channelOf(await onlyLead(rig.A, without))).toBeNull();
  });

  it('not mapped: the time in the body changes nothing (the arrival time dates it)', async () => {
    const m = await webhookSource(rig.managerA);
    const arrival = rig.clock.now();
    const phone = phoneAE();
    await deliver(m, phone, body(new Date(arrival.getTime() - 3 * DAY).toISOString()));
    const lead = await onlyLead(rig.A, phone);
    expect((await touchOf(lead))?.first_touch_at?.getTime()).toBe(arrival.getTime());
    expect(await channelOf(lead), 'nothing is mapped: the way in stays (the settings warn instead)').toBe(
      'webhook',
    );
  });

  it('the settings warn while it is not mapped, the warning is gone once it is mapped, and nothing is blocked', async () => {
    const m = await webhookSource(rig.managerA, [], false);
    const warnings = async () => {
      const d = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}`);
      expect(d.status, d.text).toBe(200);
      const list = await rig.call(rig.managerA, 'GET', BASE);
      const inList = list.json.data.find((s: Json) => s.id === m.id).warnings as string[];
      expect(inList, 'the list says what the detail says').toEqual(d.json.warnings);
      return d.json.warnings as string[];
    };
    const newOnes = (w: string[]) => w.filter((x) => !KNOWN_WARNINGS.includes(x));
    // not mapped: one new warning (the code is the builder's), in the detail and in the list; switching on goes through
    const before = await warnings();
    expect(newOnes(before), `a warning about leads sent in bulk; got ${JSON.stringify(before)}`).toHaveLength(
      1,
    );
    const code = newOnes(before)[0] as string;
    const on = await switchOn(rig.managerA, m.id);
    expect(on.status, 'a warning is never a block').toBe(200);
    expect(on.json.warnings).toContain(code);
    const afterOn = await warnings();
    expect(newOnes(afterOn)).toEqual([code]);

    // mapped: the same answer without it; the other warnings are not touched
    const mapped = await putMap(rig.managerA, m.id, [...USUAL, sentAt('sent.at')]);
    expect(mapped.status, mapped.text).toBe(200);
    expect(mapped.json.warnings, 'the saved map answers without it').not.toContain(code);
    const after = await warnings();
    expect(after).not.toContain(code);
    expect(after, 'every other warning is as it was').toEqual(afterOn.filter((w) => w !== code));
    expect(
      (await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/field-map`)).json.data.some(
        (e: Json) => isSubmittedAt(e) && e.path === 'sent.at',
      ),
      'the map keeps the mapping',
    ).toBe(true);

    // saved again without it: the warning is back (so it was the mapping that took it away)
    expect((await putMap(rig.managerA, m.id, USUAL)).json.warnings).toContain(code);
  });

  it('only a staff member who manages the integration can map it, and a business cannot map another business\u2019s source', async () => {
    const m = await webhookSource(rig.managerA, [], false);
    const refusedOther = await rig.call(rig.managerB, 'PUT', `${BASE}/${m.id}/field-map`, {
      body: { mappings: [...USUAL, sentAt('sent.at')] },
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(refusedOther.status, 'another business: like an unknown source').toBe(404);
    const refusedWeak = await rig.call(rig.viewerA, 'PUT', `${BASE}/${m.id}/field-map`, {
      body: { mappings: [...USUAL, sentAt('sent.at')] },
      etag: await etagOf(rig.managerA, m.id),
    });
    expect(refusedWeak.status).toBe(403);
    // nothing was saved; control: the manager of the business can
    const kept = await rig.call(rig.managerA, 'GET', `${BASE}/${m.id}/field-map`);
    expect(kept.json.data.some(isSubmittedAt)).toBe(false);
    expect((await putMap(rig.managerA, m.id, [...USUAL, sentAt('sent.at')])).status).toBe(200);
  });
});

// ====================================================================================================================================
describe('isolation of two businesses', () => {
  it("each business reads only its own rows of first_touch; a write on the other business's row or naming it is refused", async () => {
    const hookA = await webhookSource(rig.managerA);
    const formB = await websiteForm(rig.B);
    const [phoneA, phoneB] = [phoneAE(), phoneAE()];
    await deliver(hookA, phoneA);
    await submitWebsite(formB, phoneB);
    const leadA = await onlyLead(rig.A, phoneA);
    const leadB = await onlyLead(rig.B, phoneB);
    expect(await channelOf(leadA)).toBe('webhook');
    expect(await channelOf(leadB)).toBe('website');

    const read = (tenant: Tenant) =>
      rig.t.db.withTenant(
        tenant.tenantId,
        async (tx) =>
          (
            await sql<{ inquiry_id: string; request_channel: string | null }>`
            select inquiry_id, request_channel from inquiry.first_touch`.execute(tx.db)
          ).rows,
      );
    const asA = await read(rig.A);
    const asB = await read(rig.B);
    // each sees its own (so a test that saw nothing could not pass), and none sees the other's
    expect(asA.find((r) => r.inquiry_id === leadA)?.request_channel).toBe('webhook');
    expect(asB.find((r) => r.inquiry_id === leadB)?.request_channel).toBe('website');
    expect(
      asB.some((r) => r.inquiry_id === leadA),
      "B does not see A's lead",
    ).toBe(false);
    expect(
      asA.some((r) => r.inquiry_id === leadB),
      "A does not see B's lead",
    ).toBe(false);
    // B, asked for A's lead by its id: nothing (like an unknown one)
    expect(
      await rig.t.db.withTenant(
        rig.B.tenantId,
        async (tx) =>
          (await sql`select 1 from inquiry.first_touch where inquiry_id = ${leadA}`.execute(tx.db)).rows
            .length,
      ),
    ).toBe(0);
    // B writes: A's row is not its row (no row to touch, and no update right at all), and a row naming A is refused
    const refused = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (e) {
        return (e as { code?: string }).code;
      }
      return 'allowed';
    };
    expect(
      await refused(() =>
        rig.t.db.withTenant(rig.B.tenantId, (tx) =>
          sql`update inquiry.first_touch set request_channel = 'meta_form' where inquiry_id = ${leadA}`.execute(
            tx.db,
          ),
        ),
      ),
    ).toBe('42501');
    expect(
      await refused(() =>
        rig.t.db.withTenant(rig.B.tenantId, (tx) =>
          sql`insert into inquiry.first_touch (tenant_id, inquiry_id, provenance, source_category, captured_at, request_channel)
              values (${rig.A.tenantId}, ${leadA}, 'captured', 'website', now(), 'meta_form')`.execute(tx.db),
        ),
      ),
    ).toBe('42501');
    expect(await channelOf(leadA), "A's value is as it was").toBe('webhook');
    expect(await channelOf(leadB)).toBe('website');
  });
});

// ====================================================================================================================================
describe('what the database enforces, and what only the code does', () => {
  it('the value is one of three or null (the check); a lead made without one reads null', async () => {
    const hook = await webhookSource(rig.managerA);
    const phone = phoneAE();
    await deliver(hook, phone);
    const lead = await onlyLead(rig.A, phone);
    const set = (v: string | null) =>
      rig.pg.query('update inquiry.first_touch set request_channel = $2 where inquiry_id = $1', [lead, v]);
    // the owner role may write the allowed ones (that is what the check lets through) ...
    for (const v of ['website', 'webhook', 'meta_form', null]) {
      await set(v);
      expect(await channelOf(lead)).toBe(v);
    }
    // ... and nothing else, however it is spelled: the check refuses it
    for (const bad of ['sms', 'WEBSITE', 'web', '', ' webhook', 'whatsapp', 'staff', 'api', 'captured']) {
      let code = 'allowed';
      try {
        await set(bad);
      } catch (e) {
        code = (e as { code?: string }).code ?? 'other';
      }
      expect(code, `"${bad}" is refused by the check`).toBe('23514');
    }
    expect(await channelOf(lead), 'a refused value changed nothing').toBeNull();
  });

  it('no application role can change the value of a row afterwards (no update right, on the table or the column); the lead path writes it once, in the insert', async () => {
    // the application roles of tools/checks/db-catalog.ts (crm_owner owns the tables and runs migrations: not one of them)
    const roles = [
      'crm_app',
      'crm_dispatcher',
      'crm_router',
      'crm_provisioner',
      'crm_eraser',
      'crm_connector',
      'crm_deleter',
      'crm_identity_remover',
    ];
    expect(roles, 'the application roles are there to be checked').toContain('crm_app');
    const can = async (role: string, privilege: 'UPDATE' | 'INSERT' | 'DELETE') =>
      (
        await rig.pg.query(
          `select has_table_privilege($1, 'inquiry.first_touch', $2) as t,
                  has_column_privilege($1, 'inquiry.first_touch', 'request_channel', $2) as c`,
          [role, privilege],
        )
      ).rows[0] as { t: boolean; c: boolean };
    for (const role of roles) {
      const u = await can(role, 'UPDATE');
      expect({ role, table: u.t, column: u.c }, `${role} may not update`).toEqual({
        role,
        table: false,
        column: false,
      });
    }
    // what is actually refused to the role that runs the product: an update names the row, the database says no
    const lead = (
      await rig.pg.query(
        'select inquiry_id from inquiry.first_touch where request_channel is not null limit 1',
      )
    ).rows[0]?.inquiry_id as string | undefined;
    expect(lead, 'there is a lead with a way in').toBeDefined();
    const tenantOf = (
      await rig.pg.query('select tenant_id from inquiry.first_touch where inquiry_id = $1', [lead])
    ).rows[0].tenant_id as string;
    let code = 'allowed';
    try {
      await rig.t.db.withTenant(tenantOf, (tx) =>
        sql`update inquiry.first_touch set request_channel = null where inquiry_id = ${lead as string}`.execute(
          tx.db,
        ),
      );
    } catch (e) {
      code = (e as { code?: string }).code ?? 'other';
    }
    expect(code, 'permission denied').toBe('42501');
    // WHO MAY INSERT it is the code's rule, not the database's: the role that creates a lead from a form is the role that creates
    // one for staff and for the public API (`crm_app`), so the database cannot tell the lead path from the others; that only
    // `createLeadIntake` passes a value is held by the code (and by the API tests: a body's field never reaches it).
    const inserters: string[] = [];
    for (const role of roles) if ((await can(role, 'INSERT')).c) inserters.push(role);
    expect(inserters, `the roles that can insert the column: ${inserters.join(', ')}`).toContain('crm_app');
  });

  it('the schema is 96 or later: the code needs it to write the column, so the lowest accepted version moved with it', () => {
    expect(SUPPORTED_SCHEMA.min).toBeGreaterThanOrEqual(96);
    expect(SUPPORTED_SCHEMA.latest).toBeGreaterThanOrEqual(96);
    expect(schemaInRange(95), '95 has no column').toBe(false);
    expect(schemaInRange(SUPPORTED_SCHEMA.min)).toBe(true);
    expect(schemaInRange(null)).toBe(false);
  });

  it('the migration is expand only: the column is nullable and has no default, so an old row stays null and nothing is rewritten', async () => {
    const col = (
      await rig.pg.query(
        `select is_nullable, column_default, data_type from information_schema.columns
          where table_schema = 'inquiry' and table_name = 'first_touch' and column_name = 'request_channel'`,
      )
    ).rows[0];
    expect(col, 'the column exists').toBeDefined();
    expect(col).toMatchObject({ is_nullable: 'YES', column_default: null, data_type: 'text' });
  });
});
