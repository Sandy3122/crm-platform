// M5-04: the Meta Page connection API over HTTP on real PostgreSQL (`registerMetaPageRoutes`,
// src/modules/integration/meta-page-routes.ts), with the simulated Meta channel. No call leaves the machine.
//
// Criteria (TASKS-M5.md M5-04 design block):
//   * every write is asynchronous: the route stores the Page token in the secret store (purpose meta_page_token),
//     writes ONE request row (pending) and queues ONE work item; 202 + a request resource; Idempotency-Key required;
//   * the same key and body replays, the same key with another body is 422 idempotency_key_reused;
//   * integrations.manage for writes (403 before the body is validated), integrations.view for reads;
//   * another tenant's connection id (and request id) answers the same 404 as an unknown one on GET, pause, resume,
//     reconnect, remove and PATCH, and B sees its own data;
//   * no token and no secret reference in any response, log line, request row, work item or audit row;
//   * every answer matches api/openapi.yaml; no new Problem code (so the oasdiff gate of GitHub CI has no new code to
//     trip over; the new paths and schemas are additive).
// Synthetic data only.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { registerMetaPageRoutes } from '../src/modules/integration/meta-page-routes.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { PAGE_REQUEST_KIND } from '../src/platform/leadads/requests.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { makePageRig, type PageRig, type Sim, TOKEN_PURPOSE } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const BASE = '/v1/integrations/lead-ads/pages';
const UNKNOWN_ID = '019a0000-0000-7000-8000-0000000000ee';

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let rig: PageRig;
let A: Tenant;
let B: Tenant;
let admin: string;
let viewer: string;
let nobody: string;
let adminB: string;
const logs: string[] = [];
const permissions = buildPermissionCatalogue();

// the contract
const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, { responses?: Record<string, Json> }>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
/** Checks a body against the schema api/openapi.yaml declares for that operation and status. */
function matchesContract(path: string, method: string, status: number, body: unknown): void {
  const op = spec.paths[path]?.[method.toLowerCase()];
  expect(op, `${method} ${path} in api/openapi.yaml`).toBeDefined();
  const schema = op?.responses?.[String(status)]?.content?.['application/json']?.schema;
  expect(schema, `${method} ${path} ${status} response schema`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(body))
    throw new Error(`${method} ${path} ${status}: ${JSON.stringify(v.errors)} for ${JSON.stringify(body)}`);
}

let seq = 0;
async function caller(tenantId: string, perms: string[], label: string) {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  return makeSession(t.db, tenantId, m.membershipId, rig.clock.now(), perms);
}

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  rig = makePageRig(t.db);
  rig.registerRequestKind();
  const sink = (line: string) => logs.push(line);
  api = await startApi(t.db, rig.clock, {
    registry: rig.registry,
    permissions,
    logSink: sink,
    configure: (server: ApiServer) => {
      registerMetaPageRoutes(server.app, server.pipeline, {
        clock: rig.clock,
        registry: rig.registry,
        secrets: rig.secrets,
      });
    },
  });
  A = await makeTenant(t.db, 'Meta Page API A', 'AE');
  B = await makeTenant(t.db, 'Meta Page API B', 'IN');
  const ALL = ['integrations.view', 'integrations.manage', 'locations.view'];
  admin = await caller(A.tenantId, ALL, 'admin');
  viewer = await caller(A.tenantId, ['integrations.view'], 'viewer');
  nobody = await caller(A.tenantId, ['locations.view'], 'nobody');
  adminB = await caller(B.tenantId, ALL, 'adminb');
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const call = (
  method: string,
  cookie: string,
  path: string,
  body?: unknown,
  key: string | null = uuidv7(),
  extra: Record<string, string> = {},
): Promise<Captured> =>
  capture(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' || key === null ? {} : { 'idempotency-key': key }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
const get = (cookie: string, path: string) => call('GET', cookie, path);
const post = (cookie: string, path: string, body?: unknown, key?: string | null) =>
  call('POST', cookie, path, body, key);

const ok = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const problem = (c: Captured, code: keyof typeof PROBLEMS) => {
  const body = JSON.parse(c.body);
  expect({ status: c.status, code: body.code }, c.body).toEqual({ status: PROBLEMS[code].status, code });
  return body as { errors?: { field: string; code: string }[] };
};
/** a 404 with the ids taken out, so a known-but-foreign id and an unknown id can be compared byte for byte */
const asUnknown = (c: Captured, id: string) => ({
  status: c.status,
  body: c.body.replaceAll(id, 'ID'),
  type: c.headers.find(([k]) => k === 'content-type')?.[1],
});

let pageSeq = 0;
const nextPage = () => `16800${String(++pageSeq).padStart(2, '0')}`;
const metas = new Map<string, Sim>();
/** A token for a simulated Meta that knows this Page (with a form). */
async function tokenFor(pageId: string, opts: { knows?: boolean } = {}): Promise<string> {
  // a second token for a Page that already has a Meta reuses it: the subscription belongs to the Page, not the token
  const existing = metas.get(pageId);
  const sim = existing ?? rig.sim();
  if (!existing && opts.knows !== false) sim.controls.addForm({ pageId, formId: `2${pageId}` });
  const value = `EAAapi-synthetic-token-${++seq}-not-real`;
  rig.byToken.set(value, sim);
  metas.set(pageId, sim);
  return value;
}
const connectBody = (pageId: string, token: string, over: Record<string, unknown> = {}) => ({
  page_id: pageId,
  page_name: 'Synthetic API Page',
  access_token: token,
  ...over,
});

/** Connect through the API and run the workers; returns the finished request and the connection id. */
async function connect(cookie: string, pageId = nextPage(), over: Record<string, unknown> = {}) {
  const token = await tokenFor(pageId);
  const queued = ok(await post(cookie, BASE, connectBody(pageId, token, over)), 202);
  await rig.drain();
  const done = ok(await get(cookie, `${BASE}/requests/${queued.id}`), 200);
  return { pageId, token, queued, done, connectionId: done.connection_id as string };
}

/** Every row of every table, as text, that holds one of the needles (the scan of the M3 boundary tests). */
async function scan(needles: string[]): Promise<Record<string, number>> {
  const c = await t.raw('postgres');
  try {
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
  } finally {
    await c.end();
  }
}

describe('the contract names the routes', () => {
  it('api/openapi.yaml declares every Page route with its methods', () => {
    const declared: [string, string][] = [
      [BASE, 'post'],
      [BASE, 'get'],
      [`${BASE}/{id}`, 'get'],
      [`${BASE}/{id}`, 'patch'],
      [`${BASE}/{id}/pause`, 'post'],
      [`${BASE}/{id}/resume`, 'post'],
      [`${BASE}/{id}/reconnect`, 'post'],
      [`${BASE}/{id}/remove`, 'post'],
      [`${BASE}/requests/{id}`, 'get'],
    ];
    for (const [path, method] of declared)
      expect(spec.paths[path]?.[method], `${method.toUpperCase()} ${path}`).toBeDefined();
  });
});

describe('connect (asynchronous)', () => {
  let tokenA = '';
  let pageA = '';
  let first: Json;

  it('202 pending; the token goes to the secret store (purpose meta_page_token) and is in no row; ONE request row and ONE work item', async () => {
    pageA = nextPage();
    tokenA = await tokenFor(pageA);
    const liveBefore = rig.secrets.live.size;
    const res = await post(
      admin,
      BASE,
      connectBody(pageA, tokenA, { default_location_id: A.locationIds[0] }),
    );
    first = ok(res, 202);
    matchesContract(BASE, 'post', 202, first);
    expect(first).toMatchObject({
      kind: 'connect',
      status: 'pending',
      error_code: null,
      connection_id: null,
    });

    // the token is in the secret store, under the connection's purpose, once
    expect(rig.secrets.live.size).toBe(liveBefore + 1);
    // M12-06c: stored for this tenant
    const newRefs = rig.secrets.refs(A.tenantId).filter((r) => r.startsWith(`sec_${TOKEN_PURPOSE}_`));
    expect(newRefs.length).toBeGreaterThanOrEqual(1);

    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.meta_page_request').selectAll().where('id', '=', first.id).execute(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'connect', status: 'pending', page_id: pageA });
    expect(rows[0]?.secret_ref).toMatch(new RegExp(`^sec_${TOKEN_PURPOSE}_[0-9a-f]{32}$`));
    expect(JSON.stringify(rows)).not.toContain(tokenA);
    const items = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('platform.work_item')
        .selectAll()
        .where('kind', '=', PAGE_REQUEST_KIND)
        .where('ref_id', '=', first.id)
        .execute(),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ ref_type: 'meta_page_request', pool: 'a' });
    expect(JSON.stringify(items)).not.toContain(tokenA);

    // a reader sees it pending
    const pending = ok(await get(viewer, `${BASE}/requests/${first.id}`), 200);
    matchesContract(`${BASE}/requests/{id}`, 'get', 200, pending);
    expect(pending.status).toBe('pending');
  });

  it('Idempotency-Key: the same key and body replays the same request and stores no second token; another body is 422; no key is 400', async () => {
    const page = nextPage();
    const token = await tokenFor(page);
    const key = uuidv7();
    const body = connectBody(page, token);
    const live = rig.secrets.live.size;
    const one = ok(await post(admin, BASE, body, key), 202);
    expect(rig.secrets.live.size).toBe(live + 1);
    const again = await post(admin, BASE, body, key);
    expect(ok(again, 202).id).toBe(one.id);
    expect(again.headers.some(([k, v]) => k === 'idempotent-replayed' && v === 'true')).toBe(true);
    expect(rig.secrets.live.size).toBe(live + 1); // the replay stored nothing
    problem(await post(admin, BASE, connectBody(page, `${token}-other`), key), 'idempotency_key_reused');
    expect(rig.secrets.live.size).toBe(live + 1); // the refused body stored nothing either
    problem(await post(admin, BASE, connectBody(page, token), null), 'idempotency_key_required');
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.meta_page_request').select('id').where('page_id', '=', page).execute(),
    );
    expect(rows).toHaveLength(1);
    const items = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('platform.work_item').select('id').where('ref_id', '=', one.id).execute(),
    );
    expect(items).toHaveLength(1);
    await rig.drain();
  });

  it('running the worker ends the request done with the connection id and clears the secret reference; the Page is listed and readable', async () => {
    await rig.drain();
    const done = ok(await get(admin, `${BASE}/requests/${first.id}`), 200);
    matchesContract(`${BASE}/requests/{id}`, 'get', 200, done);
    expect(done).toMatchObject({ status: 'done', error_code: null });
    expect(done.connection_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(done.completed_at).not.toBeNull();
    const row = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.meta_page_request')
        .select('secret_ref')
        .where('id', '=', first.id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.secret_ref).toBeNull();

    const list = ok(await get(viewer, BASE), 200);
    matchesContract(BASE, 'get', 200, list);
    const page = list.data.find((p: Json) => p.id === done.connection_id);
    expect(page).toMatchObject({
      page_id: pageA,
      page_name: 'Synthetic API Page',
      status: 'active',
      health: 'ok',
      default_location_id: A.locationIds[0],
    });
    const detail = ok(await get(viewer, `${BASE}/${done.connection_id}`), 200);
    matchesContract(`${BASE}/{id}`, 'get', 200, detail);
    expect(detail.id).toBe(done.connection_id);
    expect(metas.get(pageA)?.controls.isSubscribed(pageA)).toBe(true);
  });

  it('a refused connect ends failed with one fixed code and no secret left (unknown Page: page_unavailable; no lead access: no_lead_access)', async () => {
    const live = rig.secrets.live.size;
    const unknownPage = nextPage();
    const t1 = await tokenFor(unknownPage, { knows: false });
    const q1 = ok(await post(admin, BASE, connectBody(unknownPage, t1)), 202);
    const noLeadsPage = nextPage();
    const t2 = await tokenFor(noLeadsPage);
    metas.get(noLeadsPage)?.controls.revokeAccess(noLeadsPage);
    const q2 = ok(await post(admin, BASE, connectBody(noLeadsPage, t2)), 202);
    await rig.drain();
    expect(ok(await get(admin, `${BASE}/requests/${q1.id}`), 200)).toMatchObject({
      status: 'failed',
      error_code: 'page_unavailable',
      connection_id: null,
    });
    expect(ok(await get(admin, `${BASE}/requests/${q2.id}`), 200)).toMatchObject({
      status: 'failed',
      error_code: 'no_lead_access',
    });
    expect(rig.secrets.live.size).toBe(live);
  });

  it('a second tenant asking for a Page tenant A holds fails exactly like an unknown Page, and says nothing about A (A10 c)', async () => {
    const held = await connect(admin);
    const token = await tokenFor(held.pageId); // a second token for the same Meta: the Page is known to it
    const queued = ok(await post(adminB, BASE, connectBody(held.pageId, token)), 202);
    await rig.drain();
    const done = ok(await get(adminB, `${BASE}/requests/${queued.id}`), 200);
    expect(done).toMatchObject({ status: 'failed', error_code: 'page_unavailable', connection_id: null });
    expect(JSON.stringify(done)).not.toContain(A.tenantId);
    expect(ok(await get(adminB, BASE), 200).data).toEqual([]);
    expect(ok(await get(admin, `${BASE}/${held.connectionId}`), 200).status).toBe('active');
    // B's refused request did not unsubscribe A's Page (one Meta, two tokens: the subscription belongs to the Page)
    expect(metas.get(held.pageId)?.controls.isSubscribed(held.pageId)).toBe(true);
  });

  it('refuses a body that is not valid: 400 bad_request, nothing stored', async () => {
    const live = rig.secrets.live.size;
    const rowsBefore = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.meta_page_request').select('id').execute(),
    );
    const token = await tokenFor(nextPage());
    for (const bad of [
      connectBody('not-a-page-id', token),
      connectBody('', token),
      connectBody(nextPage(), ''),
      { page_id: nextPage(), page_name: 'x' }, // no token
      { ...connectBody(nextPage(), token), unexpected: true },
      connectBody(nextPage(), token, { page_name: '' }),
    ])
      problem(await post(admin, BASE, bad), 'bad_request');
    expect(rig.secrets.live.size).toBe(live);
    const rowsAfter = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db.selectFrom('inbound.meta_page_request').select('id').execute(),
    );
    expect(rowsAfter.length).toBe(rowsBefore.length);
  });
});

describe('pause, resume, reconnect, remove, change the default Location', () => {
  it('pause and resume: 202 then done; the Page reads paused, then active', async () => {
    const c = await connect(admin);
    const paused = ok(await post(admin, `${BASE}/${c.connectionId}/pause`, {}), 202);
    matchesContract(`${BASE}/{id}/pause`, 'post', 202, paused);
    expect(paused).toMatchObject({ kind: 'pause', status: 'pending', connection_id: c.connectionId });
    await rig.drain();
    expect(ok(await get(admin, `${BASE}/${c.connectionId}`), 200).status).toBe('paused');
    const resumed = ok(await post(admin, `${BASE}/${c.connectionId}/resume`, {}), 202);
    expect(resumed.kind).toBe('resume');
    await rig.drain();
    expect(ok(await get(admin, `${BASE}/${c.connectionId}`), 200).status).toBe('active');
  });

  it('reconnect: the new token goes to the secret store, the old one is deleted, the connection and Page stay', async () => {
    const c = await connect(admin);
    const next = await tokenFor(c.pageId);
    const live = rig.secrets.live.size;
    const queued = ok(await post(admin, `${BASE}/${c.connectionId}/reconnect`, { access_token: next }), 202);
    matchesContract(`${BASE}/{id}/reconnect`, 'post', 202, queued);
    expect(rig.secrets.live.size).toBe(live + 1);
    await rig.drain();
    expect(ok(await get(admin, `${BASE}/requests/${queued.id}`), 200)).toMatchObject({
      status: 'done',
      connection_id: c.connectionId,
    });
    expect(rig.secrets.live.size).toBe(live); // the old token is gone
    expect(ok(await get(admin, `${BASE}/${c.connectionId}`), 200)).toMatchObject({
      page_id: c.pageId,
      status: 'active',
    });
  });

  it('remove: 202 then done; the Page is no longer listed; the route stops routing', async () => {
    const c = await connect(admin);
    const queued = ok(await post(admin, `${BASE}/${c.connectionId}/remove`, {}), 202);
    matchesContract(`${BASE}/{id}/remove`, 'post', 202, queued);
    await rig.drain();
    expect(ok(await get(admin, `${BASE}/requests/${queued.id}`), 200).status).toBe('done');
    expect(ok(await get(admin, BASE), 200).data.map((p: Json) => p.id)).not.toContain(c.connectionId);
    expect(metas.get(c.pageId)?.controls.isSubscribed(c.pageId)).toBe(false);
  });

  it('PATCH changes the default Location (synchronously: it is a bookkeeping column), and 404 for an unknown id', async () => {
    const c = await connect(admin);
    const read = await get(admin, `${BASE}/${c.connectionId}`);
    const etag = read.headers.find(([k]) => k === 'etag')?.[1] ?? '"1"';
    const res = await call(
      'PATCH',
      admin,
      `${BASE}/${c.connectionId}`,
      { default_location_id: A.locationIds[0] },
      uuidv7(),
      {
        'if-match': etag,
      },
    );
    expect([200, 204], res.body).toContain(res.status);
    expect(ok(await get(admin, `${BASE}/${c.connectionId}`), 200).default_location_id).toBe(A.locationIds[0]);
    const unknown = await call(
      'PATCH',
      admin,
      `${BASE}/${UNKNOWN_ID}`,
      { default_location_id: A.locationIds[0] },
      uuidv7(),
      {
        'if-match': '"1"',
      },
    );
    expect(unknown.status).toBe(404);
  });
});

describe('permissions', () => {
  it('a viewer cannot write: 403 on every write, before the body is read; a caller without the right reads nothing', async () => {
    const c = await connect(admin);
    problem(await post(viewer, BASE, { nonsense: true }), 'forbidden'); // 403, not 400
    problem(await post(viewer, BASE, connectBody(nextPage(), 'x')), 'forbidden');
    for (const [action, body] of [
      ['pause', {}],
      ['resume', {}],
      ['reconnect', { access_token: 'x' }],
      ['remove', {}],
    ] as const)
      problem(await post(viewer, `${BASE}/${c.connectionId}/${action}`, body), 'forbidden');
    problem(
      await call(
        'PATCH',
        viewer,
        `${BASE}/${c.connectionId}`,
        { default_location_id: A.locationIds[0] },
        uuidv7(),
        {
          'if-match': '"1"',
        },
      ),
      'forbidden',
    );
    problem(await get(nobody, BASE), 'forbidden');
    problem(await get(nobody, `${BASE}/${c.connectionId}`), 'forbidden');
    problem(await get(nobody, `${BASE}/requests/${UNKNOWN_ID}`), 'forbidden');
    // the viewer can read, so the 403s above are about the write right
    expect(ok(await get(viewer, `${BASE}/${c.connectionId}`), 200).id).toBe(c.connectionId);
    // nothing was stored by the refused writes
    expect(ok(await get(admin, `${BASE}/${c.connectionId}`), 200).status).toBe('active');
  });
});

describe("isolation: another tenant's ids answer 404 on every route, like an unknown id", () => {
  it('GET, pause, resume, reconnect, remove and PATCH of A’s connection from B are the same 404 as an unknown id; nothing changes, no token is kept; B sees its own', async () => {
    const a = await connect(admin);
    const b = await connect(adminB);
    const live = rig.secrets.live.size;

    const probes: [string, string, unknown, Record<string, string>][] = [
      ['GET', '', undefined, {}],
      ['POST', '/pause', {}, {}],
      ['POST', '/resume', {}, {}],
      ['POST', '/reconnect', { access_token: 'EAAprobe-synthetic-not-real' }, {}],
      ['POST', '/remove', {}, {}],
      ['PATCH', '', { default_location_id: B.locationIds[0] }, { 'if-match': '"1"' }],
    ];
    for (const [method, suffix, body, extra] of probes) {
      const foreign = await call(method, adminB, `${BASE}/${a.connectionId}${suffix}`, body, uuidv7(), extra);
      const unknown = await call(method, adminB, `${BASE}/${UNKNOWN_ID}${suffix}`, body, uuidv7(), extra);
      expect(foreign.status, `${method} ${suffix}: ${foreign.body}`).toBe(404);
      expect(asUnknown(foreign, a.connectionId), `${method} ${suffix}`).toEqual(
        asUnknown(unknown, UNKNOWN_ID),
      );
    }
    // nothing was queued, no token was kept, and A's connection is as it was
    expect(rig.secrets.live.size).toBe(live);
    await rig.drain();
    expect(ok(await get(admin, `${BASE}/${a.connectionId}`), 200)).toMatchObject({ status: 'active' });
    expect(metas.get(a.pageId)?.controls.isSubscribed(a.pageId)).toBe(true);

    // B's own data: its list and its own connection answer, and B can pause it
    const listB = ok(await get(adminB, BASE), 200);
    expect(listB.data.map((p: Json) => p.id)).toContain(b.connectionId);
    expect(listB.data.map((p: Json) => p.id)).not.toContain(a.connectionId);
    const listA = ok(await get(admin, BASE), 200);
    expect(listA.data.map((p: Json) => p.id)).not.toContain(b.connectionId);
    expect(ok(await get(adminB, `${BASE}/${b.connectionId}`), 200).id).toBe(b.connectionId);
    ok(await post(adminB, `${BASE}/${b.connectionId}/pause`, {}), 202);
    await rig.drain();
    expect(ok(await get(adminB, `${BASE}/${b.connectionId}`), 200).status).toBe('paused');
  });

  it('a request of A answers 404 for B, like an unknown request; B reads its own request', async () => {
    const a = await connect(admin);
    const b = await connect(adminB);
    const foreign = await get(adminB, `${BASE}/requests/${a.queued.id}`);
    const unknown = await get(adminB, `${BASE}/requests/${UNKNOWN_ID}`);
    expect(foreign.status).toBe(404);
    expect(asUnknown(foreign, a.queued.id)).toEqual(asUnknown(unknown, UNKNOWN_ID));
    expect(ok(await get(adminB, `${BASE}/requests/${b.queued.id}`), 200).id).toBe(b.queued.id);
    // a malformed id answers the same 404
    expect((await get(adminB, `${BASE}/not-a-uuid`)).status).toBe(404);
    expect((await get(adminB, `${BASE}/requests/not-a-uuid`)).status).toBe(404);
  });
});

describe('no token and no secret reference leave the secret store', () => {
  it('the tokens are in no response, no log line, no database row; the references are in no response or log', async () => {
    const c = await connect(admin);
    const next = await tokenFor(c.pageId);
    ok(await post(admin, `${BASE}/${c.connectionId}/reconnect`, { access_token: next }), 202);
    await rig.drain();
    const tokens = [c.token, next];
    // a token anywhere in the database (every table, audit and work items included) is a leak
    expect(await scan(tokens)).toEqual({});
    for (const line of logs)
      for (const n of [...tokens, `sec_${TOKEN_PURPOSE}`]) expect(line).not.toContain(n);
    const responses = [
      (await get(admin, BASE)).body,
      (await get(admin, `${BASE}/${c.connectionId}`)).body,
      JSON.stringify(c.queued),
      JSON.stringify(c.done),
    ].join('\n');
    for (const n of [...tokens, 'secret_ref', 'secretRef', `sec_${TOKEN_PURPOSE}`, 'access_token'])
      expect(responses).not.toContain(n);
    // a refused request left nothing either: the failed request rows hold no reference
    const stuck = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .selectFrom('inbound.meta_page_request')
        .select(['status', 'secret_ref'])
        .where('status', '<>', 'pending')
        .execute(),
    );
    expect(stuck.every((r) => r.secret_ref === null)).toBe(true);
  });
});
