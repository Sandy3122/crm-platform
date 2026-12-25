// M16-09 (PADR-012, 034, 052, 101): the campaign report. Written from the task's criteria (docs/build/TASKS-M16.md, M16-09),
// the approved plan and its "DECIDED" list, and the contract (api/openapi.yaml), not from the code. Real PostgreSQL 18, real
// commands for the leads, stages, bookings and erasure, the real HTTP routes for the report and the stage settings.
// Synthetic data only; time from the TestClock (Asia/Dubai is UTC+4).
//
// What it proves:
//   * the five numbers (leads, qualified, booked, visited, customers) of a made-up month, worked out by hand, per option of
//     a mapped choice field and for the two special rows `not_mapped` and `no_value`; each lead is in exactly one row;
//   * a lead is counted once however often it changed stage ("qualified" = in, or ever in, a marked stage; a retired marked
//     stage keeps its mark; a reopened customer is no customer; booked twice is one booking);
//   * the leads are the leads CREATED in the months asked for, in the Location's time zone, and booked and visited are the
//     cohort's, whenever they happened;
//   * the total equals the funnel report for the same months and Location, for a viewer of everything and of one Location;
//   * a Location the viewer may not see is in no row and no total, and asking for it is 404, like an unknown one and like
//     another business's Location; another business's field answers like an unknown field; each business counts its own;
//   * the report needs `reports.view` and nothing else; the "qualified" mark needs `inquiry_settings.manage`, and a changed
//     mark changes the past numbers at once; no marked stage is said, not shown as 0;
//   * erasure keeps all five counts and removes the values (the lead falls to `no_value`);
//   * no click id, visitor id, page, referrer or raw URL value reaches an answer or a log line (planted values);
//   * a field being prepared answers 400 `index_building`; a text field is refused.
// Not here: the export and restore of the mark (test/campaign-stage-mark-export.test.ts), the speed (measured once with
// EXPLAIN as the application role, recorded in the task file; no timing test), the screen and its words.
//
// Assumptions taken from the plan (the names of the contract are checked against api/openapi.yaml when the code exists):
//   * GET /v1/reports/campaigns?field_id&from&to[&location_id] answers { data_as_of, omitted, field, qualified_marked, total,
//     data[] } and each of `total` and `data[]` carries leads, qualified, booked, visited, customers; a row of data[] has
//     `kind` ('option' | 'not_mapped' | 'no_value'), `option_id`, `label`, `retired`;
//   * GET /v1/reports/campaigns/groups answers { data: [{ field_id, label, url_names[] }] };
//   * POST and PATCH of a stage take `counts_as_qualified` (needs inquiry_settings.manage); /qualified-stages lists the marks.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerFieldIndexBackfill } from '../src/app/field-index.ts';
import { companyErasureHook } from '../src/modules/company/index.ts';
import {
  type ContactCtx,
  contactErasureKind,
  createContact,
  eraseContact,
  placeContactHold,
  registerContactPermissions,
  registerContactRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  inquiryErasureHook,
  linkAttendee,
  moveStage,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { addUrlValue, addUrlValueMap } from '../src/modules/inquiry/tracking.ts';
import { ensureTrackingRows } from '../src/modules/inquiry/tracking-setup.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import {
  catalogueFor,
  createFieldDefinition,
  type FieldDefinition,
  updateFieldDefinition,
} from '../src/platform/fields/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { Grants, platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  REPORTING_POOL,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

// biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
type Json = any;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;

const clock = new TestClock('2026-10-20T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));
const reporting = createReporting({
  clock,
  registry,
  bus,
  rollups: createReportingRegistry(),
  impls: reportingImpls,
});
const erasureKeys = fingerprintKeys(randomBytes(32));
const staff = uuidv7();
const actor = { actorType: 'system' as const, actorId: null, correlationId: uuidv7() };
const NOV = 'from=2026-11-01&to=2026-11-01';
const DEC = 'from=2026-12-01&to=2026-12-01';
const OCT_NOV = 'from=2026-10-01&to=2026-11-01';
const MANAGER = [
  'locations.view',
  'contacts.view',
  'contacts.manage',
  'retention.manage',
  'retention_hold.view',
  'inquiries.view',
  'inquiries.manage',
  'inquiry_settings.manage',
  'reports.view',
  'health_data.view',
];
const NUMBERS = ['leads', 'qualified', 'booked', 'visited', 'customers'] as const;

// ---- the contract: the answer of a route is checked against the schema it declares -------------------------------------
const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as Json;
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
function validateAnswer(path: string, value: unknown): void {
  const schema = spec.paths?.[path]?.get?.responses?.['200']?.content?.['application/json']?.schema;
  if (!schema) throw new Error(`the contract (api/openapi.yaml) has no GET ${path} with a 200 answer`);
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${path}: ${JSON.stringify(v.errors)}`);
}

let t: TestDb;
let api: ApiHarness;
const logLines: string[] = [];
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  registerFieldIndexBackfill(registry);
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
    },
  });
}, 90_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- helpers -----------------------------------------------------------------------------------------------------------
const cx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: staff, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(tenant: Tenant, fn: (c: InquiryCtx, tx: TenantTx) => Promise<R>) =>
  t.db.withTenant(tenant.tenantId, (tx) => fn(cx(tx), tx));
const q = <R = Record<string, unknown>>(tenant: Tenant, query: ReturnType<typeof sql>) =>
  t.db.withTenant(tenant.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
/** moves the clock forward to a moment; a moment already passed is left alone (the clock never goes back) */
const at = (iso: string) => {
  if (new Date(iso) > clock.now()) clock.set(iso);
};
const tick = (minutes = 3) => clock.advance(minutes * 60_000);

const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const get = (cookie: string, path: string) => fetch(`${api.base}${path}`, { ...withSession(cookie) });
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const b = await res.json();
  expect({ status: res.status, code: b.code }).toEqual({ status: PROBLEMS[code].status, code });
};

/** a session that is valid now: the clock moves for weeks inside this file, so sessions are made when they are used */
const membershipByCookie = new Map<string, string>();
async function member(tenant: Tenant, perms: string[], locationId?: string): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenant.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  let cookie: string;
  if (locationId) {
    await grantPermissions(
      t.db,
      tenant.tenantId,
      { kind: 'membership', id: membershipId },
      perms,
      locationId,
    );
    cookie = await makeSession(t.db, tenant.tenantId, membershipId, clock.now(), []);
  } else cookie = await makeSession(t.db, tenant.tenantId, membershipId, clock.now(), perms);
  membershipByCookie.set(cookie, membershipId);
  return cookie;
}
const admin = (tenant: Tenant) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, clock.now(), MANAGER);

// ---- the worker pools: events and rollup recomputes run here, not in the request ----------------------------------------
const pools = () => [
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'camp-b', concurrency: 4 }),
  new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'camp-d' }),
  new WorkerPool(t.db, registry, clock, { pool: 'd', workerId: 'camp-d2', concurrency: 2 }),
];
async function drain(): Promise<void> {
  for (let round = 0; round < 60; round++) {
    let n = 0;
    for (const p of pools())
      for (let i = 0; i < 500; i++) {
        const got = await p.runOnce();
        if (got.length === 0) break;
        n += got.length;
      }
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
}

// ---- a business: Locations, stages, a mapped choice field -----------------------------------------------------------------
interface Biz {
  tenant: Tenant;
  l1: string;
  l2: string;
  field: FieldDefinition;
  opt: Record<'Spring' | 'Summer' | 'Autumn', string>;
  /** the stage ids by key */
  stage: Record<string, string>;
  /** a second mapped choice field, to prove the group-by chooses the field */
  medium: FieldDefinition;
}
const lostReasonOf = async (b: Biz) =>
  (await q<{ id: string }>(b.tenant, sql`select id from inquiry.lost_reason where key = 'price'`))[0]
    ?.id as string;

async function biz(
  label: string,
  opts: { second?: boolean; erasureClass?: 'keep_for_counts' } = {},
): Promise<Biz> {
  const tenant = await makeTenant(t.db, `Campaign report ${label} ${++seq}`, 'AE');
  const l1 = tenant.locationIds[0] as string;
  let l2 = l1;
  if (opts.second !== false)
    l2 = await t.db.withTenant(
      tenant.tenantId,
      async ({ db }) =>
        (
          await db
            .insertInto('platform.location')
            .values({ name: 'Second', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id,
    );
  await t.db.withTenant(tenant.tenantId, (tx) => ensureTrackingRows(tx, clock, actor));
  const define = (f: Json) =>
    t.db.withTenant(tenant.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, { entityType: 'inquiry', permission: null, ...f }),
    );
  const field = await define({
    key: 'campaign_group',
    label: 'Campaign group',
    type: 'choice',
    filterable: true,
    ...(opts.erasureClass ? { erasureClass: opts.erasureClass } : {}),
    options: [{ label: 'Spring' }, { label: 'Summer' }, { label: 'Autumn' }],
  });
  const medium = await define({
    key: 'medium_group',
    label: 'Medium group',
    type: 'choice',
    filterable: true,
    options: [{ label: 'Paid' }, { label: 'Organic' }],
  });
  const opt = Object.fromEntries(field.options.map((o) => [o.label, o.id])) as Biz['opt'];
  await t.db.withTenant(tenant.tenantId, async (tx) => {
    const c = cx(tx);
    await ensureInquirySetup(c);
    await addUrlValue(c as never, { name: 'ad_theme' });
    await addUrlValue(c as never, { name: 'ad_kind' });
    await addUrlValueMap(c as never, {
      urlName: 'ad_theme',
      fieldId: field.id,
      optionId: opt.Spring,
      match: 'starts_with',
      pattern: 'spr',
    });
    await addUrlValueMap(c as never, {
      urlName: 'ad_theme',
      fieldId: field.id,
      optionId: opt.Summer,
      match: 'starts_with',
      pattern: 'sum',
    });
    await addUrlValueMap(c as never, {
      urlName: 'ad_kind',
      fieldId: medium.id,
      optionId: medium.options[0]?.id as string,
      match: 'exact',
      pattern: 'paid',
    });
  });
  const b: Biz = { tenant, l1, l2, field, opt, stage: {}, medium };
  await readStages(b);
  return b;
}
async function readStages(b: Biz): Promise<Record<string, { id: string; version: number }>> {
  const res = await get(await admin(b.tenant), '/v1/inquiry-stages');
  expect(res.status).toBe(200);
  const rows = (await res.json()).data as { id: string; key: string; version: number }[];
  for (const r of rows) b.stage[r.key] = r.id;
  return Object.fromEntries(rows.map((r) => [r.key, { id: r.id, version: r.version }]));
}
/** a stage over the contract; `marked` is the new "counts as qualified" */
async function stageOf(
  b: Biz,
  key: string,
  o: { category?: 'open' | 'won' | 'lost'; initial?: boolean; marked?: boolean } = {},
) {
  const res = await send('POST', await admin(b.tenant), '/v1/inquiry-stages', {
    key,
    label: key,
    category: o.category ?? 'open',
    ...(o.initial ? { is_initial: true } : {}),
    ...(o.marked === undefined ? {} : { counts_as_qualified: o.marked }),
  });
  expect(res.status, await res.clone().text()).toBe(201);
  const made = await res.json();
  b.stage[key] = made.id;
  return made as { id: string; version: number };
}
/** a change of a stage over the contract (the current version is read first) */
async function patchStage(b: Biz, cookie: string, key: string, body: Record<string, unknown>) {
  const cur = (await readStages(b))[key] as { id: string; version: number };
  return send('PATCH', cookie, `/v1/inquiry-stages/${cur.id}`, body, { 'if-match': `"${cur.version}"` });
}

interface LeadSpec {
  /** the Location of the Contact when it is not the lead's; null: none */
  contactLocation?: string | null;
  name: string;
  location?: string;
  option?: string;
  /** URL values of the first touch; only these names are kept */
  values?: Record<string, string>;
  visit?: Record<string, unknown>;
}
async function lead(b: Biz, spec: LeadSpec) {
  return t.db.withTenant(b.tenant.tenantId, async (tx) => {
    const c = cx(tx);
    const p = await createContact(c as ContactCtx, {
      name: spec.name,
      // `contactLocation: null` is a Contact that belongs to no Location (the lead's own Location is then still `location`)
      ...(spec.contactLocation === null ? {} : { locationId: spec.contactLocation ?? spec.location ?? b.l1 }),
    });
    const visit =
      spec.visit ??
      (spec.values
        ? {
            visitorId: `v_${spec.name.replace(/\W/g, '').slice(0, 20)}`,
            first: { at: clock.now(), page: 'https://shop.example.com/landing', values: spec.values },
            keep: new Set(['ad_theme', 'ad_kind', 'utm_term']),
          }
        : undefined);
    const i = await createInquiry(c, {
      contactId: p.id,
      locationId: spec.location ?? b.l1,
      ...(spec.option
        ? {
            custom: {
              changes: { [b.field.id]: spec.option },
              grants: new Grants([]),
              catalogue: await catalogueFor(tx, permissions, 'inquiry'),
              skipRequired: true,
            },
          }
        : {}),
      ...(visit ? { visit } : {}),
    } as never);
    return { contactId: p.id, id: i.id };
  });
}
const move = async (b: Biz, id: string, stageKey: string, lost = false) => {
  const reason = lost ? await lostReasonOf(b) : null;
  await run(b.tenant, (c) =>
    moveStage(c, id, { stageId: b.stage[stageKey] as string, lostReasonId: reason }),
  );
  tick(1);
};
let attendeeSeq = 0;
/** a booking of the Contact at a Location, linked to the lead (the link time is the booking's moment in the funnel) */
async function booking(
  b: Biz,
  lead: { id: string; contactId: string },
  locationId: string,
  attended: boolean,
) {
  const when = clock.now();
  const attendeeId = await t.db.withTenant(b.tenant.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${++attendeeSeq}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const bk = await db
      .insertInto('platform.booking')
      .values({
        location_id: locationId,
        service_id: svc.id,
        starts_at: when,
        ends_at: new Date(when.getTime() + 30 * 60_000),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: when,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const a = await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: bk.id,
        contact_id: lead.contactId,
        status: attended ? 'attended' : 'booked',
        attended_at: attended ? when : null,
        overbook_reason: null,
        updated_at: when,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return a.id;
  });
  await run(b.tenant, (c) => linkAttendee(c, lead.id, { bookingAttendeeId: attendeeId, method: 'exact' }));
  tick(1);
}

// ---- reading the report ------------------------------------------------------------------------------------------------
const campaigns = async (cookie: string, fieldId: string, range = NOV, extra = ''): Promise<Json> => {
  const res = await get(cookie, `/v1/reports/campaigns?field_id=${fieldId}&${range}${extra}`);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  const body = JSON.parse(text);
  validateAnswer('/v1/reports/campaigns', body);
  return body;
};
const five = (x: Json): number[] => NUMBERS.map((k) => x[k]);
const rowOf = (body: Json, kind: string, optionId?: string) =>
  body.data.find((d: Json) => d.kind === kind && (optionId === undefined || d.option_id === optionId));
const optionRow = (b: Biz, body: Json, label: 'Spring' | 'Summer' | 'Autumn') =>
  rowOf(body, 'option', b.opt[label]);
const funnelLeads = async (cookie: string, range: string, locationId?: string): Promise<number> => {
  const res = await get(cookie, `/v1/reports/funnel?${range}`);
  expect(res.status, await res.clone().text()).toBe(200);
  const rows = ((await res.json()) as Json).data as Json[];
  return rows
    .filter((r) => locationId === undefined || r.location_id === locationId)
    .reduce((n, r) => n + r.inquiries, 0);
};

// ====================================================================================================================
// The made-up month. A: two Locations; B: another business with the same field key and the same option labels.
// ====================================================================================================================
let A: Biz;
let B: Biz;
const PLANTED = {
  visitor: 'v_planted_visitor_7731',
  page: 'https://planted-page-7731.example.com/landing-7731',
  referrer: 'https://planted-ref-7731.example.com/from-7731',
  gclid: 'PLANTEDGCLID7731',
  fbclid: 'PLANTEDFBCLID7731',
  urlValue: 'PLANTED-raw-utm-7731-zz',
  urlValue2: 'PLANTED-other-theme-7731',
};
type LeadKey =
  | 'o1'
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q';
const leadIds = {} as Record<LeadKey, { id: string; contactId: string }>;
let optionRetiredId = '';

beforeAll(async () => {
  A = await biz('A');
  B = await biz('B', { second: false });

  // --- 20 Oct (October): one lead whose booking and visit come later, in November -------------------------------------
  at('2026-10-20T08:00:00Z');
  await stageOf(A, 'assessed', { marked: true });
  await stageOf(A, 'treatment_plan', { marked: true });
  await stageOf(A, 'old_qualified', { marked: true });
  leadIds.o1 = await lead(A, { name: 'Oct Person One', option: A.opt.Spring });
  await move(A, leadIds.o1.id, 'assessed');
  await move(A, leadIds.o1.id, 'won');

  // --- 3 Nov: the first batch, new leads start in `new` --------------------------------------------------------------------
  at('2026-11-03T08:00:00Z');
  leadIds.a = await lead(A, {
    name: 'Nov Person A',
    option: A.opt.Spring,
    // a staff-set option wins over a mapped value that would give another one
    values: { ad_theme: 'sum-from-a-link' },
  });
  // moved five times through marked and unmarked stages, then won: one lead, once in every number
  for (const k of ['contacted', 'assessed', 'contacted', 'assessed', 'treatment_plan', 'won'])
    await move(A, leadIds.a.id, k);
  leadIds.b = await lead(A, { name: 'Nov Person B', option: A.opt.Spring });
  await move(A, leadIds.b.id, 'assessed');
  await move(A, leadIds.b.id, 'lost', true); // qualified, then lost: still qualified
  leadIds.c = await lead(A, { name: 'Nov Person C', option: A.opt.Spring });
  leadIds.m = await lead(A, { name: 'Nov Person M', option: A.opt.Spring, location: A.l2 });
  await move(A, leadIds.m.id, 'assessed');
  leadIds.n = await lead(A, { name: 'Nov Person N', option: A.opt.Spring }); // created at L1, will be booked at L2
  leadIds.f = await lead(A, { name: 'Nov Person F', option: A.opt.Summer });
  for (const k of ['assessed', 'won', 'contacted']) await move(A, leadIds.f.id, k); // a reopened customer
  leadIds.g = await lead(A, { name: 'Nov Person G', option: A.opt.Summer });
  await move(A, leadIds.g.id, 'old_qualified'); // its marked stage is retired later
  leadIds.o = await lead(A, { name: 'Nov Person O', option: A.opt.Summer }); // held below
  await move(A, leadIds.o.id, 'contacted');
  leadIds.h = await lead(A, { name: 'Nov Person H', option: A.opt.Autumn });
  await move(A, leadIds.h.id, 'contacted');
  // a URL value of a mapped name that no mapping matches: not_mapped (planted values must stay out of every answer)
  leadIds.i = await lead(A, {
    name: 'Nov Person I',
    visit: {
      visitorId: PLANTED.visitor,
      first: {
        at: clock.now(),
        page: PLANTED.page,
        referrer: PLANTED.referrer,
        values: { ad_theme: PLANTED.urlValue, utm_term: 'x' },
      },
      clickIds: { gclid: PLANTED.gclid, fbclid: PLANTED.fbclid },
      keep: new Set(['ad_theme', 'ad_kind', 'utm_term', 'gclid', 'fbclid']),
    },
  });
  await move(A, leadIds.i.id, 'assessed');
  await move(A, leadIds.i.id, 'won');
  leadIds.j = await lead(A, { name: 'Nov Person J', values: { ad_theme: PLANTED.urlValue2 } });
  // no value at all, and a URL value of a name that is mapped to no field of this report's group
  leadIds.k = await lead(A, { name: 'Nov Person K' });
  leadIds.l = await lead(A, { name: 'Nov Person L', values: { utm_term: 'x-term' } });
  // the other business: seven leads of its own in November, the same field key and labels
  for (let n = 0; n < 7; n++) await lead(B, { name: `B Person ${n}`, option: B.opt.Spring });

  // --- 8 Nov: `intake` is the first stage for a while; it counts as qualified ----------------------------------------------
  at('2026-11-08T08:00:00Z');
  await stageOf(A, 'intake', { initial: true, marked: true });
  leadIds.d = await lead(A, { name: 'Nov Person D', option: A.opt.Summer }); // marked first stage, never moved
  leadIds.e = await lead(A, { name: 'Nov Person E', option: A.opt.Summer });
  await move(A, leadIds.e.id, 'contacted'); // qualified only through the first stage of its first move
  await move(A, leadIds.e.id, 'lost', true);
  expect((await patchStage(A, await admin(A.tenant), 'new', { is_initial: true })).status).toBe(200);

  // --- 10 Nov: bookings and visits ------------------------------------------------------------------------------------------
  at('2026-11-10T09:00:00Z');
  await booking(A, leadIds.a, A.l1, true);
  await booking(A, leadIds.b, A.l1, false); // booked twice: one booking in the numbers
  await booking(A, leadIds.b, A.l1, true);
  await booking(A, leadIds.h, A.l1, false);
  await booking(A, leadIds.i, A.l1, true);
  await booking(A, leadIds.m, A.l2, false);
  await booking(A, leadIds.n, A.l2, false); // another Location than its own
  await booking(A, leadIds.o1, A.l1, true); // the October lead: booked and visited in November

  // --- 30 Nov: one lead just before midnight and one just after it in Dubai (UTC+4) ----------------------------------
  at('2026-11-30T19:30:00Z');
  leadIds.q = await lead(A, { name: 'Nov Person Q', option: A.opt.Summer }); // 23:30 on 30 Nov in Dubai
  at('2026-11-30T21:30:00Z');
  leadIds.p = await lead(A, { name: 'Dec Person P', option: A.opt.Spring }); // 01:30 on 1 Dec in Dubai
  await move(A, leadIds.p.id, 'assessed');

  // --- 3 Dec: the booking of E comes a month later: it is still in the cohort of November ---------------------------------
  at('2026-12-03T09:00:00Z');
  await booking(A, leadIds.e, A.l1, false);

  // a marked stage is retired, an option is retired: both keep their past numbers
  expect((await patchStage(A, await admin(A.tenant), 'old_qualified', { retired: true })).status).toBe(200);
  await t.db.withTenant(A.tenant.tenantId, (tx) =>
    updateFieldDefinition(tx, clock, actor, A.field.id, { retireOptionIds: [A.opt.Autumn] }),
  );
  optionRetiredId = A.opt.Autumn;
  // the contact of lead O is on a retention hold
  await run(A.tenant, (c) =>
    placeContactHold(c as ContactCtx, leadIds.o.contactId, { reason: 'dispute', reviewOn: '2027-06-01' }),
  );

  await drain();
}, 180_000);

/** reports.view and the right to see held leads: held leads are in the option rows, as for the breakdown's holder */
const reader = () => member(A.tenant, ['reports.view', 'retention_hold.view']);
/** reports.view and nothing else: the held lead is in the total and in one `held` row, never in an option row */
const plainReader = () => member(A.tenant, ['reports.view']);

// ====================================================================================================================
describe('the five numbers of a made-up month (criterion 1)', () => {
  it('are right per option and per special row, over the leads created in November (Dubai time)', async () => {
    const r = await campaigns(await reader(), A.field.id);
    expect(r).toMatchObject({ omitted: false, qualified_marked: true });
    expect(r.field).toMatchObject({ id: A.field.id });
    expect(five(r.total)).toEqual([16, 8, 7, 3, 2]);
    expect(five(optionRow(A, r, 'Spring'))).toEqual([5, 3, 4, 2, 1]);
    expect(five(optionRow(A, r, 'Summer'))).toEqual([6, 4, 1, 0, 0]);
    expect(five(optionRow(A, r, 'Autumn'))).toEqual([1, 0, 1, 0, 0]);
    expect(five(rowOf(r, 'not_mapped'))).toEqual([2, 1, 1, 1, 1]);
    expect(five(rowOf(r, 'no_value'))).toEqual([2, 0, 0, 0, 0]);
  });

  it('count a lead in exactly one row: the rows add up to the total, in every number', async () => {
    const r = await campaigns(await reader(), A.field.id);
    for (const k of NUMBERS)
      expect(
        r.data.reduce((n: number, d: Json) => n + d[k], 0),
        k,
      ).toBe(r.total[k]);
  });

  it('count one lead once however often it changed stage (the lead A moved six times)', async () => {
    const moves = await q<{ n: number }>(
      A.tenant,
      sql`select count(*)::int as n from inquiry.stage_change where inquiry_id = ${leadIds.a.id}`,
    );
    expect(moves[0]?.n).toBeGreaterThanOrEqual(6); // the data is what the test says it is
    const r = await campaigns(await reader(), A.field.id);
    // had a move counted, the Spring row would show more qualified leads than leads
    expect(optionRow(A, r, 'Spring').qualified).toBeLessThanOrEqual(optionRow(A, r, 'Spring').leads);
    expect(r.total.qualified).toBe(8);
  });

  it('qualified means ever in a marked stage: first stage, a retired marked stage, qualified then lost; not a reopened customer as customer', async () => {
    const r = await campaigns(await reader(), A.field.id);
    // D (marked first stage, never moved), E (first stage of its first move), G (retired marked stage), B (then lost) are in
    expect(optionRow(A, r, 'Summer').qualified).toBe(4); // D, E, F, G
    // F was won and reopened: qualified, and no customer now
    expect(optionRow(A, r, 'Summer').customers).toBe(0);
    // B was lost after a marked stage and stays qualified; not a customer
    expect(optionRow(A, r, 'Spring').qualified).toBe(3); // A, B, M
  });

  it('count booked and visited as the cohort of the leads created in the months, whenever they happened', async () => {
    const nov = await campaigns(await reader(), A.field.id);
    // E was booked on 3 December, the lead is of November: it is in November's booked
    expect(optionRow(A, nov, 'Summer').booked).toBe(1);
    // the October lead (booked and visited in November) is not in November; it is in October's
    const oct = await campaigns(await reader(), A.field.id, 'from=2026-10-01&to=2026-10-01');
    expect(five(oct.total)).toEqual([1, 1, 1, 1, 1]);
    expect(five(optionRow(A, oct, 'Spring'))).toEqual([1, 1, 1, 1, 1]);
    const both = await campaigns(await reader(), A.field.id, OCT_NOV);
    expect(five(both.total)).toEqual([17, 9, 8, 4, 3]);
  });

  it('put the lead of 23:30 on 30 Nov in November and the lead of 01:30 on 1 Dec in December (Location time zone)', async () => {
    const nov = await campaigns(await reader(), A.field.id);
    expect(optionRow(A, nov, 'Summer').leads).toBe(6); // Q is among them
    const dec = await campaigns(await reader(), A.field.id, DEC);
    expect(five(dec.total)).toEqual([1, 1, 0, 0, 0]);
    expect(five(optionRow(A, dec, 'Spring'))).toEqual([1, 1, 0, 0, 0]);
  });

  it('keep not_mapped and no_value apart: a value of a name mapped to this field is not_mapped, an unrelated URL value is no_value', async () => {
    const r = await campaigns(await reader(), A.field.id);
    expect(rowOf(r, 'not_mapped').leads).toBe(2); // I and J: ad_theme with no matching mapping
    expect(rowOf(r, 'no_value').leads).toBe(2); // K (nothing) and L (utm_term, mapped to no field)
    // the other mapped field answers with its own names: ad_theme is nothing to it
    const medium = await campaigns(await reader(), A.medium.id);
    expect(rowOf(medium, 'not_mapped')?.leads ?? 0).toBe(0);
    expect(rowOf(medium, 'no_value').leads).toBe(16);
    expect(medium.field).toMatchObject({ id: A.medium.id });
  });

  it('shows a retired option under its own label with retired: true', async () => {
    const r = await campaigns(await reader(), A.field.id);
    expect(optionRow(A, r, 'Autumn')).toMatchObject({ label: 'Autumn', retired: true });
    expect(optionRow(A, r, 'Spring')).toMatchObject({ label: 'Spring', retired: false });
    expect(optionRetiredId).toBe(A.opt.Autumn);
  });
});

// ====================================================================================================================
describe('the total equals the funnel report for the same filter (criterion 2)', () => {
  it('for all Locations, one Location, and a viewer of one Location', async () => {
    const all = await reader();
    const r = await campaigns(all, A.field.id);
    expect(await funnelLeads(all, NOV)).toBe(r.total.leads);
    expect(r.total.leads).toBe(16);
    // one Location: a lead booked at the other Location belongs to that one, in both reports
    const l1 = await campaigns(all, A.field.id, NOV, `&location_id=${A.l1}`);
    const l2 = await campaigns(all, A.field.id, NOV, `&location_id=${A.l2}`);
    expect(await funnelLeads(all, NOV, A.l1)).toBe(l1.total.leads);
    expect(await funnelLeads(all, NOV, A.l2)).toBe(l2.total.leads);
    expect([l1.total.leads, l2.total.leads]).toEqual([14, 2]);
    expect(five(l1.total)).toEqual([14, 7, 5, 3, 2]);
    expect(five(l2.total)).toEqual([2, 1, 2, 0, 0]);
    // December and the two months
    expect(await funnelLeads(all, DEC)).toBe((await campaigns(all, A.field.id, DEC)).total.leads);
    expect(await funnelLeads(all, OCT_NOV)).toBe((await campaigns(all, A.field.id, OCT_NOV)).total.leads);
    // a viewer of the second Location only: the same number in both reports
    const only2 = await member(A.tenant, ['reports.view'], A.l2);
    const mine = await campaigns(only2, A.field.id);
    expect(await funnelLeads(only2, NOV)).toBe(mine.total.leads);
    expect(five(mine.total)).toEqual([2, 1, 2, 0, 0]);
    // and of the first Location only
    const only1 = await member(A.tenant, ['reports.view'], A.l1);
    const first = await campaigns(only1, A.field.id);
    expect(await funnelLeads(only1, NOV)).toBe(first.total.leads);
    expect(five(first.total)).toEqual([14, 7, 5, 3, 2]);
  });

  it('counts a held lead, as the funnel does', async () => {
    const noHold = await member(A.tenant, ['reports.view']); // no retention_hold.view
    const r = await campaigns(noHold, A.field.id);
    expect(r.total.leads).toBe(16); // O's lead is in
    expect(await funnelLeads(noHold, NOV)).toBe(16);
  });
});

// ====================================================================================================================
describe('Locations and rights (isolation: a Location the person may not see)', () => {
  it('a viewer of one Location has the other Location in no row and no total', async () => {
    const only2 = await member(A.tenant, ['reports.view'], A.l2);
    const r = await campaigns(only2, A.field.id);
    expect(five(r.total)).toEqual([2, 1, 2, 0, 0]);
    expect(five(optionRow(A, r, 'Spring'))).toEqual([2, 1, 2, 0, 0]);
    expect(five(optionRow(A, r, 'Summer'))).toEqual([0, 0, 0, 0, 0]);
    for (const row of r.data)
      expect(row.kind === 'no_value' || row.kind === 'not_mapped' ? row.leads : 0).toBe(0);
    // the control: a viewer of everything has all of it
    expect((await campaigns(await reader(), A.field.id)).total.leads).toBe(16);
  });

  it("asking for a Location outside the scope, an unknown one and another business's answer the same 404", async () => {
    const only2 = await member(A.tenant, ['reports.view'], A.l2);
    const ask = async (cookie: string, location: string) =>
      capture(`${api.base}/v1/reports/campaigns?field_id=${A.field.id}&${NOV}&location_id=${location}`, {
        headers: withSession(cookie).headers,
      });
    const outside = await ask(only2, A.l1);
    const unknown = await ask(only2, uuidv7());
    const foreign = await ask(only2, B.l1);
    expect(outside.status).toBe(404);
    const strip = (c: { status: number; body: string }) => ({
      status: c.status,
      body: JSON.parse(c.body.replace(/"(instance|trace_id|correlation_id)":"[^"]*",?/g, '')),
    });
    expect(strip(outside)).toEqual(strip(unknown));
    expect(strip(foreign)).toEqual(strip(unknown));
    // the control: its own Location answers
    expect((await ask(only2, A.l2)).status).toBe(200);
  });

  it('needs reports.view and nothing else; no right anywhere is 403, no session 401', async () => {
    const noReports = await member(A.tenant, ['contacts.view', 'inquiries.view']);
    await problem(await get(noReports, `/v1/reports/campaigns?field_id=${A.field.id}&${NOV}`), 'forbidden');
    await problem(await get(noReports, '/v1/reports/campaigns/groups'), 'forbidden');
    expect((await fetch(`${api.base}/v1/reports/campaigns?field_id=${A.field.id}&${NOV}`)).status).toBe(401);
    expect((await fetch(`${api.base}/v1/reports/campaigns/groups`)).status).toBe(401);
    // reports.view alone is enough (no inquiries.view, no field right)
    expect((await get(await plainReader(), '/v1/reports/campaigns/groups')).status).toBe(200);
  });

  it('refuses a bad range with 400', async () => {
    const who = await reader();
    for (const range of ['from=2026-11-15&to=2026-11-15', 'from=2026-12-01&to=2026-11-01', 'from=2026-11-01'])
      await problem(await get(who, `/v1/reports/campaigns?field_id=${A.field.id}&${range}`), 'bad_request');
  });
});

describe('another business (isolation: its leads never count)', () => {
  it("each business counts its own leads under the same field key and labels; A's numbers do not move", async () => {
    const a = await campaigns(await reader(), A.field.id);
    expect(five(a.total)).toEqual([16, 8, 7, 3, 2]); // B's seven leads would make it 23
    const bReader = await member(B.tenant, ['reports.view']);
    const b = await campaigns(bReader, B.field.id);
    expect(five(b.total)).toEqual([7, 0, 0, 0, 0]);
    expect(five(optionRow(B, b, 'Spring'))).toEqual([7, 0, 0, 0, 0]);
    expect(b.qualified_marked).toBe(false); // B has no marked stage
    expect(JSON.stringify(b)).not.toContain(A.field.id);
    expect(JSON.stringify(a)).not.toContain(B.field.id);
  });

  it("another business's field answers omitted, exactly like an unknown or a malformed field", async () => {
    const who = await reader();
    const strip = (x: Json) => ({ ...x, data_as_of: 'x' });
    const foreign = await campaigns(who, B.field.id);
    const unknown = await campaigns(who, uuidv7());
    const malformed = await campaigns(who, 'not-an-id');
    expect(foreign.omitted).toBe(true);
    expect(strip(foreign)).toEqual(strip(unknown));
    expect(strip(malformed)).toEqual(strip(unknown));
    expect(JSON.stringify(foreign)).not.toMatch(/Spring|Summer|Campaign group/);
  });

  it("the groups list holds only the business's own mapped fields, with the URL names, never a value", async () => {
    const a = (await (await get(await reader(), '/v1/reports/campaigns/groups')).json()) as Json;
    validateAnswer('/v1/reports/campaigns/groups', a);
    expect(a.data.map((g: Json) => g.field_id).sort()).toEqual([A.field.id, A.medium.id].sort());
    expect(a.data.find((g: Json) => g.field_id === A.field.id)).toMatchObject({
      label: 'Campaign group',
      url_names: ['ad_theme'],
    });
    const b = (await (
      await get(await member(B.tenant, ['reports.view']), '/v1/reports/campaigns/groups')
    ).json()) as Json;
    expect(b.data.map((g: Json) => g.field_id).sort()).toEqual([B.field.id, B.medium.id].sort());
    for (const text of [JSON.stringify(a), JSON.stringify(b)]) expect(text).not.toMatch(/PLANTED|planted/);
    expect(JSON.stringify(a)).not.toContain(B.field.id);
  });

  it('a field that is not a choice (it can have no mapping) answers like an unknown field, and is not in the groups', async () => {
    const text = await t.db.withTenant(A.tenant.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        permission: null,
        key: 'free_note_camp',
        label: 'Free note',
        type: 'text',
        filterable: true,
      }),
    );
    const who = await reader();
    const res = await get(who, `/v1/reports/campaigns?field_id=${text.id}&${NOV}`);
    // no URL value can be mapped to a text field, so (the audit rule on unmapped fields) it answers as an unknown one, not 400
    expect(res.status).toBe(200);
    expect(stripAsOf(await res.json())).toEqual(stripAsOf(await campaigns(who, uuidv7())));
    const groups = (await (await get(who, '/v1/reports/campaigns/groups')).json()) as Json;
    expect(groups.data.map((g: Json) => g.field_id)).not.toContain(text.id);
  });

  it('a field whose index is being prepared answers 400 index_building, never wrong numbers', async () => {
    const who = await reader();
    // switching filterable off and on again leaves the index to be rebuilt until the work runs
    await t.db.withTenant(A.tenant.tenantId, (tx) =>
      updateFieldDefinition(tx, clock, actor, A.medium.id, { filterable: false }, { registry }),
    );
    await t.db.withTenant(A.tenant.tenantId, (tx) =>
      updateFieldDefinition(tx, clock, actor, A.medium.id, { filterable: true }, { registry }),
    );
    const res = await get(who, `/v1/reports/campaigns?field_id=${A.medium.id}&${NOV}`);
    const body = await res.json();
    expect({ status: res.status, code: body.code, field: body.errors?.[0]?.code }).toEqual({
      status: 400,
      code: 'bad_request',
      field: 'index_building',
    });
    await drain();
    expect((await get(who, `/v1/reports/campaigns?field_id=${A.medium.id}&${NOV}`)).status).toBe(200);
  });
});

// ====================================================================================================================
describe('no click id, visitor id, page, referrer or raw URL text in any answer (criterion 4)', () => {
  it('holds over every answer and every log line, while the planted values are in the database', async () => {
    // the scan is trusted because the database does hold them
    const stored = await q<{ n: number }>(
      A.tenant,
      sql`select (select count(*) from inquiry.touch_value where value like 'PLANTED%')::int
               + (select count(*) from inquiry.touch where page like '%planted-page-7731%')::int
               + (select count(*) from inquiry.first_touch_identifier where gclid = ${PLANTED.gclid})::int as n`,
    );
    expect(stored[0]?.n).toBeGreaterThanOrEqual(3);
    const who = await reader();
    const answers: string[] = [];
    for (const field of [A.field.id, A.medium.id])
      for (const range of [NOV, DEC, OCT_NOV])
        for (const extra of ['', `&location_id=${A.l1}`, `&location_id=${A.l2}`])
          answers.push(JSON.stringify(await campaigns(who, field, range, extra)));
    answers.push(await (await get(who, '/v1/reports/campaigns/groups')).text());
    // the not_mapped row has the planted values behind it: its numbers are there, the text is not
    expect(answers[0]).toContain('not_mapped');
    const needles = Object.values(PLANTED).map((x) => x.toLowerCase());
    for (const text of [...answers, ...logLines]) {
      const lower = text.toLowerCase();
      for (const needle of needles) expect(lower, needle).not.toContain(needle);
    }
  });
});

// ====================================================================================================================
describe('erasing a person keeps the count and removes the values (criterion 3)', () => {
  it.each([
    ['an ordinary field', undefined],
    ['a field kept for counts', 'keep_for_counts' as const],
  ])(
    'keeps all five counts; the erased lead falls to no_value; its URL values are gone (%s)',
    async (_label, erasureClass) => {
      const E = await biz('erase', { second: false, ...(erasureClass ? { erasureClass } : {}) });
      at('2026-12-04T08:00:00Z');
      await stageOf(E, 'assessed', { marked: true });
      const x = await lead(E, {
        name: 'Erase Person X',
        option: E.opt.Spring,
        values: { ad_theme: 'ERASE-RAW-VALUE-5521' },
      });
      await move(E, x.id, 'assessed');
      await booking(E, x, E.l1, true);
      await move(E, x.id, 'won');
      await lead(E, { name: 'Erase Person Y', option: E.opt.Spring });
      const z = await lead(E, { name: 'Erase Person Z', values: { ad_theme: 'ERASE-RAW-VALUE-5522' } });
      await drain();
      const who = await member(E.tenant, ['reports.view']);
      const range = 'from=2026-12-01&to=2026-12-01';
      const before = await campaigns(who, E.field.id, range);
      expect(five(before.total)).toEqual([3, 1, 1, 1, 1]);
      expect(five(optionRow(E, before, 'Spring'))).toEqual([2, 1, 1, 1, 1]);
      expect(five(rowOf(before, 'not_mapped'))).toEqual([1, 0, 0, 0, 0]);
      expect(five(rowOf(before, 'no_value'))).toEqual([0, 0, 0, 0, 0]);

      const grants = new Grants(
        ['locations.view', 'contacts.view', 'retention_hold.view', 'retention.manage', 'inquiries.view'].map(
          (permission) => ({ permission, scope: { type: 'tenant' as const } }),
        ),
      );
      for (const gone of [x, z])
        await run(E.tenant, (c) =>
          eraseContact(c as ContactCtx, gone.contactId, {
            keys: erasureKeys,
            grants,
            hooks: [companyErasureHook, inquiryErasureHook],
          }),
        );
      await drain();
      const after = await campaigns(who, E.field.id, range);
      expect(five(after.total)).toEqual([3, 1, 1, 1, 1]); // all five counts kept
      expect(five(optionRow(E, after, 'Spring'))).toEqual([1, 0, 0, 0, 0]); // the value is gone
      expect(five(rowOf(after, 'not_mapped'))).toEqual([0, 0, 0, 0, 0]);
      expect(five(rowOf(after, 'no_value'))).toEqual([2, 1, 1, 1, 1]); // the erased leads, each once
      expect(
        (
          await q<{ n: number }>(
            E.tenant,
            sql`select count(*)::int as n from inquiry.touch_value where inquiry_id = any(${[x.id, z.id]}::uuid[])`,
          )
        )[0]?.n,
      ).toBe(0);
      expect(JSON.stringify(after)).not.toContain('ERASE-RAW-VALUE');
    },
  );
});

// ====================================================================================================================
describe('the "qualified" mark (criterion: the right to change it, and past numbers move)', () => {
  /** the keys of the stages the route lists as qualified, in the order it lists them, and the stage list's own rows */
  const markedKeys = async (owner: Biz, cookie: string) => {
    const res = await get(cookie, '/v1/reports/campaigns/qualified-stages');
    const text = await res.text();
    expect(res.status, text).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const body = JSON.parse(text);
    validateAnswer('/v1/reports/campaigns/qualified-stages', body);
    const list = (await (await get(cookie, '/v1/inquiry-stages')).json()).data as Json[];
    const keyOf = new Map(list.map((r) => [r.id, r.key]));
    const positionOf = new Map(list.map((r) => [r.id, r.position]));
    const ids = body.data.map((d: Json) => d.stage_id) as string[];
    for (const id of ids) expect(keyOf.has(id), `${id} is a stage of the business`).toBe(true);
    const positions = ids.map((id) => positionOf.get(id) as number);
    expect(positions, 'in position order').toEqual([...positions].sort((x, y) => x - y));
    expect(owner.tenant.tenantId).toBeTruthy();
    return { keys: ids.map((id) => keyOf.get(id) as string), list };
  };

  it('the route lists the marked stages, retired ones included, none of the others; the stage list does not carry the mark', async () => {
    const { keys, list } = await markedKeys(A, await admin(A.tenant));
    expect([...keys].sort()).toEqual(['assessed', 'intake', 'old_qualified', 'treatment_plan']); // old_qualified is retired
    expect(list.find((r) => r.key === 'old_qualified')?.retired_at).not.toBeNull();
    for (const k of ['new', 'contacted', 'won', 'lost']) expect(keys).not.toContain(k);
    // the stage list is as it was: no such key in any row (it would change a published answer)
    for (const r of list) expect('counts_as_qualified' in r, r.key).toBe(false);
  });

  it('needs inquiries.view or inquiry_settings.manage: a viewer with neither gets 403, none 401', async () => {
    const neither = await member(A.tenant, ['reports.view', 'contacts.view']);
    await problem(await get(neither, '/v1/reports/campaigns/qualified-stages'), 'forbidden');
    expect((await fetch(`${api.base}/v1/reports/campaigns/qualified-stages`)).status).toBe(401);
    // the control: each of the two rights is enough
    for (const right of ['inquiries.view', 'inquiry_settings.manage'])
      expect(
        (await get(await member(A.tenant, [right]), '/v1/reports/campaigns/qualified-stages')).status,
        right,
      ).toBe(200);
  });

  it('needs inquiry_settings.manage to set it, on a new stage and on an old one; nothing changes without it', async () => {
    const M = await biz('mark', { second: false });
    at('2026-12-05T08:00:00Z');
    const asked = await stageOf(M, 'assessed');
    const plain = await member(M.tenant, [
      'reports.view',
      'inquiries.view',
      'inquiries.manage',
      'contacts.view',
    ]);
    await problem(
      await send(
        'PATCH',
        plain,
        `/v1/inquiry-stages/${asked.id}`,
        { counts_as_qualified: true },
        { 'if-match': `"${asked.version}"` },
      ),
      'forbidden',
    );
    await problem(
      await send('POST', plain, '/v1/inquiry-stages', {
        key: 'sneaky',
        label: 'Sneaky',
        category: 'open',
        counts_as_qualified: true,
      }),
      'forbidden',
    );
    const before = await markedKeys(M, await admin(M.tenant));
    expect(before.keys).toEqual([]); // nothing marked, and the refused 'sneaky' stage does not exist
    expect(before.list.find((r) => r.key === 'sneaky')).toBeUndefined();
    // the control: the holder of the right can
    const ok = await patchStage(M, await admin(M.tenant), 'assessed', { counts_as_qualified: true });
    expect(ok.status, await ok.clone().text()).toBe(200);
    expect((await markedKeys(M, await admin(M.tenant))).keys).toEqual(['assessed']);
  });

  it('with no stage marked the answer says so, and a change of the mark changes the past numbers at once, both ways', async () => {
    const M = await biz('mark-change', { second: false });
    at('2026-12-06T08:00:00Z');
    await stageOf(M, 'assessed');
    const l1 = await lead(M, { name: 'Mark Person One', option: M.opt.Spring });
    await move(M, l1.id, 'assessed');
    await lead(M, { name: 'Mark Person Two', option: M.opt.Spring });
    await drain();
    const who = await member(M.tenant, ['reports.view']);
    const range = 'from=2026-12-01&to=2026-12-01';
    const unmarked = await campaigns(who, M.field.id, range);
    expect(unmarked.qualified_marked).toBe(false); // said, not shown as a plain 0
    expect(unmarked.total.leads).toBe(2);
    const boss = await admin(M.tenant);
    expect((await patchStage(M, boss, 'assessed', { counts_as_qualified: true })).status).toBe(200);
    const marked = await campaigns(who, M.field.id, range);
    expect(marked.qualified_marked).toBe(true);
    expect(five(marked.total)).toEqual([2, 1, 0, 0, 0]); // the lead that was there before the mark counts
    expect((await patchStage(M, boss, 'assessed', { counts_as_qualified: false })).status).toBe(200);
    const back = await campaigns(who, M.field.id, range);
    expect(back.qualified_marked).toBe(false);
    expect(back.total.qualified).toBe(0);
  });
});

// ====================================================================================================================
// After the isolation audit: field visibility, held leads, validators.
// ====================================================================================================================
const stripAsOf = (x: Json) => ({ ...x, data_as_of: 'x' });
let rootClient: Awaited<ReturnType<TestDb['raw']>> | undefined;
const rawSql = async (statement: string, values: unknown[] = []) => {
  rootClient ??= await t.raw('postgres');
  return (await rootClient.query(statement, values)).rows as Record<string, unknown>[];
};
const groupsOf = async (cookie: string): Promise<Json[]> => {
  const res = await get(cookie, '/v1/reports/campaigns/groups');
  expect(res.status).toBe(200);
  return ((await res.json()) as Json).data;
};

describe('a field the viewer may not read, or that no URL value is mapped to, answers like an unknown field', () => {
  it('a field with a permission the viewer lacks is omitted exactly like an unknown field, with and without the permission', async () => {
    const P = await biz('perm', { second: false });
    const secret = await t.db.withTenant(P.tenant.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        permission: 'health_data.view',
        classification: 'health',
        key: 'secret_choice',
        label: 'Secret choice',
        type: 'choice',
        filterable: true,
        options: [{ label: 'Hidden option' }],
      }),
    );
    const blind = await member(P.tenant, ['reports.view']);
    const unknown = await campaigns(blind, uuidv7());
    const hidden = await campaigns(blind, secret.id);
    expect(hidden.omitted).toBe(true);
    expect(stripAsOf(hidden)).toEqual(stripAsOf(unknown));
    expect(JSON.stringify(hidden)).not.toMatch(/Secret choice|Hidden option/);
    // not in the groups either
    expect((await groupsOf(blind)).map((g) => g.field_id)).not.toContain(secret.id);
  });

  it('a field that got a permission after it was mapped leaves /groups and the report, for a viewer with the permission too', async () => {
    const P = await biz('perm-late', { second: false });
    at('2026-12-07T10:00:00Z');
    await lead(P, { name: 'Late Perm One', option: P.opt.Spring });
    await lead(P, { name: 'Late Perm Two', option: P.opt.Summer });
    await drain();
    const blind = await member(P.tenant, ['reports.view']);
    const seeing = await member(P.tenant, ['reports.view', 'health_data.view']);
    const range = 'from=2026-12-01&to=2026-12-01';
    // before: both see the field (the control: it is mapped and has leads)
    expect((await groupsOf(blind)).map((g) => g.field_id)).toContain(P.field.id);
    expect((await campaigns(blind, P.field.id, range)).omitted).toBe(false);
    // the field gets a permission now
    await rawSql(
      "update platform.field_definition set permission = 'health_data.view', classification = 'health' where id = $1",
      [P.field.id],
    );
    expect((await groupsOf(blind)).map((g) => g.field_id)).not.toContain(P.field.id);
    expect((await groupsOf(blind)).map((g) => g.field_id)).toContain(P.medium.id); // an untouched field stays
    const hidden = await campaigns(blind, P.field.id, range);
    expect(hidden.omitted).toBe(true);
    expect(stripAsOf(hidden)).toEqual(stripAsOf(await campaigns(blind, uuidv7(), range)));
    // a mapping writes the field with no right of its own, so a field that now has one is gone for everybody, the holder of the
    // permission too (the audit rule: it "disappears from /groups and from the report")
    expect((await groupsOf(seeing)).map((g) => g.field_id)).not.toContain(P.field.id);
    expect((await campaigns(seeing, P.field.id, range)).omitted).toBe(true);
  });

  it('a choice field without any URL mapping answers like an unknown field, also for a viewer who may read everything', async () => {
    const P = await biz('unmapped', { second: false });
    at('2026-12-07T10:00:00Z');
    const plain = await t.db.withTenant(P.tenant.tenantId, (tx) =>
      createFieldDefinition(tx, clock, permissions, actor, {
        entityType: 'inquiry',
        permission: null,
        key: 'plain_unmapped',
        label: 'Plain unmapped',
        type: 'choice',
        filterable: true,
        options: [{ label: 'Only option' }],
      }),
    );
    await lead(P, { name: 'Unmapped One', option: P.opt.Spring });
    await drain();
    const everything = await member(P.tenant, MANAGER);
    const range = 'from=2026-12-01&to=2026-12-01';
    const unmapped = await campaigns(everything, plain.id, range);
    expect(unmapped.omitted).toBe(true);
    expect(stripAsOf(unmapped)).toEqual(stripAsOf(await campaigns(everything, uuidv7(), range)));
    expect(JSON.stringify(unmapped)).not.toMatch(/Plain unmapped|Only option/);
    expect((await groupsOf(everything)).map((g) => g.field_id)).not.toContain(plain.id);
    // the control: a mapped field of the same business is answered
    expect((await campaigns(everything, P.field.id, range)).omitted).toBe(false);
  });
});

describe('held leads (retention hold)', () => {
  const RANGE = 'from=2026-12-01&to=2026-12-01';
  const AUDIENCE = ['reports.view', 'inquiries.view', 'contacts.view', 'locations.view'];
  let H: Biz;
  let heldCount = 0;
  const breakdown = async (cookie: string, fieldId: string): Promise<Json> => {
    const res = await get(cookie, `/v1/reports/breakdown/inquiries?field_id=${fieldId}&${RANGE}`);
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json();
  };
  const heldAudit = (cookie: string) =>
    q<{ action: string; entity_type: string | null; entity_id: string | null; data: Json }>(
      H.tenant,
      sql`select action, entity_type, entity_id, data from platform.audit_log
           where actor_id = ${membershipByCookie.get(cookie) as string} and action like 'inquiry.held%'`,
    );

  beforeAll(async () => {
    H = await biz('held', { second: false });
    at('2026-12-07T10:00:00Z'); // 14:00 in Dubai: the same day in UTC and in Dubai, so both reports read the same month
    const held = await lead(H, { name: 'Held Person One', option: H.opt.Spring });
    await lead(H, { name: 'Held Person Two', option: H.opt.Spring });
    await lead(H, { name: 'Held Person Three' });
    await run(H.tenant, (c) =>
      placeContactHold(c as ContactCtx, held.contactId, { reason: 'dispute', reviewOn: '2027-06-01' }),
    );
    heldCount = 1;
    await drain();
  });

  it('for a viewer without retention_hold.view the held lead is in the total and in one `held` row, in no option row, and the rows add up', async () => {
    const who = await member(H.tenant, AUDIENCE);
    const r = await campaigns(who, H.field.id, RANGE);
    expect(five(r.total)).toEqual([3, 0, 0, 0, 0]); // as in the funnel report
    const held = r.data.filter((d: Json) => d.kind === 'held');
    expect(held).toHaveLength(1);
    expect(five(held[0])).toEqual([heldCount, 0, 0, 0, 0]);
    expect(held[0]).toMatchObject({ option_id: null, label: null });
    expect(five(optionRow(H, r, 'Spring'))).toEqual([1, 0, 0, 0, 0]); // the one that is not held
    expect(five(rowOf(r, 'no_value'))).toEqual([1, 0, 0, 0, 0]); // the held lead is not here either
    expect(five(rowOf(r, 'not_mapped'))).toEqual([0, 0, 0, 0, 0]);
    for (const k of NUMBERS)
      expect(
        r.data.reduce((n: number, d: Json) => n + d[k], 0),
        k,
      ).toBe(r.total[k]);
    expect(await funnelLeads(who, RANGE)).toBe(r.total.leads);
  });

  it("the option rows equal the breakdown for the same field and month: the held lead's option never shows, and the held lead is the whole difference", async () => {
    const who = await member(H.tenant, AUDIENCE);
    const c = await campaigns(who, H.field.id, RANGE);
    const b = await breakdown(who, H.field.id);
    expect(b.data.find((d: Json) => d.value === H.opt.Spring)?.count).toBe(optionRow(H, c, 'Spring').leads);
    expect(optionRow(H, c, 'Spring').leads).toBe(1); // a leak of the held lead's option would make it 2
    expect(b.total).toBe(2); // the breakdown leaves the held lead out
    expect(c.total.leads - rowOf(c, 'held').leads).toBe(b.total);
    expect(b.not_set).toBe(rowOf(c, 'not_mapped').leads + rowOf(c, 'no_value').leads);
    // the control: the holder sees the lead in its option in both
    const holder = await member(H.tenant, [...AUDIENCE, 'retention_hold.view']);
    const ch = await campaigns(holder, H.field.id, RANGE);
    const bh = await breakdown(holder, H.field.id);
    expect(optionRow(H, ch, 'Spring').leads).toBe(2);
    expect(bh.data.find((d: Json) => d.value === H.opt.Spring)?.count).toBe(2);
  });

  it('for a viewer with retention_hold.view the held lead is in its option row and there is no held row with leads', async () => {
    const holder = await member(H.tenant, [...AUDIENCE, 'retention_hold.view']);
    const r = await campaigns(holder, H.field.id, RANGE);
    expect(five(r.total)).toEqual([3, 0, 0, 0, 0]);
    expect(five(optionRow(H, r, 'Spring'))).toEqual([2, 0, 0, 0, 0]);
    expect(five(rowOf(r, 'no_value'))).toEqual([1, 0, 0, 0, 0]);
    expect(r.data.filter((d: Json) => d.kind === 'held' && d.leads > 0)).toEqual([]);
  });

  it('writes one audit row, the field and the count only, when a holder reads; none for a viewer without the right or for an omitted field', async () => {
    const holder = await member(H.tenant, [...AUDIENCE, 'retention_hold.view']);
    await campaigns(holder, H.field.id, RANGE);
    expect(await heldAudit(holder)).toEqual([
      {
        action: 'inquiry.held_breakdown_read',
        entity_type: 'inquiry',
        entity_id: null, // no lead or Contact id
        data: { field_id: H.field.id, held_count: heldCount },
      },
    ]);
    // an unknown field for a holder: nothing to count, nothing written
    const holder2 = await member(H.tenant, [...AUDIENCE, 'retention_hold.view']);
    expect((await campaigns(holder2, uuidv7(), RANGE)).omitted).toBe(true);
    expect(await heldAudit(holder2)).toEqual([]);
    // a viewer without the right: the held lead is a count in the `held` row and nobody's option, so nothing is written
    const plain = await member(H.tenant, AUDIENCE);
    await campaigns(plain, H.field.id, RANGE);
    expect(await heldAudit(plain)).toEqual([]);
  });

  it('in the made-up month the viewer without the right sees the held lead of November in one row, the holder in its option', async () => {
    const plain = await campaigns(await plainReader(), A.field.id);
    expect(five(plain.total)).toEqual([16, 8, 7, 3, 2]);
    expect(five(rowOf(plain, 'held'))).toEqual([1, 0, 0, 0, 0]);
    expect(five(optionRow(A, plain, 'Summer'))).toEqual([5, 4, 1, 0, 0]);
    const holder = await campaigns(await reader(), A.field.id);
    expect(five(optionRow(A, holder, 'Summer'))).toEqual([6, 4, 1, 0, 0]);
  });
});

describe('the validator (ETag) belongs to the scope of the viewer', () => {
  const etagOf = async (cookie: string, ifNoneMatch?: string) => {
    const res = await fetch(`${api.base}/v1/reports/campaigns?field_id=${A.field.id}&${NOV}`, {
      ...withSession(cookie, ifNoneMatch ? { 'if-none-match': ifNoneMatch } : {}),
    });
    await res.text();
    return { status: res.status, etag: res.headers.get('etag') };
  };

  it('two viewers of different Locations, and one with and one without retention_hold.view, get different ETags; none gives a 304 to another', async () => {
    const only1 = await member(A.tenant, ['reports.view'], A.l1);
    const only2 = await member(A.tenant, ['reports.view'], A.l2);
    const plain = await plainReader();
    const holder = await reader();
    const viewers = { only1, only2, plain, holder };
    const tags: Record<string, string> = {};
    for (const [name, cookie] of Object.entries(viewers)) {
      const first = await etagOf(cookie);
      expect(first.status, name).toBe(200);
      expect(first.etag, name).toBeTruthy();
      tags[name] = first.etag as string;
      // the control: the same viewer's own validator is a 304
      expect((await etagOf(cookie, tags[name])).status, `${name} with its own tag`).toBe(304);
    }
    expect(new Set(Object.values(tags)).size).toBe(4);
    for (const [from, tag] of Object.entries(tags))
      for (const [to, cookie] of Object.entries(viewers)) {
        if (from === to) continue;
        const res = await etagOf(cookie, tag);
        expect(res.status, `the tag of ${from} sent by ${to}`).toBe(200);
      }
  });
});

// ====================================================================================================================
describe("held leads when retention_hold.view is held at one Location only (the auditor's case)", () => {
  const RANGE = 'from=2026-12-01&to=2026-12-01';
  it('a lead of a Contact of that Location is under its option; one of another Location and one of no Location are in the held row; the audit counts the first', async () => {
    const S = await biz('held-scope');
    at('2026-12-08T10:00:00Z');
    const heldAt1 = await lead(S, { name: 'Scope Held One', option: S.opt.Spring, contactLocation: S.l1 });
    const heldAt2 = await lead(S, { name: 'Scope Held Two', option: S.opt.Spring, contactLocation: S.l2 });
    const heldNone = await lead(S, { name: 'Scope Held None', option: S.opt.Spring, contactLocation: null });
    await lead(S, { name: 'Scope Plain', option: S.opt.Spring }); // the control: not held
    for (const h of [heldAt1, heldAt2, heldNone])
      await run(S.tenant, (c) =>
        placeContactHold(c as ContactCtx, h.contactId, { reason: 'dispute', reviewOn: '2027-06-01' }),
      );
    await drain();

    // reports.view for the whole business, retention_hold.view at the first Location only
    const partial = await member(S.tenant, ['reports.view']);
    await grantPermissions(
      t.db,
      S.tenant.tenantId,
      { kind: 'membership', id: membershipByCookie.get(partial) as string },
      ['retention_hold.view'],
      S.l1,
    );
    const r = await campaigns(partial, S.field.id, RANGE);
    expect(five(r.total)).toEqual([4, 0, 0, 0, 0]);
    expect(five(optionRow(S, r, 'Spring'))).toEqual([2, 0, 0, 0, 0]); // the plain lead and the one held at the first Location
    const held = r.data.filter((d: Json) => d.kind === 'held');
    expect(held).toHaveLength(1);
    expect(five(held[0])).toEqual([2, 0, 0, 0, 0]); // the other Location's Contact and the Contact with no Location
    expect(five(rowOf(r, 'no_value'))).toEqual([0, 0, 0, 0, 0]);
    expect(five(rowOf(r, 'not_mapped'))).toEqual([0, 0, 0, 0, 0]);
    // the audit row counts only the held lead this viewer was allowed to see
    const audit = await q<{ data: Json }>(
      S.tenant,
      sql`select data from platform.audit_log
           where actor_id = ${membershipByCookie.get(partial) as string} and action = 'inquiry.held_breakdown_read'`,
    );
    expect(audit.map((a) => a.data)).toEqual([{ field_id: S.field.id, held_count: 1 }]);

    // the controls: a holder everywhere sees all three under the option; a viewer with no hold right sees all three in the held row
    const holder = await member(S.tenant, ['reports.view', 'retention_hold.view']);
    const all = await campaigns(holder, S.field.id, RANGE);
    expect(five(optionRow(S, all, 'Spring'))).toEqual([4, 0, 0, 0, 0]);
    expect(all.data.filter((d: Json) => d.kind === 'held' && d.leads > 0)).toEqual([]);
    const none = await campaigns(await member(S.tenant, ['reports.view']), S.field.id, RANGE);
    expect(five(optionRow(S, none, 'Spring'))).toEqual([1, 0, 0, 0, 0]);
    expect(five(rowOf(none, 'held'))).toEqual([3, 0, 0, 0, 0]);
  });
});
