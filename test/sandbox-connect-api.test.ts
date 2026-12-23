// M12-19: every route that connects Unite, WhatsApp or Meta refuses in a partner's sandbox, before a credential is stored and
// with nothing written; the same request works in a clinic. No call leaves the machine. Synthetic data only.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildPermissionCatalogue, composeRuntime } from '../src/app/compose.ts';
import {
  registerIntegrationRoutes,
  registerWhatsAppSettingsRoutes,
} from '../src/modules/integration/index.ts';
import { registerMetaPageRoutes } from '../src/modules/integration/meta-page-routes.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { registerPageRequestKinds } from '../src/platform/leadads/index.ts';
import { InMemorySecretStore } from '../src/platform/secrets/index.ts';
import { type ApiHarness, capture, makeSession, startApi, withSession } from './support/api.ts';
import { createTestDb, makeSandbox, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';

const clock = new TestClock('2026-12-23T08:00:00Z');
class CountingSecrets extends InMemorySecretStore {
  writes = 0;
  override put(...a: Parameters<InMemorySecretStore['put']>) {
    this.writes++;
    return super.put(...a);
  }
  override rotate(...a: Parameters<InMemorySecretStore['rotate']>) {
    this.writes++;
    return super.rotate(...a);
  }
}
const secrets = new CountingSecrets();
let t: TestDb;
let api: ApiHarness;
let clinic: { tenantId: string; admin: string };
let sandbox: { tenantId: string; admin: string; viewer: string };

beforeAll(async () => {
  t = await createTestDb();
  const keys = testKeys();
  const { registry, bus } = composeRuntime(t.db, clock);
  registerPageRequestKinds(registry, {
    db: t.db,
    clock,
    registry,
    secrets,
    openChannel: () => {
      throw new Error('no channel in this test');
    },
  } as unknown as Parameters<typeof registerPageRequestKinds>[1]);
  api = await startApi(t.db, clock, {
    registry,
    permissions: buildPermissionCatalogue(),
    configure: ({ app, pipeline }) => {
      registerIntegrationRoutes(app, pipeline, { clock, registry, secrets, bus });
      registerWhatsAppSettingsRoutes(app, pipeline, {
        clock,
        registry,
        secrets,
        publicBaseUrl: 'https://crm.example.invalid',
      });
      registerMetaPageRoutes(app, pipeline, { clock, registry, secrets });
    },
  });
  const session = async (tenantId: string, email: string, perms: string[]) => {
    const m = await addStaffMember(t.db, keys, { tenantId, email });
    return makeSession(t.db, tenantId, m.membershipId, clock.now(), perms);
  };
  const ALL = ['integrations.view', 'integrations.manage'];
  const c = (await makeTenant(t.db, 'Connect clinic')).tenantId;
  const s = (await makeSandbox(t.db, 'Connect sandbox')).tenantId;
  clinic = { tenantId: c, admin: await session(c, 'clinic@example.invalid', ALL) };
  sandbox = {
    tenantId: s,
    admin: await session(s, 'partner@example.invalid', ALL),
    viewer: await session(s, 'viewer@example.invalid', ['integrations.view']),
  };
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const post = (cookie: string, path: string, body?: unknown) =>
  capture(`${api.base}/v1/integrations/${path}`, {
    method: 'POST',
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'idempotency-key': uuidv7(),
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const id = uuidv7();
const CONNECT: [string, unknown, number][] = [
  ['unite/connections', { name: 'Unite', environment: 'sandbox', app_id: 'a', app_key: 'k' }, 201],
  [
    'whatsapp/connections',
    { account_id: 'acc', channel_id: 'chan', api_key: 'k', api_secret: 's', display_phone: '+12025550100' },
    202,
  ],
  ['lead-ads/pages', { page_id: '18002', page_name: 'Synthetic', access_token: 'synthetic-token-0001' }, 202],
];
const CHANGE: [string, unknown?][] = [
  [`unite/connections/${id}/credentials`, { app_id: 'a', app_key: 'k' }],
  [`unite/connections/${id}/bind`, { location_id: id, external_clinic_id: '1' }],
  [`whatsapp/connections/${id}/rotate-token`],
  [`lead-ads/pages/${id}/reconnect`, { access_token: 'synthetic-token-0002' }],
];

it('a sandbox: every connect route answers 400 sandbox_tenant, stores no credential and writes no row', async () => {
  for (const [path, body] of [...CONNECT, ...CHANGE]) {
    const r = await post(sandbox.admin, path, body);
    expect(r.status, path).toBe(400);
    expect(JSON.parse(r.body), path).toMatchObject({
      code: 'bad_request',
      errors: [{ field: 'connection', code: 'sandbox_tenant' }],
    });
    // the permission is asked first: without it the answer says nothing about the tenant
    expect((await post(sandbox.viewer, path, body)).status, path).toBe(403);
  }
  expect(secrets.writes).toBe(0);
  const rows = await t.db.withTenant(sandbox.tenantId, async (tx) =>
    (
      await sql<{ n: number }>`select (select count(*) from platform.unite_connection)
        + (select count(*) from inbound.connection_request) + (select count(*) from inbound.meta_page_request)
        + (select count(*) from platform.work_item where kind ~ 'unite|request') as n`.execute(tx.db)
    ).rows.map((r) => Number(r.n)),
  );
  expect(rows).toEqual([0]);
});

it('a clinic: the same three connects are taken, each with its credential stored', async () => {
  for (const [path, body, status] of CONNECT) {
    const r = await post(clinic.admin, path, body);
    expect(r.status, `${path} ${r.body}`).toBe(status);
  }
  expect(secrets.writes).toBe(3);
  for (const [path, body] of CHANGE) expect((await post(clinic.admin, path, body)).status, path).toBe(404);
});
