// Task API (M1-12; PADR-013, 014, 040, CR-020): tasks over HTTP with ETag and If-Match on PATCH (428/412), an
// Idempotency-Key on every create and action (a replay answers the same and makes nothing new), writes answering
// {id, version} only (the idempotency store never holds a title), tasks.view / tasks.manage per Location (a task with
// no Location needs a tenant-wide grant), a held Contact's task 404 without retention_hold.view and an audited holder
// read, erased Contacts 410 then 404, merged Contacts 301/409, the new problem code task_subject_mismatch (422), the
// contract schemas, and another tenant's records answering byte-identical to unknown or malformed ids on every route.
// Synthetic data only.
//
// Written from the spec (scratchpad m1-12-spec.md) before the code. Assumed beyond the spec: request bodies in snake
// case (type_code, title, contact_id, inquiry_id, location_id, assignee_membership_id, due_at); the complete action
// takes { note }; the contract schemas are named Task and TaskPage (with data and next_cursor); registerTaskRoutes
// takes { clock, registry, permissions } like the Company routes.
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contactErasureKind,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../src/modules/contact/index.ts';
import {
  inquiryErasureHook,
  inquiryMergeMover,
  registerInquiryPermissions,
  registerInquiryRoutes,
} from '../src/modules/inquiry/index.ts';
import {
  registerTaskPermissions,
  registerTaskRoutes,
  taskErasureHook,
  taskMergeMover,
} from '../src/modules/task/index.ts';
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
let manager: string; // tasks + inquiries + contacts + retention, tenant-wide
let viewer: string; // tasks.view + contacts
let noTasks: string; // contacts only
let noHold: string; // tasks.view + tasks.manage tenant-wide, without retention_hold.view
let cookieB: string;
let reporting: Reporting;
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerTaskPermissions(
  registerInquiryPermissions(registerContactPermissions(platformPermissions())),
);
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const RETENTION = ['retention.manage', 'retention_hold.view'];
const INQUIRIES = ['inquiries.view', 'inquiries.manage'];
const TASKS = ['tasks.view', 'tasks.manage'];
const NEW_CODES = { task_subject_mismatch: 422 } as const;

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
        mergeMovers: [inquiryMergeMover, taskMergeMover],
      });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [inquiryErasureHook, taskErasureHook],
        bus,
        reporting,
      } as never);
      registerInquiryRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        bus,
        reporting,
      } as never);
      registerTaskRoutes(server.app, server.pipeline, { clock, registry, permissions });
    },
  });
  A = await makeTenant(t.db, 'Task API A', 'AE');
  B = await makeTenant(t.db, 'Task API B', 'IN');
  const all = [...CONTACTS, ...RETENTION, ...INQUIRIES, 'inquiry_settings.manage', ...TASKS];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  viewer = await member(A.tenantId, [...CONTACTS, 'tasks.view']);
  noTasks = await member(A.tenantId, CONTACTS);
  noHold = await member(A.tenantId, [...CONTACTS, ...TASKS]);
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
/** the whole answer: status, headers (apart from Date and X-Correlation-Id) and body */
const whole = async (res: Response) =>
  stable({ status: res.status, headers: [...res.headers.entries()], body: await res.text() });
const read = (cookie: string, path: string) =>
  fetch(url(path), { ...withSession(cookie), redirect: 'manual' });
const contact = async (tenant: T, name: string, cookie = manager, locationId = tenant.locationIds[0]) => {
  const res = await post(cookie, '/v1/contacts', { name, location_id: locationId });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const inquiry = async (tenant: T, contactId: string, cookie = manager) => {
  const res = await post(cookie, '/v1/inquiries', {
    contact_id: contactId,
    location_id: tenant.locationIds[0],
  });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
};
const task = async (body: Record<string, unknown>, cookie = manager) => {
  const res = await post(cookie, '/v1/tasks', { type_code: 'follow_up', ...body });
  expect(res.status, JSON.stringify(body)).toBe(201);
  return (await res.json()).id as string;
};
const ids = (body: { data: { id: string }[] }) => body.data.map((x) => x.id);
/** asserts a problem response: status, code, and the contract's Problem schema */
const problem = async (res: Response, code: keyof typeof PROBLEMS) => {
  const body = await res.json();
  expect({ status: res.status, code: body.code }).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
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
const taskCount = async (tenant: T) =>
  (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from task.task`.execute(tx.db),
    )
  ).rows[0]?.n ?? 0;
const poolB = () =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'task-api-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'task-api-d' });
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

describe('the contract lists the new problem code', () => {
  it('task_subject_mismatch is in the problem registry with 422 and in the Problem.code enum of api/openapi.yaml', () => {
    const text = readFileSync('api/openapi.yaml', 'utf8');
    for (const [code, status] of Object.entries(NEW_CODES)) {
      expect(PROBLEMS[code as keyof typeof PROBLEMS]?.status, code).toBe(status);
      expect(text, code).toMatch(new RegExp(`^\\s+- ${code}$`, 'm'));
    }
  });

  it('every task route is in the contract', () => {
    const paths = (
      yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
        paths: Record<string, Record<string, unknown>>;
      }
    ).paths;
    const want: [string, string[]][] = [
      ['/v1/tasks', ['get', 'post']],
      ['/v1/tasks/{id}', ['get', 'patch']],
      ['/v1/tasks/{id}/complete', ['post']],
      ['/v1/tasks/{id}/reopen', ['post']],
      ['/v1/tasks/{id}/cancel', ['post']],
      ['/v1/contacts/{id}/tasks', ['get']],
    ];
    for (const [path, methods] of want)
      for (const m of methods) expect(paths[path]?.[m], `${m.toUpperCase()} ${path}`).toBeDefined();
  });
});

describe('Tasks over HTTP', () => {
  it('creates (idempotent replay, {id, version} only), reads with an ETag, changes with If-Match (428/412), lists', async () => {
    const p = await contact(A, 'Http Task Owner Brindlecombe');
    const key = uuidv7();
    const body = {
      type_code: 'follow_up',
      title: 'Ring Brindlecombe about the crown',
      contact_id: p,
      assignee_membership_id: A.adminMembershipId,
      due_at: '2026-11-12T09:00:00.000Z',
    };
    const create = () =>
      fetch(url('/v1/tasks'), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify(body),
      });
    const before = await taskCount(A);
    const created = await create();
    expect(created.status).toBe(201);
    const w = await created.json();
    expect(w).toEqual({ id: w.id, version: 1 });
    expect(created.headers.get('location')).toBe(`/v1/tasks/${w.id}`);
    const replay = await create();
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(w);
    expect(await taskCount(A)).toBe(before + 1);

    const got = await read(viewer, `/v1/tasks/${w.id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get('etag')).toBe('"1"');
    const tk = await got.json();
    validate('Task', tk);
    expect(tk).toMatchObject({
      id: w.id,
      type_code: 'follow_up',
      title: 'Ring Brindlecombe about the crown',
      contact_id: p,
      inquiry_id: null,
      location_id: A.locationIds[0],
      assignee_membership_id: A.adminMembershipId,
      state: 'open',
      origin: 'user',
      completion_note: null,
      version: 1,
    });
    expect(new Date(tk.due_at).toISOString()).toBe('2026-11-12T09:00:00.000Z');

    const path = `/v1/tasks/${w.id}`;
    expect((await send('PATCH', manager, path, { title: 'x' })).status).toBe(428);
    const stale = await send('PATCH', manager, path, { title: 'x' }, { 'if-match': '"9"' });
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"1"');
    const ok = await send(
      'PATCH',
      manager,
      path,
      { title: 'Ring Brindlecombe twice' },
      { 'if-match': '"1"' },
    );
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: w.id, version: 2 });
    // how a task came to be is never writable
    for (const sneaky of [
      { origin: 'automation' },
      { type_code: 'deadline' },
      { execution_key: 'x' },
      { state: 'done' },
    ])
      expect(
        (await send('PATCH', manager, path, sneaky, { 'if-match': '"2"' })).status,
        JSON.stringify(sneaky),
      ).toBe(400);

    const list = await (await read(viewer, '/v1/tasks?limit=200')).json();
    validate('TaskPage', list);
    expect(ids(list)).toContain(w.id);
    const filtered = async (qs: string) =>
      ids(await (await read(viewer, `/v1/tasks?limit=200&${qs}`)).json());
    expect(await filtered(`contact_id=${p}`)).toEqual([w.id]);
    expect(await filtered(`contact_id=${p}&state=open`)).toEqual([w.id]);
    expect(await filtered(`contact_id=${p}&state=done`)).toEqual([]);
    expect(await filtered(`contact_id=${p}&assignee=${A.adminMembershipId}`)).toEqual([w.id]);
    expect(await filtered(`contact_id=${p}&due_before=2026-11-12T08:00:00.000Z`)).toEqual([]);
    expect(await filtered(`contact_id=${p}&due_before=2026-11-12T10:00:00.000Z`)).toEqual([w.id]);
    const ofContact = await (await read(viewer, `/v1/contacts/${p}/tasks`)).json();
    validate('TaskPage', ofContact);
    expect(ids(ofContact)).toEqual([w.id]);

    // pages with a cursor
    await task({ contact_id: p });
    const first = await (await read(viewer, `/v1/tasks?contact_id=${p}&limit=1`)).json();
    expect(first.data).toHaveLength(1);
    expect(first.next_cursor).not.toBeNull();
    const second = await (
      await read(viewer, `/v1/tasks?contact_id=${p}&limit=1&cursor=${first.next_cursor}`)
    ).json();
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).not.toBe(first.data[0].id);
  });

  it('complete, reopen and cancel answer {id, version}; a replayed action changes nothing more', async () => {
    const id = await task({ type_code: 'manual', title: 'Http state machine' });
    const key = uuidv7();
    const complete = () =>
      fetch(url(`/v1/tasks/${id}/complete`), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify({ note: 'Called back' }),
      });
    const done = await complete();
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ id, version: 2 });
    const again = await complete();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ id, version: 2 });
    const body = await (await read(manager, `/v1/tasks/${id}`)).json();
    expect(body).toMatchObject({ state: 'done', completion_note: 'Called back', version: 2 });
    expect(body.done_at).not.toBeNull();

    const reopened = await post(manager, `/v1/tasks/${id}/reopen`);
    expect(reopened.status).toBe(200);
    expect(await reopened.json()).toEqual({ id, version: 3 });
    expect(await (await read(manager, `/v1/tasks/${id}`)).json()).toMatchObject({
      state: 'open',
      done_at: null,
    });
    const cancelled = await post(manager, `/v1/tasks/${id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ id, version: 4 });
    expect(await (await read(manager, `/v1/tasks/${id}`)).json()).toMatchObject({ state: 'cancelled' });
  });

  it('an Inquiry of another Contact is refused with task_subject_mismatch (422); unknown type code 400', async () => {
    const p = await contact(A, 'Http Subject Owner');
    const other = await contact(A, 'Http Subject Other');
    const own = await inquiry(A, p);
    const foreign = await inquiry(A, other);
    expect(
      (await post(manager, '/v1/tasks', { type_code: 'follow_up', contact_id: p, inquiry_id: own })).status,
    ).toBe(201);
    await problem(
      await post(manager, '/v1/tasks', { type_code: 'follow_up', contact_id: p, inquiry_id: foreign }),
      'task_subject_mismatch',
    );
    expect((await post(manager, '/v1/tasks', { type_code: 'Call her back' })).status).toBe(400);
    expect((await post(manager, '/v1/tasks', { type_code: 'manual', title: 'z'.repeat(201) })).status).toBe(
      400,
    );
  });

  it('needs tasks.manage to change and tasks.view to read; unknown or malformed ids are 404', async () => {
    const id = await task({ type_code: 'manual' });
    expect((await post(viewer, '/v1/tasks', { type_code: 'manual' })).status).toBe(403);
    expect(
      (await send('PATCH', viewer, `/v1/tasks/${id}`, { title: 'x' }, { 'if-match': '"1"' })).status,
    ).toBe(403);
    for (const action of ['complete', 'reopen', 'cancel'])
      expect((await post(viewer, `/v1/tasks/${id}/${action}`)).status, action).toBe(403);
    expect((await read(noTasks, `/v1/tasks/${id}`)).status).toBe(403);
    expect((await read(noTasks, '/v1/tasks')).status).toBe(403);
    expect((await read(viewer, `/v1/tasks/${id}`)).status).toBe(200);
    const unknown = await capture(url(`/v1/tasks/${uuidv7()}`), withSession(manager));
    const malformed = await capture(url('/v1/tasks/not-a-uuid'), withSession(manager));
    expect(unknown.status).toBe(404);
    expect(stable(malformed)).toEqual(stable(unknown));
  });

  it('the title and the completion note are never in the idempotency store, the feed or the audit (scan of every table)', async () => {
    const id = await task({ type_code: 'manual', title: 'Quorvantile shade check' });
    expect(
      (
        await send(
          'PATCH',
          manager,
          `/v1/tasks/${id}`,
          { title: 'Quorvantile shade recheck' },
          { 'if-match': '"1"' },
        )
      ).status,
    ).toBe(200);
    expect(
      (await post(manager, `/v1/tasks/${id}/complete`, { note: 'Xebrillian tone confirmed' })).status,
    ).toBe(200);
    expect(await scan(['Quorvantile', 'Xebrillian'])).toEqual({ 'task.task': 1 });
  });
});

describe('merged, held, erased and Location-scoped Contacts', () => {
  it('a merged Contact’s task list answers 301 to the survivor, a create for it 409; the tasks move', async () => {
    const dup = await contact(A, 'Http Task Merge Dup');
    const keep = await contact(A, 'Http Task Merge Keep');
    const id = await task({ contact_id: dup });
    const prop = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup, survivor_id: keep })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    const old = await read(manager, `/v1/contacts/${dup}/tasks`);
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe(`/v1/contacts/${keep}/tasks`);
    await problem(
      await post(manager, '/v1/tasks', { type_code: 'follow_up', contact_id: dup }),
      'record_merged',
    );
    expect((await (await read(manager, `/v1/tasks/${id}`)).json()).contact_id).toBe(keep);
    expect(ids(await (await read(manager, `/v1/contacts/${keep}/tasks`)).json())).toEqual([id]);
  });

  it('a held Contact’s task is 404 without retention_hold.view (like an unknown one) and left out of lists; a holder reads it, audited', async () => {
    const p = await contact(A, 'Http Task Held Owner');
    const id = await task({ contact_id: p, title: 'Held Vantreuil reminder' });
    const free = await task({ type_code: 'manual' }); // a task of no Contact stays listed
    await hold(p);
    const hidden = await capture(url(`/v1/tasks/${id}`), withSession(viewer));
    const unknown = await capture(url(`/v1/tasks/${uuidv7()}`), withSession(viewer));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    const listed = ids(await (await read(viewer, '/v1/tasks?limit=200')).json());
    expect(listed).not.toContain(id);
    expect(listed).toContain(free);
    const byFilter = await read(viewer, `/v1/tasks?contact_id=${p}`);
    if (byFilter.status === 200) expect((await byFilter.json()).data).toEqual([]);
    else expect(byFilter.status).toBe(404);
    expect((await read(viewer, `/v1/contacts/${p}/tasks`)).status).toBe(404);
    // a writer without retention_hold.view cannot reach it either, nor attach a new task to the held Contact
    expect((await post(noHold, `/v1/tasks/${id}/complete`)).status).toBe(404);
    expect((await post(noHold, '/v1/tasks', { type_code: 'follow_up', contact_id: p })).status).toBe(404);

    const audits = () =>
      t.db.withTenant(A.tenantId, (tx) =>
        sql<{ action: string; data: unknown }>`select action, data from platform.audit_log
            where action = 'task.held_read' and entity_id in (${id}, ${p})`.execute(tx.db),
      );
    expect((await audits()).rows).toEqual([]);
    const got = await read(manager, `/v1/tasks/${id}`);
    expect(got.status).toBe(200);
    expect((await got.json()).title).toBe('Held Vantreuil reminder');
    const after = (await audits()).rows;
    expect(after.length).toBeGreaterThan(0);
    expect(JSON.stringify(after)).not.toMatch(/Vantreuil|Held Owner/);
    expect(ids(await (await read(manager, `/v1/contacts/${p}/tasks`)).json())).toEqual([id]);
  });

  it('a caller limited to one Location cannot see, list or change a task of another Location or of no Location', async () => {
    const loc2 = await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const here = await task({ contact_id: await contact(A, 'Scope Task Here') });
    const thereContact = await contact(A, 'Scope Task There', manager, loc2.id);
    const there = await task({ contact_id: thereContact });
    const nowhere = await task({ type_code: 'manual' });
    const limited = await member(A.tenantId, [...CONTACTS, ...TASKS], A.locationIds[0]);
    const listed = ids(await (await read(limited, '/v1/tasks?limit=200')).json());
    expect(listed).toContain(here);
    expect(listed).not.toContain(there);
    expect(listed).not.toContain(nowhere);
    const unknown = await capture(url(`/v1/tasks/${uuidv7()}`), withSession(limited));
    for (const id of [there, nowhere]) {
      const hidden = await capture(url(`/v1/tasks/${id}`), withSession(limited));
      expect(hidden.status).toBe(404);
      expect(stable(hidden)).toEqual(stable(unknown));
      expect((await post(limited, `/v1/tasks/${id}/complete`)).status).toBe(404);
    }
    expect((await read(limited, `/v1/tasks/${here}`)).status).toBe(200);
    expect(
      (await post(limited, '/v1/tasks', { type_code: 'follow_up', contact_id: thereContact })).status,
    ).toBe(404);
    // a task of no Location needs a tenant-wide grant
    expect((await post(limited, '/v1/tasks', { type_code: 'manual' })).status).not.toBe(201);
    // moving a task into a Location the caller may not see is refused
    expect(
      (await send('PATCH', limited, `/v1/tasks/${here}`, { location_id: loc2.id }, { 'if-match': '"1"' }))
        .status,
    ).not.toBe(200);
  });
});

describe('isolation', () => {
  it("another tenant's task, Contact and Inquiry answer like unknown ones on every task route; B's own work", async () => {
    const p = await contact(A, 'Http Foreign Task Owner');
    const inq = await inquiry(A, p);
    const id = await task({ contact_id: p, inquiry_id: inq, title: 'Foreign title' });
    // B's own task works on the same routes (the 404s below cannot come from a broken route)
    const pb = await contact(B, 'Http Own B Task Owner', cookieB);
    const ib = await task({ contact_id: pb }, cookieB);
    for (const path of [`/v1/tasks/${ib}`, `/v1/contacts/${pb}/tasks`])
      expect((await read(cookieB, path)).status, path).toBe(200);

    const cases: [string, string, unknown?][] = [
      ['GET', `/v1/tasks/${id}`],
      ['PATCH', `/v1/tasks/${id}`, { title: 'x' }],
      ['POST', `/v1/tasks/${id}/complete`, {}],
      ['POST', `/v1/tasks/${id}/reopen`, {}],
      ['POST', `/v1/tasks/${id}/cancel`, {}],
      ['GET', `/v1/contacts/${p}/tasks`],
    ];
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
      const unknownPath = path.replaceAll(id, uuidv7()).replaceAll(p, uuidv7());
      const unknown = await capture(url(unknownPath), init());
      const malformedPath = path.replace(/[0-9a-f-]{36}/, 'not-a-uuid');
      const malformed = await capture(url(malformedPath), init());
      expect(foreign.status, `${method} ${path}`).toBe(404);
      expect(stable(foreign), `${method} ${path}`).toEqual(stable(unknown));
      expect(stable(malformed), `${method} ${malformedPath}`).toEqual(stable(unknown));
    }
    const listB = await (await read(cookieB, '/v1/tasks?limit=200')).json();
    expect(ids(listB)).toEqual([ib]);
    // a Contact or Inquiry of tenant A in the body answers like an unknown one (status, headers and body)
    for (const [field, foreignId] of [
      ['contact_id', p],
      ['inquiry_id', inq],
    ] as const) {
      const foreign = await post(cookieB, '/v1/tasks', { type_code: 'manual', [field]: foreignId });
      const unknown = await post(cookieB, '/v1/tasks', { type_code: 'manual', [field]: uuidv7() });
      expect(foreign.status, field).toBe(404);
      expect(await whole(foreign), field).toEqual(await whole(unknown));
    }
    expect(await (await read(manager, `/v1/tasks/${id}`)).json()).toMatchObject({
      version: 1,
      state: 'open',
    });
  });
});

describe('the erasure lag', () => {
  // last: the clock only moves forward, and every earlier session ends with the jump
  it('an erased Contact answers 410 on its task routes and for a new task, then 404 after the 35-day lag; its tasks lose their text', async () => {
    const gone = await contact(A, 'Http Erased Task Owner');
    const id = await task({ contact_id: gone, title: 'Wexhollow implant follow-up' });
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await drain();
    expect((await read(manager, `/v1/contacts/${gone}/tasks`)).status).toBe(410);
    expect((await post(manager, '/v1/tasks', { type_code: 'follow_up', contact_id: gone })).status).toBe(410);
    expect(await scan(['Wexhollow'])).toEqual({});
    const kept = await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ type_code: string; state: string; title: string | null }>`
        select type_code, state, title from task.task where id = ${id}`.execute(tx.db),
    );
    expect(kept.rows).toEqual([{ type_code: 'follow_up', state: 'open', title: null }]);
    api.clock.set(new Date(api.clock.now().getTime() + 36 * 86_400_000));
    const later = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      ...CONTACTS,
      ...RETENTION,
      ...TASKS,
    ]);
    expect((await read(later, `/v1/contacts/${gone}/tasks`)).status).toBe(404);
    expect((await post(later, '/v1/tasks', { type_code: 'follow_up', contact_id: gone })).status).toBe(404);
  });
});
