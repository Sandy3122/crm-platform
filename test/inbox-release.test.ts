// M15-IX group A, PADR-108 point 8: when a Membership is removed, the person's OPEN chats go back to their team's queue in the
// same transaction. Through the real routes (PATCH /v1/members/{id} and DELETE /v1/memberships/invites/{id}) with the hook the
// real composition root installs (`composeApi(...).runtime.notices.publisherRemoved`), so a deleted line in the root fails here.
// What is tested: the open chats lose the person and keep the team; closed chats and other people's chats stay; nothing is queued
// for automatic sharing even with a rule switched on; the audit row holds ids only; the person's team memberships and availability
// go with them, so a rejoined person comes back in no team; another business's chats and people are never touched.
// Synthetic data only (example.invalid, invented names).
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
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
import { type Config, loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { LocalFileSecretStore } from '../src/platform/secrets/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const clock = new TestClock('2027-01-01T09:00:00Z');
const registry = new WorkRegistry();
const permissions = registerConversationPermissions(registerContactPermissions(platformPermissions()));
const CHAT = ['conversations.view', 'conversations.manage', 'contacts.view', 'locations.view'];
/** what the removing person holds: everything the people removed below hold, plus the rights to remove and to make teams */
const BOSS = [...CHAT, 'members.manage', 'roles.manage', 'inbox.manage'];

let t: TestDb;
let api: ApiHarness;
let keys: IdentityKeys;
let secretsDir: string;
let closeRoot: (() => Promise<void>) | undefined;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 10 });
  keys = testKeys();
  secretsDir = mkdtempSync(join(tmpdir(), 'crm-inbox-release-'));
  const config: Config = loadConfig({
    ...process.env,
    CRM_HTTP_PORT: '0',
    NODE_ENV: 'test',
  } as NodeJS.ProcessEnv);
  const logger = createLogger({ clock });
  const root = composeApi({
    db: t.db,
    config,
    log: logger.with({ tenantId: 'platform', correlationId: 'inbox-release' }),
    logger,
    clock,
    secrets: new LocalFileSecretStore(secretsDir, { NODE_ENV: 'test' }),
  });
  closeRoot = () => root.server.shutdown();
  const hook = root.runtime.notices.publisherRemoved;
  if (!hook) throw new Error('the composition root installs no Membership-removed hook');
  registry.register(idempotencyExpireKind(clock, () => registry));
  registry.register(feedSequencerKind(clock, () => registry));
  registerConversationKinds(registry, { clock, permissions });
  api = await startApi(t.db, clock, {
    registry,
    permissions,
    publisherRemoved: hook,
    configure: (server) =>
      registerConversationRoutes(server.app, server.pipeline, { clock, registry, permissions }),
  });
}, 120_000);
afterAll(async () => {
  await api?.stop();
  await closeRoot?.();
  await t?.dispose();
  if (secretsDir) rmSync(secretsDir, { recursive: true, force: true });
});

interface Person {
  cookie: string;
  id: string;
}
interface World {
  tenantId: string;
  loc: string;
  boss: Person;
  leaver: Person; // holds the chat rights tenant-wide
  stayer: Person;
}

async function staff(tenantId: string, perms: string[]): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `release-${++seq}@example.invalid` });
  await grantPermissions(t.db, tenantId, { kind: 'membership', id: m.membershipId }, perms);
  return { cookie: await makeSession(t.db, tenantId, m.membershipId, clock.now(), []), id: m.membershipId };
}
async function world(label: string): Promise<World> {
  const tn = await makeTenant(t.db, `${label} ${++seq}`);
  return {
    tenantId: tn.tenantId,
    loc: tn.locationIds[0] as string,
    boss: await staff(tn.tenantId, BOSS),
    leaver: await staff(tn.tenantId, CHAT),
    stayer: await staff(tn.tenantId, CHAT),
  };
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
const chatOf = async (p: Person, id: string) =>
  (await call(p, 'GET', `/v1/conversations/${id}`)).json as Json;
const assign = async (p: Person, id: string, body: unknown) =>
  call(p, 'POST', `/v1/conversations/${id}/assign`, body, {
    'if-match': `"${(await chatOf(p, id)).version}"`,
  });
const resolve = async (p: Person, id: string) =>
  call(
    p,
    'POST',
    `/v1/conversations/${id}/resolve`,
    {},
    { 'if-match': `"${(await chatOf(p, id)).version}"` },
  );

const ctx = (tx: Parameters<Parameters<TestDb['db']['withTenant']>[1]>[0]): ConversationCtx => ({
  tx,
  clock,
  registry,
  actor: { actorType: 'system', actorId: null, correlationId: uuidv7() },
  origin: 'integration',
});
async function chat(w: World, message = 'Synthetic first message'): Promise<string> {
  return t.db.withTenant(w.tenantId, async (tx) => {
    const c = ctx(tx);
    const contact = await createContact(c as ContactCtx, {
      name: `Sample Person ${++seq}`,
      locationId: w.loc,
    });
    const conv = await createConversation(c, {
      channel: 'whatsapp',
      contactId: contact.id,
      locationId: w.loc,
    });
    await recordInboundMessage(c, conv.id, {
      body: message,
      providerMessageId: `wamid.synthetic.${uuidv7()}`,
      sentAt: clock.now(),
    });
    return conv.id;
  });
}
const rows = <R>(w: World, query: ReturnType<typeof sql>) =>
  t.db.withTenant(w.tenantId, async (tx) => (await query.execute(tx.db)).rows as R[]);
const audits = (w: World, action: string) =>
  rows<{ entity_id: string | null; data: Json }>(
    w,
    sql`select entity_id, data from platform.audit_log where action = ${action} order by entity_id`,
  );
const queuedSharing = async (w: World) =>
  (
    await rows<{ n: number }>(
      w,
      sql`select count(*)::int as n from platform.work_item where kind = ${AUTO_ASSIGN_KIND}`,
    )
  )[0]?.n ?? 0;
const etagOf = async (p: Person, id: string) => {
  const list = (await call(p, 'GET', '/v1/members?limit=200')).json.data as Json[];
  const found = list.find((m) => m.id === id);
  if (!found) throw new Error('member not listed');
  return found.etag.startsWith('"') ? (found.etag as string) : `"${found.etag}"`;
};
const remove = async (by: Person, id: string) =>
  call(by, 'PATCH', `/v1/members/${id}`, { status: 'removed' }, { 'if-match': await etagOf(by, id) });

describe('a removed Membership gives its open chats back to the team queue', () => {
  it("the open chats lose the person and keep the team; a closed chat, a colleague's chat and another business stay; nothing is queued for sharing; the audit row holds ids only", async () => {
    const w = await world('Release');
    const other = await world('Release other');
    const team = (await call(w.boss, 'POST', '/v1/teams', { name: 'Front line' })).json.id as string;
    await call(w.boss, 'PUT', `/v1/teams/${team}/members/${w.leaver.id}`);
    await call(w.boss, 'PUT', `/v1/teams/${team}/members/${w.stayer.id}`);
    const openTeam = await chat(w, 'open with a team');
    const openPlain = await chat(w, 'open without a team');
    const closed = await chat(w, 'closed with a team');
    const colleague = await chat(w, "the colleague's");
    expect((await assign(w.boss, openTeam, { team_id: team, membership_id: w.leaver.id })).status).toBe(200);
    expect((await assign(w.boss, openPlain, { membership_id: w.leaver.id })).status).toBe(200);
    expect((await assign(w.boss, closed, { team_id: team, membership_id: w.leaver.id })).status).toBe(200);
    expect((await resolve(w.boss, closed)).status).toBe(200);
    expect((await assign(w.boss, colleague, { team_id: team, membership_id: w.stayer.id })).status).toBe(200);
    // the same shape in another business, and a chat of theirs held by a person of theirs
    const theirs = await chat(other);
    expect((await assign(other.boss, theirs, { membership_id: other.leaver.id })).status).toBe(200);
    const snapshot = async (p: Person, ids: string[]) => Promise.all(ids.map(async (id) => chatOf(p, id)));
    const beforeOther = await snapshot(other.boss, [theirs]);
    const beforeClosed = (await snapshot(w.boss, [closed, colleague])) as Json[];
    const versionBefore = (await chatOf(w.boss, openTeam)).version as number;

    // automatic sharing is ON for the Location: anything that tried to share a chat again would queue an item
    await call(w.boss, 'PUT', `/v1/inbox/auto-assign/${w.loc}`, { mode: 'round_robin' });
    const queued = await queuedSharing(w);

    // another business's administrator cannot remove this person (404), and nothing moves
    const foreign = await call(
      other.boss,
      'PATCH',
      `/v1/members/${w.leaver.id}`,
      { status: 'removed' },
      { 'if-match': '"x"' },
    );
    expect(foreign.status).toBe(404);
    expect((await chatOf(w.boss, openTeam)).assignee_membership_id).toBe(w.leaver.id);

    expect((await remove(w.boss, w.leaver.id)).status).toBe(200);

    const a = await chatOf(w.boss, openTeam);
    expect(a).toMatchObject({ assignee_membership_id: null, assignee_team_id: team });
    expect(a.version).toBe(versionBefore + 1);
    expect(await chatOf(w.boss, openPlain)).toMatchObject({
      assignee_membership_id: null,
      assignee_team_id: null,
    });
    // the chat is in the team's queue: the "unassigned" folder of a person who sees it, and the team filter
    const unassigned = (await call(w.boss, 'GET', '/v1/conversations?folder=unassigned&limit=200')).json
      .data as Json[];
    expect(unassigned.map((r) => r.id)).toEqual(expect.arrayContaining([openTeam, openPlain]));
    expect(
      ((await call(w.boss, 'GET', `/v1/conversations?team_id=${team}&limit=200`)).json.data as Json[]).map(
        (r) => r.id,
      ),
    ).toContain(openTeam);
    // a closed chat keeps its person (the record of who had it) and its team; the colleague's chat is untouched
    expect(await snapshot(w.boss, [closed, colleague])).toEqual(beforeClosed);
    expect((await chatOf(w.boss, closed)).assignee_membership_id).toBe(w.leaver.id);
    // the other business: nothing changed
    expect(await snapshot(other.boss, [theirs])).toEqual(beforeOther);
    expect((await chatOf(other.boss, theirs)).assignee_membership_id).toBe(other.leaver.id);
    // nothing was queued for automatic sharing by the release
    expect(await queuedSharing(w)).toBe(queued);

    // one audit row per released chat, ids only: the Membership, and the team when there was one
    const released = await audits(w, 'conversation.released_on_removal');
    expect(released.map((r) => r.entity_id).sort()).toEqual([openTeam, openPlain].sort());
    const byChat = new Map(released.map((r) => [r.entity_id, r.data]));
    // ids and the chat's new version (a number), nothing else
    expect(byChat.get(openTeam)).toEqual({
      membership_id: w.leaver.id,
      team_id: team,
      version: versionBefore + 1,
    });
    expect(Object.keys(byChat.get(openPlain)).sort()).toEqual(['membership_id', 'version']);
    expect(byChat.get(openPlain).membership_id).toBe(w.leaver.id);
    const text = JSON.stringify(released);
    for (const s of ['open with a team', 'open without a team', '@example.invalid', 'Sample Person'])
      expect(text).not.toContain(s);
    expect((await audits(other, 'conversation.released_on_removal')).length).toBe(0);

    // the released chat can be given to someone else at once
    expect((await assign(w.boss, openTeam, { team_id: team, membership_id: w.stayer.id })).status).toBe(200);
  });

  it('removing a person with no chat releases nothing and writes no release row', async () => {
    const w = await world('Release none');
    const mine = await chat(w);
    expect((await assign(w.boss, mine, { membership_id: w.stayer.id })).status).toBe(200);
    const version = (await chatOf(w.boss, mine)).version;
    expect((await remove(w.boss, w.leaver.id)).status).toBe(200);
    expect((await audits(w, 'conversation.released_on_removal')).length).toBe(0);
    expect(await chatOf(w.boss, mine)).toMatchObject({ assignee_membership_id: w.stayer.id, version });
  });

  it('the removed person leaves their teams, their availability switch and their turns; a rejoined person comes back with none of them', async () => {
    const w = await world('Release teams');
    const other = await world('Release teams other');
    const team = (await call(w.boss, 'POST', '/v1/teams', { name: 'Desk' })).json.id as string;
    const otherTeam = (await call(other.boss, 'POST', '/v1/teams', { name: 'Desk' })).json.id as string;
    await call(w.boss, 'PUT', `/v1/teams/${team}/members/${w.leaver.id}`);
    await call(w.boss, 'PUT', `/v1/teams/${team}/members/${w.stayer.id}`);
    await call(other.boss, 'PUT', `/v1/teams/${otherTeam}/members/${other.leaver.id}`);
    await call(w.boss, 'PUT', `/v1/inbox/availability/${w.leaver.id}`, { available: false });
    await call(other.boss, 'PUT', `/v1/inbox/availability/${other.leaver.id}`, { available: false });
    const memberRows = (tn: World, id: string) =>
      rows<{ n: number }>(
        tn,
        sql`select count(*)::int as n from conversation.team_member where membership_id = ${id}`,
      ).then((r) => r[0]?.n ?? 0);
    const switchRows = (tn: World, id: string) =>
      rows<{ n: number }>(
        tn,
        sql`select count(*)::int as n from conversation.agent_availability where membership_id = ${id}`,
      ).then((r) => r[0]?.n ?? 0);
    // the rotation's turn rows (what automatic sharing wrote for them)
    const turnRows = (tn: World, id: string) =>
      rows<{ n: number }>(
        tn,
        sql`select count(*)::int as n from conversation.auto_assign_turn where membership_id = ${id}`,
      ).then((r) => r[0]?.n ?? 0);
    for (const [tn, id] of [
      [w, w.leaver.id],
      [w, w.stayer.id],
      [other, other.leaver.id],
    ] as const)
      await t.db.withTenant(tn.tenantId, (tx) =>
        sql`insert into conversation.auto_assign_turn (location_id, membership_id, last_at)
            values (${tn.loc}, ${id}, ${clock.now()})`.execute(tx.db),
      );
    // control: the rows exist before the removal, in both businesses
    expect([
      await memberRows(w, w.leaver.id),
      await switchRows(w, w.leaver.id),
      await turnRows(w, w.leaver.id),
    ]).toEqual([1, 1, 1]);
    expect([
      await memberRows(other, other.leaver.id),
      await switchRows(other, other.leaver.id),
      await turnRows(other, other.leaver.id),
    ]).toEqual([1, 1, 1]);

    expect((await remove(w.boss, w.leaver.id)).status).toBe(200);
    expect([
      await memberRows(w, w.leaver.id),
      await switchRows(w, w.leaver.id),
      await turnRows(w, w.leaver.id),
    ]).toEqual([0, 0, 0]);
    const teams = (await call(w.boss, 'GET', '/v1/teams')).json.data as Json[];
    expect(teams.find((x) => x.id === team)?.member_ids).toEqual([w.stayer.id]);
    // the colleague stays, and the other business's person and team are untouched
    expect([await memberRows(w, w.stayer.id), await turnRows(w, w.stayer.id)]).toEqual([1, 1]);
    expect([
      await memberRows(other, other.leaver.id),
      await switchRows(other, other.leaver.id),
      await turnRows(other, other.leaver.id),
    ]).toEqual([1, 1, 1]);

    // the person comes back (reactivated, with no roles): in no team, and available again
    const back = await call(
      w.boss,
      'PATCH',
      `/v1/members/${w.leaver.id}`,
      { status: 'active' },
      { 'if-match': await etagOf(w.boss, w.leaver.id) },
    );
    expect(back.status).toBe(200);
    expect(
      ((await call(w.boss, 'GET', '/v1/teams')).json.data as Json[]).find((x) => x.id === team)?.member_ids,
    ).toEqual([w.stayer.id]);
    expect(await memberRows(w, w.leaver.id)).toBe(0);
    expect(await turnRows(w, w.leaver.id)).toBe(0);
    const availability = (await call(w.boss, 'GET', '/v1/inbox/availability')).json.data as Json[];
    expect(availability.find((r) => r.membership_id === w.leaver.id)).toBeUndefined();
  });

  it('cancelling the pending invite of a person who never joined also gives their open chats back', async () => {
    const w = await world('Release invite');
    const team = (await call(w.boss, 'POST', '/v1/teams', { name: 'Waiting' })).json.id as string;
    // a person who never signed in, with one unused invite (as the invite service leaves them)
    // (no session is ever made for them: a person with a session has joined, and is removed through the member route)
    const invited = await addStaffMember(t.db, keys, {
      tenantId: w.tenantId,
      email: `invited-${++seq}@example.invalid`,
    });
    await grantPermissions(t.db, w.tenantId, { kind: 'membership', id: invited.membershipId }, CHAT);
    const waiting = { id: invited.membershipId };
    await call(w.boss, 'PUT', `/v1/teams/${team}/members/${waiting.id}`);
    const pg = await t.raw('postgres');
    await pg.query(
      `insert into iam.membership_invite (tenant_id, membership_id, token_hash, created_at, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [
        w.tenantId,
        waiting.id,
        createHash('sha256')
          .update(`invite:${randomBytes(32).toString('base64url')}`)
          .digest(),
        new Date(clock.now().getTime() - 60_000),
        new Date(clock.now().getTime() + 86_400_000),
      ],
    );
    const open = await chat(w, 'waiting person chat');
    expect((await assign(w.boss, open, { team_id: team, membership_id: waiting.id })).status).toBe(200);
    const cancelled = await call(w.boss, 'DELETE', `/v1/memberships/invites/${waiting.id}`);
    expect(cancelled.status).toBe(204);
    expect(await chatOf(w.boss, open)).toMatchObject({
      assignee_membership_id: null,
      assignee_team_id: team,
    });
    expect((await audits(w, 'conversation.released_on_removal')).map((r) => r.entity_id)).toEqual([open]);
  });
});
