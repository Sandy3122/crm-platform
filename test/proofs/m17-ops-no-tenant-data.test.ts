// M17-23 (PADR-102 points 8 and 11, 05f section 49): an operator session never reaches a business's records except through
// a look (founder look or approved support access, opened by the one-time hand-off on the CRM address). Over EVERY route as
// Fastify registered it (the ops router's own list and the CRM's, not a hand list, so a new route is covered the day it is
// added):
//   - an owner, a support and a billing operator walk every /ops/v1 route that needs a session; no answer carries a
//     customer's name, a contact point (phone, e-mail), a message, a company or task text, or a staff user's address. What
//     the design allows is there: business names and ids, counts, codes, staff role names (People);
//   - the operator cookie on the CRM address gets exactly what no cookie gets on every /v1 route (nothing more);
//   - a founder look's hand-off session reads the customers, leads, messages and appointments of THAT business with the
//     read-only look template (05f section 53; message bodies stay hidden, health tier), each read logged first in our read
//     log; another business's record answers 404 like an unknown one; it writes nothing and takes nothing out (403
//     operator_read_only) and is no session on /ops/v1.
// The pinned public sign-in routes are not walked: they carry no business data and walking them would end the session.
// Synthetic data only (the demo clinics of the contract world).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { csrfToken } from '../../src/platform/http/auth.ts';
import { OPS_PREFIX, OPS_PUBLIC_ROUTES } from '../../src/platform/http/ops/router.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { SYSTEM_MAILS } from '../../src/platform/mail/index.ts';
import { OPS_SESSION_COOKIE, openLook, startLook } from '../../src/platform/ops/index.ts';
import {
  SEED_ADMIN_EMAIL,
  SEED_ADMIN_EMAIL_IN,
  SEED_DOCTOR_EMAIL,
  SEED_DOCTOR_EMAIL_IN,
  SEED_STAFF_EMAIL,
  SEED_STAFF_EMAIL_IN,
} from '../../tools/dev/seed.ts';
import { asAdmin, paramsOf, startWorld, type World } from '../support/contract-world.ts';
import { OutboxMailer } from '../support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from '../support/ops.ts';

const STAFF_ADDRESSES = [
  SEED_ADMIN_EMAIL,
  SEED_ADMIN_EMAIL_IN,
  SEED_DOCTOR_EMAIL,
  SEED_DOCTOR_EMAIL_IN,
  SEED_STAFF_EMAIL,
  SEED_STAFF_EMAIL_IN,
];
const mailer = new OutboxMailer();
let w: World;
let markers: string[] = [];
let businessName = '';
let planCode = '';
const browsers: Record<'owner' | 'support' | 'billing', OpsBrowser> = {} as never;
let ownerOp: { operatorId: string; identityId: string };

/** a body for each POST that only reads (search, lookups, previews), so the walk reaches its answer; the rest get {} */
const readBodies = (): Record<string, unknown> => ({
  'POST /ops/v1/businesses/search': { q: businessName.slice(0, 4) },
  'POST /ops/v1/staff-users/lookup': { email: SEED_ADMIN_EMAIL, reason: 'help_request', ticket: 'OPS-1' },
  'POST /ops/v1/notices/audience-count': { audience: 'all' },
  'POST /ops/v1/platform/email/lookup': { address: SEED_ADMIN_EMAIL, reason: 'help_request' },
  'POST /ops/v1/businesses/:businessId/plan/preview': { planCode },
  'POST /ops/v1/businesses/:businessId/state/:command/preview': {},
  'POST /ops/v1/businesses/:businessId/close/:step/preview': {},
  'POST /ops/v1/moves/:step/preview': { fromBusinessId: w.A.tenantId, toBusinessId: w.B.tenantId },
});

const fillOps = (url: string): string =>
  url.slice(OPS_PREFIX.length).replace(/:(\w+)/g, (_, n: string) => {
    if (n === 'businessId') return w.A.tenantId;
    if (n === 'command') return 'suspend';
    if (n === 'step') return url.startsWith(`${OPS_PREFIX}/moves/`) ? 'export_for_move' : 'request';
    if (n === 'provider') return 'razorpay';
    if (n === 'kind') return Object.keys(SYSTEM_MAILS)[0] as string;
    if (n === 'code') return planCode;
    return uuidv7();
  });

const leaks = (text: string): string[] => {
  const lower = text.toLowerCase();
  return markers.filter((m) => lower.includes(m));
};

beforeAll(async () => {
  w = await startWorld({ mailer, env: { CRM_OPS_HOST: OPS_HOST } });
  const tenants = [w.A.tenantId, w.B.tenantId];
  const names = (
    await w.root.query('select name from platform.tenant where id = any($1)', [tenants])
  ).rows.map((r) => String(r.name).toLowerCase());
  businessName = (await w.root.query('select name from platform.tenant where id = $1', [w.A.tenantId]))
    .rows[0].name;
  planCode = (await w.root.query('select code from platform.plan order by code limit 1')).rows[0].code;
  // the business's records, read past row level security by the test's root connection
  const values = (
    await w.root.query(
      `select name as v from contact.contact where tenant_id = any($1)
       union select value from contact.contact_point where tenant_id = any($1)
       union select body from conversation.message_stub where tenant_id = any($1)
       union select name from company.company where tenant_id = any($1)
       union select title from task.task where tenant_id = any($1)`,
      [tenants],
    )
  ).rows.map((r) => String(r.v ?? '').toLowerCase());
  markers = [...new Set([...values, ...STAFF_ADDRESSES.map((a) => a.toLowerCase())])].filter(
    // short words would match anywhere; a business name (or part of one) may be shown by design
    (m) => m.length >= 6 && !names.some((n) => n.includes(m)),
  );
  const at = w.clock.now();
  ownerOp = await makeOperator(w.t.db, w.keys, {
    email: 'owner.walk@ops.example.invalid',
    role: 'owner',
    at,
  });
  let ip = 0;
  for (const role of ['owner', 'support', 'billing'] as const) {
    const email = `${role}.walk@ops.example.invalid`;
    if (role !== 'owner') await makeOperator(w.t.db, w.keys, { email, role, at });
    const b = new OpsBrowser(w.server.app, { ip: `10.23.0.${++ip}` });
    const { res } = await firstSignIn(
      b,
      email,
      (e) => mailer.operatorCodeFor(e),
      () => w.clock.now(),
    );
    expect(res.status).toBe(200);
    browsers[role] = b;
  }
}, 300_000);
afterAll(async () => w?.stop());

describe('an operator session and the business records', () => {
  it('owner, support and billing walk every /ops/v1 route: no answer carries a record of a business', async () => {
    // the records exist (so an empty marker list cannot pass the test)
    expect(markers.length).toBeGreaterThan(20);
    // and the check sees them where they belong: the business's own admin reads its customers on /v1
    const own = await fetch(`${w.base}/v1/contacts`, { headers: asAdmin(w.A) });
    expect(leaks(await own.text()).length).toBeGreaterThan(0);
    const routes = w.server.opsRoutes.filter(
      (r) => !OPS_PUBLIC_ROUTES.includes(`${r.method} ${r.url.slice(OPS_PREFIX.length)}`),
    );
    expect(routes.length).toBeGreaterThan(80);
    const bodies = readBodies();
    const found: string[] = [];
    const crashed: string[] = [];
    const answered: Record<string, number> = { owner: 0, support: 0, billing: 0 };
    for (const role of ['owner', 'support', 'billing'] as const)
      for (const r of routes) {
        const key = `${r.method} ${r.url}`;
        const body = r.method === 'GET' ? undefined : (bodies[key] ?? {});
        const res = await browsers[role].call(r.method as 'GET' | 'POST' | 'PUT', fillOps(r.url), body);
        const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '');
        for (const m of leaks(text)) found.push(`${role} ${key} -> ${m}`);
        if (res.status === 500) crashed.push(`${role} ${key}`);
        if (res.status < 300) answered[role] = (answered[role] ?? 0) + 1;
      }
    expect(found).toEqual([]);
    expect(crashed).toEqual([]);
    // the walk reached real answers for every role (not a wall of 401s)
    expect(answered.owner).toBeGreaterThan(25);
    expect(answered.support).toBeGreaterThan(10);
    expect(answered.billing).toBeGreaterThan(5);
  });

  it('what the design allows is shown: the business name, and on People the businesses and role names, never the address', async () => {
    const detail = await browsers.support.call('GET', `/businesses/${w.A.tenantId}`);
    expect(detail.status).toBe(200);
    expect(JSON.stringify(detail.body)).toContain(businessName);
    const found = await browsers.support.call('POST', '/staff-users/lookup', {
      email: SEED_ADMIN_EMAIL,
      reason: 'help_request',
      ticket: 'OPS-2',
    });
    expect(found.status).toBe(200);
    const text = JSON.stringify(found.body);
    expect(text).toContain(w.A.tenantId);
    expect(text.toLowerCase()).not.toContain(SEED_ADMIN_EMAIL);
    expect(leaks(text)).toEqual([]);
    // billing has no People page at all
    expect(
      (
        await browsers.billing.call('POST', '/staff-users/lookup', {
          email: SEED_ADMIN_EMAIL,
          reason: 'x',
          ticket: 'OPS-3',
        })
      ).status,
    ).toBe(403);
  });

  it('the operator cookie on the CRM address gets exactly what no cookie gets, on every /v1 route', async () => {
    const opsCookie = browsers.owner.jar.get(OPS_SESSION_COOKIE) as string;
    expect(opsCookie).toBeTruthy();
    const v1 = w.server.routes.filter(
      (r) => r.url.startsWith('/v1/') && r.method !== 'HEAD' && r.method !== 'OPTIONS',
    );
    expect(v1.length).toBeGreaterThan(200);
    const send = (method: string, path: string, cookie: string | null) =>
      fetch(`${w.base}${path}`, {
        method,
        redirect: 'manual',
        headers: {
          ...(cookie ? { cookie: `${OPS_SESSION_COOKIE}=${cookie}; __Host-crm_session=${cookie}` } : {}),
          ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
        },
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
    const differ: string[] = [];
    let refused = 0;
    for (const r of v1) {
      const path = r.url.replace(/:(\w+)/g, () => uuidv7()).replace(/\*$/, 'x');
      const withOps = await send(r.method, path, opsCookie);
      const text = await withOps.text();
      const none = await send(r.method, path, null);
      await none.arrayBuffer();
      if (withOps.status !== none.status)
        differ.push(`${r.method} ${r.url}: ${withOps.status} vs ${none.status}`);
      if (withOps.status === 401) refused++;
      for (const m of leaks(text)) differ.push(`${r.method} ${r.url} -> ${m}`);
    }
    expect(differ).toEqual([]);
    expect(refused).toBeGreaterThan(150);
  });

  it('only a look reaches the records: it reads the customers, leads, messages and appointments of that business, never writes', async () => {
    const where = await w.root.query(
      'select label from platform.tenant_operator_access_location where tenant_id = $1 order by label limit 1',
      [w.A.tenantId],
    );
    const location: string | undefined = where.rows[0]?.label;
    const look = await startLook(w.t.db, w.clock, {
      businessId: w.A.tenantId,
      operatorId: ownerOp.operatorId,
      identityId: ownerOp.identityId,
      minutes: 60,
      reasonCode: 'proof_run',
      ticket: 'OPS-4',
      location,
    });
    const { code } = await openLook(w.t.db, w.keys, w.clock, {
      businessId: w.A.tenantId,
      lookId: look.id,
      operatorId: ownerOp.operatorId,
    });
    const exchanged = await fetch(`${w.base}/v1/auth/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    expect(exchanged.status).toBe(201);
    const session = /__Host-crm_session=([^;]+)/.exec(
      exchanged.headers.get('set-cookie') ?? '',
    )?.[1] as string;
    const headers = {
      cookie: `__Host-crm_session=${session}`,
      'x-csrf-token': csrfToken(session.split('.')[2] as string),
      'content-type': 'application/json',
      'idempotency-key': uuidv7(),
      'if-match': '"1"',
    };
    const idOf = (clinic: typeof w.A, path: string) => paramsOf(clinic, path).id as string;
    const mine = {
      contact: idOf(w.A, '/v1/contacts/{id}'),
      inquiry: idOf(w.A, '/v1/inquiries/{id}'),
      conversation: idOf(w.A, '/v1/conversations/{id}'),
      booking: idOf(w.A, '/v1/bookings/{id}'),
    };
    const reads = async () =>
      Number(
        (
          await w.root.query('select count(*)::int n from platform.operator_look_read where look_id = $1', [
            look.id,
          ])
        ).rows[0].n,
      );
    const before = await reads();

    // 05f section 53: the look template reads the business's customers, leads, messages and appointments ...
    const week = (d: number) => new Date(w.clock.now().getTime() + d * 7 * 86_400_000).toISOString();
    const lists = [
      '/v1/contacts',
      '/v1/inquiries',
      '/v1/conversations',
      `/v1/bookings?from=${encodeURIComponent(week(-4))}&to=${encodeURIComponent(week(4))}`,
    ];
    const records = [
      `/v1/contacts/${mine.contact}`,
      `/v1/inquiries/${mine.inquiry}`,
      `/v1/conversations/${mine.conversation}`,
      `/v1/conversations/${mine.conversation}/messages`,
      `/v1/bookings/${mine.booking}`,
    ];
    const answers: Record<string, string> = {};
    for (const path of [...lists, ...records]) {
      const res = await fetch(`${w.base}${path}`, { headers });
      const text = await res.text();
      expect(res.status, `${path} ${text}`).toBe(200);
      answers[path] = text;
    }
    expect(answers['/v1/contacts']).toContain(mine.contact);
    expect(answers['/v1/inquiries']).toContain(mine.inquiry);
    // ... with the field rules of a role without a tier permission: a message body is health data and stays hidden
    const messages = JSON.parse(answers[`/v1/conversations/${mine.conversation}/messages`] as string) as {
      data: Record<string, unknown>[];
    };
    expect(messages.data.length).toBeGreaterThan(0);
    for (const m of messages.data) expect(m).not.toHaveProperty('body');
    // each read is in our read log FIRST, with its route and the record ids (never contents)
    expect((await reads()) - before).toBe(lists.length + records.length);
    const logged = await w.root.query(
      `select path_ids from platform.operator_look_read where look_id = $1 and route = '/v1/contacts/:id'`,
      [look.id],
    );
    expect(JSON.stringify(logged.rows)).toContain(mine.contact);

    // another business's records answer like unknown ones (404), never with their contents
    for (const path of [
      `/v1/contacts/${idOf(w.B, '/v1/contacts/{id}')}`,
      `/v1/inquiries/${idOf(w.B, '/v1/inquiries/{id}')}`,
      `/v1/conversations/${idOf(w.B, '/v1/conversations/{id}')}`,
      `/v1/bookings/${idOf(w.B, '/v1/bookings/{id}')}`,
    ]) {
      const res = await fetch(`${w.base}${path}`, { headers });
      expect(res.status, path).toBe(404);
      await res.arrayBuffer();
    }
    const fromB = (await fetch(`${w.base}/v1/contacts`, { headers }).then((r) => r.text())).toLowerCase();
    expect(fromB).not.toContain(idOf(w.B, '/v1/contacts/{id}'));

    // it writes nothing and takes nothing out, whatever it may read
    for (const [method, path] of [
      ['POST', '/v1/contacts'],
      ['PATCH', `/v1/contacts/${mine.contact}`],
      ['POST', '/v1/inquiries'],
      ['PATCH', `/v1/inquiries/${mine.inquiry}`],
      ['POST', `/v1/conversations/${mine.conversation}/reply`],
      ['POST', `/v1/bookings/${mine.booking}/cancel`],
      ['POST', '/v1/exports'],
      ['GET', `/v1/exports/${paramsOf(w.A, '/v1/exports/{id}').id}`],
    ] as const) {
      const res = await fetch(`${w.base}${path}`, {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: '{}' }),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as { code: string }).code, path).toBe('operator_read_only');
    }
    // the CRM session is nothing on the ops address
    const onOps = await w.server.app.inject({
      method: 'GET',
      url: '/ops/v1/me',
      headers: { host: OPS_HOST, cookie: `__Host-crm_session=${session}` },
    });
    expect(onOps.statusCode).toBe(401);
  });
});
