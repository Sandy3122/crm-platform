// M17-17 (05f section 49, PADR-102 point 11): the founder look. What must hold:
//   - owners only (support and billing are refused); the start needs the authenticator code entered at that moment (a recent
//     step-up does not count), a reason and a ticket; 1 to 8 hours, 2 by default; our activity log has the start and the end,
//     each with the length;
//   - "Open" mints a one-time hand-off code: single use, 60 seconds, bound to its look; the CRM address exchanges it for a
//     read-only session; the ops address answers no /v1 route; an ops session is still refused on /v1;
//   - the session reads only: a write is 403 operator_read_only; each read is logged FIRST in platform.operator_look_read and
//     is refused (503) when that row cannot be written;
//   - the business sees no trace: a look creates, reactivates or changes NO Membership (iam.membership is byte for byte the
//     same), no session, nothing in its audit log;
//   - one look at a time: an owner with an open look cannot start one in another business;
//   - the look ends by itself at its end (the hourly sweep writes its end row), or when an owner ends it; its window stops at
//     the next request; a replayed code ends the session it made; the console sign-out ends the operator's windows.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { csrfToken } from '../src/platform/http/auth.ts';
import { createEmailCodeProvider } from '../src/platform/identity/index.ts';
import { type OperatorRole, sweepOperatorViews } from '../src/platform/ops/index.ts';
import { type ApiHarness, makeSession, startApi } from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser, signIn } from './support/ops.ts';
import { codeAt } from './support/second-factor.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T09:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const MIN = 60_000;

let t: TestDb;
let api: ApiHarness;
let ip = 0;
type Tenant = Awaited<ReturnType<typeof makeTenant>>;
let A: Tenant;
let B: Tenant;
let seq = 0;
const signed = new Map<OperatorRole, { br: OpsBrowser; secret: Buffer; operatorId: string }>();

async function signedIn(role: OperatorRole, label = role) {
  const email = `${label}.look@ops.example.invalid`;
  const made = await makeOperator(t.db, keys, { email, role, at: now() });
  const br = new OpsBrowser(api.server.app, { ip: `10.71.0.${++ip}` });
  const { secret } = await firstSignIn(br, email, (e) => mailer.operatorCodeFor(e), now);
  return { br, secret, operatorId: made.operatorId };
}
const as = (role: OperatorRole) => signed.get(role) as { br: OpsBrowser; secret: Buffer; operatorId: string };
/** a fresh authenticator code: the clock moves one step so a code is never used twice */
const freshCode = (secret: Buffer) => {
  clock.advance(31_000);
  return codeAt(secret, now());
};
const ticket = () => `OPS-${100 + ++seq}`;

const startLook = (role: OperatorRole, body: Record<string, unknown>, businessId = A.tenantId) =>
  as(role).br.call('POST', `/businesses/${businessId}/looks`, body);

/** the CRM side of a hand-off: POST /v1/auth/handoff with the code from the URL fragment */
const exchange = (code: string, host?: string) =>
  fetch(`${api.base}/v1/auth/handoff`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(host ? { host } : {}) },
    body: JSON.stringify({ code }),
  });
const codeOf = (url: string) => url.slice(url.indexOf('#') + 1);
const cookieOf = (res: Response) => {
  const raw = res.headers.get('set-cookie') ?? '';
  const m = /__Host-crm_session=([^;]+)/.exec(raw);
  if (!m?.[1]) throw new Error('no session cookie');
  return m[1];
};
const crm = (cookie: string, method: string, path: string, body?: unknown) =>
  fetch(`${api.base}${path}`, {
    method,
    headers: {
      cookie: `__Host-crm_session=${cookie}`,
      'x-csrf-token': csrfToken(cookie.split('.')[2] as string),
      ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** starts a look as the owner and opens it in the CRM: the look id and the read-only session cookie */
async function lookSession(minutes?: number): Promise<{ lookId: string; cookie: string }> {
  const started = await startLook('owner', {
    reason: 'customer_issue',
    ticket: ticket(),
    code: freshCode(as('owner').secret),
    ...(minutes ? { minutes } : {}),
  });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const opened = await as('owner').br.call('POST', `/businesses/${A.tenantId}/looks/${started.body.id}/open`);
  expect(opened.status).toBe(200);
  const res = await exchange(codeOf(opened.body.url));
  expect(res.status).toBe(201);
  return { lookId: started.body.id, cookie: cookieOf(res) };
}
const endLook = (lookId: string) =>
  as('owner').br.call('POST', `/businesses/${A.tenantId}/looks/${lookId}/end`);

/** every Membership and session row of a business, as the business's own export and lists would read them */
const businessRows = async (tenantId: string) => {
  const root = await t.raw('postgres');
  const m = await root.query('select * from iam.membership where tenant_id = $1 order by id', [tenantId]);
  const s = await root.query('select * from iam.session where tenant_id = $1 order by id', [tenantId]);
  return JSON.stringify([m.rows, s.rows]);
};
const auditCount = async (tenantId: string) =>
  Number(
    (
      await (
        await t.raw('postgres')
      ).query('select count(*)::int as n from platform.audit_log where tenant_id = $1', [tenantId])
    ).rows[0].n,
  );
const actions = async (action: string) =>
  (
    await (
      await t.raw('postgres')
    ).query(
      'select result, result_code, duration_minutes from platform.operator_action where action = $1 order by at, id',
      [action],
    )
  ).rows as { result: string; result_code: string | null; duration_minutes: number | null }[];

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    ops: { host: OPS_HOST, identityKeys: keys, mailer },
    identity: createEmailCodeProvider({ db: t.db, clock, mailer, keys }),
  });
  for (const role of ['owner', 'support', 'billing'] as const) signed.set(role, await signedIn(role));
  A = await makeTenant(t.db, 'Lookco Alpha Studio', 'AE');
  B = await makeTenant(t.db, 'Lookco Beta Studio', 'AE');
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('starting a look', () => {
  it('support and billing may not start or list looks; the owner needs reason, ticket and the code entered now', async () => {
    for (const role of ['support', 'billing'] as const) {
      const r = await startLook(role, {
        reason: 'customer_issue',
        ticket: ticket(),
        code: freshCode(as(role).secret),
      });
      expect(r.status, role).toBe(403);
      expect(r.body.code).toBe('role_forbidden');
      expect((await as(role).br.call('GET', `/businesses/${A.tenantId}/looks`)).status, role).toBe(403);
    }
    // a recent step-up does not stand in for the code at that moment
    const stepped = await as('owner').br.call('POST', '/auth/step-up', {
      code: freshCode(as('owner').secret),
    });
    expect(stepped.status).toBe(200);
    const noCode = await startLook('owner', { reason: 'customer_issue', ticket: ticket() });
    expect(noCode.status).toBe(422);
    const noTicket = await startLook('owner', {
      reason: 'customer_issue',
      code: freshCode(as('owner').secret),
    });
    expect(noTicket.status).toBe(422);
    const wrong = await startLook('owner', { reason: 'customer_issue', ticket: ticket(), code: '000000' });
    expect([400, 401]).toContain(wrong.status);
    expect(wrong.body.code).toBe('totp_invalid');
    const tooLong = await startLook('owner', {
      reason: 'customer_issue',
      ticket: ticket(),
      code: freshCode(as('owner').secret),
      minutes: 481,
    });
    expect(tooLong.status).toBe(422);
    expect((await (await t.raw('postgres')).query('select 1 from platform.founder_look')).rowCount).toBe(0);
  });

  it('a started look lasts 2 hours by default; its start is in our log with the length, and nothing is in the business audit', async () => {
    const before = await auditCount(A.tenantId);
    const started = await startLook('owner', {
      reason: 'customer_issue',
      ticket: ticket(),
      code: freshCode(as('owner').secret),
    });
    expect(started.status).toBe(201);
    expect(new Date(started.body.expiresAt).getTime() - now().getTime()).toBe(120 * MIN);
    expect((await actions('founder_look.start')).filter((r) => r.result === 'done')).toEqual([
      { result: 'done', result_code: null, duration_minutes: 120 },
    ]);
    // one open look per owner, in one business at a time: neither here nor in another business
    for (const businessId of [A.tenantId, B.tenantId]) {
      const again = await startLook(
        'owner',
        { reason: 'customer_issue', ticket: ticket(), code: freshCode(as('owner').secret) },
        businessId,
      );
      expect(again.status, businessId).toBe(409);
      expect(again.body.errors).toEqual([{ field: 'request', code: 'look_open' }]);
    }
    expect(await auditCount(A.tenantId)).toBe(before);
    const ended = await endLook(started.body.id);
    expect(ended.status).toBe(204);
    const end = (await actions('founder_look.end')).at(-1);
    expect(end).toMatchObject({ result: 'done', duration_minutes: 120 });
    expect(await auditCount(A.tenantId)).toBe(before);
  });
});

describe('the hand-off code', () => {
  it('works once, for 60 seconds, only for its open look, and only on the CRM address', async () => {
    const started = await startLook('owner', {
      reason: 'customer_issue',
      ticket: ticket(),
      code: freshCode(as('owner').secret),
    });
    const lookId = started.body.id as string;
    const open = () => as('owner').br.call('POST', `/businesses/${A.tenantId}/looks/${lookId}/open`);

    // the ops address answers no /v1 route at all
    const first = await open();
    expect(first.body.url).toMatch(/\/handoff#[A-Za-z0-9_-]{43}$/);
    const onOps = await api.server.app.inject({
      method: 'POST',
      url: '/v1/auth/handoff',
      headers: { host: OPS_HOST, 'content-type': 'application/json' },
      payload: JSON.stringify({ code: codeOf(first.body.url) }),
    });
    expect(onOps.statusCode).toBe(404);
    // single use; a replayed code ends the session it made (a copied code is a stolen code)
    const made = await exchange(codeOf(first.body.url));
    expect(made.status).toBe(201);
    const madeCookie = cookieOf(made);
    expect((await crm(madeCookie, 'GET', '/v1/locations')).status).toBe(200);
    expect((await exchange(codeOf(first.body.url))).status).toBe(401);
    expect((await crm(madeCookie, 'GET', '/v1/locations')).status).toBe(401);
    // expiry
    const late = await open();
    clock.advance(61_000);
    expect((await exchange(codeOf(late.body.url))).status).toBe(401);
    // bound to its look: once the look ends, an unused code opens nothing
    const unused = await open();
    expect((await endLook(lookId)).status).toBe(204);
    expect((await exchange(codeOf(unused.body.url))).status).toBe(401);
    expect((await open()).status).toBe(409);
    // a made-up code
    expect((await exchange('A'.repeat(43))).status).toBe(401);
    // codes are stored hashed: the code itself is nowhere in the table
    const rows = await (await t.raw('postgres')).query('select * from platform.operator_handoff');
    expect(JSON.stringify(rows.rows)).not.toContain(codeOf(first.body.url));
  });

  it('an ops session cookie is still refused on /v1', async () => {
    const opsCookie = as('owner').br.cookieHeader() as string;
    const res = await fetch(`${api.base}/v1/auth/session`, { headers: { cookie: opsCookie } });
    expect(res.status).toBe(401);
  });
});

describe('the look session', () => {
  it('reads (each read logged first, with the route and the ids), never writes, and leaves the business no trace', async () => {
    const before = await auditCount(A.tenantId);
    const rowsBefore = await businessRows(A.tenantId);
    const { lookId, cookie } = await lookSession();
    expect(cookie.startsWith(`h1.${A.tenantId}.`)).toBe(true);
    // the look made no Membership and no session in the business
    expect(await businessRows(A.tenantId)).toBe(rowsBefore);

    const me = await crm(cookie, 'GET', '/v1/auth/session');
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ tenant_id: A.tenantId, operator_view: 'look' });
    const read = await crm(cookie, 'GET', `/v1/locations`);
    expect(read.status).toBe(200);
    const logged = await (await t.raw('postgres')).query(
      'select route, method, path_ids, look_id, grant_id from platform.operator_look_read where look_id = $1 order by at, id',
      [lookId],
    );
    expect(logged.rows.map((r) => [r.method, r.route])).toEqual([
      ['GET', '/v1/auth/session'],
      ['GET', '/v1/locations'],
    ]);
    expect(logged.rows[0].grant_id).toBeNull();

    // writes are refused (every write route, exports, downloads, the held search: test/proofs/m17-operator-view-read-only.test.ts)
    for (const [method, path, body] of [
      ['POST', '/v1/locations', { name: 'Never Made' }],
      ['POST', '/v1/auth/switch', { tenant_id: A.tenantId }],
      ['PATCH', `/v1/members/${A.adminMembershipId}`, { status: 'removed' }],
    ] as const) {
      const write = await crm(cookie, method, path, body);
      expect(write.status, path).toBe(403);
      expect((await write.json()).code, path).toBe('operator_read_only');
    }
    const reads = Number(
      (
        await (
          await t.raw('postgres')
        ).query('select count(*)::int n from platform.operator_look_read where look_id = $1', [lookId])
      ).rows[0].n,
    );
    expect(reads).toBe(2); // a refused write is refused before anything is read or logged

    // no trace in the business: Memberships and sessions byte for byte as before the look, audit, member list
    expect(await businessRows(A.tenantId)).toBe(rowsBefore);
    expect(await auditCount(A.tenantId)).toBe(before);
    const admin = await makeSession(t.db, A.tenantId, A.adminMembershipId as string, now(), [
      'members.manage',
    ]);
    const members = await fetch(`${api.base}/v1/members`, {
      headers: { cookie: `__Host-crm_session=${admin}` },
    });
    expect(members.status).toBe(200);
    expect(JSON.stringify(await members.json())).not.toContain(lookId);

    // sign-out ends the window only; nothing is written in the business
    expect((await crm(cookie, 'POST', '/v1/auth/logout')).status).toBe(204);
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(401);
    expect(await auditCount(A.tenantId)).toBe(before);
    await endLook(lookId);
  });

  it('a read whose log row cannot be written is refused (log first, fail closed)', async () => {
    const { lookId, cookie } = await lookSession();
    const root = await t.raw('postgres');
    await root.query(`create or replace function platform.m1717_refuse() returns trigger language plpgsql as
      $$ begin raise exception 'log unavailable'; end $$`);
    await root.query(
      'create trigger m1717_refuse before insert on platform.operator_look_read for each row execute function platform.m1717_refuse()',
    );
    try {
      const res = await crm(cookie, 'GET', '/v1/locations');
      expect(res.status).toBe(503);
    } finally {
      await root.query('drop trigger m1717_refuse on platform.operator_look_read');
      await root.query('drop function platform.m1717_refuse()');
    }
    expect((await crm(cookie, 'GET', '/v1/locations')).status).toBe(200);
    await endLook(lookId);
  });

  it('ends at the look end by itself, and at once when an owner ends it', async () => {
    const one = await lookSession(60);
    clock.advance(60 * MIN + 1000);
    expect((await crm(one.cookie, 'GET', '/v1/locations')).status).toBe(401);
    // the console's own session idled out meanwhile: sign in again
    const owner = as('owner');
    const back = await signIn(
      owner.br,
      'owner.look@ops.example.invalid',
      (e) => mailer.operatorCodeFor(e),
      () => freshCode(owner.secret),
    );
    expect(back.status).toBe(200);
    const list = await as('owner').br.call('GET', `/businesses/${A.tenantId}/looks`);
    expect(list.body.data.find((l: { id: string }) => l.id === one.lookId)).toMatchObject({
      status: 'ended',
      endReason: 'expired',
    });
    const two = await lookSession();
    expect((await crm(two.cookie, 'GET', '/v1/locations')).status).toBe(200);
    expect((await endLook(two.lookId)).status).toBe(204);
    expect((await crm(two.cookie, 'GET', '/v1/locations')).status).toBe(401);
  });

  it('the hourly sweep writes the end row of a look whose time is over, and ends a code nobody exchanged', async () => {
    const started = await startLook('owner', {
      reason: 'customer_issue',
      ticket: ticket(),
      code: freshCode(as('owner').secret),
      minutes: 60,
    });
    expect(started.status).toBe(201);
    const unused = await as('owner').br.call(
      'POST',
      `/businesses/${A.tenantId}/looks/${started.body.id}/open`,
    );
    expect(unused.status).toBe(200);
    const ends = (await actions('founder_look.end')).length;
    clock.advance(2 * MIN);
    await sweepOperatorViews(t.db, clock);
    const root = await t.raw('postgres');
    const code = await root.query(
      'select end_reason from platform.operator_handoff where look_id = $1 and used_at is null',
      [started.body.id],
    );
    expect(code.rows).toEqual([{ end_reason: 'expired' }]);
    clock.advance(60 * MIN);
    await sweepOperatorViews(t.db, clock);
    expect((await actions('founder_look.end')).length).toBe(ends + 1);
    expect((await actions('founder_look.end')).at(-1)).toMatchObject({
      result_code: 'expired',
      duration_minutes: 60,
    });
    const look = await root.query('select end_reason from platform.founder_look where id = $1', [
      started.body.id,
    ]);
    expect(look.rows).toEqual([{ end_reason: 'expired' }]);
  });

  it("signing out of the console closes that operator's read-only windows", async () => {
    const owner = as('owner');
    const back = await signIn(
      owner.br,
      'owner.look@ops.example.invalid',
      (e) => mailer.operatorCodeFor(e),
      () => freshCode(owner.secret),
    );
    expect(back.status).toBe(200);
    const three = await lookSession();
    expect((await crm(three.cookie, 'GET', '/v1/locations')).status).toBe(200);
    expect((await owner.br.call('POST', '/auth/sign-out')).status).toBe(204);
    expect((await crm(three.cookie, 'GET', '/v1/locations')).status).toBe(401);
  });
});
