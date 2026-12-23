// M12-25: a clinic connects a partner's program the ordinary way. The administrator registers the client and gives it the
// ready role "Partner program" through the routes the settings screen calls; nothing about the client is written to the
// database by this test. The client then reads the feed and the records, makes its webhook endpoint and gets one signed
// delivery; it changes nothing, and it never sees another clinic, a message text, or a record outside its Locations.
// The real composed API and the real delivery work; the receiver is on this machine. Synthetic data only.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebhookAsymmetric } from 'standardwebhooks';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { provisionTenantWithAdmin } from '../src/app/provision.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { makeSession, withSession } from './support/api.ts';
import { createTestDb, type TestDb, UAE_LOCATION } from './support/db.ts';
import { type Json, makeCookieSecondFactorFresh, postToken, tokenForm } from './support/service-client.ts';
import { makeKey, TOKEN_ENDPOINT_URL } from './support/service-client-keys.ts';
import { Receiver, webhookRig } from './support/webhook-rig.ts';

const ROLE = 'Partner program';
const TEXT = 'Synthetic words of a patient 7731';
const clock = new TestClock('2026-12-23T08:00:00Z');
const receiver = new Receiver();
let t: TestDb;
let server: ApiServer;
let base: string;
let dir: string;
let rig: ReturnType<typeof webhookRig>;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 8 });
  await receiver.start();
  rig = webhookRig(t, clock, [receiver]);
  dir = mkdtempSync(join(tmpdir(), 'crm-partner-role-'));
  const loaded = loadConfig({ ...process.env, CRM_HTTP_PORT: '0' } as NodeJS.ProcessEnv);
  const logger = createLogger({ clock, destination: { write: () => true } as never });
  const many = { copies: 1, partnerPerMinute: 1e6, clientShare: 1, uiPerMinute: 1e6, preAuthPerMinute: 1e6 };
  server = composeApi({
    db: t.db,
    clock,
    logger,
    log: logger.with({ tenantId: 'platform', correlationId: 'test' }),
    config: {
      ...loaded,
      identity: rig.identityKeys,
      http: { ...loaded.http, rateLimit: many },
      files: { root: join(dir, 'files'), encryptionKey: randomBytes(32) },
      webhookLocalReceivers: [receiver.origin],
      serviceTokens: {
        issuer: 'https://id.test.invalid',
        audience: 'crm-api',
        endpointUrl: TOKEN_ENDPOINT_URL,
        signingKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
          format: 'jwk',
        }) as never,
        signingKid: 'partner-role-key-1',
      },
    },
    secrets: rig.secrets, // the store the worker signs from
    mailer: { send: async () => undefined } as never,
    identity: {} as never,
    signup: {} as never,
  }).server;
  base = `http://127.0.0.1:${await server.listen()}`;
}, 90_000);
afterAll(async () => {
  await server?.shutdown();
  receiver.stop();
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Call = (
  method: string,
  path: string,
  body?: unknown,
  etag?: string,
) => Promise<{ status: number; body: Json; etag: string | null }>;
const caller =
  (credential: (more: Record<string, string>) => Record<string, string>): Call =>
  async (method, path, body, etag) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: credential({
        ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
        ...(etag ? { 'if-match': etag } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, etag: res.headers.get('etag') };
  };

/** A clinic as provisioning makes it, two Locations, its administrator signed in with a fresh second factor. */
async function clinic() {
  const tenant = await provisionTenantWithAdmin(
    t.db,
    {
      name: `Partner role ${++seq}`,
      countryCode: 'AE',
      locations: [
        { name: 'North', ...UAE_LOCATION },
        { name: 'South', ...UAE_LOCATION },
      ],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `partner-role-${seq}` },
    },
    clock,
  );
  // only the sign-in is made by hand: the administrator holds what provisioning gave, nothing added
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    tenant.adminMembershipId as string,
    clock.now(),
    [],
  );
  await makeCookieSecondFactorFresh(t, cookie, clock.now());
  return {
    tenant,
    owner: tenant.adminMembershipId as string,
    locations: tenant.locationIds as [string, string],
    admin: caller((more) => withSession(cookie, more).headers),
  };
}
type Clinic = Awaited<ReturnType<typeof clinic>>;

const made = async (call: Call, path: string, body: unknown): Promise<string> => {
  const r = await call('POST', path, body);
  expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(201);
  return r.body.id;
};

/** One record of each kind at one Location, made by the clinic. A Company has no Location. */
async function records(c: Clinic, locationId: string) {
  const contact = await made(c.admin, '/v1/contacts', {
    name: `Sample Person ${++seq}`,
    location_id: locationId,
  });
  const inquiry = await made(c.admin, '/v1/inquiries', {
    contact_id: contact,
    location_id: locationId,
    source_category: 'website',
  });
  const deal = await made(c.admin, '/v1/deals', {
    inquiry_id: inquiry,
    amount_minor: 45_000,
    currency: 'AED',
  });
  const task = await made(c.admin, '/v1/tasks', { title: 'Sample task', contact_id: contact });
  const conversation = await made(c.admin, '/v1/conversations', { channel: 'whatsapp', contact_id: contact });
  await made(c.admin, `/v1/conversations/${conversation}/messages`, { direction: 'inbound', body: TEXT });
  await rig.number(c.tenant as never);
  return { contact, inquiry, deal, task, conversation };
}
const PATHS = {
  contact: '/v1/contacts',
  inquiry: '/v1/inquiries',
  conversation: '/v1/conversations',
} as const;
const kinds = Object.keys(PATHS) as (keyof typeof PATHS)[];

/** What the settings screen does: the ready role by its name, the client with its public key, the role for the places. */
async function connect(c: Clinic, places: ({ scope_type: 'tenant' } | { location_id: string })[]) {
  const roles = await c.admin('GET', '/v1/roles');
  const role = roles.body.data.find((r: Json) => r.name === ROLE);
  expect(role, 'a new clinic has the ready role').toBeDefined();
  const key = makeKey('ES256');
  const client = await c.admin('POST', '/v1/service-clients', {
    name: 'Sample lab system',
    purpose: 'Keeps a copy of our records',
    owner_membership_id: c.owner,
    public_jwk: key.publicJwk,
  });
  expect(client.status, JSON.stringify(client.body)).toBe(201);
  const given = await c.admin('PUT', `/v1/service-clients/${client.body.id}/grants`, {
    role_assignments: places.map((p) => ({ role_id: role.id, scope_type: 'location', ...p })),
  });
  expect(given.status, JSON.stringify(given.body)).toBe(200);
  const answer = await postToken({ base }, tokenForm({ clientId: client.body.client_id, key }, clock.now()));
  expect(answer.status).toBe(200);
  const token = ((await answer.json()) as Json).access_token;
  return {
    id: client.body.id as string,
    call: caller((more) => ({ authorization: `Bearer ${token}`, ...more })),
  };
}
const feed = async (call: Call): Promise<string[]> => {
  const r = await call('GET', '/v1/changes?limit=200');
  expect(r.status).toBe(200);
  expect(r.body.next_cursor).toBeNull();
  return r.body.data.map((e: Json) => `${e.resource_type}/${e.id}`);
};
const endpoint = (clientId: string, name: string, types = ['contact']) => ({
  name,
  service_client_id: clientId,
  url: receiver.url,
  subscriptions: types.map((resource_type) => ({ resource_type, change_types: ['created', 'updated'] })),
});
/** one change of a Contact by the clinic, and everything the worker then sends */
async function rename(c: Clinic, contact: string) {
  receiver.hits.length = 0;
  const path = `/v1/contacts/${contact}`;
  const { etag } = await c.admin('GET', path);
  const r = await c.admin('PATCH', path, { name: `Sample Person ${++seq}` }, etag as string);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  await rig.number(c.tenant as never);
  await rig.drain('c');
  return receiver.hits;
}

describe('the ready role "Partner program"', () => {
  it('for the whole clinic: the client reads feed and records, keeps its own endpoint, gets a signed delivery, and changes nothing', async () => {
    const [a, b] = [await clinic(), await clinic()];
    const mine = await records(a, a.locations[0]);
    const theirs = await records(b, b.locations[0]);
    const company = await made(a.admin, '/v1/companies', { name: 'Sample Employer' });
    await rig.number(a.tenant as never);
    const partner = await connect(a, [{ scope_type: 'tenant' }]);

    const seen = await feed(partner.call);
    for (const k of kinds) {
      expect((await partner.call('GET', `${PATHS[k]}/${mine[k]}`)).status, k).toBe(200);
      expect(seen, k).toContain(`${k}/${mine[k]}`);
      // another clinic's record answers like one that does not exist
      const foreign = await partner.call('GET', `${PATHS[k]}/${theirs[k]}`);
      const unknown = await partner.call('GET', `${PATHS[k]}/${uuidv7()}`);
      expect([foreign.status, foreign.body.code], k).toEqual([404, unknown.body.code]);
      expect(seen, k).not.toContain(`${k}/${theirs[k]}`);
    }
    expect((await partner.call('GET', `/v1/companies/${company}`)).status).toBe(200);
    expect(seen).toContain(`company/${company}`);

    // the thread is there, the words are not
    const messages = await partner.call('GET', `/v1/conversations/${mine.conversation}/messages`);
    expect(messages.body.data).toHaveLength(1);
    expect(messages.body.data[0].has_body).toBe(true);
    expect(messages.body.data[0]).not.toHaveProperty('body');
    const staff = await a.admin('GET', `/v1/conversations/${mine.conversation}/messages`);
    expect(staff.body.data[0].body).toBe(TEXT); // so the text was there to be hidden

    // no write, with the right version in hand
    for (const [path, body] of [
      [`/v1/contacts/${mine.contact}`, { name: 'Changed' }],
      [`/v1/deals/${mine.deal}`, { amount_minor: 1 }],
      [`/v1/tasks/${mine.task}`, { title: 'Changed' }],
      [`/v1/conversations/${mine.conversation}`, { status: 'closed' }],
    ] as const) {
      const before = await a.admin('GET', path);
      expect((await partner.call('PATCH', path, body, before.etag as string)).status, path).toBe(403);
      expect((await a.admin('GET', path)).body, path).toEqual(before.body);
    }
    for (const [path, body] of [
      ['/v1/contacts', { name: 'New' }],
      ['/v1/companies', { name: 'New' }],
      [
        '/v1/inquiries',
        { contact_id: mine.contact, location_id: a.locations[0], source_category: 'website' },
      ],
      ['/v1/deals', { inquiry_id: mine.inquiry, amount_minor: 1, currency: 'AED' }],
      ['/v1/tasks', { title: 'New', contact_id: mine.contact }],
      [`/v1/conversations/${mine.conversation}/messages`, { direction: 'inbound', body: 'x' }],
    ] as const)
      expect((await partner.call('POST', path, body)).status, path).toBe(403);
    for (const path of [
      '/v1/roles',
      '/v1/service-clients',
      '/v1/members',
      '/v1/bookings?from=2026-12-01T00:00:00Z&to=2026-12-30T00:00:00Z',
    ])
      expect((await partner.call('GET', path)).status, path).toBe(403);

    // its own endpoint only: the clinic's other client is unknown to it
    const other = await connect(a, [{ scope_type: 'tenant' }]);
    expect((await partner.call('POST', '/v1/webhook-endpoints', endpoint(other.id, 'Not mine'))).status).toBe(
      404,
    );
    const saved = await partner.call('POST', '/v1/webhook-endpoints', endpoint(partner.id, 'Our copy'));
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const path = `/v1/webhook-endpoints/${saved.body.endpoint.id}`;
    expect((await partner.call('GET', path)).status).toBe(200);
    expect((await other.call('GET', path)).status).toBe(404);

    const hits = await rename(a, mine.contact);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.data).toMatchObject({ id: mine.contact, change_type: 'updated' });
    // checked as the partner does it, with the public key from the answer; a changed body fails
    const publicKey = JSON.stringify(saved.body).match(/whpk_[A-Za-z0-9+/=]+/)?.[0] as string;
    const verify = (text: string) =>
      new WebhookAsymmetric(saved.body.endpoint.id, [publicKey]).verify(text, hits[0]?.headers ?? {});
    vi.useFakeTimers({ toFake: ['Date'], now: clock.now() }); // the library compares with the receiver's time
    try {
      expect(verify(hits[0]?.body as string)).toMatchObject({ type: 'contact.updated' });
      expect(() => verify(`${hits[0]?.body} `)).toThrow();
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);

  // a Deal shows its amount and lost reason, a task its title and note, so the role opens neither
  it('nothing of Deals and tasks: 403, no feed entry, no webhook, and not even a count of what was not sent', async () => {
    const c = await clinic();
    const partner = await connect(c, [{ scope_type: 'tenant' }]);
    const saved = await partner.call(
      'POST',
      '/v1/webhook-endpoints',
      endpoint(partner.id, 'Our copy', ['contact', 'deal', 'task']),
    );
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    receiver.hits.length = 0;
    const mine = await records(c, c.locations[0]);

    for (const path of ['/v1/deals', `/v1/deals/${mine.deal}`, '/v1/tasks', `/v1/tasks/${mine.task}`])
      expect((await partner.call('GET', path)).status, path).toBe(403);
    const seen = await feed(partner.call);
    expect(seen).toContain(`contact/${mine.contact}`);
    expect(seen.filter((e) => /^(deal|task)\//.test(e))).toEqual([]);

    const base = `/v1/webhook-endpoints/${saved.body.endpoint.id}`;
    const counts = async (call: Call) => {
      const [health, list] = [await call('GET', `${base}/health`), await call('GET', `${base}/deliveries`)];
      expect([health.status, list.status]).toEqual([200, 200]);
      return { waiting: health.body.waiting, rows: list.body.data as Json[] };
    };
    // waiting: staff see all three, the client the Contact only
    const [staffWaits, waits] = [await counts(c.admin), await counts(partner.call)];
    expect([staffWaits.waiting, staffWaits.rows.length]).toEqual([3, 3]);
    expect([waits.waiting, waits.rows.length]).toEqual([1, 1]);
    // after the worker: one request, and what was dropped is not told
    await rig.drain('c');
    expect(receiver.hits.map((h) => JSON.parse(h.body).type)).toEqual(['contact.created']);
    const all = (await counts(c.admin)).rows;
    expect(all.map((d) => d.state).sort()).toEqual(['delivered', 'dropped', 'dropped']);
    expect((await counts(partner.call)).rows.map((d) => d.type)).toEqual(['contact.created']);
    const dropped = all.find((d) => d.state === 'dropped') as Json;
    expect((await c.admin('GET', `${base}/deliveries/${dropped.id}`)).status).toBe(200);
    expect((await partner.call('GET', `${base}/deliveries/${dropped.id}`)).status).toBe(404);
    expect((await partner.call('POST', `${base}/deliveries/${dropped.id}/replay`)).status).toBe(404);
  }, 60_000);

  it('for one Location: only its records, in the feed and in webhooks; staff add the endpoint', async () => {
    const c = await clinic();
    const [north, south] = c.locations;
    const inside = await records(c, north);
    const outside = await records(c, south);
    const company = await made(c.admin, '/v1/companies', { name: 'Sample Insurer' });
    await rig.number(c.tenant as never);
    const partner = await connect(c, [{ location_id: north }]);

    const seen = await feed(partner.call);
    for (const k of kinds) {
      expect((await partner.call('GET', `${PATHS[k]}/${inside[k]}`)).status, k).toBe(200);
      expect((await partner.call('GET', `${PATHS[k]}/${outside[k]}`)).status, k).toBe(404);
      expect(seen, k).toContain(`${k}/${inside[k]}`);
      expect(seen, k).not.toContain(`${k}/${outside[k]}`);
      const list = await partner.call('GET', PATHS[k]);
      expect(
        list.body.data.map((r: Json) => r.id),
        k,
      ).toEqual([inside[k]]);
    }
    // a Company belongs to the whole clinic: every holder of the right sees it
    expect(seen).toContain(`company/${company}`);

    // webhooks.manage counts for the whole clinic only
    const body = endpoint(partner.id, 'North copy');
    expect((await partner.call('POST', '/v1/webhook-endpoints', body)).status).toBe(403);
    expect((await c.admin('POST', '/v1/webhook-endpoints', body)).status).toBe(201);
    expect((await rename(c, outside.contact)).map((h) => h.data.id)).toEqual([]);
    expect((await rename(c, inside.contact)).map((h) => h.data.id)).toEqual([inside.contact]);
  }, 60_000);
});
