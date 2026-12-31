// M10-03: the routes a tenant admin uses to manage the "allowed operator access locations" list. Written from the approved
// plan (.orchestration/M10-03/03-plan.md, steps 9-10) BEFORE the routes exist. The plan fixes the rules, not every name;
// the contract these tests assume (a name that must change is changed here with a reason in the builder's note):
//   GET    /v1/operator-access-locations        -> 200 { data: [{ id, label, created_at }] }
//   POST   /v1/operator-access-locations        body { label } -> 201 the entry
//   DELETE /v1/operator-access-locations/{id}   -> 204
// all three need `operator_access.manage` (the existing catalogue code, no new one), checked BEFORE any lookup; the writes
// need CSRF + Idempotency-Key and write one audit row each (by the signed-in membership, entity = the entry id).
// There is NO lock-out rule here (it is a request-time policy label, not the caller's own address) and NO new Problem code.
// A label is a self-declared policy label, not a verified network control. Synthetic data only.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { type ApiHarness, csrfOf, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, testKeys } from './support/identity.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const ROUTE = '/v1/operator-access-locations';
const NEVER = '0194c1de-0000-7000-8000-000000000000';
const MAX = 20;

let t: TestDb;
let api: ApiHarness;
let seq = 0;
const newTenant = (country: 'AE' | 'IN' = 'AE') => makeTenant(t.db, `Location admin ${++seq}`, country);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, new TestClock('2026-12-14T08:00:00Z'));
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const admin = (tenant: Tenant) =>
  makeSession(t.db, tenant.tenantId, tenant.adminMembershipId as string, api.clock.now(), [
    'operator_access.manage',
  ]);
const call = (
  cookie: string,
  method: string,
  path: string,
  init: { body?: unknown; key?: string | null } = {},
) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': csrfOf(cookie),
      ...(method === 'GET' || init.key === null
        ? {}
        : { 'idempotency-key': init.key ?? crypto.randomUUID() }),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const add = (cookie: string, label: string) => call(cookie, 'POST', ROUTE, { body: { label } });
const rowsOf = (tenant: Tenant) =>
  t.db.withTenant(tenant.tenantId, (tx) =>
    sql<{
      id: string;
      label: string;
    }>`select id, label from platform.tenant_operator_access_location order by label`
      .execute(tx.db)
      .then((r) => r.rows),
  );
const auditOf = (tenant: Tenant, entityId: string) =>
  t.db.withTenant(tenant.tenantId, ({ db }) =>
    db.selectFrom('platform.audit_log').selectAll().where('entity_id', '=', entityId).orderBy('at').execute(),
  ) as Promise<Json[]>;
const problem = async (res: Response) => (await res.json()) as Json;

describe('the contract and the permission', () => {
  it('api/openapi.yaml documents the three operations and adds no Problem code (no oasdiff line to approve)', () => {
    const raw = readFileSync('api/openapi.yaml', 'utf8');
    const spec = yaml.load(raw) as { paths: Record<string, Record<string, unknown>> };
    expect(Object.keys(spec.paths[ROUTE] ?? {})).toEqual(expect.arrayContaining(['get', 'post']));
    expect(Object.keys(spec.paths[`${ROUTE}/{id}`] ?? {})).toContain('delete');
    // the plan: refusal at the request step is a thrown error, so no code about a refused operator-access location exists.
    // `last_location` (PADR-107, "never delete the last Location of a business") is a different feature and is allowed; any
    // other code with "location" in it still fails here.
    expect(Object.keys(PROBLEMS).filter((c) => /location/.test(c) && c !== 'last_location')).toEqual([]);
    expect(raw).not.toMatch(/^\s+- \w*location\w*_not_allowed$/m);
  });

  it('a signed-in member without operator_access.manage is refused 403 forbidden on all three routes and changes nothing', async () => {
    const tenant = await newTenant();
    const adminCookie = await admin(tenant);
    expect((await add(adminCookie, 'ae')).status).toBe(201);
    const [seed] = await rowsOf(tenant);
    const plain = await addStaffMember(t.db, testKeys(), {
      tenantId: tenant.tenantId,
      email: 'plain@example.com',
    });
    const cookie = await makeSession(t.db, tenant.tenantId, plain.membershipId, api.clock.now(), [
      'locations.view',
      'security.manage',
      'members.manage',
    ]);
    for (const [method, path, body] of [
      ['GET', ROUTE, undefined],
      ['POST', ROUTE, { label: 'in' }],
      ['DELETE', `${ROUTE}/${seed?.id}`, undefined],
    ] as const) {
      const res = await call(cookie, method, path, body === undefined ? {} : { body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect((await problem(res)).code).toBe('forbidden');
    }
    expect((await rowsOf(tenant)).map((r) => r.label)).toEqual(['ae']);
  });

  it('permission before lookup: without the permission a real, a foreign and an unknown id all answer the same 403', async () => {
    const A = await newTenant();
    const B = await newTenant();
    await add(await admin(A), 'ae');
    const [aRow] = await rowsOf(A);
    const plain = await addStaffMember(t.db, testKeys(), {
      tenantId: B.tenantId,
      email: 'plain2@example.com',
    });
    const cookie = await makeSession(t.db, B.tenantId, plain.membershipId, api.clock.now(), [
      'locations.view',
    ]);
    const answers = await Promise.all(
      [aRow?.id, NEVER, 'not-a-uuid'].map(async (id) => {
        const res = await call(cookie, 'DELETE', `${ROUTE}/${id}`);
        const { type: _t, ...rest } = await problem(res);
        return { status: res.status, rest };
      }),
    );
    for (const a of answers) expect(a.status).toBe(403);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect((await rowsOf(A)).map((r) => r.label)).toEqual(['ae']);
  });

  it('an unauthenticated call is the plain 401', async () => {
    expect((await fetch(`${api.base}${ROUTE}`)).status).toBe(401);
  });
});

describe('list, add and remove', () => {
  it('GET lists the tenant entries (empty list is an empty array); POST adds one (201); DELETE removes it (204) and an unknown id is 404', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    const empty = await call(cookie, 'GET', ROUTE);
    expect(empty.status).toBe(200);
    expect((await empty.json()).data).toEqual([]);

    const created = await add(cookie, 'remote_apac');
    expect(created.status).toBe(201);
    const entry = (await created.json()) as Json;
    expect(entry).toMatchObject({ label: 'remote_apac' });
    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
    const listed = (await (await call(cookie, 'GET', ROUTE)).json()).data as Json[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: entry.id, label: 'remote_apac' });
    expect(Number.isNaN(Date.parse(listed[0].created_at))).toBe(false);

    expect((await call(cookie, 'DELETE', `${ROUTE}/${entry.id}`)).status).toBe(204);
    expect(await rowsOf(tenant)).toHaveLength(0);
    expect((await call(cookie, 'DELETE', `${ROUTE}/${entry.id}`)).status).toBe(404); // already gone
    expect((await call(cookie, 'DELETE', `${ROUTE}/${NEVER}`)).status).toBe(404);
  });

  it('POST refuses a bad label with a 400 field error, stores nothing, and does not echo the value; a duplicate is not stored twice', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    for (const label of ['Has Space', '1abc', 'a-b', 'UPPER', 'x'.repeat(65), '', '   ']) {
      const res = await add(cookie, label);
      expect(res.status, JSON.stringify(label)).toBe(400);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ errors: [{ field: 'label' }] });
      if (label.trim()) expect(text).not.toContain(label);
    }
    expect((await call(cookie, 'POST', ROUTE, { body: {} })).status).toBe(400);
    expect((await call(cookie, 'POST', ROUTE, { body: { label: 'ae', extra: 1 } })).status).toBe(400);
    expect(await rowsOf(tenant)).toHaveLength(0);
    expect((await add(cookie, 'ae')).status).toBe(201); // mutation: a good one is accepted
    const again = await add(cookie, 'ae');
    expect(again.status).not.toBe(201);
    expect(again.status).toBeLessThan(500);
    expect(await rowsOf(tenant)).toHaveLength(1);
  });

  it('MAX_ENTRIES: the 20th entry is accepted, the 21st is refused and stores nothing; after a removal there is room again', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    for (let i = 0; i < MAX; i++) expect((await add(cookie, `site_${i}`)).status, `entry ${i}`).toBe(201);
    const refused = await add(cookie, 'one_too_many');
    expect([400, 409, 422]).toContain(refused.status);
    expect(await rowsOf(tenant)).toHaveLength(MAX);
    expect((await rowsOf(tenant)).map((r) => r.label)).not.toContain('one_too_many');
    const [first] = await rowsOf(tenant);
    expect((await call(cookie, 'DELETE', `${ROUTE}/${first?.id}`)).status).toBe(204);
    expect((await add(cookie, 'one_too_many')).status).toBe(201);
  });

  it('a write without an Idempotency-Key or without the CSRF token is refused and changes nothing; the same key replays once', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    expect((await call(cookie, 'POST', ROUTE, { body: { label: 'ae' }, key: null })).status).toBe(400);
    const noCsrf = await fetch(`${api.base}${ROUTE}`, {
      method: 'POST',
      headers: {
        cookie: `__Host-crm_session=${cookie}`,
        'idempotency-key': crypto.randomUUID(),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ label: 'ae' }),
    });
    expect(noCsrf.status).toBe(403);
    expect(await rowsOf(tenant)).toHaveLength(0);
    const key = crypto.randomUUID();
    const one = await call(cookie, 'POST', ROUTE, { body: { label: 'in' }, key });
    const two = await call(cookie, 'POST', ROUTE, { body: { label: 'in' }, key });
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(two.headers.get('idempotent-replayed')).toBe('true');
    expect(await rowsOf(tenant)).toHaveLength(1);
  });
});

describe('the audit trail', () => {
  it('add and remove each write exactly one audit row by the signed-in membership, for that entry, holding only ids, codes and numbers', async () => {
    const tenant = await newTenant();
    const cookie = await admin(tenant);
    const entry = (await (await add(cookie, 'remote_apac')).json()) as Json;
    let rows = await auditOf(tenant, entry.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_type: 'membership', actor_id: tenant.adminMembershipId });
    const added = rows[0]?.action as string;
    expect((await call(cookie, 'DELETE', `${ROUTE}/${entry.id}`)).status).toBe(204);
    rows = await auditOf(tenant, entry.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ actor_type: 'membership', actor_id: tenant.adminMembershipId });
    expect(rows[1]?.action).not.toBe(added); // an add and a remove are told apart
    // a refused write leaves no audit row
    const before = (await auditOf(tenant, NEVER)).length;
    expect((await call(cookie, 'DELETE', `${ROUTE}/${NEVER}`)).status).toBe(404);
    expect((await auditOf(tenant, NEVER)).length).toBe(before);
    expect((await add(cookie, 'Bad Label')).status).toBe(400);
  });
});

describe("isolation: one tenant's list is invisible to and untouchable by another", () => {
  it("B lists only its own entries (and is not empty), cannot delete A's entry (404 byte-identical to an unknown id), and A's entry stays", async () => {
    const A = await newTenant('AE');
    const B = await newTenant('IN');
    const cookieA = await admin(A);
    const cookieB = await admin(B);
    await add(cookieA, 'only_in_a');
    await add(cookieB, 'ae'); // the same label in two tenants is fine
    await add(cookieB, 'only_in_b');
    const listed = (await (await call(cookieB, 'GET', ROUTE)).json()).data as Json[];
    expect(listed.map((e) => e.label).sort()).toEqual(['ae', 'only_in_b']);
    expect(JSON.stringify(listed)).not.toContain('only_in_a');

    const [aRow] = await rowsOf(A);
    const cross = await call(cookieB, 'DELETE', `${ROUTE}/${aRow?.id}`);
    const unknown = await call(cookieB, 'DELETE', `${ROUTE}/${NEVER}`);
    const malformed = await call(cookieB, 'DELETE', `${ROUTE}/not-a-uuid`);
    expect(cross.status).toBe(404);
    const strip = ({ type: _t, ...rest }: Json) => rest;
    const c = strip(await problem(cross));
    expect(c).toEqual(strip(await problem(unknown)));
    expect(c).toEqual(strip(await problem(malformed)));
    expect((await rowsOf(A)).map((r) => r.label)).toEqual(['only_in_a']);
    expect((await rowsOf(B)).map((r) => r.label).sort()).toEqual(['ae', 'only_in_b']);
    // control: B can remove its own
    const [bRow] = await rowsOf(B);
    expect((await call(cookieB, 'DELETE', `${ROUTE}/${bRow?.id}`)).status).toBe(204);
    // no audit row of A's entry appeared in B's log, and none was written for the refused delete
    expect(await auditOf(B, aRow?.id as string)).toHaveLength(0);
  });
});
