// M15-IX-5 and IX-6 (PADR-109 points 5 to 7): the inbox search (POST /v1/conversations/search) and the inbox's saved views,
// over HTTP on real PostgreSQL. What is tested (AGENTS.md "What we test"): it finds a chat by name, phone and recent message
// text; a caller outside the chat's Location and another business get nothing; a service client never matches message text
// and never gets text back; too few characters are refused with the minimum read live from the platform setting; the audit
// row and the logs never carry the words; an inbox view keeps only the list's keys and another business's view answers 404.
// Synthetic data only (example.invalid, invented names and numbers).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SAVED_VIEW_SCHEMAS } from '../src/app/compose.ts';
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  placeContactHold,
  registerContactPermissions,
} from '../src/modules/contact/index.ts';
import {
  type ConversationCtx,
  createConversation,
  recordInboundMessage,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { registerSavedViewRoutes } from '../src/platform/views/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { connection } from './support/chat-click.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { makeOperator } from './support/ops.ts';
import { registerClient, type Tenant } from './support/service-client.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2027-01-01T09:00:00Z');
const registry = new WorkRegistry();
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));
const FULL = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'health_data.view',
  'locations.view',
];
const tag = () => randomBytes(4).toString('hex');
/** every word searched in this file: none may reach a log line or an audit row */
const needles = new Set<string>();
const logLines: string[] = [];

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    logSink: (l) => logLines.push(l),
    configure: (server) => {
      registerConversationRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        limiter: server.limiter,
      });
      registerSavedViewRoutes(server.app, server.pipeline, {
        clock,
        permissions,
        schemas: SAVED_VIEW_SCHEMAS,
      });
    },
  });
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

interface Person {
  cookie: string;
  id: string;
}
interface World {
  tenantId: string;
  loc1: string;
  loc2: string;
  admin: Person;
  agent: Person; // FULL, tenant-wide
  loc2Only: Person; // FULL at loc2 only
}

async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `search-${++seq}@example.invalid` });
  if (locationId) {
    await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms, locationId);
    return { cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []), id: m.membershipId };
  }
  return {
    cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), perms),
    id: m.membershipId,
  };
}

async function world(label: string): Promise<World> {
  const tn = await makeTenant(t.db, `${label} ${++seq}`);
  const loc1 = tn.locationIds[0] as string;
  const loc2 = await t.db.withTenant(tn.tenantId, async ({ db }) =>
    db
      .insertInto('platform.location')
      .values({ name: `${label} second`, country_code: 'AE', time_zone: 'Asia/Dubai', phone_country: 'AE' })
      .returning('id')
      .executeTakeFirstOrThrow()
      .then((r) => r.id),
  );
  return {
    tenantId: tn.tenantId,
    loc1,
    loc2,
    admin: await staff(tn.tenantId, FULL),
    agent: await staff(tn.tenantId, FULL),
    loc2Only: await staff(tn.tenantId, FULL, loc2),
  };
}

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ConversationCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'integration',
});

/** A chat with a named Contact (and a phone, when given) at a Location, with one inbound message. */
async function chat(
  w: World,
  locationId: string,
  input: { name: string; message: string; phone?: string },
): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = ctx(tx);
    const contact = await createContact(c as ContactCtx, { name: input.name, locationId });
    if (input.phone)
      await addContactPoint(c as ContactCtx, contact.id, { kind: 'phone', value: input.phone });
    const conv = await createConversation(c, { channel: 'whatsapp', contactId: contact.id, locationId });
    await recordInboundMessage(c, conv.id, {
      body: input.message,
      providerMessageId: `wamid.synthetic.${uuidv7()}`,
      sentAt: clock.now(),
    });
    return conv.id;
  });
}

const post = async (headers: Record<string, string>, path: string, body: unknown) => {
  const r = await fetch(`${api.base}${path}`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
};
const call = async (p: Person, method: string, path: string, body?: unknown) => {
  const init = withSession(p.cookie, {
    ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  });
  const r = await fetch(`${api.base}${path}`, {
    method,
    headers: init.headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
};
const search = (p: Person, text: string, extra: Record<string, unknown> = {}) => {
  needles.add(text);
  return call(p, 'POST', '/v1/conversations/search', { text, ...extra });
};
const idsOf = (r: { json: Json }) => ((r.json?.data ?? []) as Json[]).map((h) => h.conversation.id as string);
const auditRows = (w: World, action: string) =>
  t.db.withTenant(w.tenantId, async ({ db }) =>
    sql<{ actor_id: string | null; data: Json }>`
      select actor_id, data from platform.audit_log where action = ${action} order by at, id`
      .execute(db)
      .then((r) => r.rows),
  );

let A: World;
let B: World;
beforeAll(async () => {
  A = await world('Search A');
  B = await world('Search B');
}, 60_000);

describe('the inbox search (PADR-109 point 5)', () => {
  it('finds a chat by name, phone and recent message text, with a short snippet; old messages and other Locations are not searched', async () => {
    const word = `Walnutgrove${tag()}`;
    const name = `Sample Quillfeather ${tag()}`;
    const message = `Hello, is the ${word} appointment still on for next week? ${'More words here. '.repeat(12)}`;
    const id = await chat(A, A.loc1, { name, message, phone: '+971 50 123 4567' });
    const byName = await search(A.agent, name.slice(7));
    expect(byName.status).toBe(200);
    expect(idsOf(byName)).toEqual([id]);
    expect(byName.json.data[0].matched_on).toEqual(['name']);
    expect(byName.json.data[0].snippet).toBeUndefined();
    const byPhone = await search(A.agent, '50 123 4567');
    expect(idsOf(byPhone)).toContain(id);
    expect(byPhone.json.data.find((h: Json) => h.conversation.id === id).matched_on).toContain('phone');
    const byText = await search(A.agent, word.toLowerCase());
    expect(idsOf(byText)).toEqual([id]);
    const hit = byText.json.data[0];
    expect(hit.matched_on).toEqual(['message']);
    expect(hit.snippet).toContain(word);
    expect([...hit.snippet].length).toBeLessThanOrEqual(80);
    expect(hit.conversation.last_message_preview).toMatchObject({ kind: 'text' });
    // a LIKE wildcard is a plain character, not "anything"
    expect(idsOf(await search(A.agent, '%%%'))).toEqual([]);
    // text older than the window (180 days by default) is not searched
    const oldWord = `Oldharbour${tag()}`;
    const old = await chat(A, A.loc1, { name: `Sample Old ${tag()}`, message: `about ${oldWord}` });
    await (await t.raw('postgres')).query(
      `update conversation.message_stub set created_at = '2026-06-01T00:00:00Z' where conversation_id = $1`,
      [old],
    );
    expect(idsOf(await search(A.agent, oldWord))).toEqual([]);
    // a caller who may see only the other Location gets no rows for it
    const outside = await search(A.loc2Only, word);
    expect(outside.status).toBe(200);
    expect(outside.json.data).toEqual([]);
    expect(idsOf(await search(A.loc2Only, name.slice(7)))).toEqual([]);
    // another business gets nothing, by name, phone or text
    for (const text of [word, name.slice(7), '50 123 4567'])
      expect(idsOf(await search(B.agent, text))).toEqual([]);
  });

  it('pages with a cursor, 50 at most per page', async () => {
    const w = await world('Search paging');
    const family = `Brightwater${tag()}`;
    const made: string[] = [];
    for (let i = 0; i < 3; i++) made.push(await chat(w, w.loc1, { name: `${family} ${i}`, message: 'hi' }));
    const first = await search(w.agent, family, { limit: 2 });
    expect(first.json.data.length).toBe(2);
    expect(first.json.next_cursor).toEqual(expect.any(String));
    const second = await search(w.agent, family, { limit: 2, cursor: first.json.next_cursor });
    expect(second.json.next_cursor).toBeNull();
    expect(new Set([...idsOf(first), ...idsOf(second)])).toEqual(new Set(made));
    expect((await search(w.agent, family, { limit: 51 })).status).toBe(400);
  });

  it('a service client matches name and phone only: never message text, never a snippet or preview text', async () => {
    const w = await world('Search client');
    const word = `Saffronhill${tag()}`;
    const name = `Sample Client ${tag()}`;
    const id = await chat(w, w.loc1, { name, message: `the ${word} question` });
    const c = await registerClient(t.db, { tenantId: w.tenantId, adminMembershipId: w.admin.id } as Tenant);
    await grantPermissions(t.db, w.tenantId, { kind: 'service_client', id: c.id }, [
      'conversations.view',
      'contacts.view',
    ]);
    const bearer = {
      authorization: `Bearer ${await api.token({ tenantId: w.tenantId, clientId: c.clientId })}`,
    };
    needles.add(word);
    const byText = await post(bearer, '/v1/conversations/search', { text: word });
    expect(byText.status).toBe(200);
    expect(byText.json.data).toEqual([]);
    const byName = await post(bearer, '/v1/conversations/search', { text: name });
    expect(byName.json.data.map((h: Json) => h.conversation.id)).toEqual([id]);
    expect(byName.json.data[0].snippet).toBeUndefined();
    expect(byName.json.data[0].conversation.last_message_preview).toEqual({ kind: 'text' });
    expect(byName.text).not.toContain(word);
    // control: a person finds the same chat by the text
    expect(idsOf(await search(w.agent, word))).toEqual([id]);
  });

  it('too few characters are refused with the validation problem; the minimum is read live from the platform setting', async () => {
    const short = await search(A.agent, 'ab');
    expect(short.status).toBe(400);
    expect(short.json.errors).toEqual([{ field: 'text', code: 'too_short' }]);
    // spaces do not count: the words are trimmed and their spaces joined before the length is checked
    expect((await search(A.agent, '   a     ')).json.errors).toEqual([{ field: 'text', code: 'too_short' }]);
    expect((await search(A.agent, 'abcd')).status).toBe(200);
    // the ops console raises the minimum to 5: the next search follows it, with no restart
    const op = await makeOperator(t.db, keys, {
      email: 'owner-search@example.invalid',
      role: 'owner',
      at: clock.now(),
    });
    const root = await t.raw('postgres');
    await root.query(
      `insert into platform.platform_setting (name, value_int, changed_at, changed_by) values ('inbox_search_min_chars', 5, now(), $1)`,
      [op.operatorId],
    );
    try {
      expect((await search(A.agent, 'abcd')).json.errors).toEqual([{ field: 'text', code: 'too_short' }]);
      expect((await search(A.agent, 'abcde')).status).toBe(200);
    } finally {
      await root.query(`delete from platform.platform_setting where name = 'inbox_search_min_chars'`);
    }
    // without conversations.view the search is refused
    const none = await staff(A.tenantId, ['contacts.view']);
    expect((await search(none, 'abcdef')).status).toBe(403);
  });

  it('each page writes one audit row with the ids and a count, never the words; no word reaches a log line', async () => {
    const w = await world('Search audit');
    const word = `Pinecrest${tag()}`;
    const id = await chat(w, w.loc1, { name: `Sample Audit ${tag()}`, message: `ask about ${word}` });
    const before = (await auditRows(w, 'conversation.searched')).length;
    expect(idsOf(await search(w.agent, word))).toEqual([id]);
    const rows = await auditRows(w, 'conversation.searched');
    expect(rows.length).toBe(before + 1);
    expect(rows.at(-1)).toMatchObject({ actor_id: w.agent.id, data: { conversation_ids: [id], count: 1 } });
    // the scan: every word searched in this file, in every log line and the audit of both test businesses
    const list = [...needles].filter((n) => n.length >= 6).map((n) => n.toLowerCase());
    expect(list.length).toBeGreaterThan(5);
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines)
      for (const n of list) expect(line.toLowerCase(), 'a log line').not.toContain(n);
    const pg = await t.raw('postgres');
    for (const table of ['platform.audit_log', 'platform.change_entry', 'platform.idempotency_record']) {
      const r = await pg.query<{ n: string }>(
        `select count(*)::text as n from ${table} x where ${list.map((_, i) => `strpos(lower(x::text), $${i + 1}) > 0`).join(' or ')}`,
        list,
      );
      expect(Number(r.rows[0]?.n), table).toBe(0);
    }
  });
});

describe('the inbox search: who may match what (the isolation review of 2027-01-01)', () => {
  it("without contacts.view the name, the Contact's phone and the chat's WhatsApp number of a Contact match nothing", async () => {
    const w = await world('Search reach');
    const name = `Sample Reach ${tag()}`;
    const id = await chat(w, w.loc1, { name, message: 'hi', phone: '+971 50 222 3344' });
    const pg = await t.raw('postgres');
    await pg.query(
      `insert into inbound.whatsapp_conversation
         (tenant_id, connection_id, contact_wa_id, sender_kind, conversation_id, last_inbound_at, window_expires_at)
       values ($1, $2, '971509876543', 'phone', $3, now(), now() + interval '1 day')`,
      [w.tenantId, await connection(t, w.tenantId), id],
    );
    const inboxOnly = await staff(w.tenantId, ['conversations.view', 'locations.view']);
    for (const text of [name, '50 222 3344', '509876543']) {
      const r = await search(inboxOnly, text);
      expect(r.status, text).toBe(200);
      expect(idsOf(r), text).toEqual([]);
    }
    // control: with contacts.view each of them finds the chat
    expect(idsOf(await search(w.agent, name))).toEqual([id]);
    expect(idsOf(await search(w.agent, '50 222 3344'))).toEqual([id]);
    const byWa = await search(w.agent, '509876543');
    expect(idsOf(byWa)).toEqual([id]);
    expect(byWa.json.data[0].matched_on).toEqual(['phone']);
  });

  it("a held customer's chat is left out for a caller without retention_hold.view", async () => {
    const w = await world('Search held');
    const name = `Sample Held ${tag()}`;
    const word = `Heldmarker${tag()}`;
    const id = await chat(w, w.loc1, { name, message: `about ${word}` });
    expect(idsOf(await search(w.agent, name))).toEqual([id]);
    const contact = (await call(w.agent, 'GET', `/v1/conversations/${id}`)).json.contact_id as string;
    await t.db.withTenant(w.tenantId, (tx) =>
      placeContactHold(ctx(tx) as ContactCtx, contact, { reason: 'dispute', reviewOn: '2027-06-01' }),
    );
    for (const text of [name, word]) {
      const r = await search(w.agent, text);
      expect(idsOf(r), text).toEqual([]);
      expect(r.text).not.toContain(word);
    }
  });

  it('with the business preview off, message text is searched only where the caller may read message bodies', async () => {
    const w = await world('Search preview off');
    const manager = await staff(w.tenantId, [...FULL, 'inbox.manage']);
    const reader = await staff(w.tenantId, ['conversations.view', 'contacts.view', 'locations.view']);
    const word = `Lanternfield${tag()}`;
    const id = await chat(w, w.loc1, { name: `Sample Preview ${tag()}`, message: `the ${word} note` });
    expect(idsOf(await search(reader, word))).toEqual([id]); // preview on (the default): everyone who sees the row
    const off = await call(manager, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false });
    expect(off.status).toBe(200);
    try {
      const r = await search(reader, word);
      expect(r.json.data).toEqual([]);
      expect(r.text).not.toContain(word);
      const withBodies = await search(w.agent, word); // health_data.view: reads bodies, so still matches
      expect(idsOf(withBodies)).toEqual([id]);
      expect(withBodies.json.data[0].snippet).toContain(word);
    } finally {
      await call(manager, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: true });
    }
  });
});

describe('saved views in the inbox (M15-IX-6)', () => {
  it("saves the list's own keys only, shares a view with the business, and another business's view answers 404", async () => {
    const filters = { folder: 'open', team_id: uuidv7(), tag_id: uuidv7(), mine: 'true' };
    const made = await call(A.admin, 'POST', '/v1/saved-views', {
      entity_type: 'conversation',
      name: 'My open chats',
      filters,
      shared: true,
    });
    expect(made.status).toBe(201);
    expect(made.json.filters).toEqual(filters);
    // free text or an unknown key is refused: a view never holds search words
    for (const bad of [{ text: 'hello' }, { folder: 'everything' }, { mine: 'yes' }])
      expect(
        (
          await call(A.admin, 'POST', '/v1/saved-views', {
            entity_type: 'conversation',
            name: 'Bad',
            filters: bad,
          })
        ).status,
        JSON.stringify(bad),
      ).toBe(400);
    // a shared view is listed for a colleague; the colleague may not change it (only the owner may)
    const listed = await call(A.agent, 'GET', '/v1/saved-views?entity_type=conversation');
    expect(listed.json.data.map((v: Json) => v.id)).toContain(made.json.id);
    expect((await call(A.agent, 'DELETE', `/v1/saved-views/${made.json.id}`)).status).toBe(404);
    // another business: the same answer as an unknown id
    const theirs = await call(B.admin, 'GET', `/v1/saved-views/${made.json.id}`);
    const unknown = await call(B.admin, 'GET', `/v1/saved-views/${uuidv7()}`);
    expect(theirs.status).toBe(404);
    expect(theirs.json.code).toBe(unknown.json.code);
    expect((await call(B.admin, 'GET', '/v1/saved-views?entity_type=conversation')).json.data).toEqual([]);
    expect((await call(A.admin, 'DELETE', `/v1/saved-views/${made.json.id}`)).status).toBe(200);
  });
});
