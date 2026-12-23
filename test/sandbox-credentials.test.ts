// M12-19: a partner registers the SAME public key in its sandbox and in a clinic (PADR-044: credentials never cross). Each
// client still works in its own tenant only. Both tenants hold the same kind of made-up records, so a 404 is about the
// tenant and not about a missing record. Made-up records load only
// into a sandbox, so the clinic starts as one and gets its real kind with the triggers off. Synthetic data only.
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { composeApi } from '../src/app/compose.ts';
import { loadSandboxData } from '../src/app/sandbox-data.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { freezeTenant, offboardingStatus, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { createTestDb, makeSandbox, type TestDb } from './support/db.ts';
import { bearerCall, type Client, postToken, registerClient, tokenForm } from './support/service-client.ts';
import { makeKey, TOKEN_ENDPOINT_URL } from './support/service-client-keys.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
const key = makeKey('ES256');
const TYPES = {
  contacts: 'contact.contact',
  companies: 'company.company',
  inquiries: 'inquiry.inquiry',
  deals: 'deal.deal',
  tasks: 'task.task',
  bookings: 'platform.booking',
} as const;
const VIEW = Object.keys(TYPES).map((type) => `${type}.view`);

let t: TestDb;
let app: ReturnType<typeof composeApi>;
const api = { base: '' };
interface Side {
  tenantId: string;
  client: Client;
  ids: Record<keyof typeof TYPES, string>;
}
let clinic: Side;
let sandbox: Side;

async function side(name: string, kind: 'standard' | 'sandbox'): Promise<Side> {
  const tenant = await makeSandbox(t.db, name);
  const { tenantId } = tenant;
  await loadSandboxData(
    { db: t.db, clock },
    { tenantId, membershipId: tenant.adminMembershipId as string, currency: 'AED' },
  );
  if (kind === 'standard') {
    const root = await t.raw('postgres');
    await root.query("set session_replication_role = 'replica'");
    await root.query("update platform.tenant set kind = 'standard' where id = $1", [tenantId]);
  }
  const client = await registerClient(t.db, tenant, { key, permissions: VIEW });
  const ids = await t.db.withTenant(tenantId, async ({ db }) => {
    const out: Record<string, string> = {};
    for (const [type, table] of Object.entries(TYPES))
      out[type] = (
        await sql<{ id: string }>`select id from ${sql.table(table)} order by id limit 1`.execute(db)
      ).rows[0]?.id as string;
    return out as Side['ids'];
  });
  return { tenantId, client, ids };
}

beforeAll(async () => {
  t = await createTestDb();
  const platformKey = makeKey('ES256');
  const issuer = 'https://api.test.invalid';
  // the whole API, as main.ts composes it: every module's detail route is there
  app = composeApi({
    db: t.db,
    clock,
    config: {
      ...loadConfig({ NODE_ENV: 'test', CRM_DB_PASSWORD: 'unused', CRM_HTTP_PORT: '0' }),
      serviceTokens: {
        issuer,
        audience: issuer,
        endpointUrl: TOKEN_ENDPOINT_URL,
        signingKey: platformKey.privateJwk,
        signingKid: 'test-platform-key-1',
      },
    } as ReturnType<typeof loadConfig>,
    log: createLogger({ clock, destination: { write: () => true } as never }).with({
      tenantId: 'platform',
      correlationId: 'test',
    }),
  });
  api.base = `http://127.0.0.1:${await app.server.listen()}`;
  clinic = await side('Same key clinic', 'standard');
  sandbox = await side('Same key sandbox', 'sandbox');
}, 60_000);
afterAll(async () => {
  await app?.server.shutdown();
  await t?.dispose();
});

const mint = async (client: Client): Promise<string> => {
  const res = await postToken(api, tokenForm(client, clock.now()));
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
};

it('an assertion signed for one tenant’s client gives no token for the other’s, though the key is the same', async () => {
  for (const [from, to] of [
    [clinic, sandbox],
    [sandbox, clinic],
  ] as const) {
    expect(decodeJwt(await mint(from.client)).tenant_id).toBe(from.tenantId); // control
    const form = {
      ...tokenForm(from.client, clock.now()),
      client_id: to.client.clientId,
    };
    const res = await postToken(api, form);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: 'invalid_client' });
  }
});

it('each token reads its own records, and gets the answer of an unknown id for the other tenant’s', async () => {
  for (const [own, other] of [
    [clinic, sandbox],
    [sandbox, clinic],
  ] as const) {
    const token = await mint(own.client);
    for (const type of Object.keys(TYPES) as (keyof typeof TYPES)[]) {
      const get = async (id: string) => {
        const res = await bearerCall(api, token, 'GET', `/v1/${type}/${id}`);
        return { status: res.status, body: await res.text() };
      };
      expect((await get(own.ids[type])).status, `own ${type}`).toBe(200);
      const crossed = await get(other.ids[type]);
      expect(crossed.status, `other ${type}`).toBe(404);
      expect(crossed, type).toEqual(await get(uuidv7()));
    }
  }
});

// Last in this file: it ends the sandbox above. Owner decision 14 of M12: a reset is an offboarding and a new sandbox.
it('a reset: the old sandbox’s client is refused from the freeze, and the new one’s works with the same key', async () => {
  const actor = { tenantId: sandbox.tenantId, operator: 'ops.handle', ticket: 'OPS-1219', clock };
  await requestOffboarding(t.db, actor);
  await freezeTenant(t.db, actor);
  const old = await postToken(api, tokenForm(sandbox.client, clock.now()));
  expect(old.status).toBe(401);
  // the 30 days of an offboarding hold for a sandbox too
  expect(await offboardingStatus(t.db, sandbox.tenantId)).toMatchObject({ step: 2 });
  const next = await side('Same key sandbox 2', 'sandbox');
  const res = await bearerCall(api, await mint(next.client), 'GET', `/v1/contacts/${next.ids.contacts}`);
  expect(res.status).toBe(200);
  expect(decodeJwt(await mint(clinic.client)).tenant_id).toBe(clinic.tenantId);
});
