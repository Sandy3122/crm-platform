// M15-IX group A (owner decisions 2027-01-01, PADR-109 being drafted): the inbox's teams, pins, folders and counts, the last
// message's preview, chat tags and the automatic sharing of new chats, over HTTP and through the work kind, on real PostgreSQL.
// What is tested (AGENTS.md "What we test"): another business's team, pin and tag answer 404; assigning is refused when the
// assignee may not see the chat's Location; the preview switched off sends no text; counts never cross businesses or
// Locations; the sharing never overrides a person's choice, never assigns twice, and its write is fenced by the attempt.
// Synthetic data only (example.invalid, invented names).
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type ContactCtx, createContact, registerContactPermissions } from '../src/modules/contact/index.ts';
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

describe('the last message preview', () => {
  it('shows the text to who may read bodies, only the kind to others, and nothing at all when the business turns it off', async () => {
    const w = await world('Preview');
    const id = await chat(w, w.loc1, SECRET_TEXT);
    const row = (await list(w.agent, 'limit=200')).find((r) => r.id === id);
    expect(row?.last_message_preview).toEqual({ kind: 'text', text: SECRET_TEXT });
    const read = await call(w.reader, 'GET', '/v1/conversations?limit=200');
    expect(read.json.data.find((r: Json) => r.id === id)?.last_message_preview).toEqual({ kind: 'text' });
    expect(read.text).not.toContain(SECRET_TEXT);
    // only the inbox manager switches it
    expect(
      (await call(w.agent, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false })).status,
    ).toBe(403);
    const off = await call(w.admin, 'PUT', '/v1/inbox/settings/message-preview', { message_preview: false });
    expect(off.json.message_preview).toBe(false);
    const after = await call(w.agent, 'GET', '/v1/conversations?limit=200');
    expect(after.json.data.find((r: Json) => r.id === id)).not.toHaveProperty('last_message_preview');
    expect(after.text).not.toContain(SECRET_TEXT);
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
