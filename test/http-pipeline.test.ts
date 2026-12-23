// S17-07: the /v1 request pipeline, problem details and the OpenAPI contract.
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../src/platform/db/index.ts';
import { isCredentialParam } from '../src/platform/http/auth.ts';
import { buildServer } from '../src/platform/http/index.ts';
import { PROBLEMS } from '../src/platform/http/problems.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { createLogger } from '../src/platform/log/index.ts';
import {
  type ApiHarness,
  capture,
  httpConfig,
  makeServiceClient,
  makeSession,
  stable,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

let t: TestDb;
let api: ApiHarness;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
let cookieA: string;

const spec = yaml.load(readFileSync('api/openapi.yaml', 'utf8')) as {
  components: { schemas: Record<string, Record<string, unknown>> };
};

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db);
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
  cookieA = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, api.clock.now());
  await makeServiceClient(t.db, A.tenantId, 'svc-a');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const get = (path: string, init?: RequestInit) => fetch(`${api.base}${path}`, init);
const asA = () => withSession(cookieA);

describe('contract', () => {
  const addFormats = addFormatsModule as unknown as typeof addFormatsModule.default;
  const ajv = addFormats(new Ajv2020({ strict: false }));
  const validate = (name: string, value: unknown) => {
    const schema = { ...spec.components.schemas[name], components: spec.components };
    return ajv.compile(schema)(value);
  };

  it('responses match the OpenAPI schemas', async () => {
    const list = await (await get('/v1/locations', asA())).json();
    expect(validate('LocationPage', list)).toBe(true);
    const one = await (await get(`/v1/locations/${A.locationIds[0]}`, asA())).json();
    expect(validate('Location', one)).toBe(true);
    expect(validate('Location', { id: 'x' })).toBe(false); // the validator can fail
    const problem = await (await get('/v1/locations')).json();
    expect(validate('Problem', problem)).toBe(true);
  });

  it('the registry and the Problem.code x-extensible-enum list the same codes', () => {
    const enumCodes = (
      spec.components.schemas.Problem as { properties: { code: { 'x-extensible-enum': string[] } } }
    ).properties.code['x-extensible-enum'];
    expect([...enumCodes].sort()).toEqual(Object.keys(PROBLEMS).sort());
  });

  // a reminder, not a proof: it sees that a test expects the code, not that the test reaches it over HTTP
  it('every problem code is expected by some test', () => {
    const tests = (readdirSync('test', { recursive: true }) as string[]).filter((f) =>
      f.endsWith('.test.ts'),
    );
    const text = tests
      .map((f) => readFileSync(`test/${f}`, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, ''))
      .join('\n');
    // `code: 'x'`, `toBe('x')`, `problem(res, 'x')`, `[409, 'x']`, or alone on the line of a longer call
    const expected = (code: string) =>
      new RegExp(`(code['"]?: |toBe\\(|toEqual\\(|toContain\\(|, |\\[|^\\s*)['"]${code}['"]`, 'm').test(text);
    expect(Object.keys(PROBLEMS).filter((code) => !expected(code))).toEqual([]);
  });

  it('no parameter of the contract has the name of a credential', () => {
    const names = new Set<string>();
    const walk = (n: unknown): void => {
      if (typeof n !== 'object' || n === null) return;
      const p = n as Record<string, unknown>;
      if (p.in === 'query' && typeof p.name === 'string') names.add(p.name);
      for (const v of Object.values(n)) walk(v);
    };
    walk(spec);
    expect(names.size).toBeGreaterThan(30);
    expect([...names].filter(isCredentialParam)).toEqual([]);
  });
});

describe('authentication', () => {
  it('a missing, malformed or unknown credential answers the same 401', async () => {
    const bad = [
      {},
      { headers: { cookie: '__Host-crm_session=garbage' } },
      { headers: { cookie: `__Host-crm_session=s1.${A.tenantId}.${'x'.repeat(43)}` } }, // right tenant, wrong secret
      { headers: { authorization: 'Bearer not.a.jwt' } },
      { headers: { authorization: 'Basic abc' } },
    ];
    const seen = await Promise.all(bad.map((i) => capture(`${api.base}/v1/locations`, i)));
    for (const r of seen) expect(r.status).toBe(401);
    expect(new Set(seen.map((r) => r.body)).size).toBe(1);
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
      type: 'about:blank',
      title: 'Authentication required',
      status: 401,
      code: 'unauthenticated',
    });
  });

  it('a session works; the idle and overall limits end it', async () => {
    const own = await startApi(new Database(t.config)); // its own clock and pools: moving time here must not age the other tests
    const T = await makeTenant(t.db, 'Tenant T');
    const mk = () => makeSession(t.db, T.tenantId, T.adminMembershipId as string, own.clock.now());
    const call = async (cookie: string) =>
      (await fetch(`${own.base}/v1/locations`, withSession(cookie))).status;

    const idle = await mk();
    expect(await call(idle)).toBe(200);
    own.clock.advance(61 * 60_000); // idle limit is 1 h
    expect(await call(idle)).toBe(401);

    const busy = await mk();
    let hours = 0;
    while ((await call(busy)) === 200 && hours < 30) {
      own.clock.advance(50 * 60_000); // active often enough never to be idle
      hours += 50 / 60;
    }
    expect(hours).toBeGreaterThan(23); // ended by the 24 h overall limit, not before
    expect(hours).toBeLessThan(25);
    await own.stop();
  });

  it('a removed Membership loses access at its next request', async () => {
    const T = await makeTenant(t.db, 'Tenant R');
    const cookie = await makeSession(t.db, T.tenantId, T.adminMembershipId as string, api.clock.now());
    expect((await get('/v1/locations', withSession(cookie))).status).toBe(200);
    await t.db.withTenant(T.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.membership')
        .set({ status: 'removed', removed_at: api.clock.now() })
        .where('id', '=', T.adminMembershipId as string)
        .execute();
    });
    expect((await get('/v1/locations', withSession(cookie))).status).toBe(401);
  });

  it('a bearer token works for an active client and stops when the client is disabled', async () => {
    const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-a' });
    const auth = { headers: { authorization: `Bearer ${token}` } };
    expect((await get('/v1/locations', auth)).status).toBe(200);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.service_client')
        .set({ status: 'disabled', disabled_at: api.clock.now() })
        .where('client_id', '=', 'svc-a')
        .execute();
    });
    expect((await get('/v1/locations', auth)).status).toBe(401); // effective at the next request
  });

  it('a token for another issuer, an unknown client, or another tenant is refused', async () => {
    await makeServiceClient(t.db, B.tenantId, 'svc-b');
    const wrongIssuer = await api.token({
      tenantId: B.tenantId,
      clientId: 'svc-b',
      issuer: 'https://evil.invalid',
    });
    const unknownClient = await api.token({ tenantId: B.tenantId, clientId: 'svc-a' }); // svc-a belongs to A
    const otherAudience = await api.token({
      tenantId: B.tenantId,
      clientId: 'svc-b',
      audience: 'another-service',
    });
    const expired = await api.token({ tenantId: B.tenantId, clientId: 'svc-b', ttlSeconds: -10 });
    for (const tok of [wrongIssuer, unknownClient, expired, otherAudience])
      expect((await get('/v1/locations', { headers: { authorization: `Bearer ${tok}` } })).status).toBe(401);
    const ok = await api.token({ tenantId: B.tenantId, clientId: 'svc-b' });
    const res = await get('/v1/locations', { headers: { authorization: `Bearer ${ok}` } });
    expect(res.status).toBe(200);
    const names = ((await res.json()) as { data: { name: string }[] }).data.map((l) => l.name);
    expect(names).toEqual(['Tenant B main']); // the token's tenant decides, nothing else
  });

  it('a suspended tenant answers 403 tenant_suspended', async () => {
    const T = await makeTenant(t.db, 'Tenant S');
    const cookie = await makeSession(t.db, T.tenantId, T.adminMembershipId as string, api.clock.now());
    const admin = await t.raw('postgres');
    await admin.query(`update platform.tenant set state = 'suspended' where id = $1`, [T.tenantId]);
    const res = await get('/v1/locations', withSession(cookie));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'tenant_suspended' });
  });
});

describe('credential failures look alike', () => {
  it('a cookie replayed through another tenant, an unknown tenant and a wrong secret give identical 401s', async () => {
    const secret = cookieA.split('.')[2] as string;
    const cases = [
      `s1.${B.tenantId}.${secret}`, // A's valid secret presented under B's tenant selector
      `s1.${uuidv7()}.${secret}`, // a tenant that does not exist
      `s1.${A.tenantId}.${'y'.repeat(43)}`, // right tenant, wrong secret
    ];
    const seen = await Promise.all(cases.map((c) => capture(`${api.base}/v1/locations`, withSession(c))));
    for (const r of seen) expect(r.status).toBe(401);
    expect(new Set(seen.map((r) => JSON.stringify(stable(r)))).size).toBe(1);
  });
});

describe('logging', () => {
  it('an unhandled error logs a code and the route template, never the URL, cookie or token', async () => {
    const lines: string[] = [];
    const log = createLogger({
      destination: {
        write: (l: string) => {
          lines.push(l);
          return true;
        },
      } as never,
    }).with({
      tenantId: 'platform',
      correlationId: 'test',
    });
    const server = buildServer({ db: new Database(t.config), config: httpConfig, log });
    server.app.get('/v1/boom', async () => {
      throw new Error('secret-detail Jane Doe');
    });
    const port = await server.listen();
    const res = await fetch(`http://127.0.0.1:${port}/v1/boom?name=JaneDoe`, {
      headers: { cookie: '__Host-crm_session=cookie-secret', authorization: 'Bearer token-secret' },
    });
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ code: 'internal_error' });
    expect(body).not.toContain('secret-detail');
    const out = lines.join('');
    expect(out).toContain('http.unhandled_error');
    for (const s of ['JaneDoe', 'Jane Doe', 'secret-detail', 'cookie-secret', 'token-secret'])
      expect(out).not.toContain(s);
    await server.shutdown();
  });
});

describe('request rules', () => {
  it('credentials in the query string are a 400, with or without a valid header', async () => {
    for (const q of ['access_token=abc', 'token=abc', 'crm_session=x', '__Host-crm_session=x', 'API_KEY=x']) {
      const res = await get(`/v1/locations?${q}`, asA());
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'credentials_in_query' });
    }
  });

  it('a token or key in the query string is a 400 under each known name, and its value is in no answer and no log line', async () => {
    const lines: string[] = [];
    const destination = { write: (l: string) => lines.push(l) > 0 } as never;
    const log = createLogger({ level: 'debug', destination }).with({
      tenantId: 'platform',
      correlationId: 'test',
    });
    const server = buildServer({ db: new Database(t.config), config: httpConfig, log });
    server.app.get('/v1/here', async () => ({ ok: true }));
    server.app.post('/v1/here', async () => ({ ok: true }));
    const base = `http://127.0.0.1:${await server.listen()}`;
    const value = 'synthetic-credential-value-0001';
    const names = [
      ...[
        'access_token',
        'accessToken',
        'refresh_token',
        'token',
        'key',
        'api_key',
        'X-API-Key',
        'client.secret',
      ],
      ...['auth', 'sig', 'signature', 'client_assertion', 'jwt', 'password'],
    ];
    const calls = names.flatMap((n) => [
      { method: 'GET', url: `/v1/here?${n}=${value}` },
      { method: 'POST', url: `/v1/here?a=1&${n}=${value}` },
      { method: 'GET', url: `/v1/no-such-route?${n}=${value}` },
      { method: 'GET', url: `/%761/here?${n}=${value}` },
      {
        method: 'GET',
        url: `/v1/here?${n.replace(/[ae]/, (c) => `%${c.charCodeAt(0).toString(16)}`)}=${value}`,
      },
    ]);
    for (const { method, url } of calls) {
      const res = await fetch(`${base}${url}`, { method });
      const body = await res.text();
      expect(res.status, `${method} ${url}`).toBe(400);
      expect(JSON.parse(body)).toMatchObject({ code: 'credentials_in_query' });
      expect(body).not.toContain(value);
    }
    for (const fine of ['a', 'monkey', 'token_count', 'author'])
      expect((await fetch(`${base}/v1/here?${fine}=1`)).status, fine).toBe(200);
    await server.shutdown();
    expect(lines.join('')).toContain('http.shutdown_started'); // the log is the one the server writes to
    expect(lines.join('')).not.toContain(value);
  });

  it('a tenant header that disagrees with the credential is a 400; one that agrees is ignored', async () => {
    const res = await get('/v1/locations', withSession(cookieA, { 'x-tenant-id': B.tenantId }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'tenant_mismatch' });
    expect((await get('/v1/locations', withSession(cookieA, { 'x-tenant-id': A.tenantId }))).status).toBe(
      200,
    );
  });

  it('every response carries a correlation id header and problems are problem+json without internals', async () => {
    const res = await get('/v1/nothing-here', asA());
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(res.headers.get('x-correlation-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('validation errors name fields from the schema, never what the caller sent', async () => {
    const res = await get('/v1/locations?limit=0&Jane%20Doe=1', asA());
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).not.toContain('Jane');
    expect(JSON.parse(text)).toMatchObject({ code: 'bad_request' });
    const badCursor = await get('/v1/locations?cursor=not-a-cursor', asA());
    expect(badCursor.status).toBe(400);
  });

  it('lists with cursor pagination', async () => {
    const first = (await (await get('/v1/locations?limit=1', asA())).json()) as {
      data: unknown[];
      next_cursor: string | null;
    };
    expect(first.data).toHaveLength(1);
    expect(first.next_cursor).toBeNull(); // tenant A has one Location
  });
});
