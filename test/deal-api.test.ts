// Deal API (M1-14; PADR-013, 014 amendments A and B, 036, 040): Deals over HTTP with ETag and If-Match (428/412),
// idempotent creates, writes answering {id, version} only, close/reopen, parties and subject links (deals.manage),
// the four new problem codes (deal_party_is_primary 422, subject_type_unknown 404, subject_not_found 404,
// deal_closed 409), a held primary Contact's Deal 404 without retention_hold.view and an audited holder read, a held
// party Contact left out of the party list, merged Contacts 301 and the primary re-pointed by the merge route,
// erased 410 then 404, Location scope, the contract schemas, and another tenant's records answering byte-identical to
// unknown or malformed ids on every route. Synthetic data only.
//
// Written from the spec (scratchpad m1-14-spec.md) before the code. Assumed beyond the spec: request bodies in
// snake_case (inquiry_id, location_id, amount_minor, currency, assignee_membership_id; close {outcome, lost_reason};
// party {contact_id | company_id, role, visibility}; subject {subject_type, subject_id, role}); list bodies
// { data, next_cursor? } with each party/link carrying its id; registerDealRoutes(app, pipeline, { clock, registry,
// permissions }); party/subject POST answer 200 or 201, DELETE 200 or 204. Response schemas are taken from the
// operation in api/openapi.yaml, so the schema names are the builder's choice.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  companyErasureHook,
  companyMergeMover,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../src/modules/company/index.ts';
import {
  contactErasureKind,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import {
  type DealCtx,
  dealErasureHook,
  dealMergeMover,
  registerDealPermissions,
  registerDealRoutes,
  registerSubjectValidator,
} from '../src/modules/deal/index.ts';
import {
  inquiryErasureHook,
  makeInquiryMergeMover,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  REPORTING_POOL,
  type Reporting,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  capture,
  grantPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

declare global {
  interface Response {
    // biome-ignore lint/suspicious/noExplicitAny: test responses are read as loose JSON
    json(): Promise<any>;
  }
}

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
type T = typeof A;
let manager: string; // everything, retention_hold.view included
let viewer: string; // deals.view + contacts, no retention_hold.view
let noDeals: string; // contacts + inquiries only
let cookieB: string;
let reporting: Reporting;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerDealPermissions(
  registerInquiryPermissions(registerCompanyPermissions(registerContactPermissions(platformPermissions()))),
);
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const RETENTION = ['retention.manage', 'retention_hold.view'];
const INQUIRIES = ['inquiries.view', 'inquiries.manage', 'inquiry_settings.manage'];
const COMPANIES = ['companies.view', 'companies.manage'];
const DEALS = ['deals.view', 'deals.manage'];
const NEW_CODES = {
  deal_party_is_primary: 422,
  subject_type_unknown: 404,
  subject_not_found: 404,
  deal_closed: 409,
} as const;

// a throwaway subject type for this file: "a Contact row the caller's tenant can see" (RLS hides another tenant's)
const SUBJECT = 'test.deal_api_subject';
registerSubjectValidator(SUBJECT, async (c: DealCtx, subjectId: string) => {
  const r = await sql<{
    one: number;
  }>`select 1 as one from contact.contact where id = ${subjectId}::uuid`.execute(c.tx.db);
  return r.rows.length > 0;
});

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  // biome-ignore lint/suspicious/noExplicitAny: the contract is read as loose YAML
  paths: Record<string, Record<string, any>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const check = (schema: unknown, value: unknown, label: string) => {
  expect(schema, label).toBeDefined();
  const v = ajv.compile({ ...(schema as object), components: spec.components });
  if (!v(value)) throw new Error(`${label}: ${JSON.stringify(v.errors)}`);
};
const validate = (name: string, value: unknown) =>
  check(spec.components.schemas[name], value, `schema ${name}`);
/** validates a body against the response schema the contract gives for that operation */
const validateOp = (path: string, method: string, status: number, value: unknown) =>
  check(
    spec.paths[path]?.[method]?.responses?.[String(status)]?.content?.['application/json']?.schema,
    value,
    `${method.toUpperCase()} ${path} ${status}`,
  );

async function member(tenantId: string, perms: string[], locationId?: string): Promise<string> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const membershipId = await t.db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
    return makeSession(t.db, tenantId, membershipId, api.clock.now(), []);
  }
  return makeSession(t.db, tenantId, membershipId, api.clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(contactErasureKind(t.db));
  reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerMergeRoutes(server.app, server.pipeline, {
        clock,
        registry,
        // as src/app/main.ts: no Deal code is needed for the primary Contact (the key cascades); the Deal mover
        // moves party rows only
        mergeMovers: [companyMergeMover, makeInquiryMergeMover({ bus, reporting }), dealMergeMover],
      });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [companyErasureHook, inquiryErasureHook, dealErasureHook],
        bus,
        reporting,
      } as never);
      registerCompanyRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
      registerDealRoutes(server.app, server.pipeline, { clock, registry, permissions } as never);
    },
  });
  A = await makeTenant(t.db, 'Deal API A', 'AE');
  B = await makeTenant(t.db, 'Deal API B', 'IN');
  const all = [...CONTACTS, ...RETENTION, ...COMPANIES, ...INQUIRIES, ...DEALS];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  viewer = await member(A.tenantId, [...CONTACTS, ...COMPANIES, 'inquiries.view', 'deals.view']);
  noDeals = await member(A.tenantId, [...CONTACTS, ...INQUIRIES]);
  cookieB = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, api.clock.now(), all);
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const url = (path: string) => `${api.base}${path}`;
const send = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const post = (cookie: string, path: string, body: unknown = {}) => send('POST', cookie, path, body);
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const contact = async (tenant: T, name: string, cookie = manager, locationId = tenant.locationIds[0]) => {
  const res = await post(cookie, '/v1/contacts', { name, location_id: locationId });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const inquiry = async (
  tenant: T,
  contactId: string,
  cookie = manager,
  locationId = tenant.locationIds[0],
) => {
  const res = await post(cookie, '/v1/inquiries', { contact_id: contactId, location_id: locationId });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const deal = async (inquiryId: string, cookie = manager, extra: Record<string, unknown> = {}) => {
  const res = await post(cookie, '/v1/deals', {
    inquiry_id: inquiryId,
    amount_minor: 300_000,
    currency: 'AED',
    ...extra,
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
/** a Contact, an Inquiry of theirs and a Deal on it */
const dealOf = async (tenant: T, name: string, cookie = manager) => {
  const p = await contact(tenant, name, cookie);
  const i = await inquiry(tenant, p, cookie);
  const d = await deal(i, cookie);
  return { p, i, d };
};
const partiesOf = async (cookie: string, dealId: string) => {
  const res = await read(cookie, `/v1/deals/${dealId}/parties`);
  expect(res.status).toBe(200);
  const body = await res.json();
  validateOp('/v1/deals/{id}/parties', 'get', 200, body);
  return body.data as {
    id: string;
    contact_id: string | null;
    company_id: string | null;
    role: string;
    visibility: string;
  }[];
};
/** asserts a problem response: status, code, and the contract's Problem schema */
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
};
const writeShape = async (res: Response) => {
  const body = await res.json();
  expect(Object.keys(body).sort(), JSON.stringify(body)).toEqual(['id', 'version']);
  return body as { id: string; version: number };
};
const hold = async (contactId: string) =>
  expect(
    (
      await post(manager, `/v1/contacts/${contactId}/retention-hold`, {
        reason: 'dispute',
        review_on: '2027-06-01',
      })
    ).status,
  ).toBe(201);
const poolB = () =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'deal-api-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'deal-api-d' });
async function drain(): Promise<void> {
  for (let round = 0; round < 50; round++) {
    let n = 0;
    for (const p of [poolB, poolD])
      for (let i = 0; i < 500; i++) {
        const got = await p().runOnce();
        if (got.length === 0) break;
        n += got.length;
      }
    if (n === 0) return;
  }
  throw new Error('queues did not settle');
}

describe('the contract lists the new problem codes', () => {
  it('each new code is in the problem registry with its status and in the Problem.code enum of api/openapi.yaml', () => {
    const text = readFileSync('api/openapi.yaml', 'utf8');
    for (const [code, status] of Object.entries(NEW_CODES)) {
      expect(PROBLEMS[code as keyof typeof PROBLEMS]?.status, code).toBe(status);
      expect(text, code).toMatch(new RegExp(`^\\s+- ${code}$`, 'm'));
    }
    for (const path of [
      '/v1/deals',
      '/v1/deals/{id}',
      '/v1/deals/{id}/close',
      '/v1/deals/{id}/reopen',
      '/v1/deals/{id}/parties',
      '/v1/deals/{id}/parties/{partyId}',
      '/v1/deals/{id}/subjects',
      '/v1/deals/{id}/subjects/{linkId}',
      '/v1/contacts/{id}/deals',
    ])
      expect(spec.paths[path], path).toBeDefined();
  });
});

describe('Deals over HTTP', () => {
  it('creates (idempotent replay, {id, version}), reads with an ETag, changes with If-Match (428/412), lists by filter and by Contact', async () => {
    const p = await contact(A, 'Http Deal Lead Pembrask');
    const i = await inquiry(A, p);
    const key = uuidv7();
    const create = () =>
      fetch(url('/v1/deals'), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify({ inquiry_id: i, amount_minor: 725_000, currency: 'AED' }),
      });
    const created = await create();
    expect(created.status).toBe(201);
    const w = await writeShape(created);
    expect(w.version).toBe(1);
    expect(created.headers.get('location')).toBe(`/v1/deals/${w.id}`);
    const replay = await create();
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(w);

    const path = `/v1/deals/${w.id}`;
    const got = await read(viewer, path);
    expect(got.status).toBe(200);
    expect(got.headers.get('etag')).toBe('"1"');
    const body = await got.json();
    validate('Deal', body);
    expect(body).toMatchObject({
      id: w.id,
      inquiry_id: i,
      primary_contact_id: p,
      location_id: A.locationIds[0],
      currency: 'AED',
      outcome: 'open',
      closed_at: null,
      version: 1,
    });
    expect(Number(body.amount_minor)).toBe(725_000);
    expect(JSON.stringify(body)).not.toContain('Pembrask');

    expect((await send('PATCH', manager, path, { amount_minor: 1 })).status).toBe(428);
    const stale = await send('PATCH', manager, path, { amount_minor: 1 }, { 'if-match': '"9"' });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"1"');
    const ok = await send('PATCH', manager, path, { amount_minor: 800_000 }, { 'if-match': '"1"' });
    expect(ok.status).toBe(200);
    expect(await writeShape(ok)).toEqual({ id: w.id, version: 2 });
    // the Inquiry, the primary Contact and the outcome are never PATCHable
    const other = await contact(A, 'Http Deal Sneaky Other');
    for (const sneaky of [
      { primary_contact_id: other },
      { inquiry_id: await inquiry(A, other) },
      { outcome: 'won' },
      { closed_at: '2026-11-09T08:00:00Z' },
    ])
      expect(
        (await send('PATCH', manager, path, sneaky, { 'if-match': '"2"' })).status,
        JSON.stringify(sneaky),
      ).toBe(400);
    const after = await (await read(viewer, path)).json();
    expect(after).toMatchObject({ primary_contact_id: p, version: 2 });

    const list = await (await read(viewer, '/v1/deals?limit=200')).json();
    validate('DealPage', list);
    expect(list.data.map((d: { id: string }) => d.id)).toContain(w.id);
    const ofContact = await read(viewer, `/v1/contacts/${p}/deals`);
    expect(ofContact.status).toBe(200);
    const ofBody = await ofContact.json();
    validateOp('/v1/contacts/{id}/deals', 'get', 200, ofBody);
    expect(ofBody.data.map((d: { id: string }) => d.id)).toEqual([w.id]);
    // a bad body is 400
    expect(
      (await post(manager, '/v1/deals', { inquiry_id: i, amount_minor: -1, currency: 'AED' })).status,
    ).toBe(400);
    expect(
      (await post(manager, '/v1/deals', { inquiry_id: i, amount_minor: 1, currency: 'aed' })).status,
    ).toBe(400);
    expect((await post(manager, '/v1/deals', { amount_minor: 1, currency: 'AED' })).status).toBe(400);
  });

  it('close and reopen answer {id, version}; closing twice is 409 deal_closed; lost needs a reason code', async () => {
    const { d } = await dealOf(A, 'Http Close Lead');
    const won = await post(manager, `/v1/deals/${d}/close`, { outcome: 'won' });
    expect(won.status).toBe(200);
    expect(await writeShape(won)).toEqual({ id: d, version: 2 });
    await problem(await post(manager, `/v1/deals/${d}/close`, { outcome: 'won' }), 'deal_closed');
    expect((await (await read(viewer, `/v1/deals/${d}`)).json()).outcome).toBe('won');
    const reopened = await post(manager, `/v1/deals/${d}/reopen`);
    expect(reopened.status).toBe(200);
    expect(await writeShape(reopened)).toEqual({ id: d, version: 3 });
    expect([400, 422]).toContain((await post(manager, `/v1/deals/${d}/close`, { outcome: 'lost' })).status);
    expect(
      (await post(manager, `/v1/deals/${d}/close`, { outcome: 'lost', lost_reason: 'Not A Code' })).status,
    ).toBe(400);
    expect(
      (await post(manager, `/v1/deals/${d}/close`, { outcome: 'lost', lost_reason: 'price' })).status,
    ).toBe(200);
    expect(await (await read(viewer, `/v1/deals/${d}`)).json()).toMatchObject({
      outcome: 'lost',
      lost_reason: 'price',
      version: 4,
    });
    // a closed Deal's parties and subjects are read-only
    const g = await contact(A, 'Http Closed Guardian');
    await problem(
      await post(manager, `/v1/deals/${d}/parties`, { contact_id: g, role: 'guardian' }),
      'deal_closed',
    );
    await problem(
      await post(manager, `/v1/deals/${d}/subjects`, {
        subject_type: SUBJECT,
        subject_id: g,
        role: 'subject',
      }),
      'deal_closed',
    );
  });

  it('needs deals.manage to change (parties and subject links included), deals.view to read; unknown or malformed ids are 404', async () => {
    const { p, i, d } = await dealOf(A, 'Http Perm Lead');
    const g = await contact(A, 'Http Perm Guardian');
    expect(
      (await post(viewer, '/v1/deals', { inquiry_id: i, amount_minor: 1, currency: 'AED' })).status,
    ).toBe(403);
    expect(
      (await send('PATCH', viewer, `/v1/deals/${d}`, { amount_minor: 1 }, { 'if-match': '"1"' })).status,
    ).toBe(403);
    expect((await post(viewer, `/v1/deals/${d}/close`, { outcome: 'won' })).status).toBe(403);
    expect((await post(viewer, `/v1/deals/${d}/reopen`)).status).toBe(403);
    expect((await post(viewer, `/v1/deals/${d}/parties`, { contact_id: g, role: 'guardian' })).status).toBe(
      403,
    );
    expect(
      (
        await post(viewer, `/v1/deals/${d}/subjects`, {
          subject_type: SUBJECT,
          subject_id: g,
          role: 'subject',
        })
      ).status,
    ).toBe(403);
    expect((await read(viewer, `/v1/deals/${d}/parties`)).status).toBe(200);
    for (const path of [`/v1/deals/${d}`, '/v1/deals', `/v1/deals/${d}/parties`, `/v1/contacts/${p}/deals`])
      expect((await read(noDeals, path)).status, path).toBe(403);
    const unknown = await capture(url(`/v1/deals/${uuidv7()}`), withSession(manager));
    const malformed = await capture(url('/v1/deals/not-a-uuid'), withSession(manager));
    expect(unknown.status).toBe(404);
    expect(stable(malformed)).toEqual(stable(unknown));
  });
});

describe('parties and subject links over HTTP', () => {
  it('adds a Contact and a Company party ({id, version} only); the primary is 422 deal_party_is_primary; an archived Company is 409; re-adding changes visibility; DELETE removes', async () => {
    const { p, d } = await dealOf(A, 'Http Party Lead');
    const g = await contact(A, 'Http Party Guardian Trellisane');
    const co = await (await post(manager, '/v1/companies', { name: 'Http Party Insurer Co' })).json();
    const added = await post(manager, `/v1/deals/${d}/parties`, { contact_id: g, role: 'guardian' });
    expect([200, 201]).toContain(added.status);
    const w = await writeShape(added);
    expect(JSON.stringify(w)).not.toMatch(/guardian|Trellisane/);
    expect([200, 201]).toContain(
      (
        await post(manager, `/v1/deals/${d}/parties`, {
          company_id: co.id,
          role: 'insurer',
          visibility: 'own_data_only',
        })
      ).status,
    );
    await problem(
      await post(manager, `/v1/deals/${d}/parties`, { contact_id: p, role: 'payer' }),
      'deal_party_is_primary',
    );
    const archived = await (await post(manager, '/v1/companies', { name: 'Http Party Archived Co' })).json();
    expect(
      (
        await send(
          'PATCH',
          manager,
          `/v1/companies/${archived.id}`,
          { archived: true },
          { 'if-match': '"1"' },
        )
      ).status,
    ).toBe(200);
    await problem(
      await post(manager, `/v1/deals/${d}/parties`, { company_id: archived.id, role: 'insurer' }),
      'company_archived',
    );
    expect(
      (
        await post(manager, `/v1/deals/${d}/parties`, {
          contact_id: g,
          role: 'guardian',
          visibility: 'financial_summary',
        })
      ).status,
    ).toBe(400);
    expect(
      (await post(manager, `/v1/deals/${d}/parties`, { contact_id: g, company_id: co.id, role: 'x' })).status,
    ).toBe(400);
    expect([200, 201]).toContain(
      (
        await post(manager, `/v1/deals/${d}/parties`, {
          contact_id: g,
          role: 'guardian',
          visibility: 'own_data_only',
        })
      ).status,
    );
    const list = await partiesOf(viewer, d);
    expect(
      list.map(({ contact_id, company_id, role, visibility }) => ({
        contact_id,
        company_id,
        role,
        visibility,
      })),
    ).toEqual(
      expect.arrayContaining([
        { contact_id: g, company_id: null, role: 'guardian', visibility: 'own_data_only' },
        { contact_id: null, company_id: co.id, role: 'insurer', visibility: 'own_data_only' },
      ]),
    );
    expect(list).toHaveLength(2);
    const gp = list.find((x) => x.contact_id === g)?.id as string;
    expect([200, 204]).toContain((await send('DELETE', manager, `/v1/deals/${d}/parties/${gp}`)).status);
    expect((await partiesOf(viewer, d)).map((x) => x.company_id)).toEqual([co.id]);
    expect((await send('DELETE', manager, `/v1/deals/${d}/parties/${gp}`)).status).toBe(404);
  });

  it('subject links: an unregistered type is 404 subject_type_unknown; a wrong tenant’s subject answers byte-identical to an unknown one (subject_not_found); DELETE removes', async () => {
    const { d } = await dealOf(A, 'Http Subject Lead');
    const mine = await contact(A, 'Http Subject Own');
    const theirs = await contact(B, 'Http Subject Foreign', cookieB);
    await problem(
      await post(manager, `/v1/deals/${d}/subjects`, {
        subject_type: 'test.never_registered',
        subject_id: mine,
        role: 'subject',
      }),
      'subject_type_unknown',
    );
    const added = await post(manager, `/v1/deals/${d}/subjects`, {
      subject_type: SUBJECT,
      subject_id: mine,
      role: 'subject',
    });
    expect([200, 201]).toContain(added.status);
    await writeShape(added);
    const init = (subjectId: string) => ({
      method: 'POST',
      ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
      body: JSON.stringify({ subject_type: SUBJECT, subject_id: subjectId, role: 'subject' }),
    });
    const foreign = await capture(url(`/v1/deals/${d}/subjects`), init(theirs));
    const unknown = await capture(url(`/v1/deals/${d}/subjects`), init(uuidv7()));
    expect(foreign.status).toBe(404);
    expect(JSON.parse(foreign.body).code).toBe('subject_not_found');
    expect(stable(foreign)).toEqual(stable(unknown));
    const res = await read(viewer, `/v1/deals/${d}/subjects`);
    expect(res.status).toBe(200);
    const body = await res.json();
    validateOp('/v1/deals/{id}/subjects', 'get', 200, body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({ subject_type: SUBJECT, subject_id: mine, role: 'subject' });
    const linkId = body.data[0].id as string;
    expect([200, 204]).toContain((await send('DELETE', manager, `/v1/deals/${d}/subjects/${linkId}`)).status);
    expect((await (await read(viewer, `/v1/deals/${d}/subjects`)).json()).data).toEqual([]);
  });
});

describe('merged, held and Location-scoped Contacts', () => {
  it('the merge route re-points the Deal’s primary Contact; the loser’s Deal list answers 301 to the survivor; a party on the loser moves', async () => {
    const dup = await dealOf(A, 'Http Merge Dup Lead');
    const keep = await dealOf(A, 'Http Merge Keep Lead');
    const g = await contact(A, 'Http Merge Guardian Dup');
    const g2 = await contact(A, 'Http Merge Guardian Keep');
    expect([200, 201]).toContain(
      (await post(manager, `/v1/deals/${keep.d}/parties`, { contact_id: g, role: 'guardian' })).status,
    );
    const prop = await (await post(manager, '/v1/contact-merges', { loser_id: g, survivor_id: g2 })).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    expect((await partiesOf(manager, keep.d)).map((x) => x.contact_id)).toEqual([g2]);

    const prop2 = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup.p, survivor_id: keep.p })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop2.id}/confirm`)).status).toBe(200);
    expect((await (await read(manager, `/v1/deals/${dup.d}`)).json()).primary_contact_id).toBe(keep.p);
    const old = await read(manager, `/v1/contacts/${dup.p}/deals`);
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe(`/v1/contacts/${keep.p}/deals`);
    const ofKeep = await (await read(manager, `/v1/contacts/${keep.p}/deals`)).json();
    expect(ofKeep.data.map((x: { id: string }) => x.id).sort()).toEqual([dup.d, keep.d].sort());
    // a party naming the merged-away Contact is 409
    const { d } = await dealOf(A, 'Http Merge Late Lead');
    expect((await post(manager, `/v1/deals/${d}/parties`, { contact_id: g, role: 'guardian' })).status).toBe(
      409,
    );
  });

  it('a held primary Contact’s Deal is 404 without retention_hold.view (like an unknown one); a holder reads it and the read is audited', async () => {
    const { p, d } = await dealOf(A, 'Http Held Deal Lead');
    await hold(p);
    const hidden = await capture(url(`/v1/deals/${d}`), withSession(viewer));
    const unknown = await capture(url(`/v1/deals/${uuidv7()}`), withSession(viewer));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    for (const path of [`/v1/deals/${d}/parties`, `/v1/deals/${d}/subjects`, `/v1/contacts/${p}/deals`])
      expect((await read(viewer, path)).status, path).toBe(404);
    const list = await (await read(viewer, '/v1/deals?limit=200')).json();
    expect(list.data.map((x: { id: string }) => x.id)).not.toContain(d);
    const heldReads = async () =>
      (
        await t.db.withTenant(A.tenantId, (tx) =>
          sql<{ n: number }>`select count(*)::int as n from platform.audit_log
            where action = 'deal.held_read' and entity_id = ${d}`.execute(tx.db),
        )
      ).rows[0]?.n ?? 0;
    const before = await heldReads();
    expect((await read(manager, `/v1/deals/${d}`)).status).toBe(200);
    expect(await heldReads()).toBeGreaterThan(before);
  });

  it('a held party Contact is left out of the party list for a non-holder; a holder sees it', async () => {
    const { d } = await dealOf(A, 'Http Held Party Lead');
    const heldG = await contact(A, 'Http Held Party Guardian');
    const openG = await contact(A, 'Http Open Party Payer');
    for (const [c, role] of [
      [heldG, 'guardian'],
      [openG, 'payer'],
    ])
      expect([200, 201]).toContain(
        (await post(manager, `/v1/deals/${d}/parties`, { contact_id: c, role })).status,
      );
    await hold(heldG);
    expect((await partiesOf(viewer, d)).map((x) => x.contact_id)).toEqual([openG]);
    expect((await partiesOf(manager, d)).map((x) => x.contact_id).sort()).toEqual([heldG, openG].sort());
  });

  it('a caller limited to one Location cannot see, list or change a Deal of another Location', async () => {
    const loc2 = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({
          name: 'Deal second place',
          country_code: 'AE',
          time_zone: 'Asia/Dubai',
          phone_country: 'AE',
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const here = (await dealOf(A, 'Scope Deal Here')).d;
    const thereContact = await contact(A, 'Scope Deal There', manager, loc2.id);
    const there = await deal(await inquiry(A, thereContact, manager, loc2.id));
    expect((await (await read(manager, `/v1/deals/${there}`)).json()).location_id).toBe(loc2.id);
    const limited = await member(A.tenantId, [...CONTACTS, 'inquiries.view', ...DEALS], A.locationIds[0]);
    const ids = (await (await read(limited, '/v1/deals?limit=200')).json()).data.map(
      (x: { id: string }) => x.id,
    );
    expect(ids).toContain(here);
    expect(ids).not.toContain(there);
    const hidden = await capture(url(`/v1/deals/${there}`), withSession(limited));
    const unknown = await capture(url(`/v1/deals/${uuidv7()}`), withSession(limited));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    expect((await post(limited, `/v1/deals/${there}/close`, { outcome: 'won' })).status).toBe(404);
    expect((await (await read(manager, `/v1/deals/${there}`)).json()).outcome).toBe('open');
    // moving a Deal into a Location the caller may not see is refused too
    expect(
      (await send('PATCH', limited, `/v1/deals/${here}`, { location_id: loc2.id }, { 'if-match': '"1"' }))
        .status,
    ).not.toBe(200);
  });
});

describe('isolation', () => {
  it("another tenant's Deal, party, subject link and Contact answer like unknown ones on every route; B's own work", async () => {
    const { p, d } = await dealOf(A, 'Http Foreign Deal Lead');
    const g = await contact(A, 'Http Foreign Guardian');
    expect([200, 201]).toContain(
      (await post(manager, `/v1/deals/${d}/parties`, { contact_id: g, role: 'guardian' })).status,
    );
    expect([200, 201]).toContain(
      (
        await post(manager, `/v1/deals/${d}/subjects`, {
          subject_type: SUBJECT,
          subject_id: g,
          role: 'subject',
        })
      ).status,
    );
    const partyId = (await partiesOf(manager, d))[0]?.id as string;
    // A's own party and link writes count as changes; capture the Deal after them
    const aBefore = await (await read(manager, `/v1/deals/${d}`)).json();
    const linkId = (await (await read(manager, `/v1/deals/${d}/subjects`)).json()).data[0].id as string;
    // B's own Deal works on the same routes (the 404s below cannot come from a broken route)
    const b = await dealOf(B, 'Http Own B Deal Lead', cookieB);
    for (const path of [
      `/v1/deals/${b.d}`,
      `/v1/deals/${b.d}/parties`,
      `/v1/deals/${b.d}/subjects`,
      `/v1/contacts/${b.p}/deals`,
    ])
      expect((await read(cookieB, path)).status, path).toBe(200);
    const bg = await contact(B, 'Http Own B Guardian', cookieB);

    const cases: [string, string, unknown?][] = [
      ['GET', `/v1/deals/${d}`],
      ['PATCH', `/v1/deals/${d}`, { amount_minor: 1 }],
      ['POST', `/v1/deals/${d}/close`, { outcome: 'won' }],
      ['POST', `/v1/deals/${d}/reopen`, {}],
      ['GET', `/v1/deals/${d}/parties`],
      ['POST', `/v1/deals/${d}/parties`, { contact_id: bg, role: 'payer' }],
      ['DELETE', `/v1/deals/${d}/parties/${partyId}`],
      ['GET', `/v1/deals/${d}/subjects`],
      ['POST', `/v1/deals/${d}/subjects`, { subject_type: SUBJECT, subject_id: bg, role: 'subject' }],
      ['DELETE', `/v1/deals/${d}/subjects/${linkId}`],
      ['GET', `/v1/contacts/${p}/deals`],
    ];
    const ids = [d, p, partyId, linkId];
    for (const [method, path, body] of cases) {
      const init = () => ({
        method,
        ...withSession(cookieB, {
          ...(body ? { 'content-type': 'application/json' } : {}),
          'idempotency-key': uuidv7(),
          'if-match': '"1"',
        }),
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const foreign = await capture(url(path), init());
      const unknownPath = ids.reduce((acc, x) => acc.replaceAll(x, uuidv7()), path);
      const unknown = await capture(url(unknownPath), init());
      const malformedPath = path.replace(/[0-9a-f-]{36}/, 'not-a-uuid');
      const malformed = await capture(url(malformedPath), init());
      expect(foreign.status, `${method} ${path}`).toBe(404);
      expect(stable(foreign), `${method} ${path}`).toEqual(stable(unknown));
      expect(stable(malformed), `${method} ${malformedPath}`).toEqual(stable(unknown));
    }
    // a party on B's own Deal naming A's party id (DELETE) or A's Contact (POST) answers like an unknown one
    const delForeign = await capture(url(`/v1/deals/${b.d}/parties/${partyId}`), {
      method: 'DELETE',
      ...withSession(cookieB, { 'idempotency-key': uuidv7() }),
    });
    const delUnknown = await capture(url(`/v1/deals/${b.d}/parties/${uuidv7()}`), {
      method: 'DELETE',
      ...withSession(cookieB, { 'idempotency-key': uuidv7() }),
    });
    expect(delForeign.status).toBe(404);
    expect(stable(delForeign)).toEqual(stable(delUnknown));
    const whole = async (res: Response) =>
      stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
    const partyForeign = await post(cookieB, `/v1/deals/${b.d}/parties`, { contact_id: g, role: 'payer' });
    const partyUnknown = await post(cookieB, `/v1/deals/${b.d}/parties`, {
      contact_id: uuidv7(),
      role: 'payer',
    });
    expect(partyForeign.status).toBe(404);
    expect(await whole(partyForeign)).toEqual(await whole(partyUnknown));
    // B cannot open a Deal on A's Inquiry (same answer as an unknown Inquiry); B's list holds only B's
    const aInquiry = (await (await read(manager, `/v1/deals/${d}`)).json()).inquiry_id as string;
    const openForeign = await post(cookieB, '/v1/deals', {
      inquiry_id: aInquiry,
      amount_minor: 1,
      currency: 'INR',
    });
    const openUnknown = await post(cookieB, '/v1/deals', {
      inquiry_id: uuidv7(),
      amount_minor: 1,
      currency: 'INR',
    });
    expect(openForeign.status).toBe(404);
    expect(await whole(openForeign)).toEqual(await whole(openUnknown));
    const listB = await (await read(cookieB, '/v1/deals?limit=200')).json();
    expect(listB.data.map((x: { id: string }) => x.id)).toEqual([b.d]);
    // A is unchanged
    expect(await (await read(manager, `/v1/deals/${d}`)).json()).toEqual(aBefore);
    expect(aBefore).toMatchObject({ outcome: 'open' });
    expect((await partiesOf(manager, d)).map((x) => x.contact_id)).toEqual([g]);
  });
});

describe('the erasure lag', () => {
  // last: the clock only moves forward
  it('an erased primary Contact answers 410 on its Deal list and on a new Deal, then 404 after the 35-day lag; an erased party Contact cannot be added; the Deal stays on the tombstone', async () => {
    const { p, i, d } = await dealOf(A, 'Http Erased Deal Lead');
    const gone = await contact(A, 'Http Erased Party Guardian');
    const { d: other } = await dealOf(A, 'Http Erased Other Lead');
    expect([200, 201]).toContain(
      (await post(manager, `/v1/deals/${other}/parties`, { contact_id: gone, role: 'guardian' })).status,
    );
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    expect((await post(manager, `/v1/contacts/${p}/erasure`)).status).toBe(202);
    await drain();
    expect(await partiesOf(manager, other)).toEqual([]);
    expect(
      (await post(manager, `/v1/deals/${other}/parties`, { contact_id: gone, role: 'guardian' })).status,
    ).toBe(410);
    expect((await read(manager, `/v1/contacts/${p}/deals`)).status).toBe(410);
    expect(
      (await post(manager, '/v1/deals', { inquiry_id: i, amount_minor: 1, currency: 'AED' })).status,
    ).toBe(410);
    const row = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ primary_contact_id: string }>`select primary_contact_id from deal.deal where id = ${d}`.execute(
        tx.db,
      ),
    );
    expect(row.rows).toEqual([{ primary_contact_id: p }]);
    api.clock.set(new Date(api.clock.now().getTime() + 36 * 86_400_000));
    const later = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      ...CONTACTS,
      ...RETENTION,
      ...INQUIRIES,
      ...DEALS,
    ]);
    expect((await read(later, `/v1/contacts/${p}/deals`)).status).toBe(404);
    expect((await post(later, '/v1/deals', { inquiry_id: i, amount_minor: 1, currency: 'AED' })).status).toBe(
      404,
    );
    expect(
      (await post(later, `/v1/deals/${other}/parties`, { contact_id: gone, role: 'guardian' })).status,
    ).toBe(404);
  });
});
