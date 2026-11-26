// M5-04 isolation audit, low items 4, 5 and 6, over HTTP on real PostgreSQL: the PATCH ETag differs between two
// connections with the same default Location; without the platform's Meta app the connect and reconnect routes answer
// the same 503 as a missing secret store and store nothing; and concurrent duplicates of one write (same key, same
// body) leave exactly one token in the secret store. Synthetic data only.
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildPermissionCatalogue } from '../src/app/compose.ts';
import { registerMetaPageRoutes } from '../src/modules/integration/meta-page-routes.ts';
import type { Pipeline, PipelineContext } from '../src/platform/http/auth.ts';
import type { ApiServer } from '../src/platform/http/server.ts';
import { addStaffMember, type IdentityKeys } from '../src/platform/identity/index.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import {
  type ApiHarness,
  type Captured,
  capture,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { testKeys } from './support/identity.ts';
import { makePageRig, type PageRig } from './support/leadads-page-rig.ts';

type Tenant = Awaited<ReturnType<typeof makeTenant>>;
// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

const BASE = '/v1/integrations/lead-ads/pages';
let t: TestDb;
let api: ApiHarness;
let noMeta: ApiHarness;
let keys: IdentityKeys;
let rig: PageRig;
let A: Tenant;
let admin: string;
const permissions = buildPermissionCatalogue();

beforeAll(async () => {
  t = await createTestDb();
  keys = testKeys();
  rig = makePageRig(t.db);
  rig.registerRequestKind();
  const configure = (metaReady?: boolean) => (server: ApiServer) =>
    registerMetaPageRoutes(server.app, server.pipeline, {
      clock: rig.clock,
      registry: rig.registry,
      secrets: rig.secrets,
      ...(metaReady === undefined ? {} : { metaReady }),
    });
  api = await startApi(t.db, rig.clock, { registry: rig.registry, permissions, configure: configure() });
  noMeta = await startApi(t.db, rig.clock, {
    registry: rig.registry,
    permissions,
    configure: configure(false),
  });
  A = await makeTenant(t.db, 'Meta Page Audit A', 'AE');
  const m = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: 'audit-admin@example.invalid' });
  admin = await makeSession(t.db, A.tenantId, m.membershipId, rig.clock.now(), [
    'integrations.view',
    'integrations.manage',
  ]);
}, 60_000);
afterAll(async () => {
  await api?.stop();
  await noMeta?.stop();
  await t?.dispose();
});

const call = (
  h: ApiHarness,
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Captured> =>
  capture(`${h.base}${path}`, {
    method,
    ...withSession(admin, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...extra,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const json = (c: Captured, status: number): Json => {
  expect(c.status, c.body).toBe(status);
  return JSON.parse(c.body);
};
let seq = 0;
const nextPage = () => `16980${String(++seq).padStart(2, '0')}`;
async function token(pageId: string): Promise<string> {
  const sim = rig.sim();
  sim.controls.addForm({ pageId, formId: `2${pageId}` });
  const value = `EAAaudit-synthetic-token-${++seq}-not-real`;
  rig.byToken.set(value, sim);
  return value;
}
async function connected(location: string): Promise<string> {
  const pageId = nextPage();
  const q = json(
    await call(api, 'POST', BASE, {
      page_id: pageId,
      page_name: 'Synthetic Audit Page',
      access_token: await token(pageId),
      default_location_id: location,
    }),
    202,
  );
  await rig.drain();
  return json(await call(api, 'GET', `${BASE}/requests/${q.id}`), 200).connection_id as string;
}
const etagOf = (c: Captured) => c.headers.find(([k]) => k === 'etag')?.[1];

describe('the PATCH ETag', () => {
  it('two connections with the same default Location have different ETags; a PATCH with the other one is 412', async () => {
    const one = await connected(A.locationIds[0] as string);
    const two = await connected(A.locationIds[0] as string);
    const e1 = etagOf(await call(api, 'GET', `${BASE}/${one}`));
    const e2 = etagOf(await call(api, 'GET', `${BASE}/${two}`));
    expect(e1).toMatch(/^"\d{1,9}"$/);
    expect(e2).toMatch(/^"\d{1,9}"$/);
    expect(e1).not.toBe(e2);
    const stale = await call(
      api,
      'PATCH',
      `${BASE}/${one}`,
      { default_location_id: null },
      { 'if-match': e2 as string },
    );
    expect(stale.status).toBe(412);
    const okay = await call(
      api,
      'PATCH',
      `${BASE}/${one}`,
      { default_location_id: null },
      { 'if-match': e1 as string },
    );
    expect(okay.status, okay.body).toBe(200);
    // the answer carries the new ETag, the one a GET gives now
    expect(etagOf(okay)).toBe(etagOf(await call(api, 'GET', `${BASE}/${one}`)));
    expect(etagOf(okay)).not.toBe(e1);
  });
});

describe('without the Meta app', () => {
  it('connect and reconnect answer 503 database_unavailable and store nothing; reads still work', async () => {
    const existing = await connected(A.locationIds[0] as string);
    const live = rig.secrets.live.size;
    const rows = async () =>
      (
        await t.db.withTenant(A.tenantId, (tx) =>
          tx.db.selectFrom('inbound.meta_page_request').select('id').execute(),
        )
      ).length;
    const before = await rows();
    const pageId = nextPage();
    const c = await call(noMeta, 'POST', BASE, {
      page_id: pageId,
      page_name: 'Synthetic Audit Page',
      access_token: await token(pageId),
    });
    expect({ status: c.status, code: JSON.parse(c.body).code }).toEqual({
      status: 503,
      code: 'database_unavailable',
    });
    const r = await call(noMeta, 'POST', `${BASE}/${existing}/reconnect`, {
      access_token: await token(pageId),
    });
    expect({ status: r.status, code: JSON.parse(r.body).code }).toEqual({
      status: 503,
      code: 'database_unavailable',
    });
    expect(rig.secrets.live.size).toBe(live);
    expect(await rows()).toBe(before);
    expect(json(await call(noMeta, 'GET', `${BASE}/${existing}`), 200).id).toBe(existing);
  });
});

describe('concurrent duplicates of one write', () => {
  it('the same key and body sent at once: one request, exactly one token left in the secret store', async () => {
    for (let round = 0; round < 5; round++) {
      const pageId = nextPage();
      const body = { page_id: pageId, page_name: 'Synthetic Audit Page', access_token: await token(pageId) };
      const key = uuidv7();
      const live = rig.secrets.live.size;
      const send = () =>
        capture(`${api.base}${BASE}`, {
          method: 'POST',
          ...withSession(admin, { 'content-type': 'application/json', 'idempotency-key': key }),
          body: JSON.stringify(body),
        });
      const results = await Promise.all([send(), send(), send()]);
      for (const r of results) expect([202, 409], r.body).toContain(r.status);
      expect(results.some((r) => r.status === 202)).toBe(true);
      const rows = await t.db.withTenant(A.tenantId, (tx) =>
        tx.db
          .selectFrom('inbound.meta_page_request')
          .select(['secret_ref'])
          .where('page_id', '=', pageId)
          .execute(),
      );
      expect(rows).toHaveLength(1);
      expect(rig.secrets.live.size, `round ${round}`).toBe(live + 1);
      expect(rig.secrets.live.has(rows[0]?.secret_ref as string)).toBe(true);
    }
    await rig.drain();
  });
});

describe('a retried write that ends as a replay', () => {
  it("removes every token this call stored: the committed request is another call's", async () => {
    // A stand-in pipeline: the handler runs once in a transaction that is rolled back (a serialization failure), then
    // the retry finds a concurrent duplicate committed and REPLAYS its answer, as withIdempotency does.
    const pipeline: Pipeline = {
      run: () => Promise.reject(new Error('not used')),
      runWrite: (async (_req: unknown, fn: (p: PipelineContext) => Promise<unknown>) => {
        await t.db
          .withTenant(A.tenantId, async (tx) => {
            await fn({
              tx,
              principal: { kind: 'service_client', id: uuidv7() },
              access: { require: async () => undefined },
            } as unknown as PipelineContext);
            throw new Error('synthetic serialization failure');
          })
          .catch(() => undefined);
        const at = rig.clock.now().toISOString();
        const body = {
          id: uuidv7(),
          kind: 'connect',
          connection_id: null,
          status: 'pending',
          error_code: null,
          created_at: at,
          updated_at: at,
          completed_at: null,
        };
        return { status: 202, body, replayed: true };
      }) as unknown as Pipeline['runWrite'],
    };
    const app = Fastify();
    registerMetaPageRoutes(app, pipeline, { clock: rig.clock, registry: rig.registry, secrets: rig.secrets });
    await app.ready();
    try {
      const live = rig.secrets.live.size;
      const pageId = nextPage();
      const res = await app.inject({
        method: 'POST',
        url: BASE,
        headers: { 'content-type': 'application/json', 'idempotency-key': uuidv7() },
        payload: { page_id: pageId, page_name: 'Synthetic Audit Page', access_token: await token(pageId) },
      });
      expect(res.statusCode).toBe(202);
      expect(res.headers['idempotent-replayed']).toBe('true');
      expect(rig.secrets.live.size).toBe(live);
    } finally {
      await app.close();
    }
  });
});
