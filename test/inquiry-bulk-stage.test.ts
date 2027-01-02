// Bulk change-stage of Leads (Inquiries) (UI1-10; PADR-005, 013, 039, 049, 074): POST /v1/inquiries/bulk/preview,
// POST /v1/inquiries/bulk, GET /v1/inquiries/bulk-jobs/{id} and .../items, the new permission `inquiries.bulk` and the
// work kind `inquiry.bulk_stage`, over HTTP and the real worker pool, on real PostgreSQL. NO new Problem code (the suite
// pins 56; refusals are 400 bad_request + errors[].code).
//
// Written from the UI1-10 criteria and the owner's decisions in docs/build/TASKS-UI1.md BEFORE the code. Assumptions
// beyond the criteria (the builder may change a name only by telling the test writer; each is checked in one place):
//   - the routes are reachable through registerInquiryRoutes(...) with no extra call; the kind is registered by
//     registerInquiryKinds(registry, { clock, bus, reporting }) on the same registry the API enqueues into;
//   - body { action: 'change_stage', ids: uuid[1..200], stage_id, lost_reason_id? }; preview answers 201
//     { would_change, would_skip, reasons: { skipped_already, not_found, not_permitted, ... } }; apply answers 202 { id };
//   - GET job answers { id, state, planned, changed, skipped, failed, started_at, finished_at }; items answer
//     { data: [{ inquiry_id, outcome, code }], next_cursor } (query limit, cursor). Contract checks resolve the schemas
//     from the paths of api/openapi.yaml (no schema names are assumed);
//   - counters: changed + skipped + failed = planned when the job is done (skipped = skipped_already, not_found,
//     not_permitted and invalid; failed = failed);
//   - "a bulk job is already running" is 409 `request_in_progress` (existing code: no oasdiff change). Chosen over
//     parameter_change_in_progress because that one is about the Settings parameters; request_in_progress already means
//     "still running, retry after Retry-After";
//   - `inquiry_stage_retired` is 409 in PROBLEMS (the task text said 422): asserted through PROBLEMS, not a literal;
//   - tables: inquiry.bulk_job (tenant_id, id, state, stage_id, lost_reason_id, planned, changed, skipped, failed,
//     cursor, started_by, started_at, finished_at; crm_app may update only progress columns: changed, skipped, failed,
//     cursor, state, finished_at; no delete) and inquiry.bulk_job_item (tenant_id, job_id, inquiry_id, outcome, code;
//     key (tenant_id, job_id, inquiry_id); insert only; composite FK to the job);
//   - audit: one row per request id with action containing 'bulk', entity_type 'inquiry', entity_id = the inquiry id, and
//     the outcome code in its data (not_found ids included: the id the caller sent);
//   - the work item of the job carries no Membership (the pool would drop it and leave the job running for ever); the
//     handler re-checks the starter itself and ends the job `cancelled`;
//   - a caller with inquiries.bulk but no inquiries.manage anywhere: either 403 for the whole request or every record
//     `not_permitted` is accepted (the criterion says "in addition"); nothing may change either way.
//   - a stage retired between apply and run makes every record `invalid` with code `inquiry_stage_retired`, and the job
//     still ends `done` (the criteria do not say this; it is the one deterministic way to reach `invalid`);
//   - GET job and items need a permission (a member with none gets 403) and the starter reads its own job; the apply
//     operation's description in the contract names `inquiries.bulk`; a preview writes no bulk audit row;
//   - a failing record is made to fail with a trigger on inquiry.inquiry (outcome `failed`, a short code, no error text);
//     a whole-batch failure is made with a trigger on inquiry.bulk_job (retry, then `failed` on the last attempt).
// A new Problem code is not used, so the oasdiff gate in GitHub CI has nothing new to flag (new paths and schemas are
// additive). Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  registerContactPermissions,
  registerContactRoutes,
} from '../src/modules/contact/index.ts';
import {
  createInquiry,
  ensureInquirySetup,
  type InquiryCtx,
  moveStage,
  registerInquiryKinds,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql, type TenantTx } from '../src/platform/db/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { removeMembership } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import {
  createReporting,
  createReportingRegistry,
  type Reporting,
  reportingImpls,
} from '../src/platform/reporting/index.ts';
import { validateKind, WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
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

const BULK = 'inquiry.bulk_stage';
const BASE = '/v1/inquiries/bulk';
const PREVIEW = '/v1/inquiries/bulk/preview';
const JOBS = '/v1/inquiries/bulk-jobs';
const VIEW = ['locations.view', 'contacts.view', 'inquiries.view'];
const FULL = [...VIEW, 'inquiries.manage', 'inquiries.bulk'];

let t: TestDb;
let api: ApiHarness;
let reporting: Reporting;
const logs: string[] = [];
const clock = new TestClock('2026-11-13T08:00:00Z');
/** the runtime registry: the API enqueues here */
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
/** the worker side: the feed sequencer and the inquiry kinds only (no reporting recomputes) */
const bulkReg = new WorkRegistry();
const permissions = registerInquiryPermissions(registerContactPermissions(platformPermissions()));

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)}`);
};
/** the answer validates against what the contract says for this path, method and status */
const answer = (path: string, method: 'get' | 'post', status: number, value: unknown) => {
  const op = spec.paths[path]?.[method] as
    | { responses?: Record<string, { content?: Record<string, { schema?: object }> }> }
    | undefined;
  expect(op, `${method.toUpperCase()} ${path} in api/openapi.yaml`).toBeDefined();
  const schema = op?.responses?.[String(status)]?.content?.['application/json']?.schema;
  expect(schema, `${status} answer of ${method.toUpperCase()} ${path}`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${path} ${status}: ${JSON.stringify(v.errors)}`);
};

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  reporting = createReporting({
    clock,
    registry,
    bus,
    rollups: createReportingRegistry(),
    impls: reportingImpls,
  });
  registerInquiryKinds(registry, { clock, bus, reporting });
  bulkReg.register(feedSequencerKind(clock, () => bulkReg));
  registerInquiryKinds(bulkReg, { clock, bus, reporting });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logs.push(l),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
    },
  });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- helpers ----------------------------------------------------------------------------------------------------------

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
interface World {
  tenant: Tenant;
  tenantId: string;
  location: string;
  admin: string;
  cookie: string;
}
let seq = 0;

async function world(name: string): Promise<World> {
  const tenant = await makeTenant(t.db, `Bulk stage ${name} ${++seq}`);
  const admin = tenant.adminMembershipId as string;
  const w: World = {
    tenant,
    tenantId: tenant.tenantId,
    location: tenant.locationIds[0] as string,
    admin,
    cookie: await makeSession(t.db, tenant.tenantId, admin, clock.now(), FULL),
  };
  await run(w, (c) => ensureInquirySetup(c));
  return w;
}
const extraLocation = (w: World, label: string) =>
  t.db
    .withTenant(w.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: label, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
    .then((r) => r.id);

interface Starter {
  id: string;
  cookie: string;
}
/** a staff Membership: `all` tenant-wide, `at` per Location (as test/inquiry-api.test.ts does) */
async function starter(
  w: World,
  all: string[],
  at: { location: string; perms: string[] }[] = [],
): Promise<Starter> {
  const identityId = uuidv7();
  await t.db.withPlatform(async (tx) => {
    await tx.db
      .insertInto('iam.identity')
      .values({ id: identityId, issuer: 'https://id.test.invalid/realms/crm', subject: `s-${identityId}` })
      .execute();
  });
  const id = await t.db.withTenant(w.tenantId, async (tx) => {
    const row = await tx.db
      .insertInto('iam.membership')
      .values({ identity_id: identityId })
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  });
  for (const a of at)
    await grantPermissions(t.db, w.tenantId, { kind: 'membership', id }, a.perms, a.location);
  return { id, cookie: await makeSession(t.db, w.tenantId, id, clock.now(), all) };
}

const ctx = (w: World, tx: TenantTx): InquiryCtx =>
  ({
    tx,
    clock,
    registry,
    bus,
    reporting,
    actor: { actorType: 'membership', actorId: w.admin, correlationId: uuidv7() },
    origin: 'user',
  }) as ContactCtx as InquiryCtx;
const run = <R>(w: World, fn: (c: InquiryCtx) => Promise<R>) =>
  t.db.withTenant(w.tenantId, (tx) => fn(ctx(w, tx)));
const q = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
  t.db.withTenant(w.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const count = async (w: World, query: ReturnType<typeof sql>) =>
  Number((await q<{ n: string }>(w, query))[0]?.n);
const pgCode = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
};

/** a synthetic Contact with one open Inquiry in `loc`, through the module (events, feed) */
async function lead(w: World, name: string, loc = w.location): Promise<string> {
  return run(w, async (c) => {
    const p = await createContact(c as ContactCtx, { name, locationId: loc });
    return (await createInquiry(c, { contactId: p.id, locationId: loc, patientKind: 'new' })).id;
  });
}
const leads = async (w: World, prefix: string, n: number, loc = w.location) => {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(await lead(w, `${prefix} ${i}`, loc));
  return ids;
};
/** many open Inquiries of one Contact in one statement (fixture for the 200-id job; no events) */
async function fixtureLeads(w: World, n: number): Promise<string[]> {
  const owner = await run(w, (c) =>
    createContact(c as ContactCtx, { name: `Bulk Owner ${uuidv7()}`, locationId: w.location }),
  );
  const now = clock.now();
  return t.db.withTenant(w.tenantId, async ({ db }) => {
    const rows = (
      await sql<{ id: string }>`
        insert into inquiry.inquiry (contact_id, location_id, stage_id, outcome, patient_kind, last_activity_at,
                                     created_at, updated_at)
        select ${owner.id}, ${w.location}, s.id, 'open', 'new', ${now}, ${now}, ${now}
        from generate_series(1, ${n}::int) g, inquiry.stage s where s.is_initial
        returning id`.execute(db)
    ).rows;
    await sql`
      insert into inquiry.first_touch (inquiry_id, provenance, source_category, first_touch_at, captured_at)
      select i.id, 'captured', 'unknown', ${now}, ${now} from unnest(${rows.map((r) => r.id)}::uuid[]) as i(id)`.execute(
      db,
    );
    return rows.map((r) => r.id);
  });
}
const stageId = async (w: World, key: string) =>
  (await q<{ id: string }>(w, sql`select id from inquiry.stage where key = ${key}`))[0]?.id as string;
const reasonId = async (w: World, key: string) =>
  (await q<{ id: string }>(w, sql`select id from inquiry.lost_reason where key = ${key}`))[0]?.id as string;
interface Row {
  id: string;
  stage_id: string;
  version: number;
  outcome: string;
  lost_reason_id: string | null;
}
const rows = (w: World, ids: string[]) =>
  q<Row>(
    w,
    sql`select id, stage_id, version, outcome, lost_reason_id from inquiry.inquiry
        where id = any(${ids}::uuid[]) order by id`,
  );
const historyCount = (w: World) => count(w, sql`select count(*) as n from inquiry.stage_change`);

const url = (path: string) => `${api.base}${path}`;
const send = (method: string, cookie: string, path: string, body?: unknown, key = uuidv7()) =>
  fetch(url(path), {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': key,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { errors?: { field: string; code: string }[] };
};
/** 400 bad_request whose errors[] hold this code */
const refused = async (res: Response, code: string) => {
  const body = await problem(res, 'bad_request');
  expect(
    (body.errors ?? []).map((e) => e.code),
    `errors[] of ${JSON.stringify(body)}`,
  ).toContain(code);
};

const payload = (ids: string[], stage: string, extra: Record<string, unknown> = {}) => ({
  action: 'change_stage',
  ids,
  stage_id: stage,
  ...extra,
});
interface Preview {
  would_change: number;
  would_skip: number;
  reasons: Record<string, number>;
}
const previewRes = (cookie: string, body: unknown) => send('POST', cookie, PREVIEW, body);
async function preview(cookie: string, body: unknown): Promise<Preview> {
  const res = await previewRes(cookie, body);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(201);
  answer(PREVIEW, 'post', 201, out);
  return out as Preview;
}
const applyRes = (cookie: string, body: unknown, key = uuidv7()) => send('POST', cookie, BASE, body, key);
async function apply(cookie: string, body: unknown, key = uuidv7()): Promise<string> {
  const res = await applyRes(cookie, body, key);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(202);
  answer(BASE, 'post', 202, out);
  return out.id as string;
}
interface Job {
  id: string;
  state: string;
  planned: number;
  changed: number;
  skipped: number;
  failed: number;
  started_at: string;
  finished_at: string | null;
}
async function job(cookie: string, id: string): Promise<Job> {
  const res = await read(cookie, `${JOBS}/${id}`);
  const out = await res.json();
  expect(res.status, JSON.stringify(out)).toBe(200);
  answer(`${JOBS}/{id}`, 'get', 200, out);
  return out as Job;
}
interface Item {
  inquiry_id: string;
  outcome: string;
  code: string | null;
}
async function items(cookie: string, id: string, limit = 100): Promise<Item[]> {
  const out: Item[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 100; pages++) {
    const res: Response = await read(
      cookie,
      `${JOBS}/${id}/items?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    const page = await res.json();
    expect(res.status, JSON.stringify(page)).toBe(200);
    answer(`${JOBS}/{id}/items`, 'get', 200, page);
    out.push(...(page.data as Item[]));
    cursor = page.next_cursor ?? null;
    if (!cursor) return out;
  }
  throw new Error('items did not end');
}
const outcomes = (list: Item[]) => Object.fromEntries(list.map((i) => [i.inquiry_id, i.outcome]));

const jobRow = async (w: World, id: string) =>
  (
    await q<{
      state: string;
      planned: number;
      changed: number;
      skipped: number;
      failed: number;
      started_at: Date;
      finished_at: Date | null;
    }>(
      w,
      sql`select state, planned, changed, skipped, failed, started_at, finished_at from inquiry.bulk_job
          where id = ${id}`,
    )
  )[0];
const pool = (reg: WorkRegistry, id: string) =>
  new WorkerPool(t.db, reg, clock, { pool: 'd', workerId: id, concurrency: 2 });
/** run the worker until nothing is ready now */
async function runWorker(reg = bulkReg): Promise<number> {
  let n = 0;
  for (let i = 0; i < 100; i++) {
    const got = await pool(reg, 'bulk-run').runOnce();
    if (got.length === 0) return n;
    n += got.length;
  }
  throw new Error('bulk work did not settle');
}
/** run the job to its end (a rescheduled batch waits for the clock) */
async function finish(
  w: World,
  id: string,
  reg = bulkReg,
): Promise<NonNullable<Awaited<ReturnType<typeof jobRow>>>> {
  for (let i = 0; i < 30; i++) {
    await runWorker(reg);
    const row = await jobRow(w, id);
    if (row && row.state !== 'running') return row;
    clock.advance(2_100);
  }
  throw new Error('the job did not finish');
}
/** the job's work items (one per job at a time in a fresh tenant; selected by kind: no ref_type is assumed) */
const bulkItems = (w: World) =>
  q<{ state: string }>(w, sql`select state from platform.work_item where kind = ${BULK}`);
const auditBulk = (w: World) =>
  q<{ action: string; entity_type: string | null; entity_id: string | null; data: unknown }>(
    w,
    sql`select action, entity_type, entity_id, data from platform.audit_log where action ilike '%bulk%' order by id`,
  );

// ---- the contract -----------------------------------------------------------------------------------------------------

describe('the contract', () => {
  it('every bulk route is in api/openapi.yaml, the apply takes an Idempotency-Key and the items route pages', () => {
    const want: [string, string][] = [
      [PREVIEW, 'post'],
      [BASE, 'post'],
      [`${JOBS}/{id}`, 'get'],
      [`${JOBS}/{id}/items`, 'get'],
    ];
    for (const [path, m] of want) expect(spec.paths[path]?.[m], `${m.toUpperCase()} ${path}`).toBeDefined();
    expect(JSON.stringify(spec.paths[BASE]?.post)).toMatch(/IdempotencyKey|Idempotency-Key/);
    const itemsOp = JSON.stringify(spec.paths[`${JOBS}/{id}/items`]?.get);
    expect(itemsOp).toMatch(/cursor/);
    expect(itemsOp).toMatch(/limit/);
    expect(JSON.stringify(spec.paths[BASE]?.post)).toMatch(/inquiries\.bulk/);
    // a 202 on apply, a 201 on preview, and the job and item answers carry a schema
    for (const [path, m, status] of [
      [PREVIEW, 'post', '201'],
      [BASE, 'post', '202'],
      [`${JOBS}/{id}`, 'get', '200'],
      [`${JOBS}/{id}/items`, 'get', '200'],
    ] as const) {
      const op = spec.paths[path]?.[m] as { responses?: Record<string, unknown> };
      expect(Object.keys(op?.responses ?? {}), `${m} ${path}`).toContain(status);
    }
  });

  it('the Problem codes: the suite pins 72 (a 73rd trips the oasdiff gate in GitHub CI and needs the owner); the five of PADR-107 are in the service and the contract', () => {
    expect(Object.keys(PROBLEMS)).toHaveLength(72); // M15-DEL1 in_use, target_invalid, last_location, built_in, too_many_to_move; M17-12/14 payment_refused; M17-16/17 operator_read_only; M10-02 added operator_access_not_open and operator_access_conflict; M10-04 second_factor_required; M10-05 invalid_client, key_overlap_active, invalid_jwk; M11-09 tenant_maintenance
    for (const code of [
      'forbidden',
      'not_found',
      'bad_request',
      'request_in_progress',
      'idempotency_key_reused',
      'idempotency_key_required',
      'inquiry_stage_retired',
      'lost_reason_required',
      'lost_reason_not_allowed',
    ] as const)
      expect(PROBLEMS[code], code).toBeDefined();
    // PADR-107 (M15-DEL1): five codes, each with the status the contract promises; the contract lists every code the
    // service can answer with, no more and no fewer (a code only in one of the two is a gap)
    const published = (
      spec.components.schemas.Problem as unknown as {
        properties: { code: { 'x-extensible-enum': string[] } };
      }
    ).properties.code['x-extensible-enum'];
    expect([...published].sort()).toEqual(Object.keys(PROBLEMS).sort());
    const added = {
      in_use: 409,
      target_invalid: 422,
      last_location: 409,
      built_in: 409,
      too_many_to_move: 409,
    } as const;
    for (const [code, status] of Object.entries(added)) {
      expect(PROBLEMS[code as keyof typeof added]?.status, code).toBe(status);
      expect(published, code).toContain(code);
    }
    // the check can fail: a code the service has and the contract lacks would show here
    expect(published).not.toContain('not_a_problem_code');
  });

  it('answers match the contract: preview 201, apply 202, job 200, items 200, and every refusal is a Problem', async () => {
    const w = await world('contract');
    const ids = await leads(w, 'Contract Lead', 3);
    const contacted = await stageId(w, 'contacted');
    const body = payload(ids, contacted);
    await preview(w.cookie, body); // validated inside
    const id = await apply(w.cookie, body); // validated inside
    expect((await job(w.cookie, id)).state).toBe('running'); // validated inside
    await finish(w, id);
    expect((await job(w.cookie, id)).state).toBe('done');
    expect(await items(w.cookie, id)).toHaveLength(3);
    await problem(await read(w.cookie, `${JOBS}/${uuidv7()}`), 'not_found');
  });
});

// ---- the permission ---------------------------------------------------------------------------------------------------

describe('permission inquiries.bulk', () => {
  it('is required on preview and apply, checked before any lookup: 403, byte-identical for any ids, nothing created', async () => {
    const w = await world('perm');
    const other = await world('perm-other');
    const mine = await leads(w, 'Perm Lead', 2);
    const foreign = await leads(other, 'Perm Foreign Lead', 2);
    const contacted = await stageId(w, 'contacted');
    // inquiries.manage but NOT inquiries.bulk
    const editor = await starter(w, [...VIEW, 'inquiries.manage']);
    const call = (path: string, ids: string[]) =>
      capture(url(path), {
        method: 'POST',
        ...withSession(editor.cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
        body: JSON.stringify(payload(ids, contacted)),
      });
    for (const path of [PREVIEW, BASE]) {
      const a = await call(path, mine);
      const b = await call(path, [uuidv7(), uuidv7()]);
      const c = await call(path, foreign);
      expect(a.status, path).toBe(403);
      expect(JSON.parse(a.body).code).toBe('forbidden');
      validate('Problem', JSON.parse(a.body));
      expect(stable(b)).toEqual(stable(a));
      expect(stable(c)).toEqual(stable(a));
    }
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    expect(await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`)).toBe(0);
    expect((await rows(w, mine)).every((r) => r.stage_id !== contacted)).toBe(true);
    // positive control: the same body from a holder of inquiries.bulk is accepted (so the 403 above is the permission)
    const holder = await starter(w, FULL);
    expect((await previewRes(holder.cookie, payload(mine, contacted))).status).toBe(201);
    expect((await applyRes(holder.cookie, payload(mine, contacted))).status).toBe(202);
    await runWorker();
  });

  it('is required IN ADDITION to inquiries.manage: bulk alone changes nothing', async () => {
    const w = await world('bulk-alone');
    const ids = await leads(w, 'Alone Lead', 2);
    const contacted = await stageId(w, 'contacted');
    const before = await rows(w, ids);
    const bulkOnly = await starter(w, [...VIEW, 'inquiries.bulk']);
    const res = await applyRes(bulkOnly.cookie, payload(ids, contacted));
    if (res.status === 202) {
      const id = (await res.json()).id as string;
      const end = await finish(w, id);
      expect(end).toMatchObject({ state: 'done', changed: 0, planned: 2 });
      expect(Object.values(outcomes(await items(bulkOnly.cookie, id)))).toEqual([
        'not_permitted',
        'not_permitted',
      ]);
    } else await problem(res, 'forbidden');
    expect(await rows(w, ids)).toEqual(before);
    // positive control: with inquiries.manage too, the same ids change
    const both = await starter(w, FULL);
    const ok = await apply(both.cookie, payload(ids, contacted));
    expect((await finish(w, ok)).changed).toBe(2);
  });

  it('GET job and items need a permission: a member with none gets 403, the starter gets 200', async () => {
    const w = await world('perm-get');
    const ids = await leads(w, 'Perm Get Lead', 1);
    const id = await apply(w.cookie, payload(ids, await stageId(w, 'contacted')));
    await finish(w, id);
    const nobody = await starter(w, []);
    await problem(await read(nobody.cookie, `${JOBS}/${id}`), 'forbidden');
    await problem(await read(nobody.cookie, `${JOBS}/${id}/items`), 'forbidden');
    expect((await job(w.cookie, id)).state).toBe('done');
  });
});

// ---- preview ----------------------------------------------------------------------------------------------------------

describe('POST /v1/inquiries/bulk/preview', () => {
  it('counts what would change and what would be skipped, by reason, and stores nothing', async () => {
    const w = await world('preview');
    const loc2 = await extraLocation(w, 'Bulk preview second place');
    const contacted = await stageId(w, 'contacted');
    const fresh = await leads(w, 'Preview New Lead', 3);
    const already = await leads(w, 'Preview Already Lead', 2);
    for (const id of already) await run(w, (c) => moveStage(c, id, { stageId: contacted }));
    const elsewhere = await leads(w, 'Preview Other Lead', 1, loc2);
    const s = await starter(
      w,
      ['locations.view', 'contacts.view', 'inquiries.bulk'],
      [
        { location: w.location, perms: ['inquiries.view', 'inquiries.manage'] },
        { location: loc2, perms: ['inquiries.view'] },
      ],
    );
    const ids = [...fresh, ...already, ...elsewhere, uuidv7(), uuidv7()];
    const before = {
      rows: await rows(w, [...fresh, ...already, ...elsewhere]),
      history: await historyCount(w),
      jobs: await count(w, sql`select count(*) as n from inquiry.bulk_job`),
      itemsN: await count(w, sql`select count(*) as n from inquiry.bulk_job_item`),
      work: await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`),
      audit: await count(w, sql`select count(*) as n from platform.audit_log where action ilike '%bulk%'`),
    };
    const p = await preview(s.cookie, payload(ids, contacted));
    expect(p).toMatchObject({
      would_change: 3,
      would_skip: 5,
      reasons: { skipped_already: 2, not_permitted: 1, not_found: 2 },
    });
    expect(p.would_change + p.would_skip).toBe(ids.length);
    // the same preview again gives the same answer (it keeps no state), and the database did not move
    expect(await preview(s.cookie, payload(ids, contacted))).toEqual(p);
    expect({
      rows: await rows(w, [...fresh, ...already, ...elsewhere]),
      history: await historyCount(w),
      jobs: await count(w, sql`select count(*) as n from inquiry.bulk_job`),
      itemsN: await count(w, sql`select count(*) as n from inquiry.bulk_job_item`),
      work: await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`),
      audit: await count(w, sql`select count(*) as n from platform.audit_log where action ilike '%bulk%'`),
    }).toEqual(before);
  });

  it('a retired stage refuses the whole request (inquiry_stage_retired), on preview and on apply, and nothing is stored', async () => {
    const w = await world('retired');
    const ids = await leads(w, 'Retired Lead', 2);
    const booked = await stageId(w, 'booked');
    // positive control first: the same body is fine while the stage is active
    expect((await preview(w.cookie, payload(ids, booked))).would_change).toBe(2);
    await q(w, sql`update inquiry.stage set retired_at = ${clock.now()} where id = ${booked}`);
    await problem(await previewRes(w.cookie, payload(ids, booked)), 'inquiry_stage_retired');
    await problem(await applyRes(w.cookie, payload(ids, booked)), 'inquiry_stage_retired');
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    expect(await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`)).toBe(0);
  });

  it('a lost stage needs one lost_reason_id for all: without it 422, with a valid one counted, a reason on an open stage 422, unknown ids 400', async () => {
    const w = await world('lost');
    const ids = await leads(w, 'Lost Lead', 2);
    const lost = await stageId(w, 'lost');
    const contacted = await stageId(w, 'contacted');
    const price = await reasonId(w, 'price');
    await problem(await previewRes(w.cookie, payload(ids, lost)), 'lost_reason_required');
    await problem(await applyRes(w.cookie, payload(ids, lost)), 'lost_reason_required');
    await problem(
      await previewRes(w.cookie, payload(ids, contacted, { lost_reason_id: price })),
      'lost_reason_not_allowed',
    );
    await problem(
      await applyRes(w.cookie, payload(ids, contacted, { lost_reason_id: price })),
      'lost_reason_not_allowed',
    );
    expect((await previewRes(w.cookie, payload(ids, lost, { lost_reason_id: uuidv7() }))).status).toBe(400);
    expect((await previewRes(w.cookie, payload(ids, uuidv7()))).status).toBe(400);
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    // positive control: a valid reason on a lost stage
    expect(await preview(w.cookie, payload(ids, lost, { lost_reason_id: price }))).toMatchObject({
      would_change: 2,
      would_skip: 0,
    });
  });
});

// ---- the work kind ----------------------------------------------------------------------------------------------------

describe('the work kind declares everything (PADR-049)', () => {
  it('inquiry.bulk_stage: pool d, a priority, an ordering key per tenant, expiry never with a reason, hold when paused, retry, lease > timeout, a dead-letter owner', () => {
    const k = registry.get(BULK);
    expect(k, `kind ${BULK} registered by registerInquiryKinds`).toBeDefined();
    expect(validateKind(k)).toEqual([]);
    expect(k).toMatchObject({
      name: BULK,
      pool: 'd',
      orderingKey: 'required',
      expiry: { kind: 'never' },
      pause: { maintenance: 'hold', suspended: 'hold' },
    });
    expect((k.expiry as { reason?: string }).reason).toBeTruthy();
    expect(k.priority).toBeGreaterThanOrEqual(0);
    expect(k.priority).toBeLessThanOrEqual(3);
    expect(k.retry.maxAttempts).toBeGreaterThanOrEqual(2);
    expect(k.leaseMs).toBeGreaterThan(k.timeoutMs);
    expect(k.deadLetterOwner).toBeTruthy();
    // the worker side registers the same kind
    expect(validateKind(bulkReg.get(BULK))).toEqual([]);
  });

  it('the job is enqueued in the apply transaction: one item of the kind, in pool d, with an ordering key, holding ids only', async () => {
    const w = await world('enqueue');
    const ids = await leads(w, 'Enqueue Lead', 2);
    const id = await apply(w.cookie, payload(ids, await stageId(w, 'contacted')));
    const items1 = await q<{
      pool: string;
      ordering_key: string | null;
      ref_id: string | null;
      state: string;
    }>(w, sql`select pool, ordering_key, ref_id, state from platform.work_item where kind = ${BULK}`);
    expect(items1).toHaveLength(1);
    expect(items1[0]).toMatchObject({ pool: 'd', state: 'ready' });
    expect(items1[0]?.ordering_key).toBeTruthy();
    await finish(w, id);
  });
});

describe('apply: the worker moves the stages', () => {
  it('202 {id}; nothing moves until the worker runs; then every record has its outcome, the counters add up and the job and items answer', async () => {
    const w = await world('apply');
    const contacted = await stageId(w, 'contacted');
    const booked = await stageId(w, 'booked');
    const loc2 = await extraLocation(w, 'Bulk apply second place');
    const fresh = await leads(w, 'Apply New Lead', 3);
    const already = await leads(w, 'Apply Already Lead', 1);
    await run(w, (c) => moveStage(c, already[0] as string, { stageId: contacted }));
    const lateMover = await lead(w, 'Apply Late Lead'); // changed by someone else between apply and run
    const raced = await lead(w, 'Apply Raced Lead'); // already in the target by the time the worker runs
    const hidden = await lead(w, 'Apply Hidden Lead', loc2);
    const s = await starter(
      w,
      ['locations.view', 'contacts.view', 'inquiries.bulk'],
      [
        { location: w.location, perms: ['inquiries.view', 'inquiries.manage'] },
        { location: loc2, perms: ['inquiries.view'] },
      ],
    );
    const unknown = uuidv7();
    const ids = [...fresh, ...already, lateMover, raced, hidden, unknown];
    const start = clock.now();
    const id = await apply(s.cookie, payload(ids, contacted));
    const early = await job(s.cookie, id);
    expect(early).toMatchObject({ state: 'running', planned: ids.length, changed: 0, finished_at: null });
    expect(new Date(early.started_at).getTime()).toBe(start.getTime()); // the platform clock
    expect((await rows(w, fresh)).every((r) => r.stage_id !== contacted)).toBe(true);
    // between apply and run: the platform keeps no version, so a record changed meanwhile is still moved (version read
    // under the row lock); a record already in the target by then is skipped
    const lateBefore = (await rows(w, [lateMover]))[0] as Row;
    await run(w, (c) => moveStage(c, lateMover, { stageId: booked }));
    await run(w, (c) => moveStage(c, raced, { stageId: contacted }));
    clock.advance(5_000);
    const end = await finish(w, id);
    expect(end).toMatchObject({ state: 'done', planned: ids.length, changed: 4, failed: 0 });
    expect(end.changed + end.skipped + end.failed).toBe(ids.length);
    const done = await job(s.cookie, id);
    expect(done).toMatchObject({ state: 'done', planned: ids.length, changed: 4, skipped: 4, failed: 0 });
    expect(new Date(done.finished_at as string).getTime()).toBe(clock.now().getTime());
    expect(outcomes(await items(s.cookie, id))).toEqual({
      ...Object.fromEntries(fresh.map((i) => [i, 'changed'])),
      [lateMover]: 'changed',
      [already[0] as string]: 'skipped_already',
      [raced]: 'skipped_already',
      [hidden]: 'not_permitted',
      [unknown]: 'not_found',
    });
    for (const r of await rows(w, [...fresh, lateMover, already[0] as string, raced]))
      expect(r.stage_id, r.id).toBe(contacted);
    expect((await rows(w, [hidden]))[0]?.stage_id).toBe(await stageId(w, 'new'));
    // the late-moved record went booked -> contacted: its version moved by its own two changes, not refused
    expect(((await rows(w, [lateMover]))[0] as Row).version).toBe(lateBefore.version + 2);
  });

  it('each moved record has a stage_change row with origin user and the starter’s Membership, from the stage it was in', async () => {
    const w = await world('history');
    const ids = await leads(w, 'History Lead', 3);
    const s = await starter(w, FULL);
    const contacted = await stageId(w, 'contacted');
    const initial = await stageId(w, 'new');
    const before = await historyCount(w);
    const id = await apply(s.cookie, payload(ids, contacted));
    await finish(w, id);
    expect(await historyCount(w)).toBe(before + 3);
    const hist = await q<{
      inquiry_id: string;
      from_stage_id: string;
      to_stage_id: string;
      origin: string;
      membership_id: string | null;
      outcome: string;
    }>(
      w,
      sql`select inquiry_id, from_stage_id, to_stage_id, origin, membership_id, outcome from inquiry.stage_change
          where inquiry_id = any(${ids}::uuid[]) and to_stage_id = ${contacted}`,
    );
    expect(hist).toHaveLength(3);
    for (const h of hist)
      expect(h).toMatchObject({
        from_stage_id: initial,
        origin: 'user',
        membership_id: s.id,
        outcome: 'open',
      });
  });

  it('a lost stage with a valid lost_reason_id moves every record to lost with that reason', async () => {
    const w = await world('lost-apply');
    const ids = await leads(w, 'Lost Apply Lead', 2);
    const lost = await stageId(w, 'lost');
    const price = await reasonId(w, 'price');
    const id = await apply(w.cookie, payload(ids, lost, { lost_reason_id: price }));
    expect(await finish(w, id)).toMatchObject({ state: 'done', changed: 2 });
    for (const r of await rows(w, ids))
      expect(r).toMatchObject({ stage_id: lost, outcome: 'lost', lost_reason_id: price });
  });

  it('events and the change feed are exactly those of a single change: a bulk-moved Lead and a singly moved twin have the same trail', async () => {
    const w = await world('events');
    const contacted = await stageId(w, 'contacted');
    const viaBulk = await lead(w, 'Events Bulk Lead');
    const viaSingle = await lead(w, 'Events Single Lead');
    const s = await starter(w, FULL);
    const single = await send('POST', s.cookie, `/v1/inquiries/${viaSingle}/stage`, { stage_id: contacted });
    expect(single.status).toBe(200);
    const id = await apply(s.cookie, payload([viaBulk], contacted));
    expect(await finish(w, id)).toMatchObject({ changed: 1 });
    const events = (entity: string) =>
      q<{ type: string; origin: string; v: string }>(
        w,
        sql`select type, origin, entity_version::text as v from platform.business_event
            where entity_id = ${entity} order by id`,
      );
    const feed = (entity: string) =>
      q<{ entity_type: string; op: string; origin: string; v: string }>(
        w,
        sql`select entity_type, op, origin, entity_version::text as v from platform.change_entry
            where entity_id = ${entity} order by id`,
      );
    const audits = async (entity: string) =>
      (
        await q<{ action: string }>(
          w,
          sql`select action from platform.audit_log where entity_id = ${entity} and action not ilike '%bulk%' order by id`,
        )
      ).map((a) => a.action);
    const singleEvents = await events(viaSingle);
    expect(singleEvents.filter((e) => e.type === 'inquiry.stage_changed')).toHaveLength(1); // not vacuous
    expect(singleEvents.at(-1)).toMatchObject({ type: 'inquiry.stage_changed', origin: 'user' });
    expect(await events(viaBulk)).toEqual(singleEvents);
    const singleFeed = await feed(viaSingle);
    expect(singleFeed.filter((f) => f.op === 'updated')).toHaveLength(1);
    expect(await feed(viaBulk)).toEqual(singleFeed);
    expect(await audits(viaBulk)).toEqual(await audits(viaSingle));
  });

  it('one audit row per record of the request (changed, skipped and not found), holding ids and codes only: no names', async () => {
    const w = await world('audit');
    const contacted = await stageId(w, 'contacted');
    const named = await leads(w, 'Zorvanti Quellmark', 2);
    const already = await lead(w, 'Zorvanti Pellimar');
    await run(w, (c) => moveStage(c, already, { stageId: contacted }));
    const unknown = uuidv7();
    const ids = [...named, already, unknown];
    const s = await starter(w, FULL);
    const id = await apply(s.cookie, payload(ids, contacted));
    await finish(w, id);
    const expected: Record<string, string> = {
      [named[0] as string]: 'changed',
      [named[1] as string]: 'changed',
      [already]: 'skipped_already',
      [unknown]: 'not_found',
    };
    const log = await auditBulk(w);
    for (const [inquiryId, code] of Object.entries(expected)) {
      const mine = log.filter((r) => r.entity_type === 'inquiry' && r.entity_id === inquiryId);
      expect(mine, inquiryId).toHaveLength(1);
      expect(JSON.stringify(mine[0]?.data) + mine[0]?.action).toContain(code);
      expect(mine[0]?.action).toMatch(/^[A-Za-z0-9_.:-]+$/);
    }
    const text = JSON.stringify(log).toLowerCase();
    expect(text).not.toContain('zorvanti');
    expect(text).not.toContain('quellmark');
    expect(text).not.toContain('pellimar');
    expect(text).not.toContain('@');
  });

  it('a record whose change fails is `failed` with a short code; the others are changed; the counters add up', async () => {
    const w = await world('failed');
    const ids = await leads(w, 'Failing Lead', 3);
    const contacted = await stageId(w, 'contacted');
    const bad = ids[1] as string;
    const pg = await t.raw('postgres');
    const fn = `bulk_boom_${bad.replaceAll('-', '')}`;
    await pg.query(`create function public.${fn}() returns trigger language plpgsql as $f$
      begin
        if new.id = '${bad}'::uuid then raise exception 'synthetic failure for a test' using errcode = 'XX000'; end if;
        return new;
      end $f$`);
    await pg.query(
      `create trigger ${fn} before update on inquiry.inquiry for each row execute function public.${fn}()`,
    );
    try {
      const id = await apply(w.cookie, payload(ids, contacted));
      const end = await finish(w, id);
      expect(end).toMatchObject({ state: 'done', planned: 3, changed: 2, failed: 1 });
      const list = await items(w.cookie, id);
      expect(outcomes(list)).toEqual({
        [ids[0] as string]: 'changed',
        [bad]: 'failed',
        [ids[2] as string]: 'changed',
      });
      const code = list.find((i) => i.inquiry_id === bad)?.code ?? '';
      expect(code).toMatch(/^[a-z0-9_.:-]{1,64}$/);
      expect(JSON.stringify(list)).not.toContain('synthetic');
      expect((await rows(w, [bad]))[0]?.stage_id).not.toBe(contacted);
    } finally {
      await pg.query(`drop trigger if exists ${fn} on inquiry.inquiry`);
      await pg.query(`drop function if exists public.${fn}()`);
    }
  });

  it('a stage retired after the apply but before the run: every record is `invalid` with the code, nothing changes, the job still ends', async () => {
    const w = await world('retired-late');
    const ids = await leads(w, 'Retired Late Lead', 2);
    const booked = await stageId(w, 'booked');
    const before = await rows(w, ids);
    const id = await apply(w.cookie, payload(ids, booked));
    await q(w, sql`update inquiry.stage set retired_at = ${clock.now()} where id = ${booked}`);
    const end = await finish(w, id);
    expect(end).toMatchObject({ planned: 2, changed: 0 });
    expect(end.state).toBe('done');
    expect(end.changed + end.skipped + end.failed).toBe(2);
    const list = await items(w.cookie, id);
    expect(list.map((i) => i.outcome)).toEqual(['invalid', 'invalid']);
    expect(list.map((i) => i.code)).toEqual(['inquiry_stage_retired', 'inquiry_stage_retired']);
    expect(await rows(w, ids)).toEqual(before);
  });

  it('a 200-id job runs end to end: 200 changed, 200 items in pages with no gaps or repeats', async () => {
    const w = await world('two-hundred');
    const ids = await fixtureLeads(w, 200);
    const contacted = await stageId(w, 'contacted');
    const id = await apply(w.cookie, payload(ids, contacted));
    const end = await finish(w, id);
    expect(end).toMatchObject({ state: 'done', planned: 200, changed: 200, skipped: 0, failed: 0 });
    const all = await items(w.cookie, id, 50);
    expect(all).toHaveLength(200);
    expect(new Set(all.map((i) => i.inquiry_id))).toEqual(new Set(ids));
    expect(new Set(all.map((i) => i.outcome))).toEqual(new Set(['changed']));
    expect((await rows(w, ids)).every((r) => r.stage_id === contacted)).toBe(true);
    // a page smaller than the job: more than one page, and a cursor that ends
    const first = await (await read(w.cookie, `${JOBS}/${id}/items?limit=50`)).json();
    expect(first.data).toHaveLength(50);
    expect(first.next_cursor).toBeTruthy();
  });

  it('the same work delivered again (a re-delivered item) changes and counts nothing twice', async () => {
    const w = await world('redelivery');
    const ids = await leads(w, 'Redelivery Lead', 4);
    const id = await apply(w.cookie, payload(ids, await stageId(w, 'contacted')));
    const end = await finish(w, id);
    expect(end).toMatchObject({ state: 'done', changed: 4 });
    const snapshot = async () => ({
      job: await jobRow(w, id),
      rows: await rows(w, ids),
      history: await historyCount(w),
      events: await count(
        w,
        sql`select count(*) as n from platform.business_event where type = 'inquiry.stage_changed'`,
      ),
      feed: await count(w, sql`select count(*) as n from platform.change_entry where op = 'updated'`),
      audit: (await auditBulk(w)).length,
      items: await items(w.cookie, id),
    });
    const before = await snapshot();
    expect(before.history).toBeGreaterThanOrEqual(4);
    expect(before.audit).toBeGreaterThanOrEqual(4);
    const pg = await t.raw('postgres');
    const reset = await pg.query(
      `update platform.work_item set state = 'ready', not_before = $2, claimed_by = null, claimed_at = null,
              lease_until = null, finished_at = null
        where tenant_id = $1 and kind = $3`,
      [w.tenantId, clock.now(), BULK],
    );
    expect(reset.rowCount).toBe(1);
    await runWorker();
    expect(await snapshot()).toEqual(before);
  });

  it('an unexpected failure rolls the batch back and retries; on the last attempt the job ends failed, the item goes dead, nothing is half-moved, and a later apply works', async () => {
    const w = await world('last-attempt');
    const ids = await leads(w, 'Last Attempt Lead', 3);
    const contacted = await stageId(w, 'contacted');
    const before = await rows(w, ids);
    // the apply is made first: only the worker's progress writes are made to fail
    const id = await apply(w.cookie, payload(ids, contacted));
    const pg = await t.raw('postgres');
    const fn = `bulk_stop_${w.tenantId.replaceAll('-', '')}`;
    // every progress write of the job fails, except ending it `failed`
    await pg.query(`create function public.${fn}() returns trigger language plpgsql as $f$
      begin
        if new.tenant_id = '${w.tenantId}'::uuid and new.state <> 'failed' then
          raise exception 'synthetic stop' using errcode = 'XX000';
        end if;
        return new;
      end $f$`);
    await pg.query(
      `create trigger ${fn} before update on inquiry.bulk_job for each row execute function public.${fn}()`,
    );
    try {
      await runWorker();
      expect((await jobRow(w, id))?.state).toBe('running'); // retried later, not ended
      const [item] = await bulkItems(w);
      expect(item?.state).toBe('ready');
      expect(await rows(w, ids)).toEqual(before); // the failed batch left no half-state
      const last = registry.get(BULK).retry.maxAttempts - 1;
      await pg.query(
        'update platform.work_item set failures = $3, attempt = $3, not_before = $4 where tenant_id = $1 and kind = $2',
        [w.tenantId, BULK, last, clock.now()],
      );
      await runWorker();
      const end = await jobRow(w, id);
      expect(end?.state).toBe('failed');
      expect(end?.finished_at).not.toBeNull();
      expect((await bulkItems(w)).map((i) => i.state)).toEqual(['dead']);
      expect(await rows(w, ids)).toEqual(before);
      expect((await job(w.cookie, id)).state).toBe('failed');
    } finally {
      await pg.query(`drop trigger if exists ${fn} on inquiry.bulk_job`);
      await pg.query(`drop function if exists public.${fn}()`);
    }
    // a failed job is an end state: it does not block the next apply, which now completes
    const next = await apply(w.cookie, payload(ids, contacted));
    expect(await finish(w, next)).toMatchObject({ state: 'done', changed: 3 });
  });
});

// ---- refusals of the request ------------------------------------------------------------------------------------------

describe('request validation (400 bad_request, nothing stored)', () => {
  it('more than 200 ids: too_many_ids; exactly 200 is accepted', async () => {
    const w = await world('cap');
    const contacted = await stageId(w, 'contacted');
    const real = await fixtureLeads(w, 200);
    const over = [...real, uuidv7()];
    await refused(await previewRes(w.cookie, payload(over, contacted)), 'too_many_ids');
    await refused(await applyRes(w.cookie, payload(over, contacted)), 'too_many_ids');
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    expect((await previewRes(w.cookie, payload(real, contacted))).status).toBe(201);
    const id = await apply(w.cookie, payload(real, contacted));
    expect((await finish(w, id)).changed).toBe(200);
  });

  it('duplicate ids: duplicate_ids, on preview and apply; the same ids once are accepted', async () => {
    const w = await world('dupes');
    const [a, b] = await leads(w, 'Dupe Lead', 2);
    const contacted = await stageId(w, 'contacted');
    await refused(await previewRes(w.cookie, payload([a, b, a] as string[], contacted)), 'duplicate_ids');
    await refused(await applyRes(w.cookie, payload([a, b, a] as string[], contacted)), 'duplicate_ids');
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    expect((await previewRes(w.cookie, payload([a, b] as string[], contacted))).status).toBe(201);
  });

  it('unknown fields, an empty or malformed ids list, another action and a missing Idempotency-Key are 400, with nothing stored', async () => {
    const w = await world('shape');
    const [a] = await leads(w, 'Shape Lead', 1);
    const contacted = await stageId(w, 'contacted');
    const good = payload([a as string], contacted);
    for (const body of [
      { ...good, surprise: true },
      { ...good, ids: [] },
      { ...good, ids: ['not-a-uuid'] },
      { ...good, ids: 'x' },
      { ...good, action: 'delete' },
      { action: 'change_stage', ids: [a] },
      { ...good, stage_id: 5 },
      { ...good, lost_reason_id: 5 },
    ]) {
      await problem(await previewRes(w.cookie, body), 'bad_request');
      await problem(await applyRes(w.cookie, body), 'bad_request');
    }
    const noKey = await fetch(url(BASE), {
      method: 'POST',
      headers: { ...withSession(w.cookie).headers, 'content-type': 'application/json' },
      body: JSON.stringify(good),
    });
    await problem(noKey, 'idempotency_key_required');
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    expect(await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`)).toBe(0);
    // positive control: the good body is accepted
    expect((await previewRes(w.cookie, good)).status).toBe(201);
  });
});

// ---- one running job --------------------------------------------------------------------------------------------------

describe('one running job per tenant', () => {
  it('a second apply while one runs is 409 request_in_progress and stores nothing; the same key replays; another tenant is not blocked; after the end it works', async () => {
    const w = await world('one-running');
    const other = await world('one-running-other');
    const ids = await leads(w, 'Running Lead', 2);
    const otherIds = await leads(other, 'Running Other Lead', 2);
    const contacted = await stageId(w, 'contacted');
    const key = uuidv7();
    const first = await apply(w.cookie, payload(ids, contacted), key);
    const refusedRes = await applyRes(w.cookie, payload(ids, await stageId(w, 'booked')));
    await problem(refusedRes, 'request_in_progress');
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(1);
    expect(await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`)).toBe(1);
    // the same key and body while it runs is a replay of the 202, not the 409
    const replay = await applyRes(w.cookie, payload(ids, contacted), key);
    expect(replay.status).toBe(202);
    expect((await replay.json()).id).toBe(first);
    // tenant B is not blocked by tenant A's running job
    const b = await apply(other.cookie, payload(otherIds, await stageId(other, 'contacted')));
    expect(b).toBeTruthy();
    // still running here; the check comes BEFORE `finish(other, ...)` because the test worker runs every tenant's ready items
    expect((await jobRow(w, first))?.state).toBe('running');
    expect((await finish(other, b)).changed).toBe(2);
    await finish(w, first);
    const again = await apply(w.cookie, payload(ids, await stageId(w, 'booked')));
    expect((await finish(w, again)).changed).toBe(2);
  });

  it('two applies at once with different keys: exactly one 202 and one 409, never a 500 (5 rounds)', async () => {
    const w = await world('race');
    const ids = await leads(w, 'Race Lead', 3);
    const stages = [await stageId(w, 'contacted'), await stageId(w, 'booked')];
    for (let round = 0; round < 5; round++) {
      const body = payload(ids, stages[round % 2] as string);
      const both = await Promise.all([applyRes(w.cookie, body), applyRes(w.cookie, body)]);
      const statuses = both.map((r) => r.status).sort();
      expect(statuses, `round ${round}`).toEqual([202, 409]);
      const loser = both.find((r) => r.status === 409) as Response;
      expect((await loser.json()).code).toBe('request_in_progress');
      const winner = (await (both.find((r) => r.status === 202) as Response).json()).id as string;
      expect(await count(w, sql`select count(*) as n from inquiry.bulk_job where state = 'running'`)).toBe(1);
      expect((await finish(w, winner)).changed).toBe(3);
    }
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(5);
  });
});

// ---- idempotency ------------------------------------------------------------------------------------------------------

describe('Idempotency-Key on the apply', () => {
  it('the same key and body replays the 202 with the same id and starts nothing more; a different body is 422', async () => {
    const w = await world('idem');
    const ids = await leads(w, 'Idem Lead', 2);
    const contacted = await stageId(w, 'contacted');
    const key = uuidv7();
    const first = await applyRes(w.cookie, payload(ids, contacted), key);
    expect(first.status).toBe(202);
    const firstBody = await first.text();
    const replay = await applyRes(w.cookie, payload(ids, contacted), key);
    expect(replay.status).toBe(202);
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.text()).toBe(firstBody);
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(1);
    expect(await count(w, sql`select count(*) as n from platform.work_item where kind = ${BULK}`)).toBe(1);
    await problem(
      await applyRes(w.cookie, payload([ids[0] as string], contacted), key),
      'idempotency_key_reused',
    );
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(1);
    await finish(w, JSON.parse(firstBody).id);
    // a replay after the job ended still answers the stored 202 and starts nothing
    const late = await applyRes(w.cookie, payload(ids, contacted), key);
    expect(late.status).toBe(202);
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job`)).toBe(1);
  });
});

// ---- Location scope ---------------------------------------------------------------------------------------------------

describe('Location scope', () => {
  it('manage in one Location only: records of a Location the starter only views are not_permitted, of one it cannot see not_found; never changed', async () => {
    const w = await world('scope');
    const loc2 = await extraLocation(w, 'Bulk scope second place');
    const loc3 = await extraLocation(w, 'Bulk scope third place');
    const here = await leads(w, 'Scope Here Lead', 2);
    const viewed = await leads(w, 'Scope Viewed Lead', 1, loc2);
    const unseen = await leads(w, 'Scope Unseen Lead', 1, loc3);
    const s = await starter(
      w,
      ['locations.view', 'contacts.view', 'inquiries.bulk'],
      [
        { location: w.location, perms: ['inquiries.view', 'inquiries.manage'] },
        { location: loc2, perms: ['inquiries.view'] },
      ],
    );
    const contacted = await stageId(w, 'contacted');
    const ids = [...here, ...viewed, ...unseen];
    expect(await preview(s.cookie, payload(ids, contacted))).toMatchObject({
      would_change: 2,
      would_skip: 2,
      reasons: { not_permitted: 1, not_found: 1 },
    });
    const before = await rows(w, [...viewed, ...unseen]);
    const id = await apply(s.cookie, payload(ids, contacted));
    expect(await finish(w, id)).toMatchObject({ state: 'done', planned: 4, changed: 2, skipped: 2 });
    expect(outcomes(await items(s.cookie, id))).toEqual({
      [here[0] as string]: 'changed',
      [here[1] as string]: 'changed',
      [viewed[0] as string]: 'not_permitted',
      [unseen[0] as string]: 'not_found',
    });
    expect(await rows(w, [...viewed, ...unseen])).toEqual(before);
    // the record the starter cannot see is told apart from nothing by no one: an unknown id gives the same outcome
    const unknownJob = await apply(s.cookie, payload([unseen[0] as string, uuidv7()], contacted));
    await finish(w, unknownJob);
    const both = await items(s.cookie, unknownJob);
    expect(both).toHaveLength(2);
    const [x, y] = both.map(({ outcome, code }) => ({ outcome, code }));
    expect(x?.outcome).toBe('not_found');
    expect(x).toEqual(y); // same outcome and same code: nothing tells a record the caller cannot see from an unknown one
  });
});

// ---- the starter loses access before the worker runs ------------------------------------------------------------------

describe('the starter is checked again when the work runs (PADR-039, 074)', () => {
  it('Membership removed before the run: the job ends cancelled, nothing changes, no item is left, a later apply is accepted', async () => {
    const w = await world('removed');
    const ids = await leads(w, 'Removed Lead', 3);
    const contacted = await stageId(w, 'contacted');
    const s = await starter(w, FULL);
    const before = await rows(w, ids);
    const history = await historyCount(w);
    const id = await apply(s.cookie, payload(ids, contacted));
    await t.db.withTenant(w.tenantId, (tx) => removeMembership(tx, s.id, clock.now()));
    const end = await finish(w, id);
    expect(end).toMatchObject({ state: 'cancelled', changed: 0 });
    expect(await rows(w, ids)).toEqual(before);
    expect(await historyCount(w)).toBe(history);
    expect(
      await q(
        w,
        sql`select state from platform.work_item where kind = ${BULK} and state in ('ready', 'claimed', 'dead')`,
      ),
    ).toEqual([]);
    const next = await apply(w.cookie, payload(ids, contacted));
    expect(await finish(w, next)).toMatchObject({ state: 'done', changed: 3 });
  });

  it('the starter’s role removed (Membership still active) before the run: nothing changes and the job reaches an end state', async () => {
    const w = await world('role-removed');
    const ids = await leads(w, 'Role Removed Lead', 2);
    const contacted = await stageId(w, 'contacted');
    const s = await starter(w, FULL);
    const before = await rows(w, ids);
    const id = await apply(s.cookie, payload(ids, contacted));
    await q(w, sql`delete from iam.role_assignment where membership_id = ${s.id}`);
    const end = await finish(w, id);
    expect(end.changed).toBe(0);
    expect(['cancelled', 'done']).toContain(end.state);
    expect(await rows(w, ids)).toEqual(before);
    // positive control: with the role in place the same job changes the records
    const holder = await starter(w, FULL);
    expect((await finish(w, await apply(holder.cookie, payload(ids, contacted)))).changed).toBe(2);
  });
});

// ---- isolation --------------------------------------------------------------------------------------------------------

describe('isolation', () => {
  it("tenant A's inquiry ids sent by tenant B are not_found (preview and job) and nothing of A changes; B's own ids change", async () => {
    const A = await world('iso-a');
    const B = await world('iso-b');
    const aIds = await leads(A, 'Iso A Lead', 3);
    const bIds = await leads(B, 'Iso B Lead', 2);
    const bContacted = await stageId(B, 'contacted');
    const aBefore = await rows(A, aIds);
    const aHistory = await historyCount(A);
    const aAudit = await count(A, sql`select count(*) as n from platform.audit_log`);
    // B's own ids work (so the not_found below is not a broken route)
    expect(await preview(B.cookie, payload(bIds, bContacted))).toMatchObject({
      would_change: 2,
      would_skip: 0,
    });
    const mixed = [...bIds, ...aIds];
    expect(await preview(B.cookie, payload(mixed, bContacted))).toMatchObject({
      would_change: 2,
      would_skip: 3,
      reasons: { not_found: 3 },
    });
    const id = await apply(B.cookie, payload(mixed, bContacted));
    expect(await finish(B, id)).toMatchObject({ state: 'done', planned: 5, changed: 2 });
    expect(outcomes(await items(B.cookie, id))).toEqual({
      ...Object.fromEntries(bIds.map((i) => [i, 'changed'])),
      ...Object.fromEntries(aIds.map((i) => [i, 'not_found'])),
    });
    // A's world did not move
    expect(await rows(A, aIds)).toEqual(aBefore);
    expect(await historyCount(A)).toBe(aHistory);
    expect(await count(A, sql`select count(*) as n from platform.audit_log`)).toBe(aAudit);
    expect(await count(A, sql`select count(*) as n from inquiry.bulk_job`)).toBe(0);
    expect(await count(A, sql`select count(*) as n from inquiry.bulk_job_item`)).toBe(0);
    // and B's stage id used on A's records through A's own session is not A's stage: unknown stage, 400, nothing changes
    expect((await previewRes(A.cookie, payload(aIds, bContacted))).status).toBe(400);
    expect((await applyRes(A.cookie, payload(aIds, bContacted))).status).toBe(400);
    expect(await rows(A, aIds)).toEqual(aBefore);
  });

  it("another tenant's job, an unknown id and a malformed id answer the same 404 on the job and on its items; the owner reads its own", async () => {
    const A = await world('job-a');
    const B = await world('job-b');
    const aIds = await leads(A, 'Job A Lead', 1);
    const bIds = await leads(B, 'Job B Lead', 1);
    const ja = await apply(A.cookie, payload(aIds, await stageId(A, 'contacted')));
    const jb = await apply(B.cookie, payload(bIds, await stageId(B, 'contacted')));
    await finish(A, ja);
    await finish(B, jb);
    expect((await job(B.cookie, jb)).state).toBe('done'); // B reads its own
    expect(await items(B.cookie, jb)).toHaveLength(1);
    for (const suffix of ['', '/items']) {
      const get = (id: string) => capture(url(`${JOBS}/${id}${suffix}`), withSession(B.cookie));
      const foreign = await get(ja);
      expect(foreign.status).toBe(404);
      validate('Problem', JSON.parse(foreign.body));
      expect(stable(foreign)).toEqual(stable(await get(uuidv7())));
      expect(stable(foreign)).toEqual(stable(await get('not-a-uuid')));
    }
    // A reads its own
    expect((await job(A.cookie, ja)).planned).toBe(1);
  });

  it("B's rows of the new tables are invisible to A and A's to B; a row stamped with another tenant is refused; a job of another tenant cannot hold B's items", async () => {
    const A = await world('rls-a');
    const B = await world('rls-b');
    const aIds = await leads(A, 'Rls A Lead', 2);
    const bIds = await leads(B, 'Rls B Lead', 2);
    const ja = await apply(A.cookie, payload(aIds, await stageId(A, 'contacted')));
    const jb = await apply(B.cookie, payload(bIds, await stageId(B, 'contacted')));
    await finish(A, ja);
    await finish(B, jb);
    expect(await count(A, sql`select count(*) as n from inquiry.bulk_job where id = ${jb}`)).toBe(0);
    expect(await count(B, sql`select count(*) as n from inquiry.bulk_job where id = ${ja}`)).toBe(0);
    expect(await count(A, sql`select count(*) as n from inquiry.bulk_job_item where job_id = ${jb}`)).toBe(0);
    expect(await count(A, sql`select count(*) as n from inquiry.bulk_job_item where job_id = ${ja}`)).toBe(2);
    expect(await count(B, sql`select count(*) as n from inquiry.bulk_job_item where job_id = ${jb}`)).toBe(2);
    const now = clock.now();
    const stage = await stageId(B, 'contacted');
    const insertJob = (w: World, tenantId: string | null, id = uuidv7()) =>
      q(
        w,
        sql`insert into inquiry.bulk_job (${sql.raw(tenantId ? 'tenant_id, ' : '')}id, state, stage_id, planned, changed,
              skipped, failed, started_by, started_at, finished_at)
            values (${sql.raw(tenantId ? `'${tenantId}', ` : '')}${id}, 'done', ${stage}, 0, 0, 0, 0, ${w.admin}, ${now}, ${now})`,
      );
    expect(await pgCode(insertJob(B, A.tenantId))).toBe('42501'); // stamped with A's tenant: refused by RLS
    expect(await pgCode(insertJob(B, null))).toBe('ok'); // positive control
    const insertItem = (w: World, jobId: string, inquiryId: string) =>
      q(
        w,
        sql`insert into inquiry.bulk_job_item (job_id, inquiry_id, outcome, code)
            values (${jobId}, ${inquiryId}, 'not_found', 'not_found')`,
      );
    expect(await pgCode(insertItem(B, ja, uuidv7()))).toBe('23503'); // A's job is not B's
    const mine = uuidv7();
    await insertJob(B, null, mine);
    expect(await pgCode(insertItem(B, mine, uuidv7()))).toBe('ok'); // positive control
  });
});

// ---- the new tables: grants and constraints (migration, tests first) ---------------------------------------------------

describe('inquiry.bulk_job and inquiry.bulk_job_item grants and constraints', () => {
  it('crm_app may insert and read, update only progress columns, never delete; counts and states are checked; an item is unique per job and record', async () => {
    const w = await world('grants');
    const stage = await stageId(w, 'contacted');
    const now = clock.now();
    const id = uuidv7();
    const insertJob = (jobId: string, state: string, planned = 3, changed = 0, finished: Date | null = now) =>
      q(
        w,
        sql`insert into inquiry.bulk_job (id, state, stage_id, planned, changed, skipped, failed, started_by, started_at,
                                            finished_at)
            values (${jobId}, ${state}, ${stage}, ${planned}, ${changed}, 0, 0, ${w.admin}, ${now}, ${finished})`,
      );
    expect(await pgCode(insertJob(id, 'running', 3, 0, null))).toBe('ok');
    // checks
    expect(await pgCode(insertJob(uuidv7(), 'sleeping'))).toBe('23514'); // state is one of four
    expect(await pgCode(insertJob(uuidv7(), 'done', -1))).toBe('23514'); // planned >= 0
    expect(await pgCode(insertJob(uuidv7(), 'done', 3, -1))).toBe('23514');
    // grants
    expect(await pgCode(q(w, sql`update inquiry.bulk_job set planned = 9 where id = ${id}`))).toBe('42501');
    expect(
      await pgCode(q(w, sql`update inquiry.bulk_job set started_by = ${w.admin} where id = ${id}`)),
    ).toBe('42501');
    expect(await pgCode(q(w, sql`update inquiry.bulk_job set started_at = ${now} where id = ${id}`))).toBe(
      '42501',
    );
    // PADR-107: the stage and lost-reason columns are granted so a settings delete can leave the name and clear the id
    // (nothing else on the job); a job must keep either the id or the name
    expect(
      await pgCode(
        q(w, sql`update inquiry.bulk_job set stage_id = null, stage_label = null where id = ${id}`),
      ),
    ).toBe('23514');
    expect(
      await pgCode(
        q(w, sql`update inquiry.bulk_job set stage_id = null, stage_label = 'Contacted' where id = ${id}`),
      ),
    ).toBe('ok');
    expect(
      await pgCode(
        q(
          w,
          sql`update inquiry.bulk_job set changed = 1, state = 'done', finished_at = ${now} where id = ${id}`,
        ),
      ),
    ).toBe('ok'); // positive control: progress columns
    expect(await pgCode(q(w, sql`delete from inquiry.bulk_job where id = ${id}`))).toBe('42501');
    // items
    const item = (jobId: string, inquiryId: string, outcome: string) =>
      q(
        w,
        sql`insert into inquiry.bulk_job_item (job_id, inquiry_id, outcome, code)
            values (${jobId}, ${inquiryId}, ${outcome}, ${outcome})`,
      );
    const inquiry = uuidv7();
    expect(await pgCode(item(id, inquiry, 'changed'))).toBe('ok');
    expect(await pgCode(item(id, inquiry, 'changed'))).toBe('23505');
    expect(await pgCode(item(id, uuidv7(), 'exploded'))).toBe('23514');
    expect(await pgCode(item(uuidv7(), uuidv7(), 'changed'))).toBe('23503'); // no such job
    expect(await pgCode(q(w, sql`delete from inquiry.bulk_job_item where job_id = ${id}`))).toBe('42501');
    expect(await count(w, sql`select count(*) as n from inquiry.bulk_job_item where job_id = ${id}`)).toBe(1);
  });
});

// ---- privacy ----------------------------------------------------------------------------------------------------------

describe('privacy', () => {
  it('no contact name is in any log line or any platform or inquiry table outside the Contact and search data after a job over named Leads', async () => {
    const w = await world('privacy');
    const names = ['Quorvale Plinth', 'Quorvale Dessmer', 'Quorvale Hallowick'];
    const ids: string[] = [];
    for (const n of names) ids.push(await lead(w, n));
    const unknown = uuidv7();
    const id = await apply(w.cookie, payload([...ids, unknown], await stageId(w, 'contacted')));
    expect(await finish(w, id)).toMatchObject({ state: 'done', changed: 3, planned: 4 }); // not vacuous
    await items(w.cookie, id);
    const pg = await t.raw('postgres');
    const tables = (
      await pg.query<{ name: string }>(
        `select format('%I.%I', n.nspname, c.relname) as name
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where c.relkind in ('r', 'p') and n.nspname in ('platform', 'inquiry') and c.relname not like '%search%'
            and exists (select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped)
          order by 1`,
      )
    ).rows;
    expect(tables.map((x) => x.name)).toEqual(
      expect.arrayContaining(['inquiry.bulk_job', 'inquiry.bulk_job_item', 'platform.audit_log']),
    );
    const hits: Record<string, number> = {};
    for (const { name } of tables) {
      const r = await pg.query<{ n: string }>(
        `select count(*)::text as n from ${name} x where x.tenant_id = $1 and strpos(lower(x::text), 'quorvale') > 0`,
        [w.tenantId],
      );
      if (Number(r.rows[0]?.n) > 0) hits[name] = Number(r.rows[0]?.n);
    }
    expect(hits).toEqual({});
    // the scan can see a name where it is stored (so an empty result above means something)
    const stored = await pg.query<{ n: string }>(
      `select count(*)::text as n from contact.contact x where x.tenant_id = $1 and strpos(lower(x::text), 'quorvale') > 0`,
      [w.tenantId],
    );
    expect(Number(stored.rows[0]?.n)).toBeGreaterThanOrEqual(3);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n').toLowerCase()).not.toContain('quorvale');
  });
});
