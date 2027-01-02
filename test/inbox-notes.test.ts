// M15-IX group B, IX-8 (owner 2027-01-01, "a full Gallabox-style inbox"): internal notes on a chat with @mentions, the
// Mentions folder and its count, over HTTP on real PostgreSQL. What is tested (AGENTS.md "What we test"): it works; the
// wrong caller is refused (no manage right, not the author; a service client, a person without the message-body permission and
// an operator's hand-off session get no text, and the second cannot write or be named; on a held chat only holders can be
// named); another business answers 404;
// a person who may not see the chat's Location cannot read it nor be mentioned on it; the audit holds ids and counts only;
// an erasure clears the note texts and the mentions. Synthetic data only (example.invalid, invented names).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact, registerContactPermissions } from '../src/modules/contact/index.ts';
import {
  type ConversationCtx,
  conversationErasureHook,
  createConversation,
  recordInboundMessage,
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import { noteTextShown } from '../src/modules/conversation/notes-routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { csrfToken } from '../src/platform/http/auth.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import {
  addStaffMember,
  createEmailCodeProvider,
  type IdentityKeys,
} from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { placeHold } from '../src/platform/retention/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';
import { codeAt } from './support/second-factor.ts';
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
const NOTE_TEXT = `Synthetic staff note ${randomBytes(4).toString('hex')}`;
const mailer = new OutboxMailer();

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
    // the operator console, for a founder look's hand-off session (M17-17)
    ops: { host: OPS_HOST, identityKeys: keys, mailer },
    identity: createEmailCodeProvider({ db: t.db, clock, mailer, keys }),
    configure: (server) =>
      registerConversationRoutes(server.app, server.pipeline, { clock, registry, permissions }),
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
  agent: Person;
  agent2: Person;
  viewer: Person; // conversations.view only (no manage)
  loc2Only: Person; // FULL at loc2 only
  noHealth: Person; // sees and manages chats, but not message bodies (no health_data.view)
  holder: Person; // FULL and retention_hold.view
  holder2: Person; // FULL and retention_hold.view
}

async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `notes-${++seq}@example.invalid` });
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
    admin: await staff(tn.tenantId, [...FULL, 'inbox.manage']),
    agent: await staff(tn.tenantId, FULL),
    agent2: await staff(tn.tenantId, FULL),
    viewer: await staff(tn.tenantId, ['conversations.view', 'contacts.view', 'locations.view']),
    loc2Only: await staff(tn.tenantId, FULL, loc2),
    noHealth: await staff(tn.tenantId, [
      'conversations.view',
      'conversations.manage',
      'contacts.view',
      'locations.view',
    ]),
    holder: await staff(tn.tenantId, [...FULL, 'retention_hold.view']),
    holder2: await staff(tn.tenantId, [...FULL, 'retention_hold.view']),
  };
}

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ConversationCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'integration',
});

async function chat(w: World, locationId: string): Promise<{ id: string; contactId: string }> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = ctx(tx);
    const contact = await createContact(c as ContactCtx, { name: `Sample Person ${++seq}`, locationId });
    const conv = await createConversation(c, { channel: 'whatsapp', contactId: contact.id, locationId });
    await recordInboundMessage(c, conv.id, {
      body: 'hello',
      providerMessageId: `wamid.synthetic.${uuidv7()}`,
      sentAt: clock.now(),
    });
    return { id: conv.id, contactId: contact.id };
  });
}

const call = async (p: Person | Record<string, string>, method: string, path: string, body?: unknown) => {
  const extra: Record<string, string> = {
    ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const headers = 'cookie' in p ? withSession((p as Person).cookie, extra).headers : { ...p, ...extra };
  const r = await fetch(`${api.base}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
};
const folder = async (p: Person, name: string) =>
  ((await call(p, 'GET', `/v1/conversations?folder=${name}`)).json.data as Json[]).map((r) => r.id);
const counts = async (p: Person) => (await call(p, 'GET', '/v1/conversations/counts')).json;

let A: World;
let B: World;
beforeAll(async () => {
  A = await world('Notes A');
  B = await world('Notes B');
}, 60_000);

describe('internal notes and mentions', () => {
  it('a staff member adds a note naming a colleague: it is listed with its text, the colleague has it in Mentions until read', async () => {
    const c = await chat(A, A.loc1);
    const made = await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: NOTE_TEXT,
      mention_ids: [A.agent2.id, A.agent.id],
    });
    expect(made.status).toBe(201);
    expect(Object.keys(made.json)).toEqual(['id']);
    const listed = await call(A.agent2, 'GET', `/v1/conversations/${c.id}/notes`);
    expect(listed.status).toBe(200);
    // naming yourself is dropped
    expect(listed.json.data).toEqual([
      expect.objectContaining({
        id: made.json.id,
        author_membership_id: A.agent.id,
        body: NOTE_TEXT,
        mention_ids: [A.agent2.id],
        mention_unread: true,
        edited_at: null,
      }),
    ]);
    expect(await folder(A.agent2, 'mentions')).toEqual([c.id]);
    expect(await folder(A.agent, 'mentions')).toEqual([]);
    expect((await counts(A.agent2)).mentions).toBe(1);

    expect((await call(A.agent2, 'POST', `/v1/conversations/${c.id}/mentions/read`)).status).toBe(204);
    expect(await folder(A.agent2, 'mentions')).toEqual([]);
    expect((await counts(A.agent2)).mentions).toBe(0);

    // the audit rows hold ids and counts, never the text
    const audit = await t.db.withTenant(A.tenantId, async (tx) =>
      sql<{ action: string; data: unknown }>`select action, data from platform.audit_log
        where entity_id = ${c.id} and action like 'conversation.note%'`.execute(tx.db),
    );
    expect(audit.rows.map((r) => r.action).sort()).toEqual([
      'conversation.note_added',
      'conversation.notes_read',
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(NOTE_TEXT);
  });

  it('only the author edits or deletes a note; without conversations.manage a note is refused (403)', async () => {
    const c = await chat(A, A.loc1);
    const id = (await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, { body: 'first words' })).json
      .id;
    expect((await call(A.viewer, 'POST', `/v1/conversations/${c.id}/notes`, { body: 'x' })).status).toBe(403);
    expect(
      (await call(A.agent2, 'PUT', `/v1/conversations/${c.id}/notes/${id}`, { body: 'not mine' })).status,
    ).toBe(403);
    expect((await call(A.agent2, 'DELETE', `/v1/conversations/${c.id}/notes/${id}`)).status).toBe(403);
    expect(
      (await call(A.agent, 'PUT', `/v1/conversations/${c.id}/notes/${id}`, { body: 'second words' })).status,
    ).toBe(200);
    const [edited] = (await call(A.agent2, 'GET', `/v1/conversations/${c.id}/notes`)).json.data as Json[];
    expect(edited).toMatchObject({ id, body: 'second words' });
    expect(edited.edited_at).not.toBeNull();
    expect((await call(A.agent, 'DELETE', `/v1/conversations/${c.id}/notes/${id}`)).status).toBe(204);
    expect((await call(A.agent, 'GET', `/v1/conversations/${c.id}/notes`)).json.data).toEqual([]);
    expect(
      (await call(A.agent, 'PUT', `/v1/conversations/${c.id}/notes/${id}`, { body: 'again' })).status,
    ).toBe(404);
  });

  it('a service client reads notes without their text', async () => {
    const c = await chat(A, A.loc1);
    await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, { body: NOTE_TEXT });
    const client = await registerClient(t.db, {
      tenantId: A.tenantId,
      adminMembershipId: A.admin.id,
    } as Tenant);
    await grantPermissions(t.db, A.tenantId, { kind: 'service_client', id: client.id }, FULL);
    const bearer = {
      authorization: `Bearer ${await api.token({ tenantId: A.tenantId, clientId: client.clientId })}`,
    };
    const r = await call(bearer, 'GET', `/v1/conversations/${c.id}/notes`);
    expect(r.status).toBe(200);
    expect(r.json.data).toHaveLength(1);
    expect(r.json.data[0].body).toBeUndefined();
    expect(r.text).not.toContain(NOTE_TEXT);
    // nor may it write one (the author is a person)
    expect((await call(bearer, 'POST', `/v1/conversations/${c.id}/notes`, { body: 'x' })).status).toBe(403);
  });

  it("a Location outside the caller's scope: no read, no note, and nobody who cannot see it can be mentioned", async () => {
    const c = await chat(A, A.loc1);
    expect((await call(A.loc2Only, 'GET', `/v1/conversations/${c.id}/notes`)).status).toBe(404);
    expect((await call(A.loc2Only, 'POST', `/v1/conversations/${c.id}/notes`, { body: 'x' })).status).toBe(
      404,
    );
    const refused = await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: 'for the other desk',
      mention_ids: [A.loc2Only.id],
    });
    expect(refused.status).toBe(400);
    expect(refused.json.errors).toEqual([{ field: 'mention_ids', code: 'mention_cannot_view' }]);
    // a person of another business cannot be named either, and nothing was written
    const foreign = await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: 'x',
      mention_ids: [B.agent.id],
    });
    expect(foreign.json.errors).toEqual([{ field: 'mention_ids', code: 'mention_cannot_view' }]);
    expect((await call(A.agent, 'GET', `/v1/conversations/${c.id}/notes`)).json.data).toEqual([]);
  });

  it("another business's chat and note answer 404 like unknown ones", async () => {
    const c = await chat(A, A.loc1);
    const id = (await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, { body: NOTE_TEXT })).json.id;
    const unknown = await call(B.agent, 'GET', `/v1/conversations/${uuidv7()}/notes`);
    const theirs = await call(B.agent, 'GET', `/v1/conversations/${c.id}/notes`);
    expect(theirs.status).toBe(404);
    expect(theirs.json.code).toBe(unknown.json.code);
    expect((await call(B.agent, 'POST', `/v1/conversations/${c.id}/notes`, { body: 'x' })).status).toBe(404);
    expect((await call(B.agent, 'PUT', `/v1/conversations/${c.id}/notes/${id}`, { body: 'x' })).status).toBe(
      404,
    );
    expect((await call(B.agent, 'POST', `/v1/conversations/${c.id}/mentions/read`)).status).toBe(404);
  });

  it("an erasure clears the person's chats' note texts and mentions", async () => {
    const c = await chat(A, A.loc1);
    await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: NOTE_TEXT,
      mention_ids: [A.agent2.id],
    });
    const out = await t.db.withTenant(A.tenantId, (tx) =>
      conversationErasureHook(ctx(tx) as unknown as ContactCtx, { erasedIds: [c.contactId] }),
    );
    expect(out).toMatchObject({ notes: 1 });
    const left = await t.db.withTenant(A.tenantId, async (tx) => ({
      notes: (
        await sql<{
          body: string | null;
        }>`select body from conversation.note where conversation_id = ${c.id}`.execute(tx.db)
      ).rows,
      mentions: (
        await sql`select 1 from conversation.note_mention where conversation_id = ${c.id}`.execute(tx.db)
      ).rows,
    }));
    expect(left).toEqual({ notes: [{ body: null }], mentions: [] });
  });

  it('a person who sees the chat but not its message bodies gets notes without text, cannot write one, nor be named', async () => {
    const c = await chat(A, A.loc1);
    await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, { body: NOTE_TEXT });
    const r = await call(A.noHealth, 'GET', `/v1/conversations/${c.id}/notes`);
    expect(r.status).toBe(200);
    expect(r.json.data).toHaveLength(1);
    expect(r.json.data[0].body).toBeUndefined();
    expect(r.text).not.toContain(NOTE_TEXT);
    // a read without texts is not audited as one
    const reads = await t.db.withTenant(A.tenantId, async (tx) =>
      sql`select 1 from platform.audit_log where entity_id = ${c.id} and action = 'conversation.notes_read'`.execute(
        tx.db,
      ),
    );
    expect(reads.rows).toHaveLength(0);
    expect((await call(A.noHealth, 'POST', `/v1/conversations/${c.id}/notes`, { body: 'x' })).status).toBe(
      403,
    );
    const named = await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: 'for the desk',
      mention_ids: [A.noHealth.id],
    });
    expect(named.status).toBe(400);
    expect(named.json.errors).toEqual([{ field: 'mention_ids', code: 'mention_cannot_view' }]);
  });

  it("on a held Contact's chat, only people who may see held records can be named", async () => {
    const c = await chat(A, A.loc1);
    await t.db.withTenant(A.tenantId, (tx) =>
      placeHold(
        { tx, clock, actor: { actorType: 'system', actorId: null, correlationId: uuidv7() } },
        { entityType: 'contact', recordId: c.contactId, reason: 'dispute', reviewOn: '2027-12-31' },
      ),
    );
    const refused = await call(A.holder, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: 'held chat',
      mention_ids: [A.agent2.id],
    });
    expect(refused.status).toBe(400);
    expect(refused.json.errors).toEqual([{ field: 'mention_ids', code: 'mention_cannot_view' }]);
    const made = await call(A.holder, 'POST', `/v1/conversations/${c.id}/notes`, {
      body: 'held chat',
      mention_ids: [A.holder2.id],
    });
    expect(made.status).toBe(201);
  });

  it("an operator's hand-off session (a founder look, principal.view) gets notes without text", async () => {
    const c = await chat(A, A.loc1);
    await call(A.agent, 'POST', `/v1/conversations/${c.id}/notes`, { body: NOTE_TEXT });
    const email = `owner.notes-${++seq}@ops.example.invalid`;
    await makeOperator(t.db, keys, { email, role: 'owner', at: clock.now() });
    const br = new OpsBrowser(api.server.app, { ip: `10.72.0.${seq % 250}` });
    const { secret } = await firstSignIn(
      br,
      email,
      (e) => mailer.operatorCodeFor(e),
      () => clock.now(),
    );
    clock.advance(31_000); // a fresh authenticator code
    const look = await br.call('POST', `/businesses/${A.tenantId}/looks`, {
      reason: 'customer_issue',
      ticket: `OPS-${900 + seq}`,
      code: codeAt(secret, clock.now()),
    });
    expect(look.status, JSON.stringify(look.body)).toBe(201);
    const opened = await br.call('POST', `/businesses/${A.tenantId}/looks/${look.body.id}/open`);
    expect(opened.status).toBe(200);
    const url = opened.body.url as string;
    const handoff = await fetch(`${api.base}/v1/auth/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: url.slice(url.indexOf('#') + 1) }),
    });
    expect(handoff.status).toBe(201);
    const cookie = /__Host-crm_session=([^;]+)/.exec(handoff.headers.get('set-cookie') ?? '')?.[1] as string;
    const r = await fetch(`${api.base}/v1/conversations/${c.id}/notes`, {
      headers: {
        cookie: `__Host-crm_session=${cookie}`,
        'x-csrf-token': csrfToken(cookie.split('.')[2] as string),
      },
    });
    const text = await r.text();
    expect(r.status, text).toBe(200);
    const data = JSON.parse(text).data as Json[];
    expect(data).toHaveLength(1);
    expect(data[0].body).toBeUndefined();
    expect(text).not.toContain(NOTE_TEXT);
    // a look holds no body permission anyway; a hand-off session gets no text even where the body check would pass
    const view = { kind: 'support' as const, handoffId: uuidv7(), endsAt: clock.now() };
    const principal = { kind: 'membership' as const, id: uuidv7(), tenantId: A.tenantId, view };
    expect(noteTextShown(principal as never, true)).toBe(false);
    expect(noteTextShown({ ...principal, view: undefined } as never, true)).toBe(true);
  });
});
