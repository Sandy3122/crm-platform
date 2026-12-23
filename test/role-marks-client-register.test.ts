// M12-25b: what the settings screen needs from the API to register a service client and give it a role.
// (a) `GET /v1/roles` marks each role `for_programs` and `client_allowed`, and the marks agree with what the grants route
//     really accepts, so the screen never offers a role the API refuses and never offers the program role to a person.
// (b) The screen's own calls: the client is made with its public key (a repeat with the same key is the same client, a
//     private key is refused and stores nothing), then the role is given in a second call. If that call is lost the
//     client stays without a role and has no access; giving the role again (the same call) opens it.
// Real PostgreSQL and the real composed API. Synthetic data only.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { webhookRig } from './support/webhook-rig.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
let t: TestDb;
let server: ApiServer;
let base: string;
let dir: string;
let seq = 0;

beforeAll(async () => {
  t = await createTestDb({ appPoolSize: 4 });
  const rig = webhookRig(t, clock, []);
  dir = mkdtempSync(join(tmpdir(), 'crm-role-marks-'));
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
      serviceTokens: {
        issuer: 'https://id.test.invalid',
        audience: 'crm-api',
        endpointUrl: TOKEN_ENDPOINT_URL,
        signingKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
          format: 'jwk',
        }) as never,
        signingKid: 'role-marks-key-1',
      },
    },
    secrets: rig.secrets,
    mailer: { send: async () => undefined } as never,
    identity: {} as never,
    signup: {} as never,
  }).server;
  base = `http://127.0.0.1:${await server.listen()}`;
}, 90_000);
afterAll(async () => {
  await server?.shutdown();
  await t?.dispose();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Call = (
  method: string,
  path: string,
  body?: unknown,
  extra?: Record<string, string>,
) => Promise<{ status: number; body: Json }>;
const caller =
  (credential: (more: Record<string, string>) => Record<string, string>): Call =>
  async (method, path, body, extra = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: credential({
        ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      }),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

/** A clinic as provisioning makes it, its administrator signed in with a fresh second factor. */
async function clinic() {
  const tenant = await provisionTenantWithAdmin(
    t.db,
    {
      name: `Role marks ${++seq}`,
      countryCode: 'AE',
      locations: [{ name: 'North', ...UAE_LOCATION }],
      firstAdmin: { issuer: 'https://id.test.invalid/realms/crm', subject: `role-marks-${seq}` },
    },
    clock,
  );
  const cookie = await makeSession(
    t.db,
    tenant.tenantId,
    tenant.adminMembershipId as string,
    clock.now(),
    [],
  );
  await makeCookieSecondFactorFresh(t, cookie, clock.now());
  return {
    owner: tenant.adminMembershipId as string,
    location: (tenant.locationIds as string[])[0] as string,
    admin: caller((more) => withSession(cookie, more).headers),
  };
}

const newClient = (c: Awaited<ReturnType<typeof clinic>>, key = makeKey('ES256'), extra = {}) =>
  c.admin(
    'POST',
    '/v1/service-clients',
    {
      name: 'Sample lab system',
      purpose: 'Keeps a copy of our records',
      owner_membership_id: c.owner,
      public_jwk: key.publicJwk,
    },
    extra,
  );

describe('the screen registers a client and gives it a role (M12-25b)', () => {
  it('the role marks agree with what the grants route accepts: only the program role is for programs, only allowed roles are accepted', async () => {
    const c = await clinic();
    const roles = (await c.admin('GET', '/v1/roles')).body.data as Json[];
    const byName = new Map(roles.map((r) => [r.name as string, r]));
    expect(byName.get('Partner program')).toMatchObject({ for_programs: true, client_allowed: true });
    expect(byName.get('Tenant admin')).toMatchObject({ for_programs: false, client_allowed: false });
    expect(byName.get('Doctor')).toMatchObject({ for_programs: false, client_allowed: false }); // holds a tier switch
    expect(roles.filter((r) => r.for_programs).map((r) => r.name)).toEqual(['Partner program']);

    // the marks are not a copy of the rules: every role is tried on a real client, and the answer is the mark
    const client = await newClient(c);
    expect(client.status, JSON.stringify(client.body)).toBe(201);
    for (const r of roles) {
      const put = await c.admin('PUT', `/v1/service-clients/${client.body.id}/grants`, {
        role_assignments: [{ role_id: r.id, scope_type: 'tenant' }],
      });
      expect(put.status === 200, `${r.name}: ${put.status}`).toBe(r.client_allowed);
    }
  });

  it("the screen's calls: a repeat is the same client, a private key is refused and stored nowhere, and a client without its role has no access until the role call is repeated", async () => {
    const c = await clinic();
    const key = makeKey('ES256');
    const idem = { 'idempotency-key': uuidv7() };
    const first = await newClient(c, key, idem);
    const again = await newClient(c, key, idem);
    expect(first.status).toBe(201);
    expect(again.body.id).toBe(first.body.id);
    expect((await c.admin('GET', '/v1/service-clients')).body.data).toHaveLength(1);

    const priv = await c.admin('POST', '/v1/service-clients', {
      name: 'Sample private',
      purpose: 'A private key must never be stored',
      owner_membership_id: c.owner,
      public_jwk: { ...key.publicJwk, d: 'AAAA' },
    });
    expect(priv.status).toBe(400);
    expect((await c.admin('GET', '/v1/service-clients')).body.data).toHaveLength(1);

    // the second call never happened: the client exists, holds nothing, and its token reads nothing
    const token = async () => {
      const answer = await postToken(
        { base },
        tokenForm({ clientId: first.body.client_id, key }, clock.now()),
      );
      expect(answer.status).toBe(200);
      const access = ((await answer.json()) as Json).access_token as string;
      return caller((more) => ({ authorization: `Bearer ${access}`, ...more }));
    };
    expect((await c.admin('GET', `/v1/service-clients/${first.body.id}/grants`)).body.data).toEqual([]);
    expect((await (await token())('GET', '/v1/contacts')).status).toBe(403);

    // the screen repeats the role call (the same body, a new key for it): the role is there and the client reads
    const role = ((await c.admin('GET', '/v1/roles')).body.data as Json[]).find(
      (r) => r.name === 'Partner program',
    );
    const body = {
      role_assignments: [{ role_id: role?.id, scope_type: 'location', location_id: c.location }],
    };
    expect((await c.admin('PUT', `/v1/service-clients/${first.body.id}/grants`, body)).status).toBe(200);
    expect((await c.admin('PUT', `/v1/service-clients/${first.body.id}/grants`, body)).status).toBe(200);
    expect((await (await token())('GET', '/v1/contacts')).status).toBe(200);
  });
});
