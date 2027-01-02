// M16-10: the exit test of Part A, end to end. One business takes leads the three ways Part A built (a website form after a
// visit with UTM values and a click id, the webhook of an outside tool, the tap on the WhatsApp button and the message that
// follows), and one lead from a link without any values. Everything goes through the REAL composed API (`composeApi`: every
// route the app serves) and the REAL worker composition (`composeWorkerRuntime`: every work kind, as the worker process runs
// them), on real PostgreSQL 18. Synthetic data only; time from the platform clock (TestClock).
//
// What it proves, per path (the single suites prove the details; this file proves that the parts fit together):
//   * the values reach the lead (its visit, its click id) and the field the business mapped them to, with no code;
//   * an automation with two Setups takes the right one by a URL value, and the other one for the link without values;
//   * the campaign report counts the lead in the row of its mapped value (the link without values in `no_value`);
//   * after the erasure of the person nothing of the values, the click ids, the visitor id or the code is left in any table,
//     in an export made afterwards, or in any log line (a bystander keeps hers, so the scans can see);
//   * a second business sees nothing of it and counts nothing of it.
// Not here: the browser script (apps/web), the screens, the proofs A1, A4 and A10 (run by proof-runner), ad results (Part B).

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue, type ComposedApi, composeApi } from '../src/app/compose.ts';
import { composeWorkerRuntime } from '../src/app/worker.ts';
import { findContactsByPoint } from '../src/modules/contact/index.ts';
import { ensureInquirySetup, type InquiryCtx, listInquiriesOfContact } from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { catalogueId, createFieldDefinition, type FieldDefinition } from '../src/platform/fields/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createHostedForm,
  createWhatsAppConnection,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing } from '../src/platform/inbound/process.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { setChatLeads } from '../src/platform/messaging/chat-leads.ts';
import { createAccess } from '../src/platform/policy/index.ts';
import type { Runtime } from '../src/platform/runtime/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import { capture, makeSession, withSession } from './support/api.ts';
import { newCode, scanTables, withCode } from './support/chat-join-rig.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>> & { routeId: string };
const MIN = 60_000;
const HOUR = 60 * MIN;
const ORIGIN = 'https://shop.example.com';
const DECEMBER = 'from=2026-12-01&to=2026-12-01';
const POOLS = ['a', 'b', 'c', 'd', 'e'] as const;
const S1 = 'setup_1';
const S2 = 'setup_a1b2c3d4e5f6';

/** letters only: never seven digits in a row (the privacy scans read those as a phone number) */
const letters = (n = 10): string =>
  [...randomBytes(n)].map((b) => String.fromCharCode(97 + (b % 26))).join('');
let phoneSeq = 0;
const phoneE164 = (): string => `+97150091${String(1000 + ++phoneSeq)}`;
/** the planted values of one person: each one unique, so a scan that finds it found that person */
const plant = (who: string) => ({
  visitor: `v_${who}_${letters()}`,
  gclid: `Gclid${who}${letters()}`,
  springCampaign: `spring_${who}_${letters()}`,
  summerCampaign: `summer_${who}_${letters()}`,
  page: `${who}-page-${letters(6)}`,
});
const needles = (p: ReturnType<typeof plant>, campaign: string, extra: string[] = []) => [
  p.visitor,
  p.gclid,
  campaign,
  p.page,
  ...extra,
];

// ---- the rig: the real API and the real worker over one database ------------------------------------------------------
let t: TestDb;
let app: ComposedApi;
let worker: Runtime;
let base: string;
let pg: Client;
let filesDir: string;
const clock = new TestClock('2026-12-25T09:00:00Z');
const logLines: string[] = [];
const filesKey = randomBytes(32);
const FENCE = buildPermissionCatalogue();
const ALL = FENCE.list().map((d) => d.key);

interface Who {
  tenantId: string;
  membershipId: string;
  cookie: string;
  at: Date;
}
async function staff(tenantId: string): Promise<Who> {
  const identityId = uuidv7();
  await t.db.withPlatform((tx) =>
    tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute(),
  );
  const membershipId = await t.db.withTenant(
    tenantId,
    async (tx) =>
      (
        await tx.db
          .insertInto('iam.membership')
          .values({ identity_id: identityId })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id,
  );
  const who: Who = { tenantId, membershipId, cookie: '', at: clock.now() };
  await fresh(who);
  return who;
}
/** a session made now, with a second factor verified now (a secret and an export may ask for one) */
async function fresh(who: Who): Promise<void> {
  who.cookie = await makeSession(t.db, who.tenantId, who.membershipId, clock.now(), ALL);
  who.at = clock.now();
  await pg.query(
    `update iam.session set second_factor_verified_at = $3, second_factor_kind = 'totp'
      where tenant_id = $1 and membership_id = $2`,
    [who.tenantId, who.membershipId, clock.now()],
  );
}
interface Answer {
  status: number;
  json: Json;
  text: string;
  headers: Headers;
}
async function call(
  who: Who,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  if (clock.now().getTime() - who.at.getTime() > 5 * MIN) await fresh(who);
  const res = await fetch(`${base}${path}`, {
    method,
    ...withSession(who.cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
  const text = await res.text();
  let json: Json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers } as Answer;
}
const ok = async (p: Promise<Answer>, status = 200): Promise<Json> => {
  const a = await p;
  expect(a.status, a.text).toBe(status);
  return a.json;
};
let sourceSeq = 0;
const source = () => `10.20.${(++sourceSeq >> 8) & 255}.${sourceSeq & 255}`;
const publicCall = (
  path: string,
  init: { method: string; headers?: Record<string, string>; body?: string },
) =>
  capture(`${base}${path}`, {
    ...init,
    headers: { 'x-forwarded-for': source(), ...(init.headers ?? {}) },
  });

/** the worker runs every pool until nothing is due; time moves a little between rounds (retries, short waits) */
async function settle(rounds = 4): Promise<void> {
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < 60; i++) {
      let ran = 0;
      for (const pool of POOLS)
        ran += (
          await new WorkerPool(t.db, worker.registry, clock, {
            pool,
            workerId: `e2e-${pool}`,
            concurrency: 1,
            inflightCapPerTenant: 8,
            perTenantPerRound: 8,
            random: () => 0,
            // the delivery fence, as the worker process wires it (worker.ts): the one permission enforcement point
            holdsPermission: (tx, membershipId, permission, locationId) =>
              createAccess({
                tx,
                catalogue: FENCE,
                actor: { kind: 'membership', id: membershipId },
                clock,
              }).can(permission, locationId ?? undefined),
          }).runOnce()
        ).length;
      if (ran === 0) break;
    }
    clock.advance(MIN);
  }
}

// ---- one business, set up the way staff set it up ------------------------------------------------------------------------
interface Business {
  tn: Tenant;
  admin: Who;
  siteKey: string;
  formKey: string;
  campaignField: { id: string; key: string; options: Record<string, string> };
  noteField: FieldDefinition;
  workflowId: string;
  contacted: string;
}
let A: Business;
let B: Business;
let seq = 0;

async function business(label: string): Promise<Business> {
  const made = await makeTenant(t.db, label, 'AE');
  // "make leads from new WhatsApp chats" (on by default since M15-S7-4) off: this file is about something else
  await t.db.withTenant(made.tenantId, (tx) => setChatLeads(tx, clock, false, null));
  const n = `${++seq}-${uuidv7()}`;
  const routeId = await t.db.withConnector(made.tenantId, (tx) =>
    connectRoute(tx, 'gallabox', `digest-e2e-${n}`),
  );
  await t.db.withConnector(made.tenantId, (tx) =>
    createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_e2e_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_e2e_${n}`.slice(0, 60),
    }),
  );
  const tn: Tenant = { ...made, routeId };
  const sys = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
  await t.db.withTenant(tn.tenantId, (tx) =>
    ensureInquirySetup({
      tx,
      clock,
      registry: app.runtime.registry,
      bus: app.runtime.bus,
      actor: sys,
      origin: 'user',
    } as unknown as InquiryCtx),
  );
  const admin = await staff(tn.tenantId);

  // the website, by the route; the form on it (a hosted form of the business)
  const site = await ok(
    call(admin, 'POST', '/v1/tracking/websites', { name: `${label} site`, allowed_origins: [ORIGIN] }),
    201,
  );
  const siteKey = (await ok(call(admin, 'GET', `/v1/tracking/websites/${site.id}`))).public_key as string;
  const formKey = randomBytes(24).toString('base64url');
  await t.db.withTenant(tn.tenantId, (tx) =>
    createHostedForm(tx, {
      formKey,
      allowedOrigins: [ORIGIN],
      rateLimitPerMinute: 10_000,
      rateLimitPerSourcePerMinute: 10_000,
    }),
  );

  // the fields of the business: a choice field the campaign is mapped to, a text field the automation writes
  const choice = await t.db.withTenant(tn.tenantId, (tx) =>
    createFieldDefinition(tx, clock, app.permissions, sys, {
      entityType: 'inquiry',
      key: 'campaign_group',
      label: 'Campaign group',
      type: 'choice',
      permission: null,
      filterable: true,
      options: [{ label: 'Spring' }, { label: 'Summer' }],
    } as never),
  );
  const campaignField = {
    id: choice.id,
    key: 'campaign_group',
    options: Object.fromEntries(choice.options.map((o) => [o.label, o.id])) as Record<string, string>,
  };
  const noteField = await t.db.withTenant(tn.tenantId, (tx) =>
    createFieldDefinition(tx, clock, app.permissions, sys, {
      entityType: 'inquiry',
      key: 'route_note',
      label: 'Route note',
      type: 'text',
      permission: null,
      filterable: true,
    } as never),
  );
  // the mapping, by the route: no code
  for (const [pattern, option] of [
    ['spring', 'Spring'],
    ['summer', 'Summer'],
  ] as const)
    await ok(
      call(admin, 'POST', '/v1/tracking/value-maps', {
        url_name: 'utm_campaign',
        field_id: campaignField.id,
        option_id: campaignField.options[option],
        match: 'starts_with',
        pattern,
      }),
      201,
    );

  // the automation with two Setups, by the routes: a lead with a campaign goes to one desk, a lead without one to the other
  const cond = (id: string, op: string): Json => ({
    id,
    type: 'condition',
    kind: 'fact',
    fact: 'inquiry.first_url.utm_campaign',
    op,
  });
  const write = (id: string, value: string): Json => ({
    id,
    type: 'action',
    action: 'change_field',
    params: { field: catalogueId(noteField), from: 'value', value },
  });
  const wf = await ok(
    call(admin, 'POST', '/v1/workflows', {
      name: `Desk by campaign ${letters(4)}`,
      trigger_event: 'inquiry.stage_changed',
      definition: {
        setups: [
          {
            id: S1,
            title: '',
            mode: 'all',
            conditions: [cond('c1', 'is_set')],
            steps: [write('a1', 'campaign_desk')],
          },
          {
            id: S2,
            title: '',
            mode: 'all',
            conditions: [cond('c2', 'is_empty')],
            steps: [write('b1', 'front_desk')],
          },
        ],
      },
    }),
    201,
  );
  await ok(call(admin, 'POST', `/v1/workflows/${wf.id}/publish`, {}));
  const stages = (await ok(call(admin, 'GET', '/v1/inquiry-stages'))).data as Json[];
  const contacted = stages.find((s) => s.key === 'contacted')?.id as string;
  expect(contacted, 'the business has the stage "contacted"').toBeTruthy();
  await settle(1); // the index of the new choice field
  return { tn, admin, siteKey, formKey, campaignField, noteField, workflowId: wf.id, contacted };
}

// ---- what the paths do -------------------------------------------------------------------------------------------------------
const ago = (ms: number) => new Date(clock.now().getTime() - ms).toISOString();
/** the visit as the script sends it: the landing page with UTM values and a click id, then a second page */
function visitOf(p: ReturnType<typeof plant>, campaign: string | null): Json {
  return {
    visitor_id: p.visitor,
    first: {
      at: ago(2 * HOUR),
      page: `${ORIGIN}/${p.page}`,
      referrer: 'https://search.example.com/',
      values: campaign ? { utm_source: 'google', utm_campaign: campaign } : {},
    },
    latest: { at: ago(30 * MIN), page: `${ORIGIN}/${p.page}-second`, values: {} },
    ...(campaign ? { click_ids: { gclid: p.gclid }, clicked_at: ago(2 * HOUR) } : {}),
  };
}
/** the script's settings call on a page (made on each page of the visit) */
async function pageView(b: Business, page: string): Promise<void> {
  const r = await publicCall(`/v1/public/websites/${encodeURIComponent(b.siteKey)}/tracking`, {
    method: 'GET',
    headers: { origin: ORIGIN, referer: page },
  });
  expect(r.status, r.body).toBe(200);
}
/** a form on the website, sent with the visit; answers the new lead */
async function formLead(b: Business, phone: string, visit: Json): Promise<string> {
  await pageView(b, visit.first.page);
  await pageView(b, visit.latest.page);
  const r = await publicCall(`/v1/public/forms/${encodeURIComponent(b.formKey)}/submissions`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({
      submission_id: `sub_${letters(12)}`,
      elapsed_ms: 8_200,
      website: '',
      fields: { full_name: 'Synthetic Website Person', phone },
      consents: {},
      visit,
    }),
  });
  expect(r.status, r.body).toBe(202);
  await settle();
  return leadOf(b, phone);
}
/** the single lead of the person with this phone */
async function leadOf(b: Business, phone: string): Promise<string> {
  const ids = await t.db.withTenant(b.tn.tenantId, async (tx) => {
    const out: string[] = [];
    for (const c of await findContactsByPoint(tx, { kind: 'phone', value: phone }))
      for (const i of await listInquiriesOfContact(tx, c)) out.push(i.id);
    return out;
  });
  expect(ids, `one lead for ${phone}`).toHaveLength(1);
  return ids[0] as string;
}
const contactOfLead = async (lead: string): Promise<string> =>
  (await pg.query('select contact_id from inquiry.inquiry where id = $1', [lead])).rows[0]?.contact_id;
/** staff move the lead on: the automation starts */
async function contact(b: Business, lead: string): Promise<void> {
  await ok(call(b.admin, 'POST', `/v1/inquiries/${lead}/stage`, { stage_id: b.contacted }));
  await settle();
}
/** what staff read: the visit's URL values, whether a click id is kept, the mapped field and the automation's note */
async function seen(b: Business, lead: string) {
  const v = await call(b.admin, 'GET', `/v1/inquiries/${lead}/visit`);
  expect(v.status, v.text).toBe(200);
  const d = await ok(call(b.admin, 'GET', `/v1/inquiries/${lead}`));
  const values = Object.fromEntries(
    ((v.json.first?.values ?? []) as Json[]).map((x) => [x.name as string, x.value as string]),
  );
  return {
    values,
    clickIdsKept: v.headers.get('click-ids-kept') ?? '',
    campaign: d.custom_fields?.campaign_group ?? null,
    note: d.custom_fields?.route_note ?? null,
  };
}
async function runsOf(b: Business): Promise<Record<string, string>> {
  const r = await ok(call(b.admin, 'GET', `/v1/workflows/${b.workflowId}/runs?limit=200`));
  return Object.fromEntries(
    (r.data as Json[]).map((x) => [`${x.entity_id}/${x.setup_id}`, `${x.state}:${x.reason ?? ''}`]),
  );
}

// ---- the people of this run ----------------------------------------------------------------------------------------------
const web = plant('web');
const hook = plant('hook');
const chat = plant('chat');
const plain = plant('plain');
const L: Record<'web' | 'hook' | 'chat' | 'plain', string> = { web: '', hook: '', chat: '', plain: '' };
let chatCode = '';

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 12 });
  pg = await t.raw('postgres');
  filesDir = mkdtempSync(join(tmpdir(), 'crm-m16-10-'));
  const sink = {
    write: (line: string) => {
      logLines.push(line);
      return true;
    },
  } as never;
  const logger = createLogger({ clock, destination: sink });
  const config = loadConfig({ CRM_ERASURE_FINGERPRINT_KEY: Buffer.alloc(32, 9).toString('base64') });
  config.http = {
    ...config.http,
    port: 0,
    trustProxyHops: 1,
    rateLimit: { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 },
  };
  config.files = { root: filesDir, encryptionKey: filesKey };
  const secrets = new InMemorySecretStore();
  app = composeApi({
    db: t.db,
    config,
    log: logger.with({ tenantId: 'platform', correlationId: 'm16-10' }),
    logger,
    clock,
    secrets,
  });
  worker = composeWorkerRuntime({ config, db: t.db, clock, logger, secrets });
  base = `http://127.0.0.1:${await app.server.listen()}`;
  A = await business('Part A exit');
  B = await business('Part A other');
}, 180_000);
afterAll(async () => {
  await pg?.end().catch(() => undefined);
  await app?.server.shutdown();
  await t?.dispose();
  if (filesDir) rmSync(filesDir, { recursive: true, force: true });
});

describe('the three paths and a link without values, end to end', () => {
  it('website: two pages, a form, a lead with its values, its click id and its mapped field; the campaign Setup acts', async () => {
    const phone = phoneE164();
    L.web = await formLead(A, phone, visitOf(web, web.springCampaign));
    await contact(A, L.web);
    const s = await seen(A, L.web);
    expect(s.values).toMatchObject({ utm_source: 'google', utm_campaign: web.springCampaign });
    expect(s.clickIdsKept, 'the click id is kept (its name only is shown)').toContain('gclid');
    expect(s.clickIdsKept).not.toContain(web.gclid);
    expect(s.campaign, 'mapped by the business, no code').toBe(A.campaignField.options.Spring);
    expect(s.note, 'Setup 1 took the lead with a campaign').toBe('campaign_desk');
    expect(await runsOf(A)).toMatchObject({
      [`${L.web}/${S1}`]: 'completed:',
      [`${L.web}/${S2}`]: 'exited:setup_not_matched',
    });
  });

  it("webhook: an outside tool sends a lead with UTM values and a click id; it lands like the website's", async () => {
    const created = await ok(
      call(A.admin, 'POST', '/v1/integrations/lead-sources', {
        name: 'Synthetic booking tool',
        location_id: A.tn.locationIds[0],
      }),
      201,
    );
    const id = created.source.id as string;
    const etag = async () =>
      (await call(A.admin, 'GET', `/v1/integrations/lead-sources/${id}`)).headers.get('etag') ?? '';
    await ok(
      call(
        A.admin,
        'PUT',
        `/v1/integrations/lead-sources/${id}/field-map`,
        {
          mappings: [
            { path: 'contact.phone', kind: 'contact', target: { field: 'phone' } },
            { path: 'contact.name', kind: 'contact', target: { field: 'full_name' } },
          ],
        },
        { 'if-match': await etag() },
      ),
    );
    await ok(
      call(
        A.admin,
        'PATCH',
        `/v1/integrations/lead-sources/${id}`,
        { status: 'active' },
        { 'if-match': await etag() },
      ),
    );
    const phone = phoneE164();
    const r = await publicCall(`/v1/public/lead-sources/${encodeURIComponent(created.source.public_id)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-webhook-secret': created.secret },
      body: JSON.stringify({
        event: { id: `evt_${letters(12)}` },
        contact: { name: 'Synthetic Tool Person', phone },
        // named like URL values and a click id: the platform takes them into the visit by itself
        utm_source: 'partner_tool',
        utm_campaign: hook.summerCampaign,
        gclid: hook.gclid,
      }),
    });
    expect(r.status, r.body).toBe(202);
    await settle();
    L.hook = await leadOf(A, phone);
    await contact(A, L.hook);
    const s = await seen(A, L.hook);
    expect(s.values).toMatchObject({ utm_source: 'partner_tool', utm_campaign: hook.summerCampaign });
    expect(s.clickIdsKept).toContain('gclid');
    expect(s.campaign).toBe(A.campaignField.options.Summer);
    expect(s.note).toBe('campaign_desk');
  });

  it('WhatsApp: a tap on the button, the message with its code, the lead linked; the link maps its value; Setup 1 acts', async () => {
    const visit = visitOf(chat, chat.springCampaign);
    chatCode = newCode();
    const tap = await publicCall(`/v1/public/websites/${encodeURIComponent(A.siteKey)}/whatsapp-taps`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify({ code: chatCode, visit }),
    });
    expect(tap.status, tap.body).toBe(204);
    clock.advance(2 * MIN);
    const from = `97150092${String(1000 + ++phoneSeq)}`;
    const wamid = `wamid.synthetic-e2e-${letters(8)}`;
    await t.db.withTenant(A.tn.tenantId, async (tx) => {
      const entry = await storeInboxEntry(tx, {
        routeId: A.tn.routeId,
        system: 'gallabox',
        vendorEventId: wamid,
        eventType: 'message',
        payload: {
          id: wamid,
          accountId: 'acct-synthetic',
          channelId: 'chan-synthetic',
          whatsapp: { from, time: ago(MIN), type: 'text', text: { body: withCode(chatCode) } },
          contact: { name: 'Synthetic Chat Person' },
        },
      });
      await enqueueInboxProcessing(tx, app.runtime.registry, clock, entry.id, uuidv7());
    });
    await settle();
    const conv = (
      await pg.query(
        'select conversation_id from inbound.whatsapp_conversation where tenant_id = $1 and contact_wa_id = $2',
        [A.tn.tenantId, from],
      )
    ).rows[0]?.conversation_id as string;
    expect(conv, 'the message made a chat').toBeTruthy();
    const person = (await pg.query('select contact_id from conversation.conversation where id = $1', [conv]))
      .rows[0]?.contact_id as string;
    // staff make the lead of the chat's person and link the chat to it
    L.chat = (
      await ok(
        call(A.admin, 'POST', '/v1/inquiries', { contact_id: person, location_id: A.tn.locationIds[0] }),
        201,
      )
    ).id;
    const version = (await pg.query('select version from conversation.conversation where id = $1', [conv]))
      .rows[0]?.version as number;
    await ok(
      call(
        A.admin,
        'PATCH',
        `/v1/conversations/${conv}`,
        { inquiry_id: L.chat },
        { 'if-match': `"${version}"` },
      ),
    );
    // the link fills the visit AND its mapped field at once (M16-10 repair, src/modules/inquiry/chat-fill.ts): no "fill older leads"
    await settle();
    await contact(A, L.chat);
    const s = await seen(A, L.chat);
    expect(s.values).toMatchObject({ utm_source: 'google', utm_campaign: chat.springCampaign });
    expect(s.clickIdsKept).toContain('gclid');
    expect(s.campaign).toBe(A.campaignField.options.Spring);
    expect(s.note).toBe('campaign_desk');
  });

  it('a link without any UTM value or click id: the lead comes in, nothing is mapped, Setup 2 takes it', async () => {
    L.plain = await formLead(A, phoneE164(), visitOf(plain, null));
    await contact(A, L.plain);
    const s = await seen(A, L.plain);
    expect(s.values).toEqual({});
    expect(s.clickIdsKept).toBe('');
    expect(s.campaign).toBeNull();
    expect(s.note).toBe('front_desk');
    const runs = await runsOf(A);
    expect(runs).toMatchObject({
      [`${L.plain}/${S1}`]: 'exited:setup_not_matched',
      [`${L.plain}/${S2}`]: 'completed:',
    });
    // every lead took exactly one Setup
    for (const k of ['web', 'hook', 'chat'] as const)
      expect(runs[`${L[k]}/${S2}`]).toBe('exited:setup_not_matched');
  });

  it('the campaign report counts each lead once, in the row of its mapped value; the link without values in no_value', async () => {
    const r = await ok(
      call(A.admin, 'GET', `/v1/reports/campaigns?field_id=${A.campaignField.id}&${DECEMBER}`),
    );
    const row = (kind: string, option?: string) =>
      (r.data as Json[]).find((d) => d.kind === kind && (option === undefined || d.option_id === option));
    expect(r.total.leads).toBe(4);
    expect(row('option', A.campaignField.options.Spring)?.leads, 'website and WhatsApp').toBe(2);
    expect(row('option', A.campaignField.options.Summer)?.leads, 'the webhook').toBe(1);
    expect(row('no_value')?.leads, 'the link without values').toBe(1);
    expect(JSON.stringify(r)).not.toContain(web.springCampaign);
  });

  it('a second business sees none of it: every lead answers like an unknown one, its report and its tables hold nothing of it', async () => {
    const unknown = await call(B.admin, 'GET', `/v1/inquiries/${uuidv7()}`);
    for (const lead of Object.values(L)) {
      const r = await call(B.admin, 'GET', `/v1/inquiries/${lead}`);
      expect({ status: r.status, code: r.json?.code }).toEqual({
        status: unknown.status,
        code: unknown.json?.code,
      });
      expect((await call(B.admin, 'GET', `/v1/inquiries/${lead}/visit`)).status).toBe(404);
    }
    const report = await ok(
      call(B.admin, 'GET', `/v1/reports/campaigns?field_id=${B.campaignField.id}&${DECEMBER}`),
    );
    expect(report.total.leads).toBe(0);
    // the first business's field answers exactly like an unknown one (omitted, nothing counted)
    const strip = (a: Answer) => ({ status: a.status, body: { ...a.json, data_as_of: null } });
    const asUnknown = await call(B.admin, 'GET', `/v1/reports/campaigns?field_id=${uuidv7()}&${DECEMBER}`);
    const asA = await call(
      B.admin,
      'GET',
      `/v1/reports/campaigns?field_id=${A.campaignField.id}&${DECEMBER}`,
    );
    expect(strip(asA)).toEqual(strip(asUnknown));
    expect(asA.json?.total?.leads ?? 0).toBe(0);
    const all = [
      ...needles(web, web.springCampaign),
      ...needles(hook, hook.summerCampaign),
      ...needles(chat, chat.springCampaign, [chatCode]),
    ];
    const inB = await pg.query(`select count(*)::int as n from inquiry.inquiry where tenant_id = $1`, [
      B.tn.tenantId,
    ]);
    expect(inB.rows[0]?.n, 'the other business has no lead at all').toBe(0);
    const hits = await scanTables(pg, all);
    for (const table of Object.keys(hits)) {
      const tenantCol = (
        await pg.query(
          `select 1 from information_schema.columns where table_schema || '.' || table_name = $1 and column_name = 'tenant_id'`,
          [table],
        )
      ).rowCount;
      if (!tenantCol) continue;
      const own = await pg.query(
        `select count(*)::int as n from ${table} x where x.tenant_id = $1 and (${all
          .map((_, i) => `strpos(lower(x::text), $${i + 2}) > 0`)
          .join(' or ')})`,
        [B.tn.tenantId, ...all.map((s) => s.toLowerCase())],
      );
      expect(own.rows[0]?.n, `${table} of the other business`).toBe(0);
    }
  });

  it('after the erasure of the three people nothing of their values, click ids, visitor ids or code is left: tables, an export, logs', async () => {
    // a bystander of the same business keeps hers, so each scan can see a planted value where it belongs
    const by = plant('by');
    const bystander = await formLead(A, phoneE164(), visitOf(by, by.springCampaign));
    const gone = [
      ...needles(web, web.springCampaign),
      ...needles(hook, hook.summerCampaign),
      ...needles(chat, chat.springCampaign, [chatCode]),
    ];
    const before = await scanTables(pg, gone);
    expect(Object.keys(before), 'planted where they belong').toEqual(
      expect.arrayContaining(['inquiry.touch_value', 'inquiry.first_touch_identifier']),
    );
    for (const k of ['web', 'hook', 'chat'] as const) {
      const r = await call(A.admin, 'POST', `/v1/contacts/${await contactOfLead(L[k])}/erasure`, {});
      expect(r.status, r.text).toBe(202);
    }
    await settle(6);
    expect(await scanTables(pg, gone), 'nothing of the erased people in any table').toEqual({});
    expect(Object.keys(await scanTables(pg, [by.springCampaign, by.gclid]))).toEqual(
      expect.arrayContaining(['inquiry.touch_value', 'inquiry.first_touch_identifier']),
    );
    expect((await seen(A, bystander)).campaign, 'the bystander keeps her mapped value').toBe(
      A.campaignField.options.Spring,
    );

    // an export made afterwards holds the bystander's value and nothing of the erased people
    const made = await ok(call(A.admin, 'POST', '/v1/exports', {}), 202);
    await settle(4);
    const state = await ok(call(A.admin, 'GET', `/v1/exports/${made.id}`));
    expect(state.state, JSON.stringify(state)).toBe('done');
    const files = createFiles({ dir: filesDir, encryptionKey: filesKey });
    let text = '';
    for (const key of await files.list(A.tn.tenantId, `exports/${made.id}/`))
      text += (await files.get(A.tn.tenantId, key)).toString('utf8').toLowerCase();
    expect(text, 'the export holds the bystander, so the scan can see').toContain(
      by.springCampaign.toLowerCase(),
    );
    for (const s of gone) expect(text, `the export holds ${s}`).not.toContain(s.toLowerCase());

    // no log line of the API or the worker ever held one of them (the bystander's included)
    const logs = logLines.join('\n').toLowerCase();
    for (const s of [...gone, by.springCampaign, by.gclid, by.visitor])
      expect(logs, `a log line holds ${s}`).not.toContain(s.toLowerCase());
  });
});
