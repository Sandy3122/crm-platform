// M15-IX group A (owner decisions 2027-01-01, PADR-109 being drafted): the inbox's teams, pins, folders and counts, the last
// message's preview, chat tags and the automatic sharing of new chats, over HTTP and through the work kind, on real PostgreSQL.
// What is tested (AGENTS.md "What we test"): another business's team, pin and tag answer 404; assigning is refused when the
// assignee may not see the chat's Location; the preview switched off sends no text; counts never cross businesses or
// Locations; the sharing never overrides a person's choice, never assigns twice, and its write is fenced by the attempt.
// Synthetic data only (example.invalid, invented names).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type ContactCtx,
  createContact,
  placeContactHold,
  registerContactPermissions,
} from '../src/modules/contact/index.ts';
import {
  AUTO_ASSIGN_KIND,
  type ConversationCtx,
  createConversation,
  recordInboundMessage,
  registerConversationKinds,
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
import { WorkerPool, WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { registerClient, type Tenant } from './support/service-client.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2027-01-01T09:00:00Z');
const registry = new WorkRegistry();
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));
const noAssignee: string[] = [];
const FULL = [
  'conversations.view',
  'conversations.manage',
  'contacts.view',
  'health_data.view',
  'locations.view',
];
const SECRET_TEXT = `Synthetic appointment question ${randomBytes(4).toString('hex')}`;

/** the identity helper's stand-in: an invented sign-in address per Membership (the real one reads the encrypted address) */
const addressOf = (id: string) => `staff-${id.slice(-8)}@example.invalid`;
const signInAddresses = async (_tenantId: string, ids: readonly string[]) =>
  new Map<string, string | null>(ids.map((id) => [id, addressOf(id)]));

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registerConversationKinds(registry, {
    clock,
    permissions,
    autoAssignAlert: { noAssignee: ({ workItemId }) => noAssignee.push(workItemId) },
  });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    configure: (server) =>
      registerConversationRoutes(server.app, server.pipeline, {
        clock,
        registry,
        permissions,
        staffEmails: signInAddresses,
      }),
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
  admin: Person; // FULL + inbox.manage, tenant-wide
  agent: Person; // FULL, tenant-wide
  reader: Person; // conversations.view + contacts.view, no body permission
  loc1Only: Person; // FULL at loc1 only
  loc2Only: Person; // FULL at loc2 only
}

async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `inbox-${++seq}@example.invalid` });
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
    reader: await staff(tn.tenantId, ['conversations.view', 'contacts.view', 'locations.view']),
    loc1Only: await staff(tn.tenantId, FULL, loc1),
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

/** A chat with a Contact at a Location; with `message`, its first inbound message in the same transaction (the inbox's way). */
async function chat(w: World, locationId: string, message?: string): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = ctx(tx);
    const contact = await createContact(c as ContactCtx, { name: `Sample Person ${++seq}`, locationId });
    const conv = await createConversation(c, { channel: 'whatsapp', contactId: contact.id, locationId });
    if (message !== undefined)
      await recordInboundMessage(c, conv.id, {
        body: message,
        providerMessageId: `wamid.synthetic.${uuidv7()}`,
        sentAt: clock.now(),
      });
    return conv.id;
  });
}

const call = async (
  p: Person,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
) => {
  const init = withSession(p.cookie, {
    ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...extra,
  });
  const r = await fetch(`${api.base}${path}`, {
    method,
    headers: init.headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
};
const versionOf = async (p: Person, id: string) =>
  (await call(p, 'GET', `/v1/conversations/${id}`)).json.version;
const assign = async (p: Person, id: string, body: unknown) =>
  call(p, 'POST', `/v1/conversations/${id}/assign`, body, { 'if-match': `"${await versionOf(p, id)}"` });
const list = async (p: Person, query: string) =>
  (await call(p, 'GET', `/v1/conversations?${query}`)).json.data as Json[];

let A: World;
let B: World;
beforeAll(async () => {
  A = await world('Inbox A');
  B = await world('Inbox B');
}, 60_000);

describe('teams', () => {
  it('an inbox manager makes a team and its members; without inbox.manage it is 403; another business sees none of it (404)', async () => {
    const made = await call(A.admin, 'POST', '/v1/teams', { name: 'Front line' });
    expect(made.status).toBe(201);
    const teamId = made.json.id as string;
    expect((await call(A.admin, 'PUT', `/v1/teams/${teamId}/members/${A.agent.id}`)).json.member_ids).toEqual(
      [A.agent.id],
    );
    expect((await call(A.agent, 'POST', '/v1/teams', { name: 'Nope' })).status).toBe(403);
    expect((await call(A.admin, 'POST', '/v1/teams', { name: 'FRONT LINE' })).json.errors).toEqual([
      { field: 'name', code: 'already_used' },
    ]);
    // another business's team, and a person of another business, answer like unknown ones
    const unknown = await call(B.admin, 'PUT', `/v1/teams/${uuidv7()}`, { name: 'X' });
    const theirs = await call(B.admin, 'PUT', `/v1/teams/${teamId}`, { name: 'X' });
    expect(theirs.status).toBe(404);
    expect(theirs.json.code).toBe(unknown.json.code);
    expect((await call(A.admin, 'PUT', `/v1/teams/${teamId}/members/${B.agent.id}`)).status).toBe(404);
    expect((await call(B.agent, 'GET', '/v1/teams')).json.data).toEqual([]);
    const id = await chat(B, B.loc1);
    expect((await assign(B.agent, id, { team_id: teamId })).status).toBe(404);
  });

  it('a chat goes to a team (and a member of it); the assignee must be able to see its Location', async () => {
    const team = (await call(A.admin, 'POST', '/v1/teams', { name: `Loc2 desk ${seq}` })).json.id as string;
    await call(A.admin, 'PUT', `/v1/teams/${team}/members/${A.loc2Only.id}`);
    const id = await chat(A, A.loc1);
    // nobody of the team may see loc1: refused, nothing changes
    const refused = await assign(A.agent, id, { team_id: team });
    expect(refused.status).toBe(400);
    expect(refused.json.errors).toEqual([{ field: 'team_id', code: 'assignee_cannot_view' }]);
    // a person outside the team, and a person without access through the plain person path
    expect((await assign(A.agent, id, { team_id: team, membership_id: A.agent.id })).json.errors).toEqual([
      { field: 'membership_id', code: 'not_a_team_member' },
    ]);
    expect((await assign(A.agent, id, { membership_id: A.loc2Only.id })).json.errors).toEqual([
      { field: 'membership_id', code: 'assignee_cannot_view' },
    ]);
    await call(A.admin, 'PUT', `/v1/teams/${team}/members/${A.loc1Only.id}`);
    expect((await assign(A.agent, id, { team_id: team })).status).toBe(200);
    const row = (await list(A.agent, `team_id=${team}`)).find((r) => r.id === id);
    expect(row).toMatchObject({ assignee_team_id: team, assignee_membership_id: null });
    expect((await assign(A.agent, id, { team_id: team, membership_id: A.loc1Only.id })).status).toBe(200);
    expect((await list(A.agent, `team_id=${team}`)).find((r) => r.id === id)?.assignee_membership_id).toBe(
      A.loc1Only.id,
    );
  });
});

describe('pins, folders and counts', () => {
  it("a pin is the person's own; another business's chat answers 404", async () => {
    const id = await chat(A, A.loc1, 'hello');
    expect((await call(A.agent, 'PUT', `/v1/conversations/${id}/pin`)).status).toBe(204);
    expect((await list(A.agent, 'folder=pinned')).map((r) => r.id)).toEqual([id]);
    expect((await list(A.admin, 'folder=pinned')).map((r) => r.id)).not.toContain(id);
    expect((await list(A.agent, 'limit=200')).find((r) => r.id === id)?.pinned).toBe(true);
    expect((await call(B.agent, 'PUT', `/v1/conversations/${id}/pin`)).status).toBe(404);
    expect((await call(A.agent, 'DELETE', `/v1/conversations/${id}/pin`)).status).toBe(204);
    expect(await list(A.agent, 'folder=pinned')).toEqual([]);
  });

  it('counts never cross businesses or Locations, and follow the folders', async () => {
    const w = await world('Counts');
    const other = await world('Counts other');
    await chat(other, other.loc1, 'x');
    const a = await chat(w, w.loc1, 'x');
    await chat(w, w.loc1, 'y');
    await chat(w, w.loc2, 'z');
    await assign(w.agent, a, { membership_id: w.loc1Only.id });
    const all = (await call(w.agent, 'GET', '/v1/conversations/counts')).json;
    expect(all).toEqual({ unassigned: 2, mine: 0, mentions: 0, pinned: 0, open: 3, resolved: 0, cap: 999 });
    const mine = (await call(w.loc1Only, 'GET', '/v1/conversations/counts')).json;
    expect(mine).toMatchObject({ unassigned: 1, mine: 1, open: 2 });
    expect((await call(w.loc2Only, 'GET', '/v1/conversations/counts')).json).toMatchObject({
      unassigned: 1,
      open: 1,
    });
    expect((await list(w.loc1Only, 'folder=mine')).map((r) => r.id)).toEqual([a]);
    expect((await list(w.loc1Only, 'folder=unassigned')).length).toBe(1);
    expect(await list(w.agent, 'folder=mentions')).toEqual([]);
    expect((await call(w.reader, 'GET', '/v1/conversations/counts')).status).toBe(200);
  });
});

const auditRows = (w: World, action: string) =>
  t.db.withTenant(w.tenantId, async ({ db }) =>
    sql<{ entity_type: string | null; entity_id: string | null; actor_id: string | null; data: Json }>`
      select entity_type, entity_id, actor_id, data from platform.audit_log where action = ${action} order by at, id`
      .execute(db)
      .then((r) => r.rows),
  );
const previewOf = (rows: Json[], id: string) => rows.find((r) => r.id === id)?.last_message_preview;

describe('the last message preview (PADR-109, owner 2027-01-01: everyone who sees the chat in a list)', () => {
  it('a list carries the text for every caller who sees the row, body permission or not; a caller who does not see the chat gets none; another business has its own', async () => {
    const w = await world('Preview');
    const other = await world('Preview other');
    const id = await chat(w, w.loc1, SECRET_TEXT);
    const otherText = `Other business question ${randomBytes(4).toString('hex')}`;
    const otherId = await chat(other, other.loc1, otherText);
    // the agent holds the body permission; the reader does not: both get the text in the list
    expect(previewOf(await list(w.agent, 'limit=200'), id)).toEqual({ kind: 'text', text: SECRET_TEXT });
    expect(previewOf(await list(w.reader, 'limit=200'), id)).toEqual({ kind: 'text', text: SECRET_TEXT });
    // a caller whose Locations do not include the chat's never sees the row, so never its text
    const blind = await call(w.loc2Only, 'GET', '/v1/conversations?limit=200');
    expect(blind.json.data.map((r: Json) => r.id)).not.toContain(id);
    expect(blind.text).not.toContain(SECRET_TEXT);
    // isolation: the other business sees its own text (so an empty answer cannot pass) and nothing of this one
    const theirs = await call(other.reader, 'GET', '/v1/conversations?limit=200');
    expect(previewOf(theirs.json.data, otherId)).toEqual({ kind: 'text', text: otherText });
    expect(theirs.text).not.toContain(SECRET_TEXT);
    expect((await call(w.reader, 'GET', '/v1/conversations?limit=200')).text).not.toContain(otherText);
  });

  it('the read of ONE thread never carries a preview, for a caller with or without the body permission', async () => {
    const w = await world('Preview thread');
    const id = await chat(w, w.loc1, SECRET_TEXT);
    // control: the list does carry it for the same caller, so "absent" is not an empty answer
    expect(previewOf(await list(w.reader, 'limit=200'), id)?.text).toBe(SECRET_TEXT);
    for (const p of [w.reader, w.agent]) {
      const one = await call(p, 'GET', `/v1/conversations/${id}`);
      expect(one.status).toBe(200);
      expect(one.json).not.toHaveProperty('last_message_preview');
    }
    // the reader has no body permission: the thread's text is not in its read at all
    expect((await call(w.reader, 'GET', `/v1/conversations/${id}`)).text).not.toContain(SECRET_TEXT);
  });

  it('only the inbox manager switches it off; off, no list row carries a preview or its text, and only this business is affected; on again, it returns', async () => {
    const w = await world('Preview switch');
    const other = await world('Preview switch other');
    const id = await chat(w, w.loc1, SECRET_TEXT);
    const otherId = await chat(other, other.loc1, 'Other business hello');
    expect(
      (await call(w.agent, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false })).status,
    ).toBe(403);
    // refused: still on
    expect(previewOf(await list(w.agent, 'limit=200'), id)?.text).toBe(SECRET_TEXT);
    const off = await call(w.admin, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false });
    expect(off.json.message_preview).toBe(false);
    for (const p of [w.agent, w.reader]) {
      const after = await call(p, 'GET', '/v1/conversations?limit=200');
      expect(after.json.data.find((r: Json) => r.id === id)).not.toHaveProperty('last_message_preview');
      expect(after.text).not.toContain(SECRET_TEXT);
    }
    // the switch is per business
    expect(previewOf(await list(other.agent, 'limit=200'), otherId)?.text).toBe('Other business hello');
    await call(w.admin, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: true });
    expect(previewOf(await list(w.reader, 'limit=200'), id)?.text).toBe(SECRET_TEXT);
  });

  it('one conversation.previews_read audit row per list page that carries text: the chats ids and a count, never the text; none when nothing carries text', async () => {
    const w = await world('Preview audit');
    const other = await world('Preview audit other');
    const first = await chat(w, w.loc1, `${SECRET_TEXT} first`);
    const second = await chat(w, w.loc1, `${SECRET_TEXT} second`);
    const third = await chat(w, w.loc1, `${SECRET_TEXT} third`);
    await chat(other, other.loc1, 'Other business audit text');
    expect(await auditRows(w, 'conversation.previews_read')).toEqual([]);

    // one page of two chats: one row, two ids
    const page = await call(w.reader, 'GET', '/v1/conversations?limit=2');
    const shown = page.json.data.map((r: Json) => r.id) as string[];
    expect(shown).toHaveLength(2);
    let rows = await auditRows(w, 'conversation.previews_read');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor_id: w.reader.id, entity_type: 'conversation', entity_id: null });
    expect(Object.keys(rows[0]?.data ?? {}).sort()).toEqual(['conversation_ids', 'count']);
    expect(rows[0]?.data.count).toBe(2);
    expect([...(rows[0]?.data.conversation_ids ?? [])].sort()).toEqual([...shown].sort());
    expect(JSON.stringify(rows)).not.toContain(SECRET_TEXT);

    // the next page (one chat): its own row with one id; the rows of the two pages together name each chat once
    const next = await call(
      w.reader,
      'GET',
      `/v1/conversations?limit=2&cursor=${encodeURIComponent(page.json.next_cursor)}`,
    );
    expect(next.json.data).toHaveLength(1);
    rows = await auditRows(w, 'conversation.previews_read');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.data).toEqual({ conversation_ids: [next.json.data[0].id], count: 1 });
    expect([first, second, third].sort()).toEqual(rows.flatMap((r) => r.data.conversation_ids).sort());

    // nothing is written by the read of one thread, by the counts, or by a page when the switch is off
    const before = (await auditRows(w, 'conversation.previews_read')).length;
    await call(w.reader, 'GET', `/v1/conversations/${first}`);
    await call(w.reader, 'GET', '/v1/conversations/counts');
    await call(w.admin, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false });
    await call(w.reader, 'GET', '/v1/conversations?limit=200');
    expect((await auditRows(w, 'conversation.previews_read')).length).toBe(before);
    // isolation: the other business's read wrote its own row, not into this business's trail
    await call(other.reader, 'GET', '/v1/conversations?limit=200');
    expect((await auditRows(other, 'conversation.previews_read')).length).toBe(1);
    expect((await auditRows(w, 'conversation.previews_read')).length).toBe(before);
  });
});

// ---- who a chat can be given to ---------------------------------------------------------------------------------------------------

describe('GET /v1/conversations/{id}/assignable', () => {
  it("works for a holder of conversations.manage who lacks members.manage; lists only people who may see the chat's Location, and teams with at least one of them", async () => {
    const w = await world('Assignable');
    const other = await world('Assignable other');
    // nothing but a sign-in to the business: may not see any chat
    const outsider = await staff(w.tenantId, ['locations.view']);
    const both = (await call(w.admin, 'POST', '/v1/teams', { name: 'Both places' })).json.id as string;
    const loc2Team = (await call(w.admin, 'POST', '/v1/teams', { name: 'Second place only' })).json
      .id as string;
    const empty = (await call(w.admin, 'POST', '/v1/teams', { name: 'Nobody yet' })).json.id as string;
    const outsiders = (await call(w.admin, 'POST', '/v1/teams', { name: 'Outsiders' })).json.id as string;
    await call(w.admin, 'PUT', `/v1/teams/${both}/members/${w.loc1Only.id}`);
    await call(w.admin, 'PUT', `/v1/teams/${both}/members/${w.loc2Only.id}`);
    await call(w.admin, 'PUT', `/v1/teams/${loc2Team}/members/${w.loc2Only.id}`);
    await call(w.admin, 'PUT', `/v1/teams/${outsiders}/members/${outsider.id}`);
    const foreign = (await call(other.admin, 'POST', '/v1/teams', { name: 'Foreign team' })).json
      .id as string;
    await call(other.admin, 'PUT', `/v1/teams/${foreign}/members/${other.agent.id}`);

    const at1 = await chat(w, w.loc1);
    const at2 = await chat(w, w.loc2);
    // the caller holds conversations.manage and NOT members.manage (FULL has no members right)
    expect((await call(w.agent, 'GET', '/v1/members')).status).toBe(403);
    const one = await call(w.agent, 'GET', `/v1/conversations/${at1}/assignable`);
    expect(one.status).toBe(200);
    expect(one.json.people.map((p: Json) => p.id).sort()).toEqual(
      [w.admin.id, w.agent.id, w.reader.id, w.loc1Only.id].sort(),
    );
    // each person carries the name the picker shows (their sign-in address) and nothing else
    for (const p of one.json.people) expect(p).toEqual({ id: p.id, display_name: addressOf(p.id) });
    // far fewer than the 500 checked: nothing was cut off
    expect(one.json.truncated ?? false).toBe(false);
    expect(one.json.teams).toEqual([{ id: both, name: 'Both places' }]);
    // the other Location: its own person, and the teams that hold one of ITS people
    const two = await call(w.agent, 'GET', `/v1/conversations/${at2}/assignable`);
    expect(two.json.people.map((p: Json) => p.id)).toContain(w.loc2Only.id);
    expect(two.json.people.map((p: Json) => p.id)).not.toContain(w.loc1Only.id);
    expect(two.json.teams.map((x: Json) => x.id).sort()).toEqual([both, loc2Team].sort());
    // no one of another business, and no empty or outsider-only team, ever
    const everyone = JSON.stringify([one.json, two.json]);
    for (const id of [other.agent.id, other.admin.id, foreign, empty, outsiders, outsider.id])
      expect(everyone).not.toContain(id);
    // the picked person is then accepted by assign, so the list and the write agree
    for (const p of one.json.people.slice(0, 2))
      expect((await assign(w.agent, at1, { membership_id: p.id })).status).toBe(200);
    expect((await assign(w.agent, at1, { membership_id: w.loc2Only.id })).status).toBe(400);
  });

  it("answers 404 for another business's chat, exactly like an unknown id, while the same caller reads its own; 403 without conversations.manage", async () => {
    const w = await world('Assignable guard');
    const other = await world('Assignable guard other');
    const mine = await chat(w, w.loc1);
    const theirs = await chat(other, other.loc1);
    const unknown = await call(w.agent, 'GET', `/v1/conversations/${uuidv7()}/assignable`);
    const cross = await call(w.agent, 'GET', `/v1/conversations/${theirs}/assignable`);
    expect(cross.status).toBe(404);
    expect(cross.json.code).toBe(unknown.json.code);
    // the other business reads its own chat (so the 404 is not an empty rig) and sees only its own people
    const own = await call(other.agent, 'GET', `/v1/conversations/${theirs}/assignable`);
    expect(own.status).toBe(200);
    expect(own.json.people.map((p: Json) => p.id)).toContain(other.agent.id);
    expect(JSON.stringify(own.json)).not.toContain(w.agent.id);
    // conversations.view alone (the reader) is refused, and so is a caller with no conversations right at all
    expect((await call(w.reader, 'GET', `/v1/conversations/${mine}/assignable`)).status).toBe(403);
    const none = await staff(w.tenantId, ['locations.view']);
    expect((await call(none, 'GET', `/v1/conversations/${mine}/assignable`)).status).toBe(403);
    // manage at another Location only: the chat is not theirs to see, 404 (mutation: a wrong scope check would answer 200)
    expect((await call(w.loc2Only, 'GET', `/v1/conversations/${mine}/assignable`)).status).toBe(404);
    expect((await call(w.loc1Only, 'GET', `/v1/conversations/${mine}/assignable`)).status).toBe(200);
  });
});

// ---- a person and an API integration are not the same reader ----------------------------------------------------------------------

/** An API integration (service client) of the business holding these permissions tenant-wide, and a reader for its bearer token. */
async function integration(w: World, perms: string[]) {
  const c = await registerClient(t.db, { tenantId: w.tenantId, adminMembershipId: w.admin.id } as Tenant);
  await grantPermissions(t.db, w.tenantId, { kind: 'service_client', id: c.id }, perms);
  const bearer = async () => ({
    authorization: `Bearer ${await api.token({ tenantId: w.tenantId, clientId: c.clientId })}`,
  });
  return async (path: string) => {
    const r = await fetch(`${api.base}${path}`, { headers: await bearer() });
    const text = await r.text();
    return { status: r.status, text, json: (text ? JSON.parse(text) : null) as Json };
  };
}
const contactOf = async (w: World, conversationId: string) =>
  (await call(w.agent, 'GET', `/v1/conversations/${conversationId}`)).json.contact_id as string;

describe('the preview text goes to people only (service clients get the kind, never the text)', () => {
  it('a service client with conversations.view gets the preview kind without its text, in both lists; a person gets the text from the same routes', async () => {
    const w = await world('Preview client');
    const other = await world('Preview client other');
    const id = await chat(w, w.loc1, SECRET_TEXT);
    const otherText = `Other integration text ${randomBytes(4).toString('hex')}`;
    const otherId = await chat(other, other.loc1, otherText);
    const contact = await contactOf(w, id);
    const asClient = await integration(w, ['conversations.view', 'contacts.view']);
    const otherClient = await integration(other, ['conversations.view', 'contacts.view']);
    for (const path of ['/v1/conversations?limit=200', `/v1/contacts/${contact}/conversations`]) {
      const byClient = await asClient(path);
      expect(byClient.status, path).toBe(200);
      const row = byClient.json.data.find((r: Json) => r.id === id);
      // the row is there, with the kind only
      expect(row?.last_message_preview, path).toEqual({ kind: 'text' });
      expect(byClient.text, path).not.toContain(SECRET_TEXT);
      // control: a person sees the text on the same route, so the client's answer is not an empty one
      const byPerson = await call(w.reader, 'GET', path);
      expect(previewOf(byPerson.json.data, id), path).toEqual({ kind: 'text', text: SECRET_TEXT });
    }
    // no audit row says a client read preview text
    const audited = await auditRows(w, 'conversation.previews_read');
    expect(audited.length).toBeGreaterThan(0); // the persons' reads above
    expect(audited.every((r) => r.actor_id === w.reader.id)).toBe(true);
    // isolation: the other business's client sees its own chat's kind, and nothing of this business
    const theirs = await otherClient('/v1/conversations?limit=200');
    expect(previewOf(theirs.json.data, otherId)).toEqual({ kind: 'text' });
    expect(theirs.text).not.toContain(otherText);
    expect(theirs.json.data.map((r: Json) => r.id)).not.toContain(id);
  });

  it('assignable gives display_name to a person and null to a service client (ids stay)', async () => {
    const w = await world('Assignable client');
    const id = await chat(w, w.loc1);
    const asClient = await integration(w, ['conversations.view', 'conversations.manage']);
    const byPerson = await call(w.agent, 'GET', `/v1/conversations/${id}/assignable`);
    expect(byPerson.json.people.length).toBeGreaterThan(0);
    for (const p of byPerson.json.people) expect(p.display_name).toBe(addressOf(p.id));
    const byClient = await asClient(`/v1/conversations/${id}/assignable`);
    expect(byClient.status).toBe(200);
    expect(byClient.json.people.map((p: Json) => p.id).sort()).toEqual(
      byPerson.json.people.map((p: Json) => p.id).sort(),
    );
    for (const p of byClient.json.people) expect(p.display_name).toBeNull();
    expect(byClient.text).not.toContain('@example.invalid');
  });

  it('availability gives display_name to a staff caller and null to a service client (the rows stay)', async () => {
    const w = await world('Availability client');
    expect(
      (await call(w.admin, 'PUT', `/v1/inbox/availability/${w.agent.id}`, { available: false })).status,
    ).toBe(200);
    const byPerson = await call(w.admin, 'GET', '/v1/inbox/availability');
    expect(byPerson.status).toBe(200);
    expect(byPerson.json.data).toContainEqual({
      membership_id: w.agent.id,
      available: false,
      display_name: addressOf(w.agent.id),
    });
    const asClient = await integration(w, ['conversations.view', 'inbox.manage']);
    const byClient = await asClient('/v1/inbox/availability');
    expect(byClient.status).toBe(200);
    expect(byClient.json.data).toContainEqual({
      membership_id: w.agent.id,
      available: false,
      display_name: null,
    });
    expect(byClient.text).not.toContain('@example.invalid');
  });
});

describe("a held Contact's chat carries no preview for someone without retention_hold.view", () => {
  it('the row and its text are left out for the reader and the agent; a holder sees the row with the text', async () => {
    const w = await world('Preview held');
    const holder = await staff(w.tenantId, [...FULL, 'retention_hold.view']);
    const id = await chat(w, w.loc1, SECRET_TEXT);
    const open = await chat(w, w.loc1, 'A chat that is not held');
    const contact = await contactOf(w, id);
    await t.db.withTenant(w.tenantId, (tx) =>
      placeContactHold(ctx(tx) as ContactCtx, contact, { reason: 'dispute', reviewOn: '2027-06-01' }),
    );
    const before = (await auditRows(w, 'conversation.previews_read')).length;
    for (const p of [w.reader, w.agent]) {
      const seen = await call(p, 'GET', '/v1/conversations?limit=200');
      expect(seen.json.data.map((r: Json) => r.id)).not.toContain(id);
      expect(seen.text).not.toContain(SECRET_TEXT);
      // the unheld chat is still there with its preview: the answer is not empty
      expect(previewOf(seen.json.data, open)?.text).toBe('A chat that is not held');
      const byContact = await call(p, 'GET', `/v1/contacts/${contact}/conversations`);
      expect(byContact.status).toBe(404);
      expect(byContact.text).not.toContain(SECRET_TEXT);
    }
    // the audit rows of those pages name the unheld chat only
    const rows = (await auditRows(w, 'conversation.previews_read')).slice(before);
    expect(rows.flatMap((r) => r.data.conversation_ids)).not.toContain(id);
    // the holder sees it
    const mine = await call(holder, 'GET', '/v1/conversations?limit=200');
    expect(previewOf(mine.json.data, id)).toEqual({ kind: 'text', text: SECRET_TEXT });
  });
});

describe('chat tags', () => {
  it('a closed list per business; a tag goes on a chat and filters the list; another business’s tag answers 404', async () => {
    const tag = (await call(A.admin, 'POST', '/v1/conversation-tags', { label: 'Follow up' })).json
      .id as string;
    expect((await call(A.agent, 'POST', '/v1/conversation-tags', { label: 'No' })).status).toBe(403);
    const id = await chat(A, A.loc1, 'tag me');
    expect((await call(A.agent, 'PUT', `/v1/conversations/${id}/tags/${tag}`)).json.data).toEqual([tag]);
    expect((await list(A.agent, `tag_id=${tag}`)).map((r) => r.id)).toEqual([id]);
    // the reader may see it but not change it
    expect((await call(A.reader, 'DELETE', `/v1/conversations/${id}/tags/${tag}`)).status).toBe(403);
    // another business: its chat with A's tag, and A's chat with B's tag
    const bChat = await chat(B, B.loc1);
    expect((await call(B.agent, 'PUT', `/v1/conversations/${bChat}/tags/${tag}`)).status).toBe(404);
    const bTag = (await call(B.admin, 'POST', '/v1/conversation-tags', { label: 'Follow up' })).json
      .id as string;
    expect((await call(A.agent, 'PUT', `/v1/conversations/${id}/tags/${bTag}`)).status).toBe(404);
    // a retired tag cannot be added, and stays where it is
    await call(A.admin, 'PUT', `/v1/conversation-tags/${tag}`, { retired: true });
    const other = await chat(A, A.loc1);
    expect((await call(A.agent, 'PUT', `/v1/conversations/${other}/tags/${tag}`)).json.errors).toEqual([
      { field: 'tag_id', code: 'retired' },
    ]);
    expect((await list(A.agent, `tag_id=${tag}`)).map((r) => r.id)).toEqual([id]);
  });
});

// ---- the automatic sharing ----------------------------------------------------------------------------------------------------

const pool = (id: string) =>
  new WorkerPool(t.db, registry, clock, { pool: 'b', workerId: id, concurrency: 2 });
const drain = async () => {
  const p = pool(`drain-${++seq}`);
  for (let i = 0; i < 20; i++) if ((await p.runOnce()).length === 0) return;
};
const assigneeOf = (w: World, id: string) =>
  t.db.withTenant(w.tenantId, async ({ db }) =>
    db
      .selectFrom('conversation.conversation')
      .select(['assignee_membership_id', 'assignee_team_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
const items = (w: World) =>
  t.db.withTenant(
    w.tenantId,
    async ({ db }) =>
      (
        await sql<{
          n: number;
        }>`select count(*)::int as n from platform.work_item where kind = ${AUTO_ASSIGN_KIND}`.execute(db)
      ).rows[0]?.n ?? 0,
  );
/** a business whose only eligible people are p1 and p2 (the others cannot see loc1 or are switched off) */
async function sharingWorld(label: string) {
  const w = await world(label);
  const team = (await call(w.admin, 'POST', '/v1/teams', { name: 'Sharing' })).json.id as string;
  await call(w.admin, 'PUT', `/v1/teams/${team}/members/${w.loc1Only.id}`);
  await call(w.admin, 'PUT', `/v1/teams/${team}/members/${w.agent.id}`);
  await call(w.admin, 'PUT', `/v1/teams/${team}/members/${w.loc2Only.id}`);
  const rule = await call(w.admin, 'PUT', `/v1/inbox/auto-assign/${w.loc1}`, {
    mode: 'round_robin',
    team_id: team,
  });
  expect(rule.json).toEqual({ location_id: w.loc1, mode: 'round_robin', team_id: team });
  return { w, team };
}

describe('automatic sharing of new chats', () => {
  it('queues one item with the first message, takes turns among the team members who may see the Location, skips the unavailable', async () => {
    const { w, team } = await sharingWorld('Share turns');
    // switching oneself off: allowed; switching another person: only the inbox manager
    expect(
      (await call(w.agent, 'PUT', `/v1/inbox/availability/${w.loc1Only.id}`, { available: false })).status,
    ).toBe(403);
    const first = await chat(w, w.loc1, 'one');
    const second = await chat(w, w.loc1, 'two');
    expect(await items(w)).toBe(2);
    await drain();
    const got = [
      (await assigneeOf(w, first)).assignee_membership_id,
      (await assigneeOf(w, second)).assignee_membership_id,
    ];
    // loc2Only may not see loc1: only the other two take turns, one chat each
    expect(got.sort()).toEqual([w.agent.id, w.loc1Only.id].sort());
    expect((await assigneeOf(w, first)).assignee_team_id).toBe(team);
    expect(
      (await call(w.agent, 'PUT', `/v1/inbox/availability/${w.agent.id}`, { available: false })).status,
    ).toBe(200);
    const third = await chat(w, w.loc1, 'three');
    await drain();
    expect((await assigneeOf(w, third)).assignee_membership_id).toBe(w.loc1Only.id);
    // a second message of a chat queues nothing
    await t.db.withTenant(w.tenantId, (tx) =>
      recordInboundMessage(ctx(tx), third, {
        body: 'again',
        providerMessageId: `wamid.synthetic.${uuidv7()}`,
        sentAt: clock.now(),
      }),
    );
    expect(await items(w)).toBe(3);
  });

  it("never overrides a person's choice; with nobody eligible the chat stays unassigned and the metric counts it", async () => {
    const { w } = await sharingWorld('Share manual');
    const id = await chat(w, w.loc1, 'hi');
    await assign(w.admin, id, { membership_id: w.admin.id });
    await drain();
    expect((await assigneeOf(w, id)).assignee_membership_id).toBe(w.admin.id);
    const audit = await t.db.withTenant(w.tenantId, async ({ db }) =>
      sql<{
        n: number;
      }>`select count(*)::int as n from platform.audit_log where action = 'conversation.auto_assigned'`.execute(
        db,
      ),
    );
    expect(audit.rows[0]?.n).toBe(0);
    // everybody switched off
    for (const p of [w.agent, w.loc1Only, w.loc2Only])
      await call(w.admin, 'PUT', `/v1/inbox/availability/${p.id}`, { available: false });
    const before = noAssignee.length;
    const lonely = await chat(w, w.loc1, 'anyone?');
    await drain();
    expect((await assigneeOf(w, lonely)).assignee_membership_id).toBeNull();
    expect(noAssignee.length).toBe(before + 1);
    // a rule switched off queues nothing
    await call(w.admin, 'PUT', `/v1/inbox/auto-assign/${w.loc1}`, { mode: 'off' });
    const n = await items(w);
    await chat(w, w.loc1, 'off now');
    expect(await items(w)).toBe(n);
  });

  it('a worker that lost its claim rolls its assignment back: the chat is assigned once', async () => {
    const { w } = await sharingWorld('Share fenced');
    // only the sharing kind: these two workers claim nothing else (the handler queues its feed work in the main registry)
    const reg = new WorkRegistry();
    const real = registry.get(AUTO_ASSIGN_KIND);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    reg.register({
      ...real,
      handler: async (c) => {
        if (++calls === 1) await gate;
        return real.handler(c);
      },
    });
    const id = await chat(w, w.loc1, 'race');
    const outcomes: string[] = [];
    const slow = new WorkerPool(t.db, reg, clock, {
      pool: 'b',
      workerId: 'slow',
      concurrency: 1,
      onOutcome: (_i, o) => outcomes.push(o.status),
    });
    const fast = new WorkerPool(t.db, reg, clock, { pool: 'b', workerId: 'fast', concurrency: 1 });
    const slowRun = slow.runOnce();
    await new Promise((r) => setTimeout(r, 200));
    clock.advance(real.leaseMs + 1_000);
    await fast.runOnce();
    release();
    await slowRun;
    expect(outcomes).toContain('fenced');
    const audits = await t.db.withTenant(w.tenantId, async ({ db }) =>
      sql<{ n: number }>`select count(*)::int as n from platform.audit_log
        where action = 'conversation.auto_assigned' and entity_id = ${id}`.execute(db),
    );
    expect(audits.rows[0]?.n).toBe(1);
    expect((await assigneeOf(w, id)).assignee_membership_id).not.toBeNull();
  });
});

describe("automatic sharing: another business is unknown (404), and the turn order is the business's own", () => {
  it("another business's Location or team in a rule, and another business's person in availability, answer 404; the same calls work in the own business", async () => {
    const { w, team } = await sharingWorld('Share guard');
    const other = await sharingWorld('Share guard other');
    const unknown = await call(w.admin, 'PUT', `/v1/inbox/auto-assign/${uuidv7()}`, { mode: 'off' });
    expect(unknown.status).toBe(404);
    const foreignLocation = await call(w.admin, 'PUT', `/v1/inbox/auto-assign/${other.w.loc1}`, {
      mode: 'round_robin',
    });
    expect(foreignLocation.status).toBe(404);
    expect(foreignLocation.json.code).toBe(unknown.json.code);
    const foreignTeam = await call(w.admin, 'PUT', `/v1/inbox/auto-assign/${w.loc2}`, {
      mode: 'round_robin',
      team_id: other.team,
    });
    expect(foreignTeam.status).toBe(404);
    // nothing was written by the refused calls: the second Location still has no rule, and the other business's rule is unchanged
    expect((await call(w.admin, 'GET', '/v1/inbox/settings')).json.auto_assign).toContainEqual(
      expect.objectContaining({ location_id: w.loc2, mode: 'off' }),
    );
    expect((await call(other.w.admin, 'GET', '/v1/inbox/settings')).json.auto_assign).toContainEqual({
      location_id: other.w.loc1,
      mode: 'round_robin',
      team_id: other.team,
    });
    // the same calls in the own business are accepted
    expect(
      (await call(w.admin, 'PUT', `/v1/inbox/auto-assign/${w.loc2}`, { mode: 'round_robin', team_id: team }))
        .status,
    ).toBe(200);
    // availability of a person of another business
    const foreignPerson = await call(w.admin, 'PUT', `/v1/inbox/availability/${other.w.agent.id}`, {
      available: false,
    });
    expect(foreignPerson.status).toBe(404);
    expect(
      (await call(w.admin, 'PUT', `/v1/inbox/availability/${w.agent.id}`, { available: false })).status,
    ).toBe(200);
    // the other business's person is still available (nothing crossed over)
    const theirs = (await call(other.w.admin, 'GET', '/v1/inbox/availability')).json.data as Json[];
    expect(theirs.find((r) => r.membership_id === other.w.agent.id)?.available ?? true).toBe(true);
  });

  it("whoever waited longest since their last turn takes the next chat, a never-assigned person first; another business's turns count for nothing", async () => {
    const { w } = await sharingWorld('Share order');
    const other = await sharingWorld('Share order other');
    const order: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await chat(w, w.loc1, `turn ${i}`);
      await drain();
      order.push((await assigneeOf(w, id)).assignee_membership_id as string);
      clock.advance(1_000);
    }
    // two eligible people (the third cannot see the Location): never-assigned first, then the longest wait: x, y, x, y
    expect(new Set(order.slice(0, 2)).size).toBe(2);
    expect(order[2]).toBe(order[0]);
    expect(order[3]).toBe(order[1]);
    expect([w.agent.id, w.loc1Only.id]).toContain(order[0]);
    // the other business has had no turns: its first chat goes to one of its own people, whatever happened in this one
    const id = await chat(other.w, other.w.loc1, 'first over there');
    await drain();
    expect([other.w.agent.id, other.w.loc1Only.id]).toContain(
      (await assigneeOf(other.w, id)).assignee_membership_id,
    );
    // isolation of the turn table itself: each business holds its own rows and reads none of the other's
    const turns = (tn: World, of: World) =>
      t.db.withTenant(tn.tenantId, async ({ db }) =>
        sql<{ n: number }>`select count(*)::int as n from conversation.auto_assign_turn
          where tenant_id = ${of.tenantId}`
          .execute(db)
          .then((r) => r.rows[0]?.n ?? 0),
      );
    expect(await turns(w, w)).toBeGreaterThan(0);
    expect(await turns(other.w, other.w)).toBeGreaterThan(0);
    expect(await turns(w, other.w)).toBe(0);
    expect(await turns(other.w, w)).toBe(0);
  });
});
