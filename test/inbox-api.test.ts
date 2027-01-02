// M4-08 shared inbox API over HTTP on real PostgreSQL (PADR-013, 014, 028, 035, 048; api-and-privacy rules).
// Written from the task's criteria and the decisions of the M4-08 brief, before the code. Synthetic data only
// (reserved phones 97150001xxxx, example.invalid). Time comes from the TestClock; the 24-hour window is driven by the
// patient's message time (the processor opens it from that time), so no test needs to move the clock.
//
// THE CONTRACT THIS FILE STATES (the builder writes api/openapi.yaml to match; every schema name below must exist in
// components.schemas, v1 additive only, NO new Problem code: 56 codes today, a test checks the count)
//
//  Wiring: registerConversationRoutes(app, pipeline, { clock, registry, permissions, sendPath }) where sendPath is the
//  object of createSendPath(deps) (src/platform/messaging/send.ts). Permissions: the module's existing
//  `conversations.view` (read) and `conversations.manage` (every write incl. reply); bodies need health_data.view or
//  clinical_record.view (bodiesVisibleTo); the Contact name needs `contacts.view`. No new permission.
//
//  GET /v1/conversations                          schema ConversationPage {data: Conversation[], next_cursor}
//     query: limit (1..200, default 50), cursor, and the new booleans mine, unassigned, held, needs_reply (true = apply)
//     (existing query params keep working). Filters combine with AND. No totals. Message text only as the row's
//     `last_message_preview` (PADR-109, owner 2027-01-01): for every caller who sees the row while the business switch is on,
//     never in the read of one thread's row.
//     Conversation row = the existing fields plus: assignee_membership_id (string|null), last_message_at,
//     last_message_direction ('inbound'|'outbound'), window_open (bool), window_expires_at, opted_out (bool),
//     needs_reply (bool: last message inbound and status open), contact_display_name (OMITTED, not null, without
//     contacts.view or when the thread has no Contact).
//  GET /v1/conversations/{id}                     Conversation + ETag; adds referral_headline (omitted unless permitted:
//     a caller holding only conversations.view does not get it); first_touch codes as today.
//  GET /v1/conversations/{id}/messages?order=newest  schema ConversationMessagePage {data, next_cursor}; NEWEST FIRST (the existing route keeps its default oldest-first order: v1 is additive only, so `order` is an optional query parameter, default `oldest`),
//     cursor paging, no totals; body and provider_message_id omitted (not null) without the body permission; has_body.
//  POST /v1/conversations/{id}/assign             body {membership_id}; If-Match required (428/412); 200 {id, version}
//  POST /v1/conversations/{id}/unassign           no body fields needed ({}); If-Match required; 200 {id, version}
//     a membership of another tenant or unknown: 404 not_found (same bytes for both)
//  POST /v1/conversations/{id}/reply              body {text} OR {template_name, language, body_values}; Idempotency-Key.
//     202 schema ConversationReply {id} (the recorded message id; no text, no phone). text -> requestSend category
//     'reply'; template -> 'transactional'. The outbound message body is recorded on the thread in the same request
//     transaction. A refusal of the send path is 400 bad_request with errors[{field, code}] where code is the refusal
//     code (outside_window, consent_missing, opted_out, template_not_sendable, no_connection) and nothing is recorded.
//  GET /v1/conversations/{id}/templates           schema ConversationTemplateList {data: [{name, language, category}]}
//     the sendable templates of the thread's connection only (category = effective category).
//  POST /v1/conversations/{id}/resolve | reopen   If-Match required; 200 {id, version}; status 'closed' / 'open'
//  POST /v1/conversations/{id}/resolve-hold       body {contact_id}; Idempotency-Key; NO If-Match; 200 {id, version}.
//     Only a held thread (any other: 409 conversation_already_linked); contact unknown / other tenant / malformed id:
//     404 not_found; a Contact that does not hold that phone number: 400 bad_request errors[{field:'contact_id',
//     code:'contact_does_not_use_number'}]. The API never lists candidates.
//  Unreadable or missing permission: 403 forbidden when the caller has no conversations permission at all; a thread
//  outside the caller's Locations answers the same 404 as an unknown id.
//
// Not covered here (see the report): the real Gallabox call (the simulated channel stands in), the staff screens,
// oasdiff itself (GitHub CI / docker), reply on a resolved thread, unread counters (no read state exists).

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createInboundIdentity } from '../src/app/inbound-identity.ts';
import { createSendDeps } from '../src/app/send-ports.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  registerContactPermissions,
} from '../src/modules/contact/index.ts';
import {
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { EventBus } from '../src/platform/events/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  connectRoute,
  createWhatsAppConnection,
  registerTemplate,
  storeInboxEntry,
} from '../src/platform/inbound/index.ts';
import { enqueueInboxProcessing, inboundProcessKind } from '../src/platform/inbound/process.ts';
import { createLogger, MetricsRegistry } from '../src/platform/log/index.ts';
import {
  applyTemplates,
  createSimulatedChannel,
  type SimulatedChannel,
} from '../src/platform/messaging/index.ts';
import { createSendPath, sendKind } from '../src/platform/messaging/send.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  grantPermissions,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { recordLog } from './support/telemetry-capture.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;
type Tx = Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0];

const clock = new TestClock('2026-11-21T09:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const registry = new WorkRegistry();
const bus = new EventBus(registry, clock);
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));
const PROBLEM_CODES_TODAY = 72; // M15-DEL1 (PADR-107) in_use, target_invalid, last_location, built_in, too_many_to_move; M17-12/14 payment_refused; M17-16/17 operator_read_only; M10-02 added operator_access_not_open and operator_access_conflict; M10-04 second_factor_required; M10-05 invalid_client, key_overlap_active, invalid_jwk; M11-09 tenant_maintenance

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Record<string, unknown>> };
};
const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
const ajv = addFormats(new Ajv2020({ strict: false }));
/** Validates against components.schemas; red until the builder adds the schema (intended). */
const validate = (name: string, value: unknown) => {
  const schema = spec.components.schemas[name];
  expect(schema, `schema ${name} in api/openapi.yaml`).toBeDefined();
  const v = ajv.compile({ ...schema, components: spec.components });
  if (!v(value)) throw new Error(`${name}: ${JSON.stringify(v.errors)} for ${JSON.stringify(value)}`);
};

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let pool: WorkerPool; // inbox processing
let sendPool: WorkerPool; // the send work kind
const sims = new Map<string, SimulatedChannel>();
const logLines: string[] = [];
const urls: string[] = [];
/** personal values used in the run: message text and phone digits; none may appear in a URL, log or feed row */
const needles = new Set<string>();

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  const logger = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        logLines.push(line);
        recordLog(line);
        return true;
      },
    } as never,
  });
  const port = createInboundIdentity({ clock });
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registry.register(inboundProcessKind(clock, { port: () => port, bus: () => bus }));
  // the real ports of the app (consent, outbox, connection map) with the simulated provider channel
  const sendDeps = {
    ...createSendDeps({ clock, registry, logger, metrics: new MetricsRegistry() }),
    channelFor: (connectionId: string) => {
      const s = sims.get(connectionId);
      if (!s) throw new Error('unknown connection');
      return s.channel;
    },
  };
  registry.register(sendKind(sendDeps));
  const sendPath = createSendPath(sendDeps);
  const routeDeps = { clock, registry, permissions, sendPath };
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    configure: (server) => registerConversationRoutes(server.app, server.pipeline, routeDeps),
  });
  pool = new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: 'w-inbox-in', concurrency: 2 });
  sendPool = new WorkerPool(t.db, registry, clock, { pool: 'a', workerId: 'w-inbox-out', concurrency: 2 });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

// ---- worlds --------------------------------------------------------------------------------------------------------
interface Person {
  cookie: string;
  membershipId: string;
}
interface World {
  tenantId: string;
  routeId: string;
  connId: string;
  loc1: string;
  loc2: string;
  sim: SimulatedChannel;
  templates: { reminder: string; promo: string; rejected: string };
  agent: Person; // view + manage + contacts + health data, tenant-wide
  agent2: Person; // the same, another membership
  viewer: Person; // conversations.view + contacts.view (no manage, no body permission)
  blind: Person; // conversations.view only
  noContacts: Person; // view + manage + health data, no contacts.view
  none: Person; // no conversation permission at all
  elsewhere: Person; // view + manage + contacts + health data in loc2 only
}

let seq = 0;
async function staff(tenantId: string, perms: string[], label: string, locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `${label}-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return {
      cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []),
      membershipId: m.membershipId,
    };
  }
  return {
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
    membershipId: m.membershipId,
  };
}

const FULL = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'health_data.view',
  'locations.view',
];

async function newWorld(label: string, country: 'AE' | 'IN' = 'AE'): Promise<World> {
  const tn = await makeTenant(t.db, label, country);
  const n = `${++seq}-${uuidv7()}`;
  const loc1 = tn.locationIds[0] as string;
  const loc2 = await t.db.withTenant(tn.tenantId, async ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name: `${label} second`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  const ids = await t.db.withConnector(tn.tenantId, async (tx) => {
    const routeId = await connectRoute(tx, 'gallabox', `digest-${n}`);
    const connId = await createWhatsAppConnection(tx, {
      routeId,
      phoneNumberId: `pn_${n}`.slice(0, 60),
      displayPhone: '+971500000000',
      wabaId: `waba_${n}`.slice(0, 60),
    });
    return { routeId, connId };
  });
  const sim = createSimulatedChannel({ clock });
  sims.set(ids.connId, sim);
  const templates = await t.db.withTenant(tn.tenantId, async (tx) => {
    await sql`insert into inbound.connection_location (connection_id, location_id)
              values (${ids.connId}, ${loc1})`.execute(tx.db);
    const reg = async (
      name: string,
      meta: 'UTILITY' | 'MARKETING',
      platform: 'transactional' | 'marketing',
      status: 'APPROVED' | 'REJECTED',
    ) => {
      sim.controls.setTemplate({
        providerTemplateId: `tp_${name}`,
        name,
        language: 'en',
        category: meta,
        status,
      });
      return registerTemplate(
        tx,
        {
          connection_id: ids.connId,
          meta_status: status,
          template_name: name,
          language: 'en',
          meta_category: meta,
          platform_category: platform,
        },
        clock,
      );
    };
    return {
      reminder: await reg('appointment_reminder', 'UTILITY', 'transactional', 'APPROVED'),
      promo: await reg('spring_checkup_offer', 'MARKETING', 'marketing', 'APPROVED'),
      rejected: await reg('retired_template', 'UTILITY', 'transactional', 'REJECTED'),
    };
  });
  return {
    tenantId: tn.tenantId,
    ...ids,
    loc1,
    loc2,
    sim,
    templates,
    agent: await staff(tn.tenantId, FULL, 'agent'),
    agent2: await staff(tn.tenantId, FULL, 'agent2'),
    viewer: await staff(tn.tenantId, ['conversations.view', 'contacts.view', 'locations.view'], 'viewer'),
    blind: await staff(tn.tenantId, ['conversations.view'], 'blind'),
    noContacts: await staff(
      tn.tenantId,
      ['conversations.view', 'conversations.manage', 'health_data.view'],
      'nocontacts',
    ),
    none: await staff(tn.tenantId, ['locations.view'], 'none'),
    elsewhere: await staff(tn.tenantId, FULL, 'elsewhere', loc2),
  };
}

// ---- inbound seeding through the real processor --------------------------------------------------------------------
const ctxOf = (tx: Tx): ContactCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'user',
});
let phoneSeq = 1000;
const nextDigits = () => {
  const d = `97150001${phoneSeq++}`;
  needles.add(d);
  return d;
};
const person = (w: World, name: string, digits?: string) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const c = ctxOf(tx);
    const k = await createContact(c, { name, locationId: w.loc1 });
    if (digits) await addContactPoint(c, k.id, { kind: 'phone', value: `+${digits}` });
    return k.id;
  });

interface Msg {
  from: string;
  text?: string;
  at?: Date;
  name?: string;
  referral?: Record<string, unknown>;
}
let msgSeq = 0;
const bodyOf = (m: Msg) => ({
  id: `wamid.inbox-${++msgSeq}-${randomBytes(4).toString('hex')}`,
  accountId: 'acct-synthetic',
  channelId: 'chan-synthetic',
  whatsapp: {
    from: m.from,
    type: 'text',
    text: { body: m.text ?? 'hello there' },
    time: (m.at ?? new Date(clock.now().getTime() - 5 * MIN)).toISOString(),
    ...(m.referral ? { referral: m.referral } : {}),
  },
  ...(m.name ? { contact: { name: m.name } } : {}),
});
const drain = async (p: WorkerPool) => {
  for (let i = 0; i < 40; i++) if ((await p.runOnce()).length === 0) return;
};
async function inbound(w: World, m: Msg): Promise<string> {
  if (m.text) needles.add(m.text);
  await t.db.withTenant(w.tenantId, async (tx) => {
    const body = bodyOf(m);
    const r = await storeInboxEntry(tx, {
      routeId: w.routeId,
      system: 'gallabox',
      vendorEventId: body.id,
      eventType: 'message',
      payload: body,
    });
    await enqueueInboxProcessing(tx, registry, clock, r.id, uuidv7());
  });
  await drain(pool);
  return threadOf(w, m.from);
}
const threadOf = (w: World, digits: string) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const r = await sql<{ conversation_id: string }>`
      select conversation_id from inbound.whatsapp_conversation where contact_wa_id = ${digits}`.execute(
      tx.db,
    );
    return r.rows[0]?.conversation_id as string;
  });
/** a thread held for staff: two Contacts share the number */
async function heldThread(
  w: World,
  text = 'who am I talking to',
): Promise<{ id: string; digits: string; c1: string; c2: string }> {
  const digits = nextDigits();
  const c1 = await person(w, 'Shared Number One', digits);
  const c2 = await person(w, 'Shared Number Two', digits);
  const id = await inbound(w, { from: digits, text });
  return { id, digits, c1, c2 };
}
const freshThread = async (w: World, over: Partial<Msg> = {}) => {
  const from = nextDigits();
  const id = await inbound(w, { from, ...over });
  return { id, from };
};

// ---- HTTP ----------------------------------------------------------------------------------------------------------
interface CallOpts {
  key?: string;
  ifMatch?: number | string;
  noKey?: boolean;
}
const call = (
  cookie: string,
  method: string,
  path: string,
  body?: unknown,
  o: CallOpts = {},
): Promise<Captured> => {
  urls.push(path);
  return capture(`${api.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' || o.noKey ? {} : { 'idempotency-key': o.key ?? uuidv7() }),
      ...(o.ifMatch === undefined
        ? {}
        : { 'if-match': typeof o.ifMatch === 'number' ? `"${o.ifMatch}"` : o.ifMatch }),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    redirect: 'manual',
  });
};
const get = (p: Person, path: string) => call(p.cookie, 'GET', path);
const json = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
const problem = (c: Captured, code: keyof typeof PROBLEMS) => {
  const body = JSON.parse(c.body);
  expect({ status: c.status, code: body.code }, c.body).toEqual({ status: PROBLEMS[code].status, code });
  validate('Problem', body);
  return body as { errors?: { field: string; code: string }[] };
};
const etagOf = (c: Captured) => {
  const h = c.headers.find(([k]) => k === 'etag')?.[1];
  expect(h, 'an ETag header').toBeDefined();
  return h as string;
};
const detail = async (p: Person, id: string): Promise<{ body: Json; version: number }> => {
  const c = await get(p, `/v1/conversations/${id}`);
  const body = json(c, 200);
  return { body, version: Number(/\d+/.exec(etagOf(c))?.[0]) };
};
const assign = async (p: Person, id: string, membershipId: string) => {
  const d = await detail(p, id);
  return call(
    p.cookie,
    'POST',
    `/v1/conversations/${id}/assign`,
    { membership_id: membershipId },
    { ifMatch: d.version },
  );
};
const resolve = async (p: Person, id: string) => {
  const d = await detail(p, id);
  return call(p.cookie, 'POST', `/v1/conversations/${id}/resolve`, {}, { ifMatch: d.version });
};
const reply = (p: Person, id: string, body: unknown, key?: string) =>
  call(p.cookie, 'POST', `/v1/conversations/${id}/reply`, body, key ? { key } : {});
const listIds = async (p: Person, query: string): Promise<string[]> => {
  const page = json(await get(p, `/v1/conversations${query}`), 200);
  return page.data.map((r: { id: string }) => r.id);
};
const sorted = (a: string[]) => [...a].sort();

const q = <R = Record<string, unknown>>(w: World, query: ReturnType<typeof sql>) =>
  t.db.withTenant(w.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const attempts = (w: World) =>
  q<{ id: string; status: string; category: string; booking_id: string | null; template_id: string | null }>(
    w,
    sql`select id, status, category, booking_id, template_id from inbound.message_attempt order by created_at, id`,
  );
const stubs = (w: World, id: string) =>
  q<{ direction: string; body: string | null; provider_message_id: string | null }>(
    w,
    sql`select direction, body, provider_message_id from conversation.message_stub
         where conversation_id = ${id} order by sent_at, id`,
  );
const setOptOutFlag = async (w: World, digits: string) => {
  // a STOP from the patient, through the real processor
  await inbound(w, { from: digits, text: 'STOP' });
};

// ========================================================================================================================
describe('the contract', () => {
  it('every M4-08 path and method is in api/openapi.yaml, and the named schemas exist', () => {
    const want: [string, string[]][] = [
      ['/v1/conversations', ['get']],
      ['/v1/conversations/{id}', ['get']],
      ['/v1/conversations/{id}/messages', ['get']],
      ['/v1/conversations/{id}/assign', ['post']],
      ['/v1/conversations/{id}/unassign', ['post']],
      ['/v1/conversations/{id}/reply', ['post']],
      ['/v1/conversations/{id}/templates', ['get']],
      ['/v1/conversations/{id}/resolve', ['post']],
      ['/v1/conversations/{id}/reopen', ['post']],
      ['/v1/conversations/{id}/resolve-hold', ['post']],
    ];
    for (const [path, methods] of want)
      for (const m of methods) expect(spec.paths[path]?.[m], `${m.toUpperCase()} ${path}`).toBeDefined();
    for (const s of [
      'Conversation',
      'ConversationPage',
      'ConversationMessage',
      'ConversationMessagePage',
      'ConversationReply',
      'ConversationTemplateList',
    ])
      expect(spec.components.schemas[s], `schema ${s}`).toBeDefined();
  });

  it('mutation guard: M4-08 adds no Problem code (a new code trips the oasdiff gate in GitHub CI)', () => {
    expect(Object.keys(PROBLEMS)).toHaveLength(PROBLEM_CODES_TODAY);
  });
});

// ========================================================================================================================
describe('list: filters, row fields, paging', () => {
  let w: World;
  let T1: string; // unassigned, needs reply
  let T2: string; // assigned to agent, needs reply
  let T3: string; // held, needs reply
  let T4: string; // staff answered: last message outbound
  let T5: string; // resolved
  let held: Awaited<ReturnType<typeof heldThread>>;
  const texts = { t1: 'Rosewood-list-one', t2: 'Rosewood-list-two' };

  beforeAll(async () => {
    w = await newWorld('Inbox list');
    T1 = (await freshThread(w, { text: texts.t1 })).id;
    T2 = (await freshThread(w, { text: texts.t2 })).id;
    held = await heldThread(w);
    T3 = held.id;
    T4 = (await freshThread(w, { text: 'Rosewood-list-four' })).id;
    T5 = (await freshThread(w, { text: 'Rosewood-list-five' })).id;
    json(await assign(w.agent, T2, w.agent.membershipId), 200);
    json(await reply(w.agent, T4, { text: 'Rosewood-answer' }), 202);
    json(await resolve(w.agent, T5), 200);
  }, 60_000);

  it('filters unassigned, mine, held and needs_reply return the right sets (and nothing else)', async () => {
    expect(sorted(await listIds(w.agent, '?unassigned=true'))).toEqual(sorted([T1, T3, T4, T5]));
    expect(await listIds(w.agent, '?mine=true')).toEqual([T2]);
    expect(await listIds(w.agent2, '?mine=true')).toEqual([]);
    expect(await listIds(w.agent, '?held=true')).toEqual([T3]);
    expect(sorted(await listIds(w.agent, '?needs_reply=true'))).toEqual(sorted([T1, T2, T3]));
    // filters combine
    expect(await listIds(w.agent, '?held=true&unassigned=true')).toEqual([T3]);
    expect(await listIds(w.agent, '?mine=true&held=true')).toEqual([]);
    // no filter: all five, and the validation of a filter value
    expect(sorted(await listIds(w.agent, ''))).toEqual(sorted([T1, T2, T3, T4, T5]));
    expect((await get(w.agent, '/v1/conversations?mine=maybe')).status).toBe(400);
  });

  it('after the assignee is removed the thread leaves "mine" and joins "unassigned"', async () => {
    const x = (await freshThread(w, { text: 'Rosewood-list-six' })).id;
    json(await assign(w.agent, x, w.agent2.membershipId), 200);
    expect(await listIds(w.agent2, '?mine=true')).toEqual([x]);
    const d = await detail(w.agent, x);
    json(
      await call(w.agent.cookie, 'POST', `/v1/conversations/${x}/unassign`, {}, { ifMatch: d.version }),
      200,
    );
    expect(await listIds(w.agent2, '?mine=true')).toEqual([]);
    expect(await listIds(w.agent, '?unassigned=true')).toContain(x);
  });

  it('a row carries ids, channel, identity state, assignee, last message, window, opt-out and needs-reply, and the preview text for every caller who sees the row', async () => {
    const c = await get(w.agent, '/v1/conversations');
    const page = json(c, 200);
    validate('ConversationPage', page);
    const row = page.data.find((r: Json) => r.id === T1);
    expect(row).toMatchObject({
      channel: 'whatsapp',
      identity_state: 'resolved',
      assignee_membership_id: null,
      last_message_direction: 'inbound',
      window_open: true,
      opted_out: false,
      needs_reply: true,
    });
    expect(typeof row.last_message_at).toBe('string');
    expect(Date.parse(row.window_expires_at)).toBeGreaterThan(clock.now().getTime());
    expect(page.data.find((r: Json) => r.id === T2).assignee_membership_id).toBe(w.agent.membershipId);
    expect(page.data.find((r: Json) => r.id === T4)).toMatchObject({
      last_message_direction: 'outbound',
      needs_reply: false,
    });
    expect(page.data.find((r: Json) => r.id === T5).needs_reply).toBe(false);
    expect(page.data.find((r: Json) => r.id === T3).identity_state).toBe('held_for_staff');
    // the preview: the newest message by arrival, text included, and nothing that looks like a message body field
    expect(row.last_message_preview).toEqual({ kind: 'text', text: texts.t1 });
    expect(page.data.find((r: Json) => r.id === T4).last_message_preview).toEqual({
      kind: 'text',
      text: 'Rosewood-answer',
    });
    expect(c.body).not.toMatch(/"body"/);
    expect(page).not.toHaveProperty('total');
    // the same for a caller WITHOUT the body permission (viewer) and one without even contacts.view (blind)
    for (const who of [w.viewer, w.blind]) {
      const seen = json(await get(who, '/v1/conversations'), 200);
      expect(seen.data.find((r: Json) => r.id === T1).last_message_preview).toEqual({
        kind: 'text',
        text: texts.t1,
      });
    }
  });

  it('the read of ONE thread never carries the preview or the text, for the caller who may read bodies too; a caller who does not see the thread gets a 404 with nothing', async () => {
    for (const who of [w.agent, w.viewer]) {
      const one = await get(who, `/v1/conversations/${T1}`);
      expect(one.status).toBe(200);
      expect(JSON.parse(one.body)).not.toHaveProperty('last_message_preview');
      expect(one.body).not.toContain(texts.t1);
    }
    const hidden = await get(w.elsewhere, `/v1/conversations/${T1}`);
    expect(hidden.status).toBe(404);
    expect(hidden.body).not.toContain(texts.t1);
    // the list of a caller whose Locations exclude the chat carries no row and no text
    const theirs = await get(w.elsewhere, '/v1/conversations');
    expect(theirs.body).not.toContain(texts.t1);
  });

  it('switched off by the business (inbox.manage), no list row carries a preview or any message text; only that business', async () => {
    const pw = await newWorld('Inbox preview off');
    const keep = await newWorld('Inbox preview kept');
    const manager = await staff(pw.tenantId, [...FULL, 'inbox.manage'], 'inboxmgr');
    const th = await freshThread(pw, { text: 'Preview-switch-Walnut' });
    const kept = await freshThread(keep, { text: 'Preview-kept-Walnut' });
    // control: on by default, so the text is in the list before the switch
    expect(json(await get(pw.agent, '/v1/conversations'), 200).data[0].last_message_preview.text).toBe(
      'Preview-switch-Walnut',
    );
    // a caller without inbox.manage cannot switch it
    expect(
      (await call(pw.agent.cookie, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false }))
        .status,
    ).toBe(403);
    expect(
      (await call(manager.cookie, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false }))
        .status,
    ).toBe(200);
    for (const who of [pw.agent, pw.viewer]) {
      const off = await get(who, '/v1/conversations');
      expect(JSON.parse(off.body).data.find((r: Json) => r.id === th.id)).not.toHaveProperty(
        'last_message_preview',
      );
      expect(off.body).not.toContain('Preview-switch-Walnut');
    }
    const other = json(await get(keep.agent, '/v1/conversations'), 200);
    expect(other.data.find((r: Json) => r.id === kept.id).last_message_preview.text).toBe(
      'Preview-kept-Walnut',
    );
  });

  it('the Contact display name is present with contacts.view and OMITTED (not null) without it; a held thread has none', async () => {
    const seen = json(await get(w.agent, '/v1/conversations'), 200).data;
    const blind = json(await get(w.blind, '/v1/conversations'), 200).data;
    const r1 = seen.find((r: Json) => r.id === T1);
    expect(typeof r1.contact_display_name).toBe('string');
    expect(r1.contact_display_name.length).toBeGreaterThan(0);
    expect(blind.find((r: Json) => r.id === T1)).not.toHaveProperty('contact_display_name');
    for (const row of blind) expect(row).not.toHaveProperty('contact_display_name');
    expect(seen.find((r: Json) => r.id === T3)).not.toHaveProperty('contact_display_name');
  });

  it("window_open is false once the patient's message is older than 24 hours, and opted_out follows a STOP", async () => {
    const old = await freshThread(w, {
      text: 'Rosewood-old',
      at: new Date(clock.now().getTime() - 25 * HOUR),
    });
    const stopped = await freshThread(w, { text: 'Rosewood-stop-me' });
    await setOptOutFlag(w, stopped.from);
    const rows = json(await get(w.agent, '/v1/conversations'), 200).data;
    expect(rows.find((r: Json) => r.id === old.id)).toMatchObject({ window_open: false });
    expect(rows.find((r: Json) => r.id === stopped.id)).toMatchObject({ opted_out: true });
    expect(rows.find((r: Json) => r.id === T1)).toMatchObject({ opted_out: false });
  });

  it('cursor paging: default 50, limit 1..200, no totals, every thread exactly once, stable when a message and a thread arrive between pages', async () => {
    const pw = await newWorld('Inbox paging');
    const made: string[] = [];
    for (let i = 0; i < 5; i++) made.push((await freshThread(pw, { text: `Paging-${i}` })).id);
    const first = json(await get(pw.agent, '/v1/conversations?limit=2'), 200);
    validate('ConversationPage', first);
    expect(first.data).toHaveLength(2);
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(first).not.toHaveProperty('total');
    expect(first).not.toHaveProperty('count');
    // between the pages: a new message on an already-listed thread, and a brand new thread
    await inbound(pw, { from: await senderOf(pw, made[4] as string), text: 'Paging-bump' });
    const extra = (await freshThread(pw, { text: 'Paging-new' })).id;
    const seen = first.data.map((r: Json) => r.id) as string[];
    let cursor: string | null = first.next_cursor;
    for (let guard = 0; cursor && guard < 10; guard++) {
      const page = json(
        await get(pw.agent, `/v1/conversations?limit=2&cursor=${encodeURIComponent(cursor)}`),
        200,
      );
      seen.push(...page.data.map((r: Json) => r.id));
      cursor = page.next_cursor;
    }
    expect(new Set(seen).size, 'no thread twice').toBe(seen.length);
    for (const id of made) expect(seen, 'no thread skipped').toContain(id);
    expect([...seen].filter((id) => id === extra).length).toBeLessThanOrEqual(1);
    // bounds
    expect((await get(pw.agent, '/v1/conversations?limit=200')).status).toBe(200);
    expect((await get(pw.agent, '/v1/conversations?limit=201')).status).toBe(400);
    expect((await get(pw.agent, '/v1/conversations?limit=0')).status).toBe(400);
    expect((await get(pw.agent, '/v1/conversations?cursor=not-a-cursor')).status).toBe(400);
  });
});
const senderOf = (w: World, conversationId: string) =>
  t.db.withTenant(w.tenantId, async (tx) => {
    const r = await sql<{ contact_wa_id: string }>`
      select contact_wa_id from inbound.whatsapp_conversation where conversation_id = ${conversationId}`.execute(
      tx.db,
    );
    return r.rows[0]?.contact_wa_id as string;
  });

// ========================================================================================================================
describe('read: detail and messages', () => {
  let w: World;
  beforeAll(async () => {
    w = await newWorld('Inbox read');
  }, 60_000);

  it('detail: ETag, first touch codes, and the referral headline only for a caller who is permitted', async () => {
    const t1 = await freshThread(w, {
      text: 'Read-detail',
      referral: {
        source_id: 'ad-synthetic-9',
        source_type: 'ad',
        headline: 'Whitening week',
        source_url: 'https://example.invalid/ad',
      },
    });
    const full = await get(w.agent, `/v1/conversations/${t1.id}`);
    const body = json(full, 200);
    validate('Conversation', body);
    expect(etagOf(full)).toBe(`"${body.version}"`);
    expect(body.first_touch).toMatchObject({ wa_source_type: 'ad', ad_id: 'ad-synthetic-9' });
    expect(body.referral_headline).toBe('Whitening week');
    const limited = json(await get(w.blind, `/v1/conversations/${t1.id}`), 200);
    expect(limited.first_touch).toMatchObject({ ad_id: 'ad-synthetic-9' });
    expect(limited).not.toHaveProperty('referral_headline');
    expect(JSON.stringify(limited)).not.toContain('Whitening week');
  });

  it('an inbound message appears in /messages after processing; the body only with the permission, otherwise the key is omitted', async () => {
    const th = await freshThread(w, { text: 'Read-body-text-Hazel' });
    const withBody = await get(w.agent, `/v1/conversations/${th.id}/messages?order=newest`);
    const page = json(withBody, 200);
    validate('ConversationMessagePage', page);
    expect(page.data).toHaveLength(1);
    expect(page.data[0]).toMatchObject({
      direction: 'inbound',
      has_body: true,
      body: 'Read-body-text-Hazel',
    });
    for (const p of [w.viewer, w.blind]) {
      const c = await get(p, `/v1/conversations/${th.id}/messages?order=newest`);
      const lim = json(c, 200);
      validate('ConversationMessagePage', lim);
      expect(lim.data).toHaveLength(1);
      expect(lim.data[0].has_body).toBe(true);
      expect(lim.data[0]).not.toHaveProperty('body');
      expect(lim.data[0]).not.toHaveProperty('provider_message_id');
      expect(c.body).not.toContain('Hazel');
    }
  });

  it('the messages of a thread held for staff show', async () => {
    const h = await heldThread(w, 'Read-held-message-Juniper');
    const page = json(await get(w.agent, `/v1/conversations/${h.id}/messages?order=newest`), 200);
    expect(page.data.map((m: Json) => m.body)).toEqual(['Read-held-message-Juniper']);
  });

  it('messages are newest first, paged by cursor with no totals, and stable when a new message arrives', async () => {
    const digits = nextDigits();
    const now = clock.now().getTime();
    const id = await inbound(w, { from: digits, text: 'm1-oldest', at: new Date(now - 50 * MIN) });
    await inbound(w, { from: digits, text: 'm2', at: new Date(now - 40 * MIN) });
    await inbound(w, { from: digits, text: 'm3', at: new Date(now - 30 * MIN) });
    await inbound(w, { from: digits, text: 'm4', at: new Date(now - 20 * MIN) });
    await inbound(w, { from: digits, text: 'm5-newest', at: new Date(now - 10 * MIN) });
    const p1 = json(await get(w.agent, `/v1/conversations/${id}/messages?order=newest&limit=2`), 200);
    expect(p1.data.map((m: Json) => m.body)).toEqual(['m5-newest', 'm4']);
    expect(p1).not.toHaveProperty('total');
    expect(p1.next_cursor).toEqual(expect.any(String));
    // a newer message lands between the pages
    await inbound(w, { from: digits, text: 'm6-late', at: new Date(now - 5 * MIN) });
    const p2 = json(
      await get(
        w.agent,
        `/v1/conversations/${id}/messages?order=newest&limit=2&cursor=${encodeURIComponent(p1.next_cursor)}`,
      ),
      200,
    );
    expect(p2.data.map((m: Json) => m.body)).toEqual(['m3', 'm2']);
    const p3 = json(
      await get(
        w.agent,
        `/v1/conversations/${id}/messages?order=newest&limit=2&cursor=${encodeURIComponent(p2.next_cursor)}`,
      ),
      200,
    );
    expect(p3.data.map((m: Json) => m.body)).toEqual(['m1-oldest']);
    expect(p3.next_cursor).toBeNull();
    expect((await get(w.agent, `/v1/conversations/${id}/messages?order=newest&limit=201`)).status).toBe(400);
    expect((await get(w.agent, `/v1/conversations/${id}/messages?order=newest&cursor=garbage`)).status).toBe(
      400,
    );
  });
});

// ========================================================================================================================
describe('reply, templates and the 24-hour window', () => {
  let w: World;
  beforeAll(async () => {
    w = await newWorld('Inbox reply');
  }, 60_000);

  it('a text reply inside the window: 202 with the message id, the outbound body is recorded, one queued reply attempt, and it goes out', async () => {
    const th = await freshThread(w, { text: 'Reply-in-window' });
    const text = 'Reply-answer-Amber-1';
    needles.add(text);
    const before = new Set((await attempts(w)).map((r) => r.id));
    const c = await reply(w.agent, th.id, { text });
    const body = json(c, 202);
    validate('ConversationReply', body);
    expect(body.id).toEqual(expect.any(String));
    expect(c.body).not.toContain(text);
    expect(c.body).not.toContain(th.from);
    const out = (await stubs(w, th.id)).filter((m) => m.direction === 'outbound');
    expect(out).toHaveLength(1);
    expect(out[0]?.body).toBe(text);
    expect(out[0]?.provider_message_id).toBeNull(); // until the provider accepts it
    const rows = (await attempts(w)).filter((r) => !before.has(r.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', category: 'reply', booking_id: null });
    await drain(sendPool);
    expect(w.sim.controls.messages.some((m) => JSON.stringify(m.request).includes(text))).toBe(true);
  });

  it('a reply outside the window answers outside_window, records nothing, and the templates route offers the sendable templates', async () => {
    const th = await freshThread(w, { text: 'Reply-old', at: new Date(clock.now().getTime() - 25 * HOUR) });
    const before = (await attempts(w)).length;
    const text = 'Reply-too-late-Cedar';
    needles.add(text);
    const c = await reply(w.agent, th.id, { text });
    const err = problem(c, 'bad_request');
    expect(err.errors?.map((e) => e.code)).toEqual(['outside_window']);
    expect((await attempts(w)).length).toBe(before);
    expect((await stubs(w, th.id)).filter((m) => m.direction === 'outbound')).toEqual([]);

    const tc = await get(w.agent, `/v1/conversations/${th.id}/templates`);
    const list = json(tc, 200);
    validate('ConversationTemplateList', list);
    const names = list.data.map((x: Json) => x.name);
    expect(names).toContain('appointment_reminder');
    expect(names).toContain('spring_checkup_offer');
    expect(names, 'a rejected template is not offered').not.toContain('retired_template');
    expect(list.data.find((x: Json) => x.name === 'appointment_reminder')).toEqual({
      name: 'appointment_reminder',
      language: 'en',
      category: 'transactional',
      meta_category: 'UTILITY', // M15-TPL-SEND: WhatsApp's own category, for the template card
    });
    expect(list.data.find((x: Json) => x.name === 'spring_checkup_offer').category).toBe('marketing');
  });

  it('the template reply then goes out through the send path: queued attempt, transactional, no booking, template recorded', async () => {
    const th = await freshThread(w, { text: 'Reply-old-2', at: new Date(clock.now().getTime() - 26 * HOUR) });
    const before = new Set((await attempts(w)).map((r) => r.id));
    const c = await reply(w.agent, th.id, {
      template_name: 'appointment_reminder',
      language: 'en',
      body_values: { name: 'Test Person', time: '10:30' },
    });
    validate('ConversationReply', json(c, 202));
    const rows = (await attempts(w)).filter((r) => !before.has(r.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'queued', category: 'transactional', booking_id: null });
    expect(rows[0]?.template_id).toBe(w.templates.reminder);
    await drain(sendPool);
    expect(
      w.sim.controls.messages.some((m) => JSON.stringify(m.request).includes('appointment_reminder')),
    ).toBe(true);
  });

  it('M15-TPL-SEND: a synced template with a NAMED variable: each empty one is refused, the filled send goes by name, the thread shows the filled text, the chat goes to the sender, and a failure shows its WhatsApp code', async () => {
    // the template sync stores the body and its variable names (the owner's template of 2027-01-01, as Gallabox lists it)
    const body =
      'Hi {{variable_1}}, Following your previous visit, this is a reminder for your recommended dental review.';
    const recall = {
      providerTemplateId: 'tp_recall',
      name: 'routine_recall_for_check_up',
      language: 'en',
      category: 'UTILITY',
      status: 'APPROVED',
      shape: {
        body,
        variables: ['variable_1'],
        header: 'none',
        sample: false,
        unsupported: null,
        urlButtons: [],
      },
    } as const;
    const photo = {
      ...recall,
      providerTemplateId: 'tp_photo',
      name: 'recall_with_photo',
      shape: { ...recall.shape, header: 'image', unsupported: 'media_header' },
    } as const;
    w.sim.controls.setTemplate(recall);
    w.sim.controls.setTemplate(photo);
    const noTasks = {
      clock,
      affectedBookings: async () => [],
      tasks: { deadlineTasks: async () => undefined },
    } as unknown as Parameters<typeof applyTemplates>[0];
    await t.db.withTenant(w.tenantId, (tx) => applyTemplates(noTasks, tx, w.connId, [recall, photo]));
    const th = await freshThread(w, { text: 'Recall-old', at: new Date(clock.now().getTime() - 11 * HOUR) });
    const listed = json(await get(w.agent, `/v1/conversations/${th.id}/templates`), 200);
    validate('ConversationTemplateList', listed);
    expect(listed.data.find((x: Json) => x.name === 'routine_recall_for_check_up')).toMatchObject({
      meta_category: 'UTILITY',
      body,
      variables: ['variable_1'],
      header: 'none',
    });
    expect(listed.data.find((x: Json) => x.name === 'recall_with_photo').unsupported).toBe('media_header');

    const before = new Set((await attempts(w)).map((r) => r.id));
    const tpl = { template_name: 'routine_recall_for_check_up', language: 'en' };
    for (const values of [{}, { variable_1: '  ' }, { '1': 'Asha' }]) {
      const err = problem(await reply(w.agent, th.id, { ...tpl, body_values: values }), 'bad_request');
      expect(err.errors).toEqual([{ field: 'body_values.variable_1', code: 'required' }]);
    }
    const unsupported = problem(
      await reply(w.agent, th.id, {
        template_name: 'recall_with_photo',
        language: 'en',
        body_values: { variable_1: 'A' },
      }),
      'bad_request',
    );
    expect(unsupported.errors).toEqual([{ field: 'template_name', code: 'template_not_supported' }]);
    expect((await attempts(w)).filter((r) => !before.has(r.id))).toEqual([]); // nothing refused was queued

    const name = 'Synthetic-Asha-Recall';
    needles.add(name);
    json(await reply(w.agent, th.id, { ...tpl, body_values: { variable_1: ` ${name} `, extra: 'x' } }), 202);
    const out = (await stubs(w, th.id)).filter((m) => m.direction === 'outbound');
    expect(out.at(-1)?.body).toBe(body.replace('{{variable_1}}', name));
    expect(json(await get(w.agent, `/v1/conversations/${th.id}`), 200).assignee_membership_id).toBe(
      w.agent.membershipId,
    );
    const [queued] = (await attempts(w)).filter((r) => !before.has(r.id));
    await drain(sendPool);
    const wire = w.sim.controls.messages.find((m) => JSON.stringify(m.request).includes(name));
    expect(wire, 'the filled template went out').toBeDefined();
    expect((wire as Json).request.content.bodyValues).toEqual({ variable_1: name }); // by name, nothing else

    // WhatsApp then fails it: the stored code reaches the thread (codes only), in the published shape
    await q(
      w,
      sql`update inbound.message_attempt set status = 'failed', error_code = 'delivery_failed',
            failure_codes = '{132000}' where id = ${queued?.id}`,
    );
    const page = json(await get(w.agent, `/v1/conversations/${th.id}/messages?order=newest`), 200);
    validate('ConversationMessagePage', page);
    expect(page.data[0]).toMatchObject({
      delivery_status: 'failed',
      delivery_error: 'delivery_failed',
      delivery_failure_code: 132000,
    });
  });

  it('marketing can never go through reply: a marketing template without consent is refused; a marketing template to an opted-out thread is refused; text never leaves the window; no deferrable attempt exists', async () => {
    const th = await freshThread(w, {
      text: 'Reply-market',
      at: new Date(clock.now().getTime() - 30 * HOUR),
    });
    const promo = {
      template_name: 'spring_checkup_offer',
      language: 'en',
      body_values: { name: 'Test Person' },
    };
    const before = new Set((await attempts(w)).map((r) => r.id));
    expect(problem(await reply(w.agent, th.id, promo), 'bad_request').errors?.[0]?.code).toBe(
      'consent_missing',
    );
    // a text that pretends to be a category is not accepted at all
    expect((await reply(w.agent, th.id, { text: 'x', category: 'marketing' })).status).toBe(400);
    expect((await reply(w.agent, th.id, { text: 'x', category: 'deferrable' })).status).toBe(400);
    // opted out inside the window: the human text answer is still allowed, the marketing template is not
    const opt = await freshThread(w, { text: 'Reply-optout' });
    await setOptOutFlag(w, opt.from);
    expect(problem(await reply(w.agent, opt.id, promo), 'bad_request').errors?.[0]?.code).toBe('opted_out');
    json(await reply(w.agent, opt.id, { text: 'Reply-human-answer-Dune' }), 202);
    // nothing of the refused ones was queued, and no category but reply and transactional ever appears
    const rows = (await attempts(w)).filter((r) => !before.has(r.id));
    expect(rows.map((r) => r.category)).toEqual(['reply']);
    expect((await attempts(w)).filter((r) => r.category === 'deferrable')).toEqual([]);
  });

  it('a rejected or unknown template is refused as template_not_sendable and nothing is queued', async () => {
    const th = await freshThread(w, { text: 'Reply-tpl' });
    const before = (await attempts(w)).length;
    for (const name of ['retired_template', 'no_such_template']) {
      const err = problem(
        await reply(w.agent, th.id, { template_name: name, language: 'en', body_values: {} }),
        'bad_request',
      );
      expect(err.errors?.[0]?.code, name).toBe('template_not_sendable');
    }
    expect((await attempts(w)).length).toBe(before);
  });

  it('body shape: text xor template, no empty text, only conversations.manage may reply', async () => {
    const th = await freshThread(w, { text: 'Reply-shape' });
    const before = (await attempts(w)).length;
    for (const bad of [
      {},
      { text: '' },
      { text: '   ' },
      { text: 'x', template_name: 'appointment_reminder', language: 'en' },
      { template_name: 'appointment_reminder' },
    ])
      expect((await reply(w.agent, th.id, bad)).status, JSON.stringify(bad)).toBe(400);
    problem(await reply(w.viewer, th.id, { text: 'not allowed' }), 'forbidden');
    expect((await attempts(w)).length).toBe(before);
    expect(
      (await call(w.agent.cookie, 'POST', `/v1/conversations/${th.id}/reply`, { text: 'x' }, { noKey: true }))
        .status,
    ).toBe(400);
  });

  it('Idempotency-Key: the same key and body replays (one message, one attempt); another body under that key is 422', async () => {
    const th = await freshThread(w, { text: 'Reply-idem' });
    const key = uuidv7();
    const text = 'Reply-idem-answer-Fern';
    needles.add(text);
    const before = (await attempts(w)).length;
    const a = await reply(w.agent, th.id, { text }, key);
    const b = await reply(w.agent, th.id, { text }, key);
    expect(a.status).toBe(202);
    expect(b.status).toBe(202);
    expect(JSON.parse(b.body)).toEqual(JSON.parse(a.body));
    expect(b.headers.find(([k]) => k === 'idempotent-replayed')?.[1]).toBe('true');
    expect((await attempts(w)).length - before).toBe(1);
    expect((await stubs(w, th.id)).filter((m) => m.direction === 'outbound')).toHaveLength(1);
    problem(await reply(w.agent, th.id, { text: 'a different answer' }, key), 'idempotency_key_reused');
    expect((await attempts(w)).length - before).toBe(1);
  });

  it('concurrent: two replies with one key at the same moment make one message and one attempt (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const th = await freshThread(w, { text: `Reply-race-${round}` });
      const key = uuidv7();
      const before = (await attempts(w)).length;
      const [x, y] = await Promise.all([
        reply(w.agent, th.id, { text: 'Reply-race-answer' }, key),
        reply(w.agent, th.id, { text: 'Reply-race-answer' }, key),
      ]);
      const statuses = [x.status, y.status].sort();
      expect(statuses[0], `round ${round}: ${x.body} ${y.body}`).toBe(202);
      expect([202, 409]).toContain(statuses[1]);
      expect((await attempts(w)).length - before, `round ${round}`).toBe(1);
      expect((await stubs(w, th.id)).filter((m) => m.direction === 'outbound')).toHaveLength(1);
    }
  });

  it('a retried send of the same entry adds no second outbound message (the history shows it once)', async () => {
    const th = await freshThread(w, { text: 'Reply-history' });
    json(await reply(w.agent, th.id, { text: 'Reply-history-answer' }), 202);
    await drain(sendPool);
    await drain(sendPool);
    const page = json(await get(w.agent, `/v1/conversations/${th.id}/messages?order=newest`), 200);
    expect(page.data.filter((m: Json) => m.direction === 'outbound')).toHaveLength(1);
    // newest first: the staff answer is on top of the patient's message
    expect(page.data[0]).toMatchObject({ direction: 'outbound', body: 'Reply-history-answer' });
  });
});

// ========================================================================================================================
describe('assign, unassign, resolve, reopen', () => {
  let w: World;
  let B: World;
  beforeAll(async () => {
    w = await newWorld('Inbox assign');
    B = await newWorld('Inbox assign other', 'IN');
  }, 60_000);

  it('assign needs If-Match: 428 without, 412 when stale, 200 with the current version; the version moves and the assignee shows', async () => {
    const th = await freshThread(w, { text: 'Assign-one' });
    const d = await detail(w.agent, th.id);
    const path = `/v1/conversations/${th.id}/assign`;
    const body = { membership_id: w.agent2.membershipId };
    problem(await call(w.agent.cookie, 'POST', path, body), 'precondition_required');
    const stale = await call(w.agent.cookie, 'POST', path, body, { ifMatch: d.version + 7 });
    problem(stale, 'precondition_failed');
    expect(etagOf(stale)).toBe(`"${d.version}"`);
    expect((await detail(w.agent, th.id)).body.assignee_membership_id).toBeNull();
    const ok = json(await call(w.agent.cookie, 'POST', path, body, { ifMatch: d.version }), 200);
    expect(ok).toMatchObject({ id: th.id, version: d.version + 1 });
    const after = await detail(w.agent, th.id);
    expect(after.body.assignee_membership_id).toBe(w.agent2.membershipId);
    // the old version is now stale
    problem(await call(w.agent.cookie, 'POST', path, body, { ifMatch: d.version }), 'precondition_failed');
  });

  it('unassign needs If-Match too and clears the assignee', async () => {
    const th = await freshThread(w, { text: 'Assign-two' });
    json(await assign(w.agent, th.id, w.agent.membershipId), 200);
    const d = await detail(w.agent, th.id);
    const path = `/v1/conversations/${th.id}/unassign`;
    problem(await call(w.agent.cookie, 'POST', path, {}), 'precondition_required');
    problem(await call(w.agent.cookie, 'POST', path, {}, { ifMatch: d.version + 3 }), 'precondition_failed');
    json(await call(w.agent.cookie, 'POST', path, {}, { ifMatch: d.version }), 200);
    expect((await detail(w.agent, th.id)).body.assignee_membership_id).toBeNull();
  });

  it("the assignee must be a Membership of the same tenant: another tenant's and an unknown one answer the same 404, nothing changes", async () => {
    const th = await freshThread(w, { text: 'Assign-three' });
    const d = await detail(w.agent, th.id);
    const path = `/v1/conversations/${th.id}/assign`;
    const foreign = await call(
      w.agent.cookie,
      'POST',
      path,
      { membership_id: B.agent.membershipId },
      { ifMatch: d.version },
    );
    const unknown = await call(
      w.agent.cookie,
      'POST',
      path,
      { membership_id: uuidv7() },
      { ifMatch: d.version },
    );
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(foreign.body).not.toContain(B.agent.membershipId);
    expect((await detail(w.agent, th.id)).version).toBe(d.version);
    // control: a membership of this tenant is accepted with the same call
    json(
      await call(
        w.agent.cookie,
        'POST',
        path,
        { membership_id: w.agent2.membershipId },
        { ifMatch: d.version },
      ),
      200,
    );
  });

  it('only conversations.manage may assign, unassign, resolve or reopen', async () => {
    const th = await freshThread(w, { text: 'Assign-four' });
    const d = await detail(w.agent, th.id);
    for (const [action, body] of [
      ['assign', { membership_id: w.agent.membershipId }],
      ['unassign', {}],
      ['resolve', {}],
      ['reopen', {}],
    ] as const)
      problem(
        await call(w.viewer.cookie, 'POST', `/v1/conversations/${th.id}/${action}`, body, {
          ifMatch: d.version,
        }),
        'forbidden',
      );
    expect((await detail(w.agent, th.id)).version).toBe(d.version);
  });

  it('concurrent: two assigns with one If-Match make exactly one winner and one 412 (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const th = await freshThread(w, { text: `Assign-race-${round}` });
      const d = await detail(w.agent, th.id);
      const path = `/v1/conversations/${th.id}/assign`;
      const [x, y] = await Promise.all([
        call(w.agent.cookie, 'POST', path, { membership_id: w.agent.membershipId }, { ifMatch: d.version }),
        call(w.agent2.cookie, 'POST', path, { membership_id: w.agent2.membershipId }, { ifMatch: d.version }),
      ]);
      expect([x.status, y.status].sort(), `round ${round}: ${x.body} ${y.body}`).toEqual([200, 412]);
      expect((await detail(w.agent, th.id)).version).toBe(d.version + 1);
    }
  });

  it('resolve and reopen need If-Match; a resolved thread no longer needs a reply and reopening brings it back', async () => {
    const th = await freshThread(w, { text: 'Resolve-one' });
    const d = await detail(w.agent, th.id);
    problem(
      await call(w.agent.cookie, 'POST', `/v1/conversations/${th.id}/resolve`, {}),
      'precondition_required',
    );
    problem(
      await call(
        w.agent.cookie,
        'POST',
        `/v1/conversations/${th.id}/resolve`,
        {},
        { ifMatch: d.version + 2 },
      ),
      'precondition_failed',
    );
    expect((await detail(w.agent, th.id)).body.status).toBe('open');
    json(
      await call(w.agent.cookie, 'POST', `/v1/conversations/${th.id}/resolve`, {}, { ifMatch: d.version }),
      200,
    );
    expect((await detail(w.agent, th.id)).body.status).toBe('closed');
    expect(await listIds(w.agent, '?needs_reply=true')).not.toContain(th.id);
    const d2 = await detail(w.agent, th.id);
    problem(
      await call(w.agent.cookie, 'POST', `/v1/conversations/${th.id}/reopen`, {}),
      'precondition_required',
    );
    json(
      await call(w.agent.cookie, 'POST', `/v1/conversations/${th.id}/reopen`, {}, { ifMatch: d2.version }),
      200,
    );
    expect((await detail(w.agent, th.id)).body.status).toBe('open');
    expect(await listIds(w.agent, '?needs_reply=true')).toContain(th.id);
  });
});

// ========================================================================================================================
describe('resolve-hold', () => {
  let w: World;
  let B: World;
  beforeAll(async () => {
    w = await newWorld('Inbox hold');
    B = await newWorld('Inbox hold other', 'IN');
  }, 60_000);
  const hold = (p: Person, id: string, contactId: string, key?: string) =>
    call(
      p.cookie,
      'POST',
      `/v1/conversations/${id}/resolve-hold`,
      { contact_id: contactId },
      key ? { key } : {},
    );

  it('picks the Contact for a held thread: identity resolved, Contact set; a second call is 409 conversation_already_linked', async () => {
    const h = await heldThread(w);
    json(await hold(w.agent, h.id, h.c1), 200);
    const d = (await detail(w.agent, h.id)).body;
    expect(d).toMatchObject({ identity_state: 'resolved', contact_id: h.c1 });
    expect(await listIds(w.agent, '?held=true')).not.toContain(h.id);
    problem(await hold(w.agent, h.id, h.c2), 'conversation_already_linked');
    expect((await detail(w.agent, h.id)).body.contact_id).toBe(h.c1);
  });

  it('only a held thread: a thread that already has its Contact answers 409 and is not changed', async () => {
    const th = await freshThread(w, { text: 'Hold-resolved' });
    const other = await person(w, 'Another Person', nextDigits());
    problem(await hold(w.agent, th.id, other), 'conversation_already_linked');
    expect((await detail(w.agent, th.id)).body.contact_id).not.toBe(other);
  });

  it('only a Contact that uses the number: one with another number, or none, is refused and the thread stays held', async () => {
    const h = await heldThread(w);
    const elsewhereNumber = await person(w, 'Other Number Person', nextDigits());
    const noNumber = await person(w, 'No Number Person');
    for (const c of [elsewhereNumber, noNumber]) {
      const err = problem(await hold(w.agent, h.id, c), 'bad_request');
      expect(err.errors).toEqual([{ field: 'contact_id', code: 'contact_does_not_use_number' }]);
    }
    expect((await detail(w.agent, h.id)).body.identity_state).toBe('held_for_staff');
    // control: a Contact that does use the number works on the same thread
    json(await hold(w.agent, h.id, h.c2), 200);
  });

  it("isolation: another tenant's Contact, an unknown and a malformed id answer the same 404", async () => {
    const h = await heldThread(w);
    const foreignContact = await person(B, 'Tenant B Person', nextDigits());
    const foreign = await hold(w.agent, h.id, foreignContact);
    const unknown = await hold(w.agent, h.id, uuidv7());
    const malformed = await hold(w.agent, h.id, 'not-an-id');
    expect(foreign.status).toBe(404);
    expect(stable(foreign)).toEqual(stable(unknown));
    expect(stable(malformed)).toEqual(stable(unknown));
    expect((await detail(w.agent, h.id)).body.identity_state).toBe('held_for_staff');
    // control: the route is served, so the three 404s above are about the Contact and not about a missing route
    json(await hold(w.agent, h.id, h.c1), 200);
  });

  it('the API never offers candidates: no response about a held thread names either Contact', async () => {
    const h = await heldThread(w);
    const bodies = [
      (await get(w.agent, `/v1/conversations/${h.id}`)).body,
      (await get(w.agent, '/v1/conversations?held=true')).body,
      (await get(w.agent, `/v1/conversations/${h.id}/messages?order=newest`)).body,
      (await hold(w.agent, h.id, uuidv7())).body,
      problem(
        await hold(w.agent, h.id, await person(w, 'Wrong Number Person', nextDigits())),
        'bad_request',
      ) && (await hold(w.agent, h.id, await person(w, 'Wrong Number Person', nextDigits()))).body,
    ];
    for (const b of bodies) {
      expect(b).not.toContain(h.c1);
      expect(b).not.toContain(h.c2);
      expect(b).not.toMatch(/candidate/i);
    }
    expect((await detail(w.agent, h.id)).body.contact_id).toBeNull();
  });

  it('permissions: manage and contacts.view are both needed', async () => {
    const h = await heldThread(w);
    problem(await hold(w.viewer, h.id, h.c1), 'forbidden');
    problem(await hold(w.noContacts, h.id, h.c1), 'forbidden');
    expect((await detail(w.agent, h.id)).body.identity_state).toBe('held_for_staff');
  });

  it('concurrent: two different Contacts picked at the same moment give one winner and one 409 (5 rounds)', async () => {
    for (let round = 0; round < 5; round++) {
      const h = await heldThread(w, `Hold-race-${round}`);
      const [x, y] = await Promise.all([hold(w.agent, h.id, h.c1), hold(w.agent2, h.id, h.c2)]);
      expect([x.status, y.status].sort(), `round ${round}: ${x.body} ${y.body}`).toEqual([200, 409]);
      const contact = (await detail(w.agent, h.id)).body.contact_id;
      expect([h.c1, h.c2]).toContain(contact);
    }
  });
});

// ========================================================================================================================
describe('isolation and permissions on every route', () => {
  let A: World;
  let B: World;
  let a: { plain: string; held: string };
  let b: { plain: string; held: string };
  beforeAll(async () => {
    A = await newWorld('Inbox iso A');
    B = await newWorld('Inbox iso B', 'IN');
    a = { plain: (await freshThread(A, { text: 'Iso-A-plain' })).id, held: (await heldThread(A)).id };
    b = { plain: (await freshThread(B, { text: 'Iso-B-plain' })).id, held: (await heldThread(B)).id };
  }, 60_000);

  interface Route {
    name: string;
    method: 'GET' | 'POST';
    path: (id: string) => string;
    body?: () => unknown;
    /** which of B's threads the control call uses */
    ctrl: 'plain' | 'held';
    needsIfMatch?: boolean;
    ctrlBody?: (w: World) => unknown;
  }
  const routes: Route[] = [
    { name: 'read', method: 'GET', path: (id) => `/v1/conversations/${id}`, ctrl: 'plain' },
    {
      name: 'messages',
      method: 'GET',
      path: (id) => `/v1/conversations/${id}/messages?order=newest`,
      ctrl: 'plain',
    },
    { name: 'templates', method: 'GET', path: (id) => `/v1/conversations/${id}/templates`, ctrl: 'plain' },
    {
      name: 'assign',
      method: 'POST',
      path: (id) => `/v1/conversations/${id}/assign`,
      ctrl: 'plain',
      needsIfMatch: true,
      ctrlBody: (w) => ({ membership_id: w.agent.membershipId }),
    },
    {
      name: 'unassign',
      method: 'POST',
      path: (id) => `/v1/conversations/${id}/unassign`,
      ctrl: 'plain',
      needsIfMatch: true,
      body: () => ({}),
    },
    {
      name: 'reply',
      method: 'POST',
      path: (id) => `/v1/conversations/${id}/reply`,
      ctrl: 'plain',
      body: () => ({ text: 'Iso-reply-text' }),
    },
    {
      name: 'resolve',
      method: 'POST',
      path: (id) => `/v1/conversations/${id}/resolve`,
      ctrl: 'plain',
      needsIfMatch: true,
      body: () => ({}),
    },
    {
      name: 'reopen',
      method: 'POST',
      path: (id) => `/v1/conversations/${id}/reopen`,
      ctrl: 'plain',
      needsIfMatch: true,
      body: () => ({}),
    },
    {
      name: 'resolve-hold',
      method: 'POST',
      path: (id) => `/v1/conversations/${id}/resolve-hold`,
      ctrl: 'held',
      body: () => ({ contact_id: uuidv7() }),
    },
  ];

  const run = (r: Route, w: World, p: Person, id: string, over?: unknown) => {
    const body = over ?? r.body?.();
    return call(p.cookie, r.method, r.path(id), body, r.needsIfMatch ? { ifMatch: 1 } : {});
  };

  it.each(routes)(
    "$name: another tenant's Conversation answers 404 byte-identical to an unknown and a malformed id",
    async (r) => {
      const body = r.name === 'assign' ? { membership_id: B.agent.membershipId } : undefined;
      const foreign = await run(r, B, B.agent, a[r.ctrl], body);
      const unknown = await run(r, B, B.agent, uuidv7(), body);
      const malformed = await run(r, B, B.agent, 'not-an-id', body);
      expect(foreign.status, `${r.name}: ${foreign.body}`).toBe(404);
      expect(stable(foreign)).toEqual(stable(unknown));
      expect(stable(malformed)).toEqual(stable(unknown));
      expect(foreign.body).not.toContain(a[r.ctrl]);
      expect(foreign.body).not.toContain(A.tenantId);
    },
  );

  it.each(routes)(
    '$name: control: tenant B reaches its own Conversation (so the 404 above is not "nothing is served")',
    async (r) => {
      const id = b[r.ctrl];
      let res: Captured;
      if (r.method === 'GET') res = await get(B.agent, r.path(id));
      else if (r.name === 'resolve-hold') {
        const digits = await senderOf(B, id);
        const contact = await person(B, 'Iso Picked Person', digits);
        res = await call(B.agent.cookie, 'POST', r.path(id), { contact_id: contact });
        // the picked Contact only shares the number once it is a point of it: it is, so this works
      } else {
        const d = await detail(B.agent, id);
        res = await call(
          B.agent.cookie,
          'POST',
          r.path(id),
          r.ctrlBody ? r.ctrlBody(B) : r.body?.(),
          r.needsIfMatch ? { ifMatch: d.version } : {},
        );
      }
      expect(res.status, `${r.name}: ${res.body}`).toBeLessThan(300);
      expect(res.status).toBeGreaterThanOrEqual(200);
    },
  );

  it("list: tenant B sees its own threads and none of A's; A's threads are unchanged by B's calls", async () => {
    const ids = await listIds(B.agent, '');
    expect(ids).toContain(b.plain);
    expect(ids).toContain(b.held);
    expect(ids).not.toContain(a.plain);
    expect(ids).not.toContain(a.held);
    const mine = await listIds(A.agent, '');
    expect(mine).toContain(a.plain);
    expect(await attempts(A)).toEqual([]);
    expect(await stubs(A, a.plain)).toHaveLength(1);
  });

  it('templates: a tenant sees only the templates of its own connection', async () => {
    const list = json(await get(B.agent, `/v1/conversations/${b.plain}/templates`), 200);
    expect(list.data.length).toBeGreaterThan(0);
    const other = await t.db.withTenant(
      A.tenantId,
      async (tx) =>
        (await sql<{ n: string }>`select count(*)::text n from inbound.whatsapp_template`.execute(tx.db))
          .rows[0]?.n,
    );
    expect(Number(other)).toBeGreaterThan(0);
  });

  it.each(routes)(
    '$name: a caller with no conversation permission gets 403 forbidden; one with rights only in another Location gets the unknown-id 404',
    async (r) => {
      problem(await run(r, A, A.none, a[r.ctrl]), 'forbidden');
      const away = await run(
        r,
        A,
        A.elsewhere,
        a[r.ctrl],
        r.name === 'assign' ? { membership_id: A.agent.membershipId } : undefined,
      );
      const unknown = await run(
        r,
        A,
        A.elsewhere,
        uuidv7(),
        r.name === 'assign' ? { membership_id: A.agent.membershipId } : undefined,
      );
      expect(away.status, `${r.name}: ${away.body}`).toBe(404);
      expect(stable(away)).toEqual(stable(unknown));
      // control: the same caller with the right permission is served
      if (r.method === 'GET') expect((await get(A.agent, r.path(a[r.ctrl]))).status).toBe(200);
    },
  );

  it("list: no conversation permission is 403; rights only elsewhere list none of this Location's threads", async () => {
    problem(await get(A.none, '/v1/conversations'), 'forbidden');
    expect(await listIds(A.elsewhere, '')).toEqual([]);
    expect((await listIds(A.agent, '')).length).toBeGreaterThan(0);
  });
});

// ========================================================================================================================
describe('no personal data in URLs, logs, audit, change feed or work items', () => {
  it('message text and phone numbers used in this run appear in no URL, log line, audit row, feed row, event or work item', async () => {
    const w = await newWorld('Inbox privacy');
    const th = await freshThread(w, { text: 'Privacy-text-Walnut' });
    json(await reply(w.agent, th.id, { text: 'Privacy-answer-Walnut' }), 202);
    json(await assign(w.agent, th.id, w.agent2.membershipId), 200);
    await get(w.agent, `/v1/conversations/${th.id}/messages?order=newest`);
    await get(w.agent, '/v1/conversations?mine=true');
    // the unfiltered list now carries the preview text (PADR-109): the text goes to the response only, never to an audit row
    const previewed = await get(w.agent, '/v1/conversations');
    expect(previewed.body).toContain('Privacy-answer-Walnut'); // the newest message of the thread
    await drain(sendPool);
    needles.add('Privacy-answer-Walnut');
    // needles shorter than 6 characters match inside any encoded cursor by chance: they are not strong evidence
    const list = [...needles].filter((n) => n.length >= 6).map((n) => n.toLowerCase());
    expect(list.length).toBeGreaterThan(5);
    for (const u of urls) for (const n of list) expect(u.toLowerCase(), 'a URL').not.toContain(n);
    for (const line of logLines)
      for (const n of list) expect(line.toLowerCase(), 'a log line').not.toContain(n);
    const tables = [
      'platform.audit_log',
      'platform.change_entry',
      'platform.business_event',
      'platform.work_item',
      'platform.idempotency_record',
      'inbound.message_attempt',
    ];
    const pg = await t.raw('postgres');
    for (const table of tables) {
      const r = await pg.query<{ n: string }>(
        `select count(*)::text as n from ${table} x where ${list.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
        list,
      );
      expect(Number(r.rows[0]?.n), table).toBe(0);
    }
    // control: the text is stored where it belongs, so the scan could have found it
    const hit = await pg.query<{ n: string }>(
      `select count(*)::text as n from conversation.message_stub where body = 'Privacy-answer-Walnut'`,
    );
    expect(Number(hit.rows[0]?.n)).toBe(1);
  });
});
