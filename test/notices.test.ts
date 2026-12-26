// M17-22 (PADR-102): notices to businesses. What must hold ("always test": isolation, permissions, a message that leaves):
//   - a notice for some businesses never shows in the others: by plan, by country and for chosen businesses; the CRM read
//     decides from the session's tenant (its own plan and country), never from the request;
//   - the time window is the platform clock's: a scheduled notice does not show yet, one past its end or ended early never;
//   - a dismissal is one person's: it hides the notice for that person only; nobody can dismiss for someone else, and a
//     notice of another business, an unknown or a malformed id is the same 404;
//   - the ops routes work for owner and support and refuse billing, no session and a CRM session; making, changing and
//     ending a notice are in our activity log; plain text only (HTML refused), checked audience codes;
//   - the CRM routes refuse no session (401) and a service client (403);
//   - the e-mail goes to the admins of the matched businesses only, once per business, never to anyone else.
// Synthetic data only.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { sql } from '../src/platform/db/index.ts';
import { addStaffMember } from '../src/platform/identity/index.ts';
import { identityOfMembership } from '../src/platform/identity/second-factor.ts';
import { uuidv7 } from '../src/platform/ids.ts';
import { setTenantPlan } from '../src/platform/limits/admin.ts';
import { armNoticeMailsEverywhere, currentNotices, noticeMailKind } from '../src/platform/notices/index.ts';
import type { OperatorRole } from '../src/platform/ops/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { buildRuntime } from '../src/platform/runtime/index.ts';
import { WorkerPool } from '../src/platform/work/index.ts';
import {
  type ApiHarness,
  grantPermissions,
  makeServiceClient,
  makeSession,
  startApi,
  withSession,
} from './support/api.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';
import { OutboxMailer, testKeys } from './support/identity.ts';
import { firstSignIn, makeOperator, OPS_HOST, OpsBrowser } from './support/ops.ts';

const keys = testKeys();
const clock = new TestClock('2026-12-26T09:00:00Z');
const mailer = new OutboxMailer();
const now = () => clock.now();
const registry = buildRuntime(clock).registry;
registry.register(noticeMailKind({ clock, mailer, keys, appOrigin: 'https://app.example.invalid' }));

let t: TestDb;
let api: ApiHarness;
let ip = 0;
const browsers = new Map<OperatorRole, OpsBrowser>();
type Biz = { tenantId: string; adminMembershipId?: string | null | undefined };
/** A: AE on plan1; B: IN on plan2; C: AE on plan1 (the one chosen by id) */
let A: Biz;
let B: Biz;
let C: Biz;
/** two people of A, and the admin of B and of C */
let a1 = '';
let a2 = '';
let a1Member = '';
let a2Member = '';
let bCookie = '';
let cCookie = '';
let token = '';
/** admins and a bystander with sign-in addresses (the e-mail) */
const C_ADMIN = 'notice-admin-c@example.invalid';
const C_BYSTANDER = 'notice-bystander-c@example.invalid';
const A_ADMIN = 'notice-admin-a@example.invalid';

async function signedIn(role: OperatorRole): Promise<OpsBrowser> {
  const email = `${role}.notices@ops.example.invalid`;
  await makeOperator(t.db, keys, { email, role, at: now() });
  const br = new OpsBrowser(api.server.app, { ip: `10.62.0.${++ip}` });
  await firstSignIn(br, email, (e) => mailer.operatorCodeFor(e), now);
  return br;
}
const as = (role: OperatorRole) => browsers.get(role) as OpsBrowser;

const iso = (msFromNow: number) => new Date(now().getTime() + msFromNow).toISOString();
const HOUR = 3_600_000;
const notice = (over: Record<string, unknown> = {}) => ({
  title: 'Planned work on Sunday',
  text: 'The CRM is read-only from 02:00 to 03:00.\nNothing is lost.',
  startsAt: iso(-60_000),
  endsAt: iso(7 * 24 * HOUR),
  audience: 'all',
  reason: 'planned_work',
  ...over,
});
const create = async (over: Record<string, unknown> = {}, role: OperatorRole = 'owner') => {
  const r = await as(role).call('POST', '/notices', notice(over));
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.notice as { id: string; state: string };
};

const get = (path: string, cookie: string) => fetch(`${api.base}${path}`, withSession(cookie));
/** the ids of the notices this session is shown */
const shown = async (cookie: string): Promise<string[]> => {
  const r = await get('/v1/notices', cookie);
  expect(r.status).toBe(200);
  return ((await r.json()) as { items: { id: string }[] }).items.map((n) => n.id);
};
const dismiss = (id: string, cookie: string) =>
  fetch(`${api.base}/v1/notices/${id}/dismiss`, {
    method: 'POST',
    ...withSession(cookie, { 'content-type': 'application/json', 'idempotency-key': uuidv7() }),
    body: '{}',
  });

async function drain(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const ran = await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'notice-d',
      concurrency: 4,
    }).runOnce();
    if (ran.length === 0) return;
  }
  throw new Error('queue did not drain');
}
const noticeMailsTo = () => mailer.adminNotices.filter((m) => m.kind === 'platform_notice').map((m) => m.to);

beforeAll(async () => {
  t = await createTestDb();
  api = await startApi(t.db, clock, {
    registry,
    permissions: platformPermissions(),
    ops: { host: OPS_HOST, identityKeys: keys, mailer },
  });
  for (const role of ['owner', 'support', 'billing'] as const) browsers.set(role, await signedIn(role));
  A = await makeTenant(t.db, 'Noticeco Alpha Business', 'AE');
  B = await makeTenant(t.db, 'Noticeco Beta Business', 'IN');
  C = await makeTenant(t.db, 'Noticeco Gamma Business', 'AE');
  await setTenantPlan(t.db, {
    tenantId: B.tenantId,
    plan: 'plan2',
    overrides: {},
    actor: { operator: 'test', ticket: 'OPS-1' },
    confirm: true,
    clock,
  });
  a1Member = A.adminMembershipId as string;
  a1 = await makeSession(t.db, A.tenantId, a1Member, now());
  a2Member = (await addStaffMember(t.db, keys, { tenantId: A.tenantId, email: 'notice-a2@example.invalid' }))
    .membershipId;
  a2 = await makeSession(t.db, A.tenantId, a2Member, now());
  bCookie = await makeSession(t.db, B.tenantId, B.adminMembershipId as string, now());
  cCookie = await makeSession(t.db, C.tenantId, C.adminMembershipId as string, now());
  // who gets the e-mail: holders of the admin permission with an address; a bystander and another business's admin never
  for (const [biz, email, perms] of [
    [C, C_ADMIN, ['roles.manage']],
    [C, C_BYSTANDER, ['locations.view']],
    [A, A_ADMIN, ['roles.manage']],
  ] as const) {
    const m = await addStaffMember(t.db, keys, { tenantId: biz.tenantId, email });
    await grantPermissions(t.db, biz.tenantId, { kind: 'membership', id: m.membershipId }, [...perms]);
  }
  await makeServiceClient(t.db, A.tenantId, 'notice-client-a', ['locations.view']);
  token = await api.token({ tenantId: A.tenantId, clientId: 'notice-client-a' });
}, 180_000);
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

describe('isolation: a notice for some businesses never shows in the others', () => {
  it('by plan, by country and for chosen businesses; the audience count agrees', async () => {
    const byPlan = await create({ audience: 'plan', planCodes: ['plan2'] });
    const byCountry = await create({ audience: 'country', countryCodes: ['AE'] });
    const chosen = await create({ audience: 'businesses', businessIds: [C.tenantId] });
    const all = await create();
    const [sa, sb, sc] = [await shown(a1), await shown(bCookie), await shown(cCookie)];
    // plan2 is B only
    expect([sa.includes(byPlan.id), sb.includes(byPlan.id), sc.includes(byPlan.id)]).toEqual([
      false,
      true,
      false,
    ]);
    // AE is A and C, never B (IN)
    expect([sa.includes(byCountry.id), sb.includes(byCountry.id), sc.includes(byCountry.id)]).toEqual([
      true,
      false,
      true,
    ]);
    // chosen: C only
    expect([sa.includes(chosen.id), sb.includes(chosen.id), sc.includes(chosen.id)]).toEqual([
      false,
      false,
      true,
    ]);
    for (const s of [sa, sb, sc]) expect(s).toContain(all.id);
    // the answer carries the words and the window, nothing about who else gets it
    const body = (await (await get('/v1/notices', cCookie)).json()) as { items: Record<string, unknown>[] };
    for (const n of body.items)
      expect(Object.keys(n).sort()).toEqual(['ends_at', 'id', 'starts_at', 'text', 'title']);
    expect(JSON.stringify(body)).not.toContain(C.tenantId);

    const count = async (a: Record<string, unknown>) =>
      (await as('support').call('POST', '/notices/audience-count', a)).body;
    expect(await count({ audience: 'all' })).toEqual({ businesses: 3, unreadable: 0 });
    expect(await count({ audience: 'plan', planCodes: ['plan2'] })).toEqual({ businesses: 1, unreadable: 0 });
    expect(await count({ audience: 'country', countryCodes: ['AE'] })).toEqual({
      businesses: 2,
      unreadable: 0,
    });
    expect(await count({ audience: 'businesses', businessIds: [C.tenantId] })).toEqual({
      businesses: 1,
      unreadable: 0,
    });
  });

  it('an edit that moves the audience moves the banner with it', async () => {
    const n = await create({ audience: 'businesses', businessIds: [A.tenantId] });
    expect(await shown(a1)).toContain(n.id);
    const edited = await as('support').call(
      'POST',
      `/notices/${n.id}`,
      notice({ audience: 'businesses', businessIds: [B.tenantId] }),
    );
    expect(edited.status).toBe(200);
    expect(await shown(a1)).not.toContain(n.id);
    expect(await shown(bCookie)).toContain(n.id);
  });
});

describe('the time window is the platform clock', () => {
  it('a scheduled notice does not show yet, shows inside its window and never after it; ending early hides it', async () => {
    const later = await create({ startsAt: iso(HOUR), endsAt: iso(2 * HOUR) });
    expect(later.state).toBe('scheduled');
    expect(await shown(a1)).not.toContain(later.id);
    const identityId = (await t.db.withTenant(A.tenantId, (tx) =>
      identityOfMembership(tx, a1Member),
    )) as string;
    const at = (ms: number) =>
      t.db.withTenant(A.tenantId, async (tx) =>
        (await currentNotices(tx, identityId, new Date(now().getTime() + ms))).map((n) => n.id),
      );
    expect(await at(90 * 60_000)).toContain(later.id);
    expect(await at(2 * HOUR)).not.toContain(later.id); // the end is not inside the window
    expect(await at(3 * HOUR)).not.toContain(later.id);

    const live = await create();
    expect(await shown(a1)).toContain(live.id);
    const ended = await as('owner').call('POST', `/notices/${live.id}/end`, { reason: 'planned_work' });
    expect(ended).toMatchObject({ status: 200, body: { notice: { state: 'ended' } } });
    expect(await shown(a1)).not.toContain(live.id);
    // ended stays ended: not again, and not changed
    expect(
      (await as('owner').call('POST', `/notices/${live.id}/end`, { reason: 'planned_work' })).body.errors,
    ).toEqual([{ field: 'request', code: 'notice_ended' }]);
    expect((await as('owner').call('POST', `/notices/${live.id}`, notice())).status).toBe(409);
  });
});

describe('a dismissal is one person’s', () => {
  it('hides the notice for that person only, and stays theirs', async () => {
    const n = await create({ audience: 'businesses', businessIds: [A.tenantId] });
    expect(await shown(a1)).toContain(n.id);
    expect(await shown(a2)).toContain(n.id);
    expect((await dismiss(n.id, a1)).status).toBe(204);
    expect((await dismiss(n.id, a1)).status).toBe(204); // again: nothing changes
    expect(await shown(a1)).not.toContain(n.id);
    expect(await shown(a2)).toContain(n.id);
    const rows = await t.db.withTenant(A.tenantId, async (tx) =>
      (
        await sql<{ identity_id: string }>`select identity_id from platform.ops_notice_dismissal
                                            where notice_id = ${n.id}::uuid`.execute(tx.db)
      ).rows.map((r) => r.identity_id),
    );
    const a1Identity = await t.db.withTenant(A.tenantId, (tx) => identityOfMembership(tx, a1Member));
    expect(rows).toEqual([a1Identity]);
  });

  it("another business's notice, a scheduled one, an unknown and a malformed id are the same 404", async () => {
    const theirs = await create({ audience: 'businesses', businessIds: [C.tenantId] });
    const scheduled = await create({
      audience: 'businesses',
      businessIds: [A.tenantId],
      startsAt: iso(HOUR),
    });
    const answers = [];
    for (const id of [theirs.id, scheduled.id, uuidv7(), 'not-an-id']) {
      const r = await dismiss(id, a2);
      answers.push([r.status, ((await r.json()) as { code: string }).code]);
    }
    expect(answers).toEqual(Array(4).fill([404, 'not_found']));
    // C's notice is still shown in C: nobody in A touched it
    expect(await shown(cCookie)).toContain(theirs.id);
  });
});

describe('who may', () => {
  it('owner and support make and read notices; billing is refused; each write is in our activity log', async () => {
    const bySupport = await create({}, 'support');
    expect((await as('support').call('GET', `/notices/${bySupport.id}`)).status).toBe(200);
    expect((await as('owner').call('GET', '/notices')).body.items.map((n: { id: string }) => n.id)).toContain(
      bySupport.id,
    );
    expect((await as('billing').call('GET', '/notices')).status).toBe(403);
    expect((await as('billing').call('POST', '/notices', notice())).status).toBe(403);
    expect((await as('billing').call('POST', '/notices/audience-count', { audience: 'all' })).status).toBe(
      403,
    );
    const logged = await t.db.withPlatform(
      async (tx) =>
        (
          await sql<{ action: string; result: string }>`
          select action, result from platform.operator_action where action like 'notice.%' order by at`.execute(
            tx.db,
          )
        ).rows,
    );
    expect(logged.map((r) => r.action)).toEqual(
      expect.arrayContaining(['notice.create', 'notice.edit', 'notice.end']),
    );
    expect(logged.filter((r) => r.result === 'refused').map((r) => r.action)).toContain('notice.write');
  });

  it('every ops notice route refuses no session and a CRM session (401); an unknown or malformed id is 404', async () => {
    const id = uuidv7();
    const routes: [method: 'GET' | 'POST', path: string, body?: unknown][] = [
      ['GET', '/notices'],
      ['GET', `/notices/${id}`],
      ['POST', '/notices/audience-count', { audience: 'all' }],
      ['POST', '/notices', notice()],
      ['POST', `/notices/${id}`, notice()],
      ['POST', `/notices/${id}/end`, { reason: 'planned_work' }],
    ];
    for (const [method, path, body] of routes) {
      const anon = new OpsBrowser(api.server.app, { ip: `10.62.1.${++ip}` });
      expect((await anon.call(method, path, body, { csrf: 'x' })).status, `${method} ${path}`).toBe(401);
      const r = await api.server.app.inject({
        method,
        url: `/ops/v1${path}`,
        headers: {
          host: OPS_HOST,
          cookie: `__Host-crm_session=${a1}`,
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
      });
      expect(r.statusCode, `${method} ${path}`).toBe(401);
    }
    for (const bad of [id, 'not-an-id']) {
      expect((await as('owner').call('GET', `/notices/${bad}`)).status).toBe(404);
      expect((await as('owner').call('POST', `/notices/${bad}/end`, { reason: 'planned_work' })).status).toBe(
        404,
      );
    }
  });

  it('the CRM read refuses no session (401) and a service client (403)', async () => {
    expect((await fetch(`${api.base}/v1/notices`)).status).toBe(401);
    expect(
      (await fetch(`${api.base}/v1/notices`, { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(403);
  });
});

describe('plain text and a checked audience', () => {
  it('refuses HTML, a window that ends before it starts or already ended, and unknown codes', async () => {
    const errors = async (over: Record<string, unknown>) => {
      const r = await as('owner').call('POST', '/notices', notice(over));
      expect(r.status).toBe(422);
      return r.body.errors;
    };
    expect(await errors({ text: 'Read <a href="https://x.example.invalid">this</a>' })).toEqual([
      { field: 'text', code: 'html_not_allowed' },
    ]);
    expect(await errors({ title: '<script>' })).toEqual([{ field: 'title', code: 'html_not_allowed' }]);
    expect(await errors({ startsAt: iso(HOUR), endsAt: iso(-HOUR + HOUR / 2) })).toEqual([
      { field: 'endsAt', code: 'before_start' },
    ]);
    expect(await errors({ startsAt: iso(-2 * HOUR), endsAt: iso(-HOUR) })).toEqual([
      { field: 'endsAt', code: 'in_past' },
    ]);
    expect(await errors({ audience: 'plan', planCodes: ['plan9'] })).toEqual([
      { field: 'planCodes', code: 'unknown' },
    ]);
    expect(await errors({ audience: 'country', countryCodes: ['ZZ'] })).toEqual([
      { field: 'countryCodes', code: 'unknown' },
    ]);
    expect(await errors({ audience: 'businesses', businessIds: [uuidv7()] })).toEqual([
      { field: 'businessIds', code: 'unknown' },
    ]);
    expect(await errors({ audience: 'plan' })).toEqual([{ field: 'planCodes', code: 'required' }]);
    // a less-than sign that is not a tag is plain text
    expect(
      (await as('owner').call('POST', '/notices', notice({ text: 'Fewer than 3 < 5 seats' }))).status,
    ).toBe(201);
  });
});

describe('the e-mail to admins', () => {
  it('goes to the admins of the matched businesses only, once', async () => {
    const before = noticeMailsTo().length;
    await create({
      audience: 'businesses',
      businessIds: [C.tenantId],
      emailAdmins: true,
      title: 'New feature',
    });
    // a save queues nothing itself: the worker's hourly sweep does
    await drain();
    expect(noticeMailsTo().slice(before)).toEqual([]);
    await armNoticeMailsEverywhere(t.db, registry, clock, () => {
      throw new Error('arm failed');
    });
    await drain();
    const sent = noticeMailsTo().slice(before);
    expect(sent).toEqual([C_ADMIN]);
    const mail = mailer.adminNotices.filter((m) => m.kind === 'platform_notice').at(-1);
    expect(mail?.facts).toMatchObject({ title: 'New feature', link: 'https://app.example.invalid/' });
    // the next sweep finds the claim: nothing more is sent
    await armNoticeMailsEverywhere(t.db, registry, clock, () => {
      throw new Error('arm failed');
    });
    await drain();
    expect(noticeMailsTo().slice(before)).toEqual([C_ADMIN]);
    expect(noticeMailsTo()).not.toContain(C_BYSTANDER);
    expect(noticeMailsTo()).not.toContain(A_ADMIN);
  });
});
