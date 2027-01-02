// M15-IX group B, IX-9 (owner 2027-01-01): quick replies, the business's canned texts for the inbox composer, over HTTP on
// real PostgreSQL. What is tested (AGENTS.md "What we test", two or so per route): it works; managing without inbox.manage is
// refused (403); another business's reply or Location answers 404; a person sees the business-wide replies and their own
// Locations' ones only. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerContactPermissions } from '../src/modules/contact/index.ts';
import {
  registerConversationPermissions,
  registerConversationRoutes,
} from '../src/modules/conversation/index.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { feedSequencerKind } from '../src/platform/feed/index.ts';
import { idempotencyExpireKind } from '../src/platform/http/idempotency.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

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
}

async function staff(tenantId: string, perms: string[], locationId?: string): Promise<Person> {
  const m = await addStaffMember(t.db, keys, { tenantId, email: `quick-${++seq}@example.invalid` });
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
  };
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
let A: World;
let B: World;
beforeAll(async () => {
  A = await world('Quick A');
  B = await world('Quick B');
}, 60_000);

describe('quick replies', () => {
  it('the inbox manager makes, changes and deletes one; a staff member lists them; without inbox.manage it is 403', async () => {
    const made = await call(A.admin, 'POST', '/v1/quick-replies', {
      shortcut: 'Hours',
      body: 'We are open 9 to 6, Sunday to Thursday.',
    });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ shortcut: 'hours', location_id: null, version: 1 });
    const id = made.json.id as string;
    expect((await call(A.agent, 'GET', '/v1/quick-replies')).json.data.map((r: Json) => r.id)).toContain(id);
    expect((await call(A.agent, 'POST', '/v1/quick-replies', { shortcut: 'x', body: 'x' })).status).toBe(403);
    expect((await call(A.agent, 'PUT', `/v1/quick-replies/${id}`, { body: 'x' })).status).toBe(403);
    expect((await call(A.agent, 'DELETE', `/v1/quick-replies/${id}`)).status).toBe(403);
    // the same shortcut for the same Locations is refused
    const twice = await call(A.admin, 'POST', '/v1/quick-replies', { shortcut: 'hours', body: 'again' });
    expect(twice.status).toBe(400);
    expect(twice.json.errors).toEqual([{ field: 'shortcut', code: 'already_used' }]);
    const changed = await call(A.admin, 'PUT', `/v1/quick-replies/${id}`, { body: 'Open 9 to 7.' });
    expect(changed.json).toMatchObject({ id, body: 'Open 9 to 7.', version: 2 });
    expect((await call(A.admin, 'DELETE', `/v1/quick-replies/${id}`)).status).toBe(204);
    expect((await call(A.agent, 'GET', '/v1/quick-replies')).json.data.map((r: Json) => r.id)).not.toContain(
      id,
    );
  });

  it("a Location's replies are for the people who see that Location; another business's Location is 404", async () => {
    const forLoc2 = await call(A.admin, 'POST', '/v1/quick-replies', {
      shortcut: 'parking',
      body: 'Parking is behind the building.',
      location_id: A.loc2,
    });
    expect(forLoc2.status).toBe(201);
    const everywhere = await call(A.admin, 'POST', '/v1/quick-replies', {
      shortcut: 'thanks',
      body: 'Thank you!',
    });
    const ids = async (p: Person) =>
      ((await call(p, 'GET', '/v1/quick-replies')).json.data as Json[]).map((r) => r.id);
    expect(await ids(A.loc2Only)).toEqual(expect.arrayContaining([forLoc2.json.id, everywhere.json.id]));
    expect(await ids(A.viewer)).toContain(everywhere.json.id);
    // the viewer sees every Location (tenant-wide), so a loc1-only person is the one who must not see loc2's reply
    const loc1Only = await staff(A.tenantId, FULL, A.loc1);
    expect(await ids(loc1Only)).toEqual([everywhere.json.id]);
    const foreign = await call(A.admin, 'POST', '/v1/quick-replies', {
      shortcut: 'elsewhere',
      body: 'x',
      location_id: B.loc1,
    });
    expect(foreign.status).toBe(404);
  });

  it("another business's quick reply answers 404 like an unknown one and is never listed", async () => {
    const id = (await call(A.admin, 'POST', '/v1/quick-replies', { shortcut: 'welcome', body: 'Welcome!' }))
      .json.id;
    const unknown = await call(B.admin, 'PUT', `/v1/quick-replies/${uuidv7()}`, { body: 'x' });
    const theirs = await call(B.admin, 'PUT', `/v1/quick-replies/${id}`, { body: 'x' });
    expect(theirs.status).toBe(404);
    expect(theirs.json.code).toBe(unknown.json.code);
    expect((await call(B.admin, 'DELETE', `/v1/quick-replies/${id}`)).status).toBe(404);
    expect(
      ((await call(B.admin, 'GET', '/v1/quick-replies')).json.data as Json[]).map((r) => r.id),
    ).not.toContain(id);
  });
});
