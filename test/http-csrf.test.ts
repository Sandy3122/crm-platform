// UI0-09 step 0: the anti-CSRF token on cookie-authenticated state changes (PADR-039 Stage 06), the __Host-
// cookie prefix and GET /v1/auth/session ("am I signed in?" for the staff client).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { createEmailCodeProvider, type IdentityKeys } from '../src/platform/identity/index.ts';
import {
  endMaintenance,
  reactivate,
  setClinicPhone,
  startMaintenance,
  suspend,
} from '../src/platform/tenancy/lifecycle.ts';
import { WorkRegistry } from '../src/platform/work/index.ts';
import { type ApiHarness, csrfOf, makeServiceClient, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { addStaffMember, cookieFrom, OutboxMailer, testKeys } from './support/identity.ts';

let t: TestDb;
let api: ApiHarness;
let mail: OutboxMailer;
let keys: IdentityKeys;
let writes = 0;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;

const DANA = 'dana.csrf@example.invalid'; // member of both tenants

beforeAll(async () => {
  t = await createTestDb();
  mail = new OutboxMailer();
  keys = testKeys();
  const clock = new TestClock();
  const identity = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
  api = await startApi(t.db, clock, {
    identity,
    configure: (server) => {
      server.app.post('/v1/test-csrf-writes', async (req, reply) => {
        const out = await server.pipeline.runWrite(req, async () => {
          writes++;
          return { status: 201, body: {} };
        });
        return reply.code(out.status).send(out.body);
      });
    },
  });
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
  await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: DANA });
  await addStaffMember(t.db, keys, { tenantId: B.tenantId, email: DANA });
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

const json = { 'content-type': 'application/json' };
const raw = (path: string, headers: Record<string, string>, body: unknown = {}) =>
  fetch(`${api.base}${path}`, {
    method: 'POST',
    headers: { ...json, ...headers },
    body: JSON.stringify(body),
  });
// a new staff member per sign-in: one address may ask for only 5 codes in 15 minutes
let seq = 0;
async function newMember(tenantId: string): Promise<string> {
  const email = `staff${++seq}.csrf@example.invalid`;
  await addStaffMember(t.db, keys, { tenantId, email });
  return email;
}

const readSession = (cookie: string) => fetch(`${api.base}/v1/auth/session`, { headers: { cookie } });

async function signIn(email: string, tenantId?: string): Promise<{ cookie: string; res: Response }> {
  await raw('/v1/auth/code', {}, { email });
  const res = await raw(
    '/v1/auth/session',
    {},
    { email, code: mail.codeFor(email), ...(tenantId ? { tenant_id: tenantId } : {}) },
  );
  return { cookie: cookieFrom(res), res };
}

describe('session cookie', () => {
  it('uses the __Host- prefix: Secure, Path=/ and no Domain', async () => {
    const { res } = await signIn(await newMember(A.tenantId));
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toMatch(/^__Host-crm_session=s1\./);
    expect(set).toMatch(/; Secure/);
    expect(set).toMatch(/; Path=\//);
    expect(set).not.toMatch(/Domain=/i);
  });

  it('the old cookie name is no longer read', async () => {
    const { cookie } = await signIn(await newMember(A.tenantId));
    const old = cookie.replace('__Host-crm_session=', 'crm_session=');
    expect((await readSession(old)).status).toBe(401);
  });
});

describe('CSRF token', () => {
  it('sign-in returns the token of the new session', async () => {
    const { cookie, res } = await signIn(await newMember(A.tenantId));
    const body = (await res.json()) as { csrf_token: string };
    expect(body.csrf_token).toBe(csrfOf(cookie));
    expect(body.csrf_token).not.toContain(cookie.slice(cookie.lastIndexOf('.') + 1)); // not the secret itself
  });

  it('a cookie write without the token, or with a wrong one, is 403 csrf_token_invalid and runs nothing', async () => {
    const { cookie } = await signIn(await newMember(A.tenantId));
    const other = (await signIn(await newMember(B.tenantId))).cookie; // a real token, but of another session in another tenant
    const before = writes;
    for (const token of [undefined, '', 'x'.repeat(43), csrfOf(other)]) {
      const res = await raw('/v1/test-csrf-writes', {
        cookie,
        'idempotency-key': `csrf-${token ?? 'none'}`,
        ...(token === undefined ? {} : { 'x-csrf-token': token }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as { code: string }).code).toBe('csrf_token_invalid');
    }
    expect(writes).toBe(before);
    const ok = await raw('/v1/test-csrf-writes', {
      cookie,
      'idempotency-key': 'csrf-ok',
      'x-csrf-token': csrfOf(cookie),
    });
    expect(ok.status).toBe(201);
    expect(writes).toBe(before + 1);
  });

  it('logout without the token is refused and the session lives on', async () => {
    const { cookie } = await signIn(await newMember(A.tenantId));
    expect((await raw('/v1/auth/logout', { cookie })).status).toBe(403);
    expect((await readSession(cookie)).status).toBe(200);
    expect((await raw('/v1/auth/logout', { cookie, 'x-csrf-token': csrfOf(cookie) })).status).toBe(204);
    expect((await readSession(cookie)).status).toBe(401);
  });

  it('reads need no token', async () => {
    const { cookie } = await signIn(await newMember(A.tenantId));
    expect((await fetch(`${api.base}/v1/locations`, { headers: { cookie } })).status).toBe(200);
  });

  it('a bearer-token write needs no token (a browser cannot attach the header by itself)', async () => {
    await makeServiceClient(t.db, A.tenantId, 'svc-csrf');
    const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-csrf' });
    const res = await raw('/v1/test-csrf-writes', {
      authorization: `Bearer ${token}`,
      'idempotency-key': 'csrf-bearer',
    });
    expect(res.status).toBe(201);
  });

  it('a tenant switch gives a new token; the old token does not work with the new session', async () => {
    const first = await signIn(DANA, A.tenantId);
    const sw = await raw(
      '/v1/auth/switch',
      { cookie: first.cookie, 'x-csrf-token': csrfOf(first.cookie) },
      { tenant_id: B.tenantId },
    );
    expect(sw.status).toBe(200);
    const body = (await sw.json()) as { csrf_token: string; tenant_id: string };
    const next = cookieFrom(sw);
    expect(body.tenant_id).toBe(B.tenantId);
    expect(body.csrf_token).toBe(csrfOf(next));
    expect(body.csrf_token).not.toBe(csrfOf(first.cookie));
    const stale = await raw('/v1/auth/logout', { cookie: next, 'x-csrf-token': csrfOf(first.cookie) });
    expect(stale.status).toBe(403);
  });
});

describe('GET /v1/auth/session', () => {
  it('answers with the tenant, the overall expiry and the token, and nothing personal', async () => {
    const { cookie, res } = await signIn(await newMember(A.tenantId));
    const started = (await res.json()) as { expires_at: string };
    const r = await readSession(cookie);
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = (await r.json()) as Record<string, string>;
    // the caller's own Membership id (an id, never a name or an address) is there for "assign to me"
    expect(Object.keys(body).sort()).toEqual(['csrf_token', 'expires_at', 'membership_id', 'tenant_id']);
    expect(body.membership_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(body.tenant_id).toBe(A.tenantId);
    expect(body.expires_at).toBe(started.expires_at);
    expect(body.csrf_token).toBe(csrfOf(cookie));
    expect(JSON.stringify(body)).not.toMatch(/example\.invalid|s1\./);
  });

  it('is 401 without a session and with a wrong one', async () => {
    expect((await fetch(`${api.base}/v1/auth/session`)).status).toBe(401);
    expect((await readSession(`__Host-crm_session=s1.${A.tenantId}.${'x'.repeat(43)}`)).status).toBe(401);
  });

  it('a bearer token gets 403: it is for staff sessions only', async () => {
    await makeServiceClient(t.db, B.tenantId, 'svc-csrf-b');
    const token = await api.token({ tenantId: B.tenantId, clientId: 'svc-csrf-b' });
    const r = await fetch(`${api.base}/v1/auth/session`, { headers: { authorization: `Bearer ${token}` } });
    expect(r.status).toBe(403);
  });
});

describe('GET /v1/auth/session/standing (M11-16)', () => {
  it('shows the own tenant as active/normal, suspended/normal and active/maintenance to a non-admin; the other tenant stays active; bearer 403', async () => {
    const W = await makeTenant(t.db, 'Tenant standing', 'AE');
    // a plain Membership (not admin tier): every member may read the standing, also while suspended
    const cookie = await signIn(await newMember(W.tenantId));
    const other = await signIn(await newMember(B.tenantId));
    const standing = async (c: string) => {
      const r = await fetch(`${api.base}/v1/auth/session/standing`, { headers: { cookie: c } });
      expect(r.status).toBe(200);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const b = (await r.json()) as Record<string, string>;
      expect(Object.keys(b).sort()).toEqual(['tenant_kind', 'tenant_mode', 'tenant_state']); // three codes, nothing else
      expect(b.tenant_kind).toBe('standard'); // M12-19
      return `${b.tenant_state}/${b.tenant_mode}`;
    };
    const ops = {
      tenantId: W.tenantId,
      operator: 'ops.handle',
      ticket: 'OPS-1616',
      registry: new WorkRegistry(),
    };
    await setClinicPhone(t.db, { ...ops, phone: '+971500001616', confirm: true });

    expect(await standing(cookie.cookie)).toBe('active/normal');
    await suspend(t.db, { ...ops, reason: 'non_payment' });
    expect(await standing(cookie.cookie)).toBe('suspended/normal');
    expect(await standing(other.cookie)).toBe('active/normal');
    await reactivate(t.db, { ...ops, reason: 'paid' });
    await startMaintenance(t.db, { ...ops, reason: 'restore' });
    expect(await standing(cookie.cookie)).toBe('active/maintenance');
    expect(await standing(other.cookie)).toBe('active/normal');
    await endMaintenance(t.db, { ...ops, reason: 'restore' });
    expect(await standing(cookie.cookie)).toBe('active/normal');

    await makeServiceClient(t.db, B.tenantId, 'svc-standing-b');
    const token = await api.token({ tenantId: B.tenantId, clientId: 'svc-standing-b' });
    const r = await fetch(`${api.base}/v1/auth/session/standing`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(r.status).toBe(403);
    expect((await fetch(`${api.base}/v1/auth/session/standing`)).status).toBe(401);
  });
});

/** "/v1/x (POST, GET)" lines of Fastify's route tree, children indented under their parent, as [method, path]. */
function writeRoutes(tree: string): [string, string][] {
  const stack: string[] = [];
  const out: [string, string][] = [];
  for (const line of tree.split('\n')) {
    const m = /^([│ ]*)[├└]── (\S+) \(([A-Z, ]+)\)$/.exec(line);
    if (!m?.[2] || !m[3]) continue;
    const depth = (m[1] ?? '').length / 4;
    stack.length = depth;
    stack.push(m[2]);
    const path = stack.join('');
    for (const method of m[3].split(', '))
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) out.push([method, path]);
  }
  return out;
}

describe('every cookie write needs the token', () => {
  // the only writes that take no session; the sign-in routes are guarded by requireJson instead. The token endpoint
  // (M10-05) is machine to machine: it reads a signed assertion from the form body and never a cookie, so a CSRF check
  // there would protect nothing
  const UNAUTHENTICATED = new Set(['POST /v1/auth/code', 'POST /v1/auth/session', 'POST /v1/oauth/token']);

  it('walks every registered /v1 write route: a valid cookie without the token is 403 csrf_token_invalid', async () => {
    const { cookie } = await signIn(await newMember(A.tenantId));
    const routes = writeRoutes(api.server.app.printRoutes({ commonPrefix: false }))
      .filter(([, path]) => path.startsWith('/v1/'))
      .filter(([method, path]) => !UNAUTHENTICATED.has(`${method} ${path}`));
    expect(routes.map(([m, p]) => `${m} ${p}`)).toEqual(
      expect.arrayContaining(['POST /v1/auth/logout', 'POST /v1/auth/switch', 'POST /v1/test-csrf-writes']),
    );
    for (const [method, path] of routes) {
      const url = path.replace(/:[A-Za-z_]+/g, A.tenantId); // any uuid: the check runs before the record is read
      const res = await fetch(`${api.base}${url}`, {
        method,
        headers: { ...json, cookie, 'idempotency-key': `walk-${method}-${path}` },
        body: JSON.stringify({ tenant_id: B.tenantId }),
      });
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`);
      expect(((await res.json()) as { code: string }).code).toBe('csrf_token_invalid');
    }
    expect((await readSession(cookie)).status).toBe(200); // the switch did not happen
  });
});

describe('login CSRF', () => {
  it('sign-in and code requests refuse form and text bodies and set no cookie', async () => {
    const email = await newMember(A.tenantId);
    await raw('/v1/auth/code', {}, { email });
    const code = mail.codeFor(email);
    const sent = mail.sent.length;
    const bodies: [string, string][] = [
      ['text/plain', JSON.stringify({ email, code })],
      ['application/x-www-form-urlencoded', new URLSearchParams({ email, code }).toString()],
      [
        'multipart/form-data; boundary=x',
        `--x\r\nContent-Disposition: form-data; name="email"\r\n\r\n${email}\r\n--x--`,
      ],
    ];
    for (const path of ['/v1/auth/session', '/v1/auth/code']) {
      for (const [type, body] of bodies) {
        const res = await fetch(`${api.base}${path}`, {
          method: 'POST',
          headers: { 'content-type': type },
          body,
        });
        expect(`${path} ${type} ${res.status >= 400 && res.status < 500}`).toBe(`${path} ${type} true`);
        expect(res.headers.get('set-cookie')).toBeNull();
      }
    }
    expect(mail.sent.length).toBe(sent); // no code mailed by a cross-site form
    expect((await raw('/v1/auth/session', {}, { email, code })).status).toBe(201); // the code was not used up
  });

  it('a text/plain body that is valid JSON is refused by the content-type check itself', async () => {
    const email = await newMember(A.tenantId);
    const res = await fetch(`${api.base}/v1/auth/code`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ email }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errors: { field: string; code: string }[] };
    expect(body.errors).toEqual([{ field: 'content-type', code: 'json_required' }]);
  });
});
