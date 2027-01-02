// M17-16/17 proof (05f section 49 point 4, PADR-102 point 11): a session opened by the hand-off - a founder look or a support
// access the business approved - only reads. Over EVERY route of the composed API, as Fastify registered it (not a list kept
// by hand, so a new write route is covered the day it is added):
//   - every /v1 route other than reads (GET/HEAD) and the read-only POSTs that write nothing answers 403 operator_read_only to a
//     look session and to a support session; so do the export and download routes and the audited held search;
//   - a look reads customers and message lists (05f section 53); a support view is refused them (403 forbidden), so widening
//     the look template to support access fails here;
//   - an operator Membership's ordinary session (cookie s1, signed in another way) is refused the same way by the pipeline;
//   - a sweep of every GET route and every POST a view may call (the read-only POSTs) with the look session writes nothing
//     in the business (no tenant row inserted or changed, no audit row) and logs each admitted read first in
//     platform.operator_look_read. The founder look has no Membership at all. Since 05f section 53 the look template reads
//     the customers, leads, messages and appointments, so the sweep reads real records of the clinic: none of those reads
//     may need a write (a read that writes would answer 403 operator_read_only and the look could not see that screen).
// Synthetic data only (the demo clinics of the contract world).
import { afterAll, beforeAll, expect, it } from 'vitest';
import { csrfToken, operatorMayCall } from '../../src/platform/http/auth.ts';
import { requestOperatorAccess } from '../../src/platform/identity/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { openLook, openSupportAccess, startLook } from '../../src/platform/ops/index.ts';
import { makeSession } from '../support/api.ts';
import { asAdmin, paramsOf, startWorld, type World } from '../support/contract-world.ts';
import { makeOperator, OPS_HOST } from '../support/ops.ts';
import { setStamp } from '../support/second-factor.ts';

/** the public routes that start a new session in place of a hand-off cookie (src/platform/http/auth.ts SIGN_IN_POSTS) */
const SIGN_IN_POSTS = new Set(['POST /v1/auth/code', 'POST /v1/auth/session', 'POST /v1/auth/handoff']);
const EXPORTS = ['/v1/exports', '/v1/exports/:id', '/v1/exports/:id/files/:name'];
/** a body for each POST a view may call (a new one fails the proof until it is given a body here) */
const READ_POST_BODIES: Record<string, unknown> = {
  '/v1/search': { entity_type: 'contact', name: 'Te' },
  '/v1/search/suggest': { entity_type: 'contact', prefix: 'Te' },
  '/v1/inquiries/bulk/preview': { inquiry_ids: [], stage_id: '00000000-0000-7000-8000-000000000000' },
};

let w: World;
let look = '';
let support = '';
let plain = '';
let lookId = '';

const fill = (url: string, own = false): string => {
  const api = url.replace(/:(\w+)/g, '{$1}');
  let params: Record<string, string> = {};
  if (own)
    try {
      params = paramsOf(w.A, api);
    } catch {
      params = {};
    }
  return api
    .replace(/\{(\w+)\}/g, (_, n: string) => encodeURIComponent(params[n] ?? uuidv7()))
    .replace(/\*$/, 'x');
};
const call = (cookie: string | null, method: string, path: string) =>
  fetch(`${w.base}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(cookie
        ? {
            cookie: `__Host-crm_session=${cookie}`,
            'x-csrf-token': csrfToken(cookie.split('.')[2] as string),
          }
        : {}),
      'idempotency-key': uuidv7(),
      'if-match': '"1"',
      ...(method === 'GET' || method === 'HEAD' ? {} : { 'content-type': 'application/json' }),
    },
    ...(method === 'GET' || method === 'HEAD' ? {} : { body: '{}' }),
  });
const exchange = async (code: string): Promise<string> => {
  const res = await fetch(`${w.base}/v1/auth/handoff`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  expect(res.status).toBe(201);
  return /__Host-crm_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] as string;
};
const routes = () =>
  w.server.routes.filter((r) => r.url.startsWith('/v1/') && r.method !== 'HEAD' && r.method !== 'OPTIONS');
const writes = () =>
  routes().filter((r) => !operatorMayCall(r.method, r.url) && !SIGN_IN_POSTS.has(`${r.method} ${r.url}`));

beforeAll(async () => {
  w = await startWorld({ env: { CRM_OPS_HOST: OPS_HOST } });
  const db = w.t.db;
  const at = w.clock.now();
  const owner = await makeOperator(db, w.keys, {
    email: 'owner.proof@ops.example.invalid',
    role: 'owner',
    at,
  });
  const helper = await makeOperator(db, w.keys, {
    email: 'support.proof@ops.example.invalid',
    role: 'support',
    at,
  });

  // the demo clinic lists the locations operators may work from (M10-03): declare one of them
  const where = await w.root.query(
    'select label from platform.tenant_operator_access_location where tenant_id = $1 order by label limit 1',
    [w.A.tenantId],
  );
  const location: string | undefined = where.rows[0]?.label;
  // a founder look of clinic A, opened in the CRM
  const started = await startLook(db, w.clock, {
    businessId: w.A.tenantId,
    operatorId: owner.operatorId,
    identityId: owner.identityId,
    minutes: 480,
    reasonCode: 'proof_run',
    ticket: 'OPS-1',
    location,
  });
  lookId = started.id;
  look = await exchange(
    (await openLook(db, w.keys, w.clock, { businessId: w.A.tenantId, lookId, operatorId: owner.operatorId }))
      .code,
  );

  // a support access the clinic approved, opened in the CRM
  const asked = await requestOperatorAccess(db, {
    tenantId: w.A.tenantId,
    identityId: helper.identityId,
    reasonCode: 'proof_run',
    ticketCode: 'OPS-2',
    requestedMinutes: 480,
    ...(location ? { requestedLocation: location } : {}),
  });
  const approved = await fetch(`${w.base}/v1/operator-access-requests/${asked.id}/approve`, {
    method: 'POST',
    headers: { ...asAdmin(w.A), 'idempotency-key': uuidv7() },
  });
  expect(approved.status).toBe(200);
  support = await exchange(
    (
      await openSupportAccess(db, w.keys, {
        businessId: w.A.tenantId,
        grantId: asked.id,
        operatorId: helper.operatorId,
        identityId: helper.identityId,
        now: w.clock.now(),
      })
    ).code,
  );
  // the same operator Membership signed in the ordinary way (cookie s1), with its second-factor stamp
  const grant = await w.root.query('select membership_id from iam.operator_access_request where id = $1', [
    asked.id,
  ]);
  plain = await makeSession(db, w.A.tenantId, grant.rows[0].membership_id, w.clock.now(), []);
  await setStamp(w.t, plain, w.clock.now());
}, 240_000);
afterAll(async () => w?.stop());

it('every write route of the API refuses a look session and a support session (403 operator_read_only)', async () => {
  const all = writes();
  expect(all.length).toBeGreaterThan(150);
  const wrong: string[] = [];
  for (const r of all)
    for (const [name, cookie] of [
      ['look', look],
      ['support', support],
    ] as const) {
      const res = await call(cookie, r.method, fill(r.url));
      const code = res.status === 403 ? ((await res.json()) as { code?: string }).code : undefined;
      if (code !== 'operator_read_only') wrong.push(`${name} ${r.method} ${r.url} -> ${res.status}`);
    }
  expect(wrong).toEqual([]);
  // exports and downloads read, yet are refused; the audited held search too
  const exportReads = routes().filter((r) => r.method === 'GET' && EXPORTS.includes(r.url));
  expect(exportReads.map((r) => r.url)).toContain('/v1/exports/:id/files/:name');
  for (const r of exportReads) {
    const res = await call(look, 'GET', fill(r.url));
    expect(res.status, r.url).toBe(403);
  }
  expect((await call(look, 'POST', '/v1/search/held')).status).toBe(403);
});

it('M15-IX group C: a look and a support session get none of the AI set-up and none of the inbox AI actions (403)', async () => {
  const chat = fill('/v1/conversations/{id}/messages'.replace(/\{(\w+)\}/g, ':$1'), true).split(
    '/',
  )[3] as string;
  for (const [name, cookie] of [
    ['look', look],
    ['support', support],
  ] as const) {
    for (const path of ['/v1/ai/settings', '/v1/ai/keys/openai/models']) {
      const res = await call(cookie, 'GET', path);
      expect(res.status, `${name} ${path}`).toBe(403);
      await res.arrayBuffer();
    }
    for (const job of ['summary', 'reply-draft', 'assist']) {
      const res = await call(cookie, 'POST', `/v1/conversations/${chat}/ai/${job}`);
      expect(res.status, `${name} ${job}`).toBe(403);
      expect(((await res.json()) as { code?: string }).code, `${name} ${job}`).toBe('operator_read_only');
    }
  }
  const asked = await w.root.query('select count(*)::int as n from ai.reply_log where tenant_id = $1', [
    w.A.tenantId,
  ]);
  expect(asked.rows[0].n).toBe(0);
});

it('05f section 53: a look reads customers and messages; a support view keeps the support template (403)', async () => {
  for (const api of ['/v1/contacts', '/v1/conversations/{id}/messages']) {
    const path = fill(api.replace(/\{(\w+)\}/g, ':$1'), true);
    const asLook = await call(look, 'GET', path);
    expect(asLook.status, `look ${path}`).toBe(200);
    await asLook.arrayBuffer();
    const asSupport = await call(support, 'GET', path);
    expect(asSupport.status, `support ${path}`).toBe(403);
    expect(((await asSupport.json()) as { code?: string }).code, path).toBe('forbidden');
  }
});

it('an operator Membership signed in the ordinary way is refused every write by the pipeline', async () => {
  const wrong: string[] = [];
  for (const r of writes()) {
    const path = fill(r.url);
    const anonymous = await call(null, r.method, path);
    // only routes that reach the pipeline (an anonymous caller gets 401 there): the rest validate or answer before it.
    // /v1/public/* take no session at all (a signed form post, a lead source's own key): a session cookie means nothing there
    if (anonymous.status !== 401 || r.url.startsWith('/v1/public/')) continue;
    const res = await call(plain, r.method, path);
    const code = res.status === 403 ? ((await res.json()) as { code?: string }).code : undefined;
    if (code !== 'operator_read_only') wrong.push(`${r.method} ${r.url} -> ${res.status}`);
  }
  expect(wrong).toEqual([]);
});

it('a sweep of every read with the look session writes nothing in the business and logs each read first', async () => {
  const xid = Number((await w.root.query('select (txid_current() % 4294967296)::bigint as x')).rows[0].x);
  const audit = async () =>
    Number(
      (
        await w.root.query('select count(*)::int n from platform.audit_log where tenant_id = $1', [
          w.A.tenantId,
        ])
      ).rows[0].n,
    );
  const reads = async () =>
    Number(
      (
        await w.root.query('select count(*)::int n from platform.operator_look_read where look_id = $1', [
          lookId,
        ])
      ).rows[0].n,
    );
  const auditBefore = await audit();
  const readsBefore = await reads();
  let admitted = 0;
  const failed: string[] = [];
  const writesOnRead: string[] = [];
  for (const r of routes().filter((x) => x.method === 'GET')) {
    const path = fill(r.url, true);
    const res = await call(look, 'GET', path);
    const text = await res.text();
    // a read the look may call that still met the read-only transaction: a handler that writes on a read
    if (res.status === 403 && operatorMayCall('GET', r.url) && text.includes('"operator_read_only"'))
      writesOnRead.push(r.url);
    // a read through the pipeline (an anonymous caller gets 401 there) is admitted, so logged, unless it is refused first
    const anonymous = await call(null, 'GET', path);
    await anonymous.arrayBuffer();
    // a server error only the look session meets (the world's signup is a stub that fails for everyone)
    if (res.status >= 500 && anonymous.status < 500) failed.push(`${r.url} -> ${res.status}`);
    if (anonymous.status === 401 && operatorMayCall('GET', r.url)) admitted++;
  }
  // every POST a view may call, with a real body (sign-out aside: it ends the session)
  const readPosts = routes().filter(
    (x) => x.method === 'POST' && x.url !== '/v1/auth/logout' && operatorMayCall('POST', x.url),
  );
  expect(readPosts.map((x) => x.url).sort()).toEqual(Object.keys(READ_POST_BODIES).sort());
  const posted: string[] = [];
  for (const r of readPosts) {
    const res = await fetch(`${w.base}${r.url}`, {
      method: 'POST',
      headers: {
        cookie: `__Host-crm_session=${look}`,
        'x-csrf-token': csrfToken(look.split('.')[2] as string),
        'content-type': 'application/json',
      },
      body: JSON.stringify(READ_POST_BODIES[r.url]),
    });
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    posted.push(`${r.url} ${res.status} ${body.code ?? ''}`.trim());
    admitted++;
  }
  // each reached its handler (the look template may lack the permission: 403 forbidden, never a write)
  for (const p of posted) expect(p).toMatch(/ (200|201|403 forbidden|422 [a-z_]+)$/);
  expect(failed).toEqual([]);
  expect(writesOnRead).toEqual([]);
  expect(admitted).toBeGreaterThan(100);
  expect(await audit()).toBe(auditBefore);
  expect((await reads()) - readsBefore).toBe(admitted);
  // no row of the clinic was inserted or changed by any transaction after the sweep began
  const tables = await w.root.query(
    `select table_schema, table_name from information_schema.columns
      where column_name = 'tenant_id' and table_schema not in ('pg_catalog', 'information_schema')
        and (table_schema, table_name) in (select table_schema, table_name from information_schema.tables where table_type = 'BASE TABLE')`,
  );
  const touched: string[] = [];
  for (const { table_schema, table_name } of tables.rows) {
    const n = await w.root.query(
      `select count(*)::int n from ${table_schema}.${table_name} where tenant_id = $1 and xmin::text::bigint >= $2`,
      [w.A.tenantId, xid],
    );
    if (n.rows[0].n > 0) touched.push(`${table_schema}.${table_name}`);
  }
  expect(touched).toEqual([]);
});
