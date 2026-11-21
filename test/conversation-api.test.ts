// Conversation API (M1-13; PADR-014 amendment E, 09:309/310, CR-025): conversations over HTTP with ETag and If-Match
// on PATCH (428/412), an Idempotency-Key on every POST (a replay answers the same and makes nothing new), writes
// answering {id, version} only (the idempotency store never holds a message body), conversations.view /
// conversations.manage per Location, message bodies only with health_data.view (or clinical_record.view) in the
// thread's Location (otherwise the key is omitted, has_body always given) and exactly one audit row per body-bearing
// read, a held Contact's thread 404 without retention_hold.view and an audited holder read, threads held for staff
// visible in their Location, merged Contacts 301, erased 410 then 404, a detached thread still readable, the three new
// problem codes, the contract schemas, another tenant's records answering byte-identical to unknown or malformed ids
// on every route, and no body text in logs, URLs, the idempotency store or any other table. Synthetic data only.
//
// Written from the spec (scratchpad m1-13-spec.md) and api/openapi.yaml before the code. Assumed beyond them:
// registerConversationRoutes(app, pipeline, { clock, registry, permissions }) like the Task routes; the audit rows
// `conversation.messages_read` and `conversation.held_read` are counted by action (their entity id is not assumed).
//
// NOTE: the three new Problem codes (conversation_closed, conversation_already_linked, conversation_subject_mismatch)
// change the Problem.code enum: the oasdiff breaking-change gate runs in GitHub CI only.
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
  conversationErasureHook,
  conversationMergeMover,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import {
  inquiryErasureHook,
  inquiryMergeMover,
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
let loc2: string; // a second Location of tenant A
let manager: string; // everything, tenant-wide, with health_data.view and retention_hold.view
let viewer: string; // conversations.view + contacts, no health data, no hold
let noConv: string; // contacts only
let clinical: string; // conversations.view + clinical_record.view
let healthElsewhere: string; // conversations.view tenant-wide, health_data.view only in Location 2
let cookieB: string;
let reporting: Reporting;
const logs: string[] = [];
const clock = new TestClock('2026-11-09T08:00:00Z');
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerConversationPermissions(
  registerInquiryPermissions(registerContactPermissions(platformPermissions())),
);
const CONTACTS = ['locations.view', 'contacts.view', 'contacts.manage'];
const RETENTION = ['retention.manage', 'retention_hold.view'];
const INQUIRIES = ['inquiries.view', 'inquiries.manage'];
const CONVERSATIONS = ['conversations.view', 'conversations.manage'];
const NEW_CODES = {
  conversation_closed: 409,
  conversation_already_linked: 409,
  conversation_subject_mismatch: 422,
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

/** A new Membership with roles: each entry a permission list, tenant-wide or for one Location. */
async function member(tenantId: string, roles: [string[], string?][]): Promise<string> {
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
  for (const [perms, locationId] of roles)
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: membershipId }, perms, locationId);
  return makeSession(t.db, tenantId, membershipId, api.clock.now(), []);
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
    logSink: (line) => logs.push(line),
    configure: (server) => {
      registerContactRoutes(server.app, server.pipeline, { clock, registry, permissions });
      registerMergeRoutes(server.app, server.pipeline, {
        clock,
        registry,
        mergeMovers: [inquiryMergeMover, conversationMergeMover],
      });
      registerRetentionRoutes(server.app, server.pipeline, { clock, registry });
      registerErasureRoutes(server.app, server.pipeline, {
        clock,
        registry,
        keys: undefined,
        hooks: [inquiryErasureHook, conversationErasureHook],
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
      registerConversationRoutes(server.app, server.pipeline, { clock, registry, permissions });
    },
  });
  A = await makeTenant(t.db, 'Conversation API A', 'AE');
  B = await makeTenant(t.db, 'Conversation API B', 'IN');
  loc2 = (
    await t.db.withTenant(A.tenantId, (tx) =>
      tx.db
        .insertInto('platform.location')
        .values({ name: 'Second place', country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
        .returning('id')
        .executeTakeFirstOrThrow(),
    )
  ).id;
  const all = [
    ...CONTACTS,
    ...RETENTION,
    ...INQUIRIES,
    'inquiry_settings.manage',
    ...CONVERSATIONS,
    'health_data.view',
  ];
  manager = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), all);
  viewer = await member(A.tenantId, [[[...CONTACTS, 'conversations.view']]]);
  noConv = await member(A.tenantId, [[CONTACTS]]);
  clinical = await member(A.tenantId, [[[...CONTACTS, 'conversations.view', 'clinical_record.view']]]);
  healthElsewhere = await member(A.tenantId, [
    [[...CONTACTS, 'conversations.view']],
    [['health_data.view'], loc2],
  ]);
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
const patch = (cookie: string, path: string, body: unknown, version: number) =>
  send('PATCH', cookie, path, body, { 'if-match': `"${version}"` });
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
const conversation = async (body: Record<string, unknown>, cookie = manager) => {
  const res = await post(cookie, '/v1/conversations', { channel: 'whatsapp', ...body });
  expect(res.status, JSON.stringify(body)).toBe(201);
  return (await res.json()).id as string;
};
const message = async (id: string, body: Record<string, unknown>, cookie = manager) => {
  const res = await post(cookie, `/v1/conversations/${id}/messages`, { direction: 'inbound', ...body });
  expect(res.status, JSON.stringify(body)).toBe(201);
  return res.json();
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
const auditCount = async (action: string) =>
  (
    await t.db.withTenant(A.tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from platform.audit_log where action = ${action}`.execute(
        tx.db,
      ),
    )
  ).rows[0]?.n ?? 0;
const stubCount = async (tenant: T) =>
  (
    await t.db.withTenant(tenant.tenantId, (tx) =>
      sql<{ n: number }>`select count(*)::int as n from conversation.message_stub`.execute(tx.db),
    )
  ).rows[0]?.n ?? 0;
const poolB = () =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'conv-api-b', concurrency: 4 });
const poolD = () => new WorkerPool(t.db, registry, clock, { ...REPORTING_POOL, workerId: 'conv-api-d' });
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

describe('the contract', () => {
  it('the three new problem codes are in the registry with their status and in the Problem.code enum of api/openapi.yaml', () => {
    const text = readFileSync('api/openapi.yaml', 'utf8');
    for (const [code, status] of Object.entries(NEW_CODES)) {
      expect(PROBLEMS[code as keyof typeof PROBLEMS]?.status, code).toBe(status);
      expect(text, code).toMatch(new RegExp(`^\\s+- ${code}$`, 'm'));
    }
  });

  it('every conversation route is in the contract, and no sending route or messages.send permission exists', () => {
    const paths = (
      yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
        paths: Record<string, Record<string, unknown>>;
      }
    ).paths;
    const want: [string, string[]][] = [
      ['/v1/conversations', ['get', 'post']],
      ['/v1/conversations/{id}', ['get', 'patch']],
      ['/v1/conversations/{id}/messages', ['get', 'post']],
      ['/v1/contacts/{id}/conversations', ['get']],
    ];
    for (const [path, methods] of want)
      for (const m of methods) expect(paths[path]?.[m], `${m.toUpperCase()} ${path}`).toBeDefined();
    expect(paths['/v1/conversations/{id}']?.delete).toBeUndefined();
    expect(Object.keys(paths).filter((p) => p.startsWith('/v1/conversations') && /send/.test(p))).toEqual([]);
    expect(permissions.has('messages.send')).toBe(false);
    expect(permissions.has('conversations.view') && permissions.has('conversations.manage')).toBe(true);
  });
});

describe('conversations over HTTP', () => {
  it('creates (idempotent replay, {id, version} only), reads with an ETag, changes with If-Match (428/412), lists', async () => {
    const p = await contact(A, 'Http Thread Owner Brinvelle');
    const key = uuidv7();
    const body = {
      channel: 'whatsapp',
      contact_id: p,
      first_touch: { source_category: 'whatsapp_ad', campaign_id: 'cmp_1', ad_id: 'ad_7', organic: false },
      identifiers: { ctwa_clid: 'clid-Brinvelle-9', wa_headline: 'Brinvelle braces offer' },
    };
    const create = () =>
      fetch(url('/v1/conversations'), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify(body),
      });
    const created = await create();
    expect(created.status).toBe(201);
    const w = await created.json();
    expect(w).toEqual({ id: w.id, version: 1 });
    const replay = await create();
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(w);
    const ofP = await (await read(viewer, `/v1/contacts/${p}/conversations`)).json();
    validate('ConversationPage', ofP);
    expect(ids(ofP)).toEqual([w.id]);

    const got = await read(viewer, `/v1/conversations/${w.id}`);
    expect(got.status).toBe(200);
    expect(got.headers.get('etag')).toBe('"1"');
    const text = await got.text();
    const cv = JSON.parse(text);
    validate('Conversation', cv);
    expect(cv).toMatchObject({
      id: w.id,
      channel: 'whatsapp',
      contact_id: p,
      identity_state: 'resolved',
      location_id: A.locationIds[0],
      inquiry_id: null,
      flagged_for_staff: false,
      status: 'open',
      version: 1,
      first_touch: { source_category: 'whatsapp_ad', campaign_id: 'cmp_1', ad_id: 'ad_7' },
    });
    // identifiers are stored apart: the ad headline is returned to conversations.manage only (M4-08 decision 6), never
    // to a caller with conversations.view alone; the click id and the raw keys are returned to nobody
    expect(text).not.toMatch(/Brinvelle|ctwa_clid|wa_headline|clid-/);
    expect(cv).not.toHaveProperty('referral_headline');
    const managerRead = await read(manager, `/v1/conversations/${w.id}`);
    const managerText = await managerRead.text();
    expect(managerRead.status).toBe(200);
    validate('Conversation', JSON.parse(managerText));
    expect(JSON.parse(managerText).referral_headline).toBe('Brinvelle braces offer');
    expect(managerText).not.toMatch(/ctwa_clid|wa_headline|clid-Brinvelle/);

    const path = `/v1/conversations/${w.id}`;
    expect((await send('PATCH', manager, path, { flagged_for_staff: true })).status).toBe(428);
    const stale = await patch(manager, path, { flagged_for_staff: true }, 9);
    expect(stale.status).toBe(412);
    expect(stale.headers.get('etag')).toBe('"1"');
    const ok = await patch(manager, path, { flagged_for_staff: true }, 1);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: w.id, version: 2 });

    const held = await conversation({ channel: 'sms', location_id: A.locationIds[0] });
    const list = await (await read(viewer, '/v1/conversations?limit=200')).json();
    validate('ConversationPage', list);
    expect(ids(list)).toEqual(expect.arrayContaining([w.id, held]));
    const filtered = async (qs: string) =>
      ids(await (await read(viewer, `/v1/conversations?limit=200&${qs}`)).json());
    expect(await filtered(`contact_id=${p}`)).toEqual([w.id]);
    expect(await filtered(`contact_id=${p}&channel=sms`)).toEqual([]);
    expect(await filtered(`contact_id=${p}&status=closed`)).toEqual([]);
    expect(await filtered('identity_state=held_for_staff')).toContain(held);
    expect(await filtered('identity_state=held_for_staff')).not.toContain(w.id);
    expect((await read(viewer, '/v1/conversations?channel=fax')).status).toBe(400);
    // pages with a cursor
    await conversation({ contact_id: p, channel: 'email' });
    const first = await (await read(viewer, `/v1/conversations?contact_id=${p}&limit=1`)).json();
    expect(first.data).toHaveLength(1);
    expect(first.next_cursor).not.toBeNull();
    const second = await (
      await read(viewer, `/v1/conversations?contact_id=${p}&limit=1&cursor=${first.next_cursor}`)
    ).json();
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).not.toBe(first.data[0].id);
  });

  it('the channel, the first touch, the identity state and the identifiers are never writable; an unlink (contact_id null) is 400', async () => {
    const p = await contact(A, 'Http Never Writable Owner');
    const id = await conversation({ contact_id: p, first_touch: { source_category: 'website' } });
    const path = `/v1/conversations/${id}`;
    for (const sneaky of [
      { channel: 'sms' },
      { first_touch: { source_category: 'other' } },
      { identity_state: 'detached' },
      { identifiers: { ctwa_clid: 'x' } },
      { contact_id: null },
    ])
      expect((await patch(manager, path, sneaky, 1)).status, JSON.stringify(sneaky)).toBe(400);
    expect((await read(manager, path)).headers.get('etag')).toBe('"1"');
    expect(await (await read(manager, path)).json()).toMatchObject({
      channel: 'whatsapp',
      contact_id: p,
      identity_state: 'resolved',
      first_touch: { source_category: 'website' },
    });
  });

  it('a held-for-staff thread needs a Location (400) and is resolved by a PATCH link; a second link is 409 conversation_already_linked', async () => {
    expect((await post(manager, '/v1/conversations', { channel: 'sms' })).status).toBe(400);
    expect(
      (
        await post(manager, '/v1/conversations', {
          channel: 'sms',
          location_id: A.locationIds[0],
          first_touch: { source_category: 'Our Page' },
        })
      ).status,
    ).toBe(400);
    const id = await conversation({ channel: 'sms', location_id: A.locationIds[0] });
    const p = await contact(A, 'Http Link Owner', manager, loc2);
    const other = await contact(A, 'Http Link Other');
    const linked = await patch(manager, `/v1/conversations/${id}`, { contact_id: p }, 1);
    expect(linked.status).toBe(200);
    expect(await linked.json()).toEqual({ id, version: 2 });
    expect(await (await read(manager, `/v1/conversations/${id}`)).json()).toMatchObject({
      contact_id: p,
      identity_state: 'resolved',
      location_id: loc2,
    });
    await problem(
      await patch(manager, `/v1/conversations/${id}`, { contact_id: other }, 2),
      'conversation_already_linked',
    );
  });

  it('an Inquiry of another Contact is 422 conversation_subject_mismatch, on create and on PATCH', async () => {
    const p = await contact(A, 'Http Subject Owner');
    const other = await contact(A, 'Http Subject Other');
    const own = await inquiry(A, p);
    const foreign = await inquiry(A, other);
    expect(
      (await post(manager, '/v1/conversations', { channel: 'email', contact_id: p, inquiry_id: own })).status,
    ).toBe(201);
    await problem(
      await post(manager, '/v1/conversations', { channel: 'email', contact_id: p, inquiry_id: foreign }),
      'conversation_subject_mismatch',
    );
    const id = await conversation({ channel: 'email', contact_id: p });
    await problem(
      await patch(manager, `/v1/conversations/${id}`, { inquiry_id: foreign }, 1),
      'conversation_subject_mismatch',
    );
    expect((await patch(manager, `/v1/conversations/${id}`, { inquiry_id: own }, 1)).status).toBe(200);
    expect((await patch(manager, `/v1/conversations/${id}`, { inquiry_id: null }, 2)).status).toBe(200);
  });

  it('logs a message (idempotent replay, {id, version} only, the thread version rises); a closed thread is 409 conversation_closed', async () => {
    const id = await conversation({ channel: 'webchat', location_id: A.locationIds[0] });
    const key = uuidv7();
    const before = await stubCount(A);
    const log = () =>
      fetch(url(`/v1/conversations/${id}/messages`), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify({
          direction: 'inbound',
          body: 'Lorvantic gum soreness',
          provider_message_id: 'wc-1',
        }),
      });
    const first = await log();
    expect(first.status).toBe(201);
    const text = await first.text();
    expect(text).not.toMatch(/Lorvantic/);
    const w = JSON.parse(text);
    expect(Object.keys(w).sort()).toEqual(['id', 'version']);
    expect(w.version).toBe(2);
    const again = await log();
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(w);
    expect(await stubCount(A)).toBe(before + 1);
    expect((await read(manager, `/v1/conversations/${id}`)).headers.get('etag')).toBe('"2"');
    expect((await post(manager, `/v1/conversations/${id}/messages`, { direction: 'sideways' })).status).toBe(
      400,
    );
    expect(
      (
        await post(manager, `/v1/conversations/${id}/messages`, {
          direction: 'inbound',
          body: 'q'.repeat(10_001),
        })
      ).status,
    ).toBe(400);
    expect((await patch(manager, `/v1/conversations/${id}`, { status: 'closed' }, 2)).status).toBe(200);
    await problem(
      await post(manager, `/v1/conversations/${id}/messages`, {
        direction: 'inbound',
        body: 'Closed Lorvantic',
      }),
      'conversation_closed',
    );
    expect(await stubCount(A)).toBe(before + 1);
  });

  it('needs conversations.manage to change and conversations.view to read (403)', async () => {
    const id = await conversation({ channel: 'sms', location_id: A.locationIds[0] });
    expect(
      (await post(viewer, '/v1/conversations', { channel: 'sms', location_id: A.locationIds[0] })).status,
    ).toBe(403);
    expect((await patch(viewer, `/v1/conversations/${id}`, { flagged_for_staff: true }, 1)).status).toBe(403);
    expect((await post(viewer, `/v1/conversations/${id}/messages`, { direction: 'inbound' })).status).toBe(
      403,
    );
    for (const path of ['/v1/conversations', `/v1/conversations/${id}`, `/v1/conversations/${id}/messages`])
      expect((await read(noConv, path)).status, path).toBe(403);
    expect((await read(viewer, `/v1/conversations/${id}`)).status).toBe(200);
  });
});

describe('message bodies are health data (route-level visibility)', () => {
  it('without health_data.view the body key is omitted and has_body is true; with it (or clinical_record.view) in the thread’s Location the body is returned', async () => {
    const id = await conversation({ channel: 'whatsapp', location_id: A.locationIds[0] });
    await message(id, { body: 'Perivantine abscess pain', provider_message_id: 'wamid.body-1' });
    await message(id, { direction: 'outbound' });
    const path = `/v1/conversations/${id}/messages`;

    for (const [who, cookie] of [
      ['viewer', viewer],
      ['health in another Location', healthElsewhere],
    ] as const) {
      const res = await read(cookie, path);
      expect(res.status, who).toBe(200);
      const text = await res.text();
      expect(text, who).not.toMatch(/Perivantine/);
      const page = JSON.parse(text);
      validate('MessageStubPage', page);
      for (const m of page.data) expect(m, who).not.toHaveProperty('body');
      expect(
        page.data.map((m: { has_body: boolean }) => m.has_body),
        who,
      ).toEqual([true, false]);
    }
    for (const [who, cookie] of [
      ['manager', manager],
      ['clinical', clinical],
    ] as const) {
      const page = await (await read(cookie, path)).json();
      validate('MessageStubPage', page);
      expect(
        page.data.map((m: { body?: string | null; has_body: boolean; direction: string }) => [
          m.direction,
          m.has_body,
          m.body,
        ]),
        who,
      ).toEqual([
        ['inbound', true, 'Perivantine abscess pain'],
        ['outbound', false, null],
      ]);
    }
  });

  it('a read that includes bodies writes exactly one conversation.messages_read audit row (no text); a bodiless read writes none', async () => {
    const id = await conversation({ channel: 'email', location_id: A.locationIds[0] });
    for (let i = 0; i < 3; i++) await message(id, { body: `Audited Kessendral note ${i}` });
    const path = `/v1/conversations/${id}/messages`;
    const n0 = await auditCount('conversation.messages_read');
    expect((await read(viewer, path)).status).toBe(200);
    expect(await auditCount('conversation.messages_read')).toBe(n0);
    expect((await read(healthElsewhere, path)).status).toBe(200);
    expect(await auditCount('conversation.messages_read')).toBe(n0);
    expect((await read(manager, path)).status).toBe(200);
    expect(await auditCount('conversation.messages_read')).toBe(n0 + 1);
    expect((await read(clinical, path)).status).toBe(200);
    expect(await auditCount('conversation.messages_read')).toBe(n0 + 2);
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      sql`select data from platform.audit_log where action = 'conversation.messages_read'`.execute(tx.db),
    );
    expect(JSON.stringify(rows.rows)).not.toMatch(/Kessendral/);
  });
});

describe('merged, held and Location-scoped', () => {
  it('a merged Contact’s list answers 301 to the survivor, a create for it 409 record_merged; the threads move', async () => {
    const dup = await contact(A, 'Http Conv Merge Dup');
    const keep = await contact(A, 'Http Conv Merge Keep');
    const id = await conversation({ contact_id: dup });
    const prop = await (
      await post(manager, '/v1/contact-merges', { loser_id: dup, survivor_id: keep })
    ).json();
    expect((await post(manager, `/v1/contact-merges/${prop.id}/confirm`)).status).toBe(200);
    const old = await read(manager, `/v1/contacts/${dup}/conversations`);
    expect(old.status).toBe(301);
    expect(old.headers.get('location')).toBe(`/v1/contacts/${keep}/conversations`);
    await problem(
      await post(manager, '/v1/conversations', { channel: 'sms', contact_id: dup }),
      'record_merged',
    );
    expect((await (await read(manager, `/v1/conversations/${id}`)).json()).contact_id).toBe(keep);
    expect(ids(await (await read(manager, `/v1/contacts/${keep}/conversations`)).json())).toEqual([id]);
  });

  it('a held Contact’s thread is 404 without retention_hold.view (like an unknown one) and left out of lists; a holder reads it, audited', async () => {
    const p = await contact(A, 'Http Held Thread Owner');
    const id = await conversation({ contact_id: p });
    await message(id, { body: 'Held Ostrovanic message' });
    const staffThread = await conversation({ channel: 'sms', location_id: A.locationIds[0] });
    await hold(p);
    const unknown = await capture(url(`/v1/conversations/${uuidv7()}`), withSession(viewer));
    for (const path of [`/v1/conversations/${id}`, `/v1/conversations/${id}/messages`]) {
      const hidden = await capture(url(path), withSession(viewer));
      expect(hidden.status, path).toBe(404);
      expect(stable(hidden), path).toEqual(stable(unknown));
    }
    const listed = ids(await (await read(viewer, '/v1/conversations?limit=200')).json());
    expect(listed).not.toContain(id);
    // a thread held for staff (nobody known yet) stays visible to plain conversations.view
    expect(listed).toContain(staffThread);
    expect((await read(viewer, `/v1/conversations/${staffThread}`)).status).toBe(200);
    const byFilter = await read(viewer, `/v1/conversations?contact_id=${p}`);
    if (byFilter.status === 200) expect((await byFilter.json()).data).toEqual([]);
    else expect(byFilter.status).toBe(404);
    expect((await read(viewer, `/v1/contacts/${p}/conversations`)).status).toBe(404);

    const n0 = await auditCount('conversation.held_read');
    const got = await read(manager, `/v1/conversations/${id}`);
    expect(got.status).toBe(200);
    expect(await auditCount('conversation.held_read')).toBeGreaterThan(n0);
    const rows = await t.db.withTenant(A.tenantId, (tx) =>
      sql`select data from platform.audit_log where action = 'conversation.held_read'`.execute(tx.db),
    );
    expect(JSON.stringify(rows.rows)).not.toMatch(/Ostrovanic|Held Thread Owner/);
    expect(ids(await (await read(manager, `/v1/contacts/${p}/conversations`)).json())).toEqual([id]);
  });

  it('a caller limited to one Location cannot see, list, log on or move a thread into another Location', async () => {
    const here = await conversation({ channel: 'sms', location_id: A.locationIds[0] });
    const there = await conversation({ channel: 'sms', location_id: loc2 });
    const limited = await member(A.tenantId, [
      [[...CONTACTS, ...CONVERSATIONS, 'health_data.view'], A.locationIds[0]],
    ]);
    const listed = ids(await (await read(limited, '/v1/conversations?limit=200')).json());
    expect(listed).toContain(here);
    expect(listed).not.toContain(there);
    const unknown = await capture(url(`/v1/conversations/${uuidv7()}`), withSession(limited));
    const hidden = await capture(url(`/v1/conversations/${there}`), withSession(limited));
    expect(hidden.status).toBe(404);
    expect(stable(hidden)).toEqual(stable(unknown));
    expect(
      (await post(limited, `/v1/conversations/${there}/messages`, { direction: 'inbound' })).status,
    ).toBe(404);
    expect((await read(limited, `/v1/conversations/${here}`)).status).toBe(200);
    expect((await post(limited, '/v1/conversations', { channel: 'sms', location_id: loc2 })).status).not.toBe(
      201,
    );
    expect((await patch(limited, `/v1/conversations/${here}`, { location_id: loc2 }, 1)).status).not.toBe(
      200,
    );
  });
});

describe('isolation', () => {
  it("another tenant's thread and Contact answer like unknown ones on every conversation route; B's own work", async () => {
    const p = await contact(A, 'Http Foreign Thread Owner');
    const inq = await inquiry(A, p);
    const id = await conversation({ contact_id: p, inquiry_id: inq });
    await message(id, { body: 'Foreign body Calderwyn' });
    const pb = await contact(B, 'Http Own B Thread Owner', cookieB);
    const ib = await conversation({ contact_id: pb }, cookieB);
    for (const path of [
      `/v1/conversations/${ib}`,
      `/v1/conversations/${ib}/messages`,
      `/v1/contacts/${pb}/conversations`,
    ])
      expect((await read(cookieB, path)).status, path).toBe(200);
    expect((await post(cookieB, `/v1/conversations/${ib}/messages`, { direction: 'inbound' })).status).toBe(
      201,
    );

    const cases: [string, string, unknown?][] = [
      ['GET', `/v1/conversations/${id}`],
      ['PATCH', `/v1/conversations/${id}`, { flagged_for_staff: true }],
      ['GET', `/v1/conversations/${id}/messages`],
      ['POST', `/v1/conversations/${id}/messages`, { direction: 'inbound' }],
      ['GET', `/v1/contacts/${p}/conversations`],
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
      const unknown = await capture(url(path.replaceAll(id, uuidv7()).replaceAll(p, uuidv7())), init());
      const malformedPath = path.replace(/[0-9a-f-]{36}/, 'not-a-uuid');
      const malformed = await capture(url(malformedPath), init());
      expect(foreign.status, `${method} ${path}`).toBe(404);
      expect(stable(foreign), `${method} ${path}`).toEqual(stable(unknown));
      expect(stable(malformed), `${method} ${malformedPath}`).toEqual(stable(unknown));
    }
    expect(ids(await (await read(cookieB, '/v1/conversations?limit=200')).json())).toEqual([ib]);
    const byForeign = await read(cookieB, `/v1/conversations?contact_id=${p}`);
    if (byForeign.status === 200) expect((await byForeign.json()).data).toEqual([]);
    else expect(byForeign.status).toBe(404);
    const contactForeign = await post(cookieB, '/v1/conversations', { channel: 'sms', contact_id: p });
    const contactUnknown = await post(cookieB, '/v1/conversations', { channel: 'sms', contact_id: uuidv7() });
    expect(contactForeign.status).toBe(404);
    expect(await whole(contactForeign)).toEqual(await whole(contactUnknown));
    const viaInquiry = await post(cookieB, '/v1/conversations', {
      channel: 'sms',
      contact_id: pb,
      inquiry_id: inq,
    });
    const viaUnknown = await post(cookieB, '/v1/conversations', {
      channel: 'sms',
      contact_id: pb,
      inquiry_id: uuidv7(),
    });
    expect(viaInquiry.status).not.toBe(201);
    expect(await whole(viaInquiry)).toEqual(await whole(viaUnknown));
    const locForeign = await post(cookieB, '/v1/conversations', {
      channel: 'sms',
      location_id: A.locationIds[0],
    });
    const locUnknown = await post(cookieB, '/v1/conversations', { channel: 'sms', location_id: uuidv7() });
    expect(locForeign.status).not.toBe(201);
    expect(await whole(locForeign)).toEqual(await whole(locUnknown));
    expect(await (await read(manager, `/v1/conversations/${id}`)).json()).toMatchObject({
      version: 2,
      flagged_for_staff: false,
    });
  });
});

describe('privacy', () => {
  it('message bodies are never in a log line, a URL or the idempotency store: a scan of every table finds them in the stub table only', async () => {
    const needle = 'Quembraxil';
    const id = await conversation({ channel: 'sms', location_id: A.locationIds[0] });
    const body = { direction: 'inbound', body: `${needle} tooth sensitivity` };
    const key = uuidv7();
    const once = () =>
      fetch(url(`/v1/conversations/${id}/messages`), {
        method: 'POST',
        ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
        body: JSON.stringify(body),
      });
    expect((await once()).status).toBe(201);
    expect((await once()).status).toBe(201);
    // failure paths that carry a body: a foreign id, an unknown id, a reused key with another body, a closed thread
    const foreign = await conversation({ channel: 'sms', location_id: B.locationIds[0] }, cookieB);
    expect((await post(manager, `/v1/conversations/${foreign}/messages`, body)).status).toBe(404);
    expect((await post(manager, `/v1/conversations/${uuidv7()}/messages`, body)).status).toBe(404);
    const reused = await fetch(url(`/v1/conversations/${id}/messages`), {
      method: 'POST',
      ...withSession(manager, { 'content-type': 'application/json', 'idempotency-key': key }),
      body: JSON.stringify({ ...body, body: `${needle} changed` }),
    });
    expect(reused.status).toBe(422);
    expect((await patch(manager, `/v1/conversations/${id}`, { status: 'closed' }, 2)).status).toBe(200);
    expect((await post(manager, `/v1/conversations/${id}/messages`, body)).status).toBe(409);
    expect((await read(manager, `/v1/conversations/${id}/messages`)).status).toBe(200);
    await drain();
    expect(await scan([needle])).toEqual({ 'conversation.message_stub': 1 });
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.filter((l) => l.toLowerCase().includes(needle.toLowerCase()))).toEqual([]);
  });
});

describe('the erasure lag', () => {
  // last: the clock only moves forward, and every earlier session ends with the jump
  it('an erased Contact answers 410 then 404; its thread stays readable, detached, with no body left', async () => {
    const gone = await contact(A, 'Http Erased Thread Owner');
    const id = await conversation({ contact_id: gone, identifiers: { meta_lead_id: 'lead-Wistmorrow' } });
    await message(id, { body: 'Wistmorrow implant question', provider_message_id: 'wamid.Wistmorrow' });
    expect((await post(manager, `/v1/contacts/${gone}/erasure`)).status).toBe(202);
    await drain();
    expect((await read(manager, `/v1/contacts/${gone}/conversations`)).status).toBe(410);
    expect((await post(manager, '/v1/conversations', { channel: 'sms', contact_id: gone })).status).toBe(410);
    expect(await scan(['Wistmorrow'])).toEqual({});
    const got = await read(manager, `/v1/conversations/${id}`);
    expect(got.status).toBe(200);
    const cv = await got.json();
    validate('Conversation', cv);
    expect(cv).toMatchObject({ contact_id: null, identity_state: 'detached', channel: 'whatsapp' });
    const msgs = await (await read(manager, `/v1/conversations/${id}/messages`)).json();
    validate('MessageStubPage', msgs);
    expect(
      msgs.data.map((m: { has_body: boolean; provider_message_id: string | null }) => [
        m.has_body,
        m.provider_message_id,
      ]),
    ).toEqual([[false, null]]);
    await problem(
      await post(manager, `/v1/conversations/${id}/messages`, { direction: 'inbound' }),
      'conversation_closed',
    );
    api.clock.set(new Date(api.clock.now().getTime() + 36 * 86_400_000));
    const later = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now(), [
      ...CONTACTS,
      ...RETENTION,
      ...CONVERSATIONS,
    ]);
    expect((await read(later, `/v1/contacts/${gone}/conversations`)).status).toBe(404);
    expect((await post(later, '/v1/conversations', { channel: 'sms', contact_id: gone })).status).toBe(404);
    expect((await read(later, `/v1/conversations/${id}`)).status).toBe(200);
  });
});
