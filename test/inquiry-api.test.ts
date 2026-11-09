// Inquiry API (M1-11a; PADR-013, 018, 036, 040): CRUD with ETag and If-Match (428/412), idempotent creates and
// actions, stage moves and the eight new problem codes, settings (stages, lost reasons, sources) and Referrers,
// attribution and patient kind never writable, click ids and lead ids never returned, merged Contacts 301/409, erased
// 410 then 404, a held Contact's Inquiry 404 without retention_hold.view and an audited holder read, Location scope,
// the contract schemas, and another tenant's records answering byte-identical to unknown or malformed ids on every
// route. Synthetic data only.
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
  type ContactCtx,
  contactErasureKind,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  type InquiryCtx,
  inquiryErasureHook,
  makeInquiryMergeMover,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { createFieldDefinition } from '../src/platform/fields/index.ts';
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
let manager: string; // inquiries.manage + settings + contacts + retention
let viewer: string; // inquiries.view + contacts
let noInquiries: string; // contacts only
let cookieB: string;
let noHold: string; // inquiries.view + manage tenant-wide, without retention_hold.view
let reporting: Reporting;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerInquiryPermissions(
  registerCompanyPermissions(registerContactPermissions(platformPermissions())),
);
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const RETENTION = ['retention.manage', 'retention_hold.view'];
const INQUIRIES = ['inquiries.view', 'inquiries.manage', 'inquiry_settings.manage'];
const NEW_CODES = {
  inquiry_stage_retired: 409,
  lost_reason_required: 422,
  lost_reason_not_allowed: 422,
  referrer_is_self: 422,
  referrer_retired: 409,
  attendee_contact_mismatch: 422,
  attendee_already_linked: 409,
  stage_category_immutable: 422,
} as const;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  const ok = v(value);
  if (!ok) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
  return ok;
};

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
        // as src/app/main.ts: the Inquiry mover is built with the runtime's bus and reporting, so a merge refreshes
        // the rollup keys of the Referrers whose credit it moves
        mergeMovers: [companyMergeMover, makeInquiryMergeMover({ bus, reporting })],
      });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [companyErasureHook, inquiryErasureHook],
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
    },
  });
  A = await makeTenant(t.db, 'Inquiry API A', 'AE');
  B = await makeTenant(t.db, 'Inquiry API B', 'IN');
  const all = [...CONTACTS, ...RETENTION, 'companies.view', 'companies.manage', ...INQUIRIES];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  viewer = await member(A.tenantId, [...CONTACTS, 'inquiries.view']);
  noInquiries = await member(A.tenantId, CONTACTS);
  noHold = await member(A.tenantId, [...CONTACTS, 'inquiries.view', 'inquiries.manage']);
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
  extra: Record<string, unknown> = {},
) => {
  const res = await post(cookie, '/v1/inquiries', {
    contact_id: contactId,
    location_id: tenant.locationIds[0],
    ...extra,
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const stages = async (cookie = manager) => {
  const res = await read(cookie, '/v1/inquiry-stages');
  expect(res.status).toBe(200);
  const body = await res.json();
  return Object.fromEntries((body.data as { key: string; id: string }[]).map((s) => [s.key, s.id])) as Record<
    string,
    string
  >;
};
const lostReasons = async (cookie = manager) => {
  const body = await (await read(cookie, '/v1/inquiry-lost-reasons')).json();
  return Object.fromEntries((body.data as { key: string; id: string }[]).map((s) => [s.key, s.id])) as Record<
    string,
    string
  >;
};
/** asserts a problem response: status, code, and the contract's Problem schema */
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
};
const visit = (tenant: T, contactId: string, at: Date, locationId = tenant.locationIds[0] as string) =>
  t.db.withTenant(tenant.tenantId, async ({ db }) => {
    const svc = await db
      .insertInto('platform.booking_service')
      .values({ name: `Check-up ${uuidv7()}`, duration_minutes: 30 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const b = await db
      .insertInto('platform.booking')
      .values({
        location_id: locationId,
        service_id: svc.id,
        starts_at: at,
        ends_at: new Date(at.getTime() + 30 * 60_000),
        capacity: 1,
        cancel_reason: null,
        rebooked_booking_id: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const a = await db
      .insertInto('platform.booking_attendee')
      .values({
        booking_id: b.id,
        contact_id: contactId,
        status: 'booked',
        attended_at: null,
        overbook_reason: null,
        updated_at: at,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return a.id;
  });
const ctx = (tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    actor: { actorType: 'membership', actorId: A.adminMembershipId, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;

const poolB = () =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'inq-api-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'inq-api-d' });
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
/** referral_counts enquiries (new) of one Referrer in the current month at the first Location */
const referralEnquiries = async (referrerId: string) => {
  const r = await t.db.withTenant(A.tenantId, (tx) =>
    sql<{ values: { enquiries?: { new: number } } }>`select "values" from platform.rollup
      where kind = 'referral_counts' and period = '2026-11-01'::date and location_id = ${A.locationIds[0]}
        and dimension = ${referrerId}`.execute(tx.db),
  );
  return r.rows[0]?.values.enquiries?.new ?? 0;
};
/** every referrer id the caller may list (follows the cursor) */
const referrerIds = async (cookie: string) => {
  const out: string[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const res = await read(cookie, `/v1/referrers?limit=200${cursor ? `&cursor=${cursor}` : ''}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    out.push(...(body.data as { id: string }[]).map((x) => x.id));
    cursor = body.next_cursor;
    if (!cursor) break;
  }
  return out;
};
const heldReads = async (ids: string[]) =>
  (
    await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.audit_log
        where action = 'inquiry.held_read' and entity_id = any(${ids}::uuid[])`.execute(tx.db),
    )
  ).rows[0]?.n ?? 0;
/** Every row of every table in the database, as text, that contains one of the needles (case-insensitive). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  const tables = (
    await c.query<{ name: string }>(
      `select format('%I.%I', n.nspname, c.relname) as name
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
        order by 1`,
    )
  ).rows;
  const hits: Record<string, number> = {};
  for (const { name } of tables) {
    const r = await c.query<{ n: string }>(
      `select count(*)::text as n from ${name} x where ${needles.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
      needles.map((n) => n.toLowerCase()),
    );
    if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
  }
  return hits;
}

describe('the contract lists the new problem codes', () => {
  it('each new code is in the problem registry with its status and in the Problem.code enum of api/openapi.yaml', () => {
    const text = readFileSync('api/openapi.yaml', 'utf8');
    for (const [code, status] of Object.entries(NEW_CODES)) {
      expect(PROBLEMS[code as keyof typeof PROBLEMS]?.status, code).toBe(status);
      expect(text, code).toMatch(new RegExp(`^\\s+- ${code}$`, 'm'));
    }
  });
});

describe('Inquiries over HTTP', () => {
  it('creates (idempotent replay), reads with an ETag, changes with If-Match (428/412), lists and pages', async () => {
    const p = await contact(A, 'Http Lead Marrowind');
    const key = uuidv7();
    const body = { contact_id: p, location_id: A.locationIds[0], source_category: 'website' };
    const create = () =>
      fetch(url('/v1/inquiries'), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify(body),
      });
    const created = await create();
    expect(created.status).toBe(201);
    const w = await created.json();
    expect(created.headers.get('location')).toBe(`/v1/inquiries/${w.id}`);
    const replay = await create();
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(w);
    const ofContact = await (await read(viewer, `/v1/contacts/${p}/inquiries`)).json();
    expect(ofContact.data.map((i: { id: string }) => i.id)).toEqual([w.id]);

    const got = await read(viewer, `/v1/inquiries/${w.id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get('etag')).toBe('"1"');
    const inq = await got.json();
    validate('Inquiry', inq);
    expect(inq).toMatchObject({
      id: w.id,
      contact_id: p,
      location_id: A.locationIds[0],
      outcome: 'open',
      patient_kind: 'new',
      referrer_id: null,
      version: 1,
      first_touch: { provenance: 'captured', source_category: 'website' },
    });

    const path = `/v1/inquiries/${w.id}`;
    expect((await send('PATCH', manager, path, { assignee_membership_id: null })).status).toBe(428);
    const stale = await send('PATCH', manager, path, { assignee_membership_id: null }, { 'if-match': '"9"' });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"1"');
    const ok = await send(
      'PATCH',
      manager,
      path,
      { assignee_membership_id: A.adminMembershipId },
      { 'if-match': '"1"' },
    );
    expect(ok.status).toBe(200);
    const after = await (await read(viewer, path)).json();
    expect(after).toMatchObject({ assignee_membership_id: A.adminMembershipId, version: 2 });
    // attribution and patient kind are never writable
    for (const sneaky of [
      { patient_kind: 'existing' },
      { first_touch: { source_category: 'phone' } },
      { source_category: 'phone' },
      { stage_id: (await stages()).won },
      { referrer_id: uuidv7() },
    ])
      expect(
        (await send('PATCH', manager, path, sneaky, { 'if-match': '"2"' })).status,
        JSON.stringify(sneaky),
      ).toBe(400);
    expect(await (await read(viewer, path)).json()).toEqual(after);

    const list = await (await read(viewer, '/v1/inquiries?limit=200')).json();
    validate('InquiryPage', list);
    expect(list.data.map((i: { id: string }) => i.id)).toContain(w.id);
    const ids = async (q: string) =>
      ((await (await read(viewer, `/v1/inquiries?limit=200&${q}`)).json()).data as { id: string }[]).map(
        (i) => i.id,
      );
    expect(await ids('source_category=website')).toContain(w.id);
    expect(await ids('source_category=phone')).not.toContain(w.id);
    expect(await ids(`contact_id=${p}`)).toEqual([w.id]);
    expect(await ids('outcome=open')).toContain(w.id);
    expect(await ids('outcome=won')).not.toContain(w.id);

    await inquiry(A, p);
    const first = await (await read(viewer, `/v1/contacts/${p}/inquiries?limit=1`)).json();
    expect(first.data).toHaveLength(1);
    expect(first.next_cursor).not.toBeNull();
    const pagedList = await (await read(viewer, `/v1/inquiries?contact_id=${p}&limit=1`)).json();
    expect(pagedList.next_cursor).not.toBeNull();
    const second = await (
      await read(viewer, `/v1/inquiries?contact_id=${p}&limit=1&cursor=${pagedList.next_cursor}`)
    ).json();
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).not.toBe(pagedList.data[0].id);
  });

  it('needs inquiries.manage to change, inquiries.view to read, inquiry_settings.manage for settings; unknown or malformed ids are 404', async () => {
    const p = await contact(A, 'Http Perm Lead');
    const id = await inquiry(A, p);
    expect(
      (await post(viewer, '/v1/inquiries', { contact_id: p, location_id: A.locationIds[0] })).status,
    ).toBe(403);
    expect(
      (
        await send(
          'PATCH',
          viewer,
          `/v1/inquiries/${id}`,
          { assignee_membership_id: null },
          { 'if-match': '"1"' },
        )
      ).status,
    ).toBe(403);
    expect(
      (await post(viewer, `/v1/inquiries/${id}/stage`, { stage_id: (await stages()).contacted })).status,
    ).toBe(403);
    expect((await read(noInquiries, `/v1/inquiries/${id}`)).status).toBe(403);
    expect((await read(noInquiries, '/v1/inquiries')).status).toBe(403);
    expect(
      (
        await post(viewer, '/v1/inquiry-stages', {
          key: 'nope',
          label: 'Nope',
          category: 'open',
          position: 9,
        })
      ).status,
    ).toBe(403);
    const unknown = await capture(url(`/v1/inquiries/${uuidv7()}`), withSession(manager));
    const malformed = await capture(url('/v1/inquiries/not-a-uuid'), withSession(manager));
    expect(unknown.status).toBe(404);
    expect(stable(malformed)).toEqual(stable(unknown));
    expect((await post(manager, '/v1/inquiries', { contact_id: p })).status).toBe(400);
    expect(
      (
        await post(manager, '/v1/inquiries', {
          contact_id: p,
          location_id: A.locationIds[0],
          source_category: 'x',
        })
      ).status,
    ).toBe(400);
  });
});

describe('stages, Referrers, attendee links and the new problem codes', () => {
  it('moves stages and records history; lost needs a reason, won refuses one; a retired stage is refused; the category is immutable', async () => {
    const s = await stages();
    const r = await lostReasons();
    const p = await contact(A, 'Http Stage Lead');
    const id = await inquiry(A, p);
    await problem(
      await post(manager, `/v1/inquiries/${id}/stage`, { stage_id: s.lost }),
      'lost_reason_required',
    );
    await problem(
      await post(manager, `/v1/inquiries/${id}/stage`, { stage_id: s.won, lost_reason_id: r.price }),
      'lost_reason_not_allowed',
    );
    expect((await post(manager, `/v1/inquiries/${id}/stage`, { stage_id: s.won })).status).toBe(200);
    const lost = await post(manager, `/v1/inquiries/${id}/stage`, {
      stage_id: s.lost,
      lost_reason_id: r.price,
    });
    expect(lost.status).toBe(200);
    const now = await (await read(viewer, `/v1/inquiries/${id}`)).json();
    expect(now).toMatchObject({
      outcome: 'lost',
      outcome_reason: 'explicit',
      lost_reason_id: r.price,
      version: 3,
    });
    const history = await read(viewer, `/v1/inquiries/${id}/stage-history`);
    expect(history.status).toBe(200);
    const h = await history.json();
    expect(h.data.map((x: { to_stage_id: string }) => x.to_stage_id)).toEqual([s.won, s.lost]);

    // settings: a new stage, retired; then refused for moves
    const made = await post(manager, '/v1/inquiry-stages', {
      key: 'on_hold',
      label: 'On hold',
      category: 'open',
      position: 35,
    });
    expect(made.status).toBe(201);
    const stageId = (await made.json()).id as string;
    await problem(
      await send(
        'PATCH',
        manager,
        `/v1/inquiry-stages/${stageId}`,
        { category: 'won' },
        { 'if-match': '"1"' },
      ),
      'stage_category_immutable',
    );
    await t.db.withTenant(A.tenantId, (tx) =>
      sql`update inquiry.stage set retired_at = ${clock.now()} where id = ${stageId}`.execute(tx.db),
    );
    await problem(
      await post(manager, `/v1/inquiries/${id}/stage`, { stage_id: stageId }),
      'inquiry_stage_retired',
    );
    // lost reasons and sources have their settings routes too
    expect((await read(manager, '/v1/inquiry-sources')).status).toBe(200);
    expect(
      (await post(manager, '/v1/inquiry-lost-reasons', { key: 'moved_away', label: 'Moved away' })).status,
    ).toBe(201);
    expect((await post(manager, '/v1/inquiry-lost-reasons', { key: 'inactivity', label: 'X' })).status).toBe(
      400,
    );
  });

  it('Referrers: a Contact or a Company; self-referral 422, a retired Referrer 409; the change is recorded', async () => {
    const lead = await contact(A, 'Http Ref Lead');
    const friend = await contact(A, 'Http Ref Friend');
    const id = await inquiry(A, lead);
    const rf = await post(manager, '/v1/referrers', { contact_id: friend });
    expect(rf.status).toBe(201);
    const friendRef = (await rf.json()).id as string;
    const co = await (await post(manager, '/v1/companies', { name: 'Http Referring Co' })).json();
    expect((await post(manager, '/v1/referrers', { company_id: co.id })).status).toBe(201);
    expect((await post(manager, '/v1/referrers', { contact_id: friend, company_id: co.id })).status).toBe(
      400,
    );
    const set = await post(manager, `/v1/inquiries/${id}/referrer`, { referrer_id: friendRef });
    expect(set.status).toBe(200);
    expect((await (await read(viewer, `/v1/inquiries/${id}`)).json()).referrer_id).toBe(friendRef);
    const listed = await (await read(viewer, '/v1/referrers')).json();
    expect(listed.data.map((x: { id: string }) => x.id)).toContain(friendRef);

    const selfRef = (await (await post(manager, '/v1/referrers', { contact_id: lead })).json()).id as string;
    await problem(
      await post(manager, `/v1/inquiries/${id}/referrer`, { referrer_id: selfRef }),
      'referrer_is_self',
    );
    const retire = await send(
      'PATCH',
      manager,
      `/v1/referrers/${friendRef}`,
      { status: 'retired' },
      { 'if-match': '"1"' },
    );
    expect(retire.status).toBe(200);
    const other = await inquiry(A, await contact(A, 'Http Ref Other Lead'));
    await problem(
      await post(manager, `/v1/inquiries/${other}/referrer`, { referrer_id: friendRef }),
      'referrer_retired',
    );
    // clearing is allowed
    expect((await post(manager, `/v1/inquiries/${id}/referrer`, { referrer_id: null })).status).toBe(200);
  });

  it('attendee links: same Contact only (422), one Inquiry per attendee (409)', async () => {
    const p = await contact(A, 'Http Link Lead');
    const q = await contact(A, 'Http Link Stranger');
    const i1 = await inquiry(A, p);
    const i2 = await inquiry(A, p);
    const att = await visit(A, p, clock.now());
    const linked = await post(manager, `/v1/inquiries/${i1}/attendee-links`, {
      booking_attendee_id: att,
      method: 'exact',
    });
    expect([200, 201]).toContain(linked.status);
    await problem(
      await post(manager, `/v1/inquiries/${i2}/attendee-links`, {
        booking_attendee_id: att,
        method: 'exact',
      }),
      'attendee_already_linked',
    );
    const foreign = await visit(A, q, clock.now());
    await problem(
      await post(manager, `/v1/inquiries/${i1}/attendee-links`, {
        booking_attendee_id: foreign,
        method: 'exact',
      }),
      'attendee_contact_mismatch',
    );
    expect(
      (
        await post(manager, `/v1/inquiries/${i1}/attendee-links`, {
          booking_attendee_id: att,
          method: 'guess',
        })
      ).status,
    ).toBe(400);
  });
});

describe('identifiers never leave the database', () => {
  it('click ids, lead ids and raw source values are not in any response, and cannot be filtered on', async () => {
    const p = await contact(A, 'Http Secret Lead');
    const i = await t.db.withTenant(A.tenantId, (tx) =>
      createInquiry(ctx(tx), {
        contactId: p,
        locationId: A.locationIds[0] as string,
        sourceCategory: 'whatsapp_ad',
        campaignId: 'cmp_http_1',
        identifiers: {
          ctwaClid: 'ARAkHttpClidQ77',
          metaLeadId: 'lead44400077',
          waSourceUrl: 'https://example.com/ad/q77',
          waHeadline: 'Brightquell smile week',
          rawSourceValue: 'Brightquell raw',
        },
      }),
    );
    const bodies = [
      await (await read(manager, `/v1/inquiries/${i.id}`)).text(),
      await (await read(manager, '/v1/inquiries?limit=200')).text(),
      await (await read(manager, `/v1/contacts/${p}/inquiries`)).text(),
      await (await read(manager, `/v1/inquiries/${i.id}/stage-history`)).text(),
    ];
    expect(bodies[0]).toContain('cmp_http_1');
    for (const b of bodies)
      for (const secret of ['ARAkHttpClidQ77', 'lead44400077', 'q77', 'Brightquell'])
        expect(b).not.toContain(secret);
    // a filter on an identifier is refused or ignored, never applied
    const filtered = await read(manager, '/v1/inquiries?limit=200&ctwa_clid=ARAkHttpClidQ77');
    if (filtered.status === 200) {
      const data = (await filtered.json()).data as { id: string }[];
      expect(data.length).toBeGreaterThan(1); // not narrowed to the one Inquiry
    } else expect(filtered.status).toBe(400);
  });
});

describe('merged, held and Location-scoped Contacts', () => {
  it('a merged Contact’s Inquiry list answers 301 to the survivor and a create for it 409; the Inquiries move', async () => {
    const dup = await contact(A, 'Http Merge Dup Lead');
    const keep = await contact(A, 'Http Merge Keep Lead');
    const id = await inquiry(A, dup);
    const prop = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup, survivor_id: keep })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    const old = await read(manager, `/v1/contacts/${dup}/inquiries`);
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe(`/v1/contacts/${keep}/inquiries`);
    const refused = await post(manager, '/v1/inquiries', { contact_id: dup, location_id: A.locationIds[0] });
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe('record_merged');
    expect((await (await read(manager, `/v1/inquiries/${id}`)).json()).contact_id).toBe(keep);
  });

  it('a held Contact’s Inquiry is 404 without retention_hold.view (like an unknown one); a holder reads it and the read is audited', async () => {
    const p = await contact(A, 'Http Held Lead');
    const id = await inquiry(A, p);
    expect(
      (
        await post(manager, `/v1/contacts/${p}/retention-hold`, {
          reason: 'dispute',
          review_on: '2027-06-01',
        })
      ).status,
    ).toBe(201);
    const hidden = await capture(url(`/v1/inquiries/${id}`), withSession(viewer));
    const unknown = await capture(url(`/v1/inquiries/${uuidv7()}`), withSession(viewer));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    const list = await (await read(viewer, '/v1/inquiries?limit=200')).json();
    expect(list.data.map((i: { id: string }) => i.id)).not.toContain(id);
    expect((await read(viewer, `/v1/contacts/${p}/inquiries`)).status).toBe(404);
    const audits = () =>
      t.db.withTenant(A.tenantId, (tx) =>
        sql<{ action: string; data: unknown }>`select action, data from platform.audit_log
            where action in ('inquiry.held_read', 'contact.held_read') and entity_id in (${id}, ${p})`.execute(
          tx.db,
        ),
      );
    const before = (await audits()).rows.length;
    expect((await read(manager, `/v1/inquiries/${id}`)).status).toBe(200);
    const after = (await audits()).rows;
    expect(after.length).toBeGreaterThan(before);
    expect(after.map((a) => a.action)).toContain('inquiry.held_read');
    expect(JSON.stringify(after)).not.toContain('Http Held Lead');
  });

  it('a caller limited to one Location cannot see, list or change an Inquiry of another Location', async () => {
    const loc2 = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const here = await inquiry(A, await contact(A, 'Scope Here Lead'));
    const thereContact = await contact(A, 'Scope There Lead', manager, loc2.id);
    const res = await post(manager, '/v1/inquiries', { contact_id: thereContact, location_id: loc2.id });
    expect(res.status).toBe(201);
    const there = (await res.json()).id as string;
    const limited = await member(
      A.tenantId,
      [...CONTACTS, 'inquiries.view', 'inquiries.manage'],
      A.locationIds[0],
    );
    const listed = await (await read(limited, '/v1/inquiries?limit=200')).json();
    const ids = listed.data.map((i: { id: string }) => i.id);
    expect(ids).toContain(here);
    expect(ids).not.toContain(there);
    const hidden = await capture(url(`/v1/inquiries/${there}`), withSession(limited));
    const unknown = await capture(url(`/v1/inquiries/${uuidv7()}`), withSession(limited));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    expect(
      (await post(limited, `/v1/inquiries/${there}/stage`, { stage_id: (await stages()).contacted })).status,
    ).toBe(404);
    // moving an Inquiry into a Location the caller may not see is refused too
    expect(
      (await send('PATCH', limited, `/v1/inquiries/${here}`, { location_id: loc2.id }, { 'if-match': '"1"' }))
        .status,
    ).not.toBe(200);
  });
});

describe('isolation', () => {
  it("another tenant's Inquiry, Contact, stage, lost reason, source and Referrer answer like unknown ones on every route; B's own work", async () => {
    const p = await contact(A, 'Http Foreign Lead');
    const friend = await contact(A, 'Http Foreign Friend');
    const id = await inquiry(A, p);
    const ref = (await (await post(manager, '/v1/referrers', { contact_id: friend })).json()).id as string;
    const s = await stages();
    const reasonA = (await lostReasons()).price as string;
    const sourceA = ((await (await read(manager, '/v1/inquiry-sources')).json()).data as { id: string }[])[0]
      ?.id as string;
    const att = await visit(A, p, clock.now());
    // B's own Inquiry works on the same routes (the 404s below cannot come from a broken route)
    const pb = await contact(B, 'Http Own B Lead', cookieB);
    const ib = await inquiry(B, pb, cookieB);
    for (const path of [
      `/v1/inquiries/${ib}`,
      `/v1/inquiries/${ib}/stage-history`,
      `/v1/contacts/${pb}/inquiries`,
    ])
      expect((await read(cookieB, path)).status, path).toBe(200);

    const cases: [string, string, unknown?][] = [
      ['GET', `/v1/inquiries/${id}`],
      ['PATCH', `/v1/inquiries/${id}`, { assignee_membership_id: null }],
      ['POST', `/v1/inquiries/${id}/stage`, { stage_id: s.contacted }],
      ['POST', `/v1/inquiries/${id}/referrer`, { referrer_id: null }],
      ['POST', `/v1/inquiries/${id}/attendee-links`, { booking_attendee_id: att, method: 'exact' }],
      ['GET', `/v1/inquiries/${id}/stage-history`],
      ['GET', `/v1/contacts/${p}/inquiries`],
      ['PATCH', `/v1/inquiry-stages/${s.contacted}`, { label: 'x' }],
      ['PATCH', `/v1/inquiry-lost-reasons/${reasonA}`, { label: 'x' }],
      ['PATCH', `/v1/inquiry-sources/${sourceA}`, { label: 'x' }],
      ['PATCH', `/v1/referrers/${ref}`, { status: 'retired' }],
    ];
    const ids = [id, p, s.contacted as string, reasonA, sourceA, ref, att];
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
    // B's list holds only B's; B cannot attach A's Contact or A's Referrer
    const listB = await (await read(cookieB, '/v1/inquiries?limit=200')).json();
    expect(listB.data.map((i: { id: string }) => i.id)).toEqual([ib]);
    expect(
      (await post(cookieB, '/v1/inquiries', { contact_id: p, location_id: B.locationIds[0] })).status,
    ).toBe(404);
    expect((await post(cookieB, `/v1/inquiries/${ib}/referrer`, { referrer_id: ref })).status).toBe(404);
    expect((await post(cookieB, '/v1/referrers', { contact_id: friend })).status).toBe(404);
    // A is unchanged
    expect(await (await read(manager, `/v1/inquiries/${id}`)).json()).toMatchObject({
      version: 1,
      referrer_id: null,
    });
  });
});

describe('isolation audit follow-ups', () => {
  it('(a) a merge through the HTTP route recomputes the referral rollup keys of both Referrers', async () => {
    const dup = await contact(A, 'Http Rollup Merge Dup');
    const keep = await contact(A, 'Http Rollup Merge Keep');
    const lead = await contact(A, 'Http Rollup Merge Lead');
    const rDup = (await (await post(manager, '/v1/referrers', { contact_id: dup })).json()).id as string;
    const rKeep = (await (await post(manager, '/v1/referrers', { contact_id: keep })).json()).id as string;
    const id = await inquiry(A, lead);
    expect((await post(manager, `/v1/inquiries/${id}/referrer`, { referrer_id: rDup })).status).toBe(200);
    await drain();
    expect([await referralEnquiries(rDup), await referralEnquiries(rKeep)]).toEqual([1, 0]);
    const prop = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup, survivor_id: keep })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    expect((await (await read(manager, `/v1/inquiries/${id}`)).json()).referrer_id).toBe(rKeep);
    await drain();
    // a mover without reporting leaves the old key at 1 and never computes the new one
    expect([await referralEnquiries(rDup), await referralEnquiries(rKeep)]).toEqual([0, 1]);
  });

  it('(c) list reads of a held Contact’s Inquiries are audited for a holder; a non-holder sees nothing and leaves no audit', async () => {
    const p = await contact(A, 'Http Held List Lead');
    const id = await inquiry(A, p);
    expect(
      (
        await post(manager, `/v1/contacts/${p}/retention-hold`, {
          reason: 'dispute',
          review_on: '2027-06-01',
        })
      ).status,
    ).toBe(201);
    const start = await heldReads([id, p]);
    const listed = await read(viewer, `/v1/inquiries?contact_id=${p}`);
    if (listed.status === 200) expect((await listed.json()).data).toEqual([]);
    else expect(listed.status).toBe(404);
    expect((await read(viewer, `/v1/contacts/${p}/inquiries`)).status).toBe(404);
    expect(await heldReads([id, p])).toBe(start);

    const byFilter = await read(manager, `/v1/inquiries?contact_id=${p}`);
    expect(byFilter.status).toBe(200);
    expect((await byFilter.json()).data.map((i: { id: string }) => i.id)).toEqual([id]);
    const afterFilter = await heldReads([id, p]);
    expect(afterFilter).toBeGreaterThan(start);
    const byContact = await read(manager, `/v1/contacts/${p}/inquiries`);
    expect(byContact.status).toBe(200);
    expect((await byContact.json()).data.map((i: { id: string }) => i.id)).toEqual([id]);
    expect(await heldReads([id, p])).toBeGreaterThan(afterFilter);
  });

  it('(d) after HTTP writes and the erasure, no table (idempotency records included) holds the free text; /stage and /referrer answer {id, version}', async () => {
    await t.db.withTenant(A.tenantId, (tx) =>
      createFieldDefinition(
        tx,
        api.clock,
        permissions,
        { actorType: 'system', actorId: null, correlationId: uuidv7() },
        {
          entityType: 'inquiry',
          key: 'http_intake_note',
          label: 'Intake note',
          type: 'text',
          permission: 'locations.view',
        },
      ),
    );
    const p = await contact(A, 'Http Scan Lead');
    const friend = await contact(A, 'Http Scan Friend');
    const ref = (await (await post(manager, '/v1/referrers', { contact_id: friend })).json()).id as string;
    const created = await post(manager, '/v1/inquiries', {
      contact_id: p,
      location_id: A.locationIds[0],
      custom_fields: { http_intake_note: 'Wrenfallow asked about veneers' },
    });
    expect(created.status).toBe(201);
    const id = (await created.json()).id as string;
    const moved = await post(manager, `/v1/inquiries/${id}/stage`, { stage_id: (await stages()).contacted });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ id, version: 2 });
    const credited = await post(manager, `/v1/inquiries/${id}/referrer`, { referrer_id: ref });
    expect(credited.status).toBe(200);
    expect(await credited.json()).toEqual({ id, version: 3 });
    const patched = await send(
      'PATCH',
      manager,
      `/v1/inquiries/${id}`,
      { custom_fields: { http_intake_note: 'Wrenfallow prefers mornings' } },
      { 'if-match': '"3"' },
    );
    expect(patched.status).toBe(200);
    const before = await scan(['Wrenfallow']);
    expect(Object.keys(before)).toContain('inquiry.inquiry'); // the scan finds it first
    expect((await post(manager, `/v1/contacts/${p}/erasure`)).status).toBe(202);
    await drain();
    expect(await scan(['Wrenfallow'])).toEqual({});
  });

  it('(f) /v1/referrers lists only Referrers whose Contact the caller may see; a Company Referrer is listed; hidden or erased ones cannot be credited', async () => {
    const loc3 = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Third place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const here = await contact(A, 'Http Ref Here');
    const there = await contact(A, 'Http Ref There', manager, loc3.id);
    const held = await contact(A, 'Http Ref Held');
    const gone = await contact(A, 'Http Ref Gone');
    const mk = async (body: Record<string, string>) => {
      const res = await post(manager, '/v1/referrers', body);
      expect(res.status).toBe(201);
      return (await res.json()).id as string;
    };
    const co = await (await post(manager, '/v1/companies', { name: 'Http Ref Listed Co' })).json();
    const [rHere, rThere, rHeld, rGone, rCo] = [
      await mk({ contact_id: here }),
      await mk({ contact_id: there }),
      await mk({ contact_id: held }),
      await mk({ contact_id: gone }),
      await mk({ company_id: co.id }),
    ];
    expect(
      (
        await post(manager, `/v1/contacts/${held}/retention-hold`, {
          reason: 'dispute',
          review_on: '2027-06-01',
        })
      ).status,
    ).toBe(201);
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await drain();
    const status = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ status: string }>`select status from inquiry.referrer where id = ${rGone}`.execute(tx.db),
    );
    expect(status.rows).toEqual([{ status: 'retired' }]); // an erased Contact's Referrer is retired

    const limited = await member(
      A.tenantId,
      [...CONTACTS, 'inquiries.view', 'inquiries.manage'],
      A.locationIds[0],
    );
    const lim = await referrerIds(limited);
    expect(lim).toEqual(expect.arrayContaining([rHere, rCo]));
    expect(lim).not.toContain(rThere);
    const nh = await referrerIds(noHold);
    expect(nh).toEqual(expect.arrayContaining([rHere, rThere, rCo]));
    expect(nh).not.toContain(rHeld);
    const all = await referrerIds(manager);
    expect(all).toEqual(expect.arrayContaining([rHere, rThere, rHeld, rCo]));
    expect(all).not.toContain(rGone);

    const lead = await contact(A, 'Http Ref Hidden Target Lead');
    const id = await inquiry(A, lead);
    expect((await post(limited, `/v1/inquiries/${id}/referrer`, { referrer_id: rThere })).status).toBe(404);
    expect((await post(noHold, `/v1/inquiries/${id}/referrer`, { referrer_id: rHeld })).status).toBe(404);
    expect([404, 409, 410]).toContain(
      (await post(manager, `/v1/inquiries/${id}/referrer`, { referrer_id: rGone })).status,
    );
    expect((await (await read(manager, `/v1/inquiries/${id}`)).json()).referrer_id).toBeNull();
    // the visible ones still work
    expect((await post(limited, `/v1/inquiries/${id}/referrer`, { referrer_id: rCo })).status).toBe(200);
  });

  it('(g) a retired stage cannot be made the initial stage (422)', async () => {
    const made = await post(manager, '/v1/inquiry-stages', {
      key: 'retired_first',
      label: 'Retired first',
      category: 'open',
      position: 45,
    });
    expect(made.status).toBe(201);
    const stageId = (await made.json()).id as string;
    expect(
      (
        await send(
          'PATCH',
          manager,
          `/v1/inquiry-stages/${stageId}`,
          { retired: true },
          { 'if-match': '"1"' },
        )
      ).status,
    ).toBe(200);
    const res = await send(
      'PATCH',
      manager,
      `/v1/inquiry-stages/${stageId}`,
      { is_initial: true },
      { 'if-match': '"2"' },
    );
    expect(res.status).toBe(422);
    validate('Problem', await res.json());
    expect(await stages()).toMatchObject({ new: expect.any(String) });
    const initial = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ key: string }>`select key from inquiry.stage where is_initial`.execute(tx.db),
    );
    expect(initial.rows).toEqual([{ key: 'new' }]);
  });
});

describe('the erasure lag', () => {
  // last: the clock only moves forward, and every earlier session ends with the jump
  it('an erased Contact answers 410 on the Inquiry routes (PATCH, stage, referrer included), then 404 after the 35-day lag; nothing is attached', async () => {
    const gone = await contact(A, 'Http Erased Lead');
    const id = await inquiry(A, gone);
    const co = await (await post(manager, '/v1/companies', { name: 'Http Erased Lag Co' })).json();
    const ref = (await (await post(manager, '/v1/referrers', { company_id: co.id })).json()).id as string;
    const won = (await stages()).won as string;
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    const writes = (cookie: string) => [
      send(
        'PATCH',
        cookie,
        `/v1/inquiries/${id}`,
        { assignee_membership_id: A.adminMembershipId },
        { 'if-match': '"1"' },
      ),
      post(cookie, `/v1/inquiries/${id}/stage`, { stage_id: won }),
      post(cookie, `/v1/inquiries/${id}/referrer`, { referrer_id: ref }),
    ];
    for (const res of await Promise.all(writes(manager))) expect(res.status, res.url).toBe(410);
    const attached = async () =>
      (
        await t.db.withTenant(A.tenantId, (tx) =>
          sql<{
            referrer_id: string | null;
            assignee_membership_id: string | null;
            outcome: string;
            moves: number;
            credits: number;
          }>`
            select i.referrer_id, i.assignee_membership_id, i.outcome,
                   (select count(*)::int from inquiry.stage_change s where s.inquiry_id = i.id) as moves,
                   (select count(*)::int from inquiry.referrer_change r where r.inquiry_id = i.id) as credits
            from inquiry.inquiry i where i.id = ${id}`.execute(tx.db),
        )
      ).rows;
    const nothing = [
      { referrer_id: null, assignee_membership_id: null, outcome: 'open', moves: 0, credits: 0 },
    ];
    expect(await attached()).toEqual(nothing);
    expect((await read(manager, `/v1/contacts/${gone}/inquiries`)).status).toBe(410);
    expect(
      (await post(manager, '/v1/inquiries', { contact_id: gone, location_id: A.locationIds[0] })).status,
    ).toBe(410);
    api.clock.set(new Date(api.clock.now().getTime() + 36 * 86_400_000));
    const later = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      ...CONTACTS,
      ...RETENTION,
      ...INQUIRIES,
    ]);
    expect((await read(later, `/v1/contacts/${gone}/inquiries`)).status).toBe(404);
    for (const res of await Promise.all(writes(later))) expect(res.status, res.url).toBe(404);
    expect(await attached()).toEqual(nothing);
    expect(
      (await post(later, '/v1/inquiries', { contact_id: gone, location_id: A.locationIds[0] })).status,
    ).toBe(404);
  });
});
