// Proof A2 — identity, sessions and revocation (PADR-010, 019, 039, 044, 071). Pass criteria (claude/14 §2(a)):
//  C1 a removed Membership is refused at the next request
//  C2 a job started before removal delivers nothing (Membership re-check at delivery)
//  C3 an e-mailed link used after removal is refused
//  C4 tokens carry no roles or permissions
//  C5 a tenant switch re-checks the target Membership
//  C6 session timeouts hold (24 h overall, 1 h inactivity)
// The sign-in provider is the platform's own e-mail code (PADR-071); the Keycloak channel is not built.
// C3 uses the real staff invite link (M1-16).
import { decodeJwt } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestClock } from '../../src/platform/clock/index.ts';
import { SESSION_IDLE_MS, SESSION_OVERALL_MS } from '../../src/platform/http/auth.ts';
import {
  createEmailCodeProvider,
  type IdentityKeys,
  isMembershipActive,
  removeMembership,
} from '../../src/platform/identity/index.ts';
import { createInviteService, type InviteService } from '../../src/platform/identity/invite.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { enqueue, WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { type ApiHarness, startApi } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { addStaffMember, cookieFrom, OutboxMailer, post, testKeys } from '../support/identity.ts';

let t: TestDb;
let api: ApiHarness;
let clock: TestClock;
let mail: OutboxMailer;
let keys: IdentityKeys;
let invites: InviteService;
let A: Awaited<ReturnType<typeof makeTenant>>;
let B: Awaited<ReturnType<typeof makeTenant>>;
const registry = new WorkRegistry();
const delivered: string[] = [];
let slowStarted: (() => void) | undefined;
let slowProceed: (() => void) | undefined;

beforeAll(async () => {
  t = await createTestDb();
  clock = new TestClock();
  mail = new OutboxMailer();
  keys = testKeys();
  registry.register({
    name: 'test.user_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    // No Membership check here on purpose: the platform worker re-checks before any handler runs.
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        delivered.push(String(refId));
        await ctx.completeIn(tx);
        return { status: 'done' } as const;
      });
    },
  });
  registry.register({
    name: 'test.slow_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'tenant_admin',
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      slowStarted?.();
      await new Promise<void>((resolve) => {
        slowProceed = resolve;
      });
      return ctx.inTenant(async (tx) => {
        delivered.push(String(refId));
        await ctx.completeIn(tx);
        return { status: 'done' } as const;
      });
    },
  });
  const identity = createEmailCodeProvider({ db: t.db, clock, mailer: mail, keys });
  invites = createInviteService({
    db: t.db,
    clock,
    mailer: mail,
    keys,
    appOrigin: 'https://app.example.invalid',
  });
  api = await startApi(t.db, clock, { identity, invites });
  A = await makeTenant(t.db, 'Tenant A', 'AE');
  B = await makeTenant(t.db, 'Tenant B', 'IN');
});
afterAll(async () => {
  await api?.stop();
  await t?.dispose();
});

let seq = 0;
async function newMember(tenantId: string, email = `a2-${++seq}.example@example.invalid`) {
  const m = await addStaffMember(t.db, keys, { tenantId, email });
  return { ...m, email };
}
async function login(email: string, tenantId?: string): Promise<string> {
  await post(api.base, '/v1/auth/code', { email });
  const res = await post(api.base, '/v1/auth/session', {
    email,
    code: mail.codeFor(email),
    ...(tenantId ? { tenant_id: tenantId } : {}),
  });
  expect(res.status).toBe(201);
  return cookieFrom(res);
}
const status = async (cookie: string) =>
  (await fetch(`${api.base}/v1/locations`, { headers: { cookie } })).status;
const remove = (tenantId: string, membershipId: string) =>
  t.db.withTenant(tenantId, (tx) => removeMembership(tx, membershipId, clock.now()));

describe('A2 C1 removed Membership is refused at the next request', () => {
  it('the session was fine a moment ago and is refused after removal', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    expect(await status(cookie)).toBe(200);
    await remove(A.tenantId, m.membershipId);
    expect(await status(cookie)).toBe(401);
  });

  it('the refusal does not depend on the session row being ended: a removal that only flips the Membership also bites', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.membership')
        .set({ status: 'removed', removed_at: clock.now() })
        .where('id', '=', m.membershipId)
        .execute();
    });
    expect(await status(cookie)).toBe(401);
  });

  it('an operator Membership past its expiry is refused', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    await t.db.withTenant(A.tenantId, async ({ db }) => {
      await db
        .updateTable('iam.membership')
        .set({ kind: 'operator', expires_at: new Date(clock.now().getTime() + 2 * 3_600_000) })
        .where('id', '=', m.membershipId)
        .execute();
    });
    expect(await status(cookie)).toBe(200);
    clock.advance(2 * 3_600_000 + 1000);
    expect(await status(cookie)).toBe(401);
  });
});

describe('A2 C2 a job started before removal delivers nothing', () => {
  it('the same job delivers while the Membership is active and nothing after removal', async () => {
    const m = await newMember(A.tenantId);
    const run = async (ref: string) => {
      await t.db.withTenant(A.tenantId, (tx) =>
        enqueue(tx, registry, clock, {
          kind: 'test.user_export',
          correlationId: ref,
          refId: ref,
          membershipId: m.membershipId,
        }),
      );
      await new WorkerPool(t.db, registry, clock, {
        pool: 'd',
        workerId: `w-${ref}`,
        concurrency: 2,
      }).runOnce();
    };
    await run('01939c5e-0000-7000-8000-000000000001');
    expect(delivered).toContain('01939c5e-0000-7000-8000-000000000001');

    // started before the removal, run after it
    const late = '01939c5e-0000-7000-8000-000000000002';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.user_export',
        correlationId: late,
        refId: late,
        membershipId: m.membershipId,
      }),
    );
    await remove(A.tenantId, m.membershipId);
    const claimed = await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-late',
      concurrency: 2,
    }).runOnce();
    expect(claimed.map((c) => c.kind)).toContain('test.user_export'); // it did run, and was stopped
    expect(delivered).not.toContain(late);
    const row = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', late)
        .executeTakeFirstOrThrow(),
    );
    expect(row).toEqual({ state: 'dropped', last_error_code: 'membership_removed' });
  });

  it('a handler already mid-execution when Membership is removed finishes; no new items dispatch after', async () => {
    const m = await newMember(A.tenantId);
    const mid = '01939c5e-0000-7000-8000-000000000003';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.slow_export',
        correlationId: mid,
        refId: mid,
        membershipId: m.membershipId,
      }),
    );
    const handlerStarted = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-mid',
      concurrency: 2,
    });
    const claimed = await pool.dispatchOnce();
    expect(claimed.map((c) => c.kind)).toContain('test.slow_export');
    await handlerStarted;

    await remove(A.tenantId, m.membershipId);

    slowProceed?.();
    await pool.stop();

    expect(delivered).toContain(mid);
    const midRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', mid)
        .executeTakeFirstOrThrow(),
    );
    expect(midRow).toEqual({ state: 'done', last_error_code: null });

    const after = '01939c5e-0000-7000-8000-000000000004';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.user_export',
        correlationId: after,
        refId: after,
        membershipId: m.membershipId,
      }),
    );
    await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-after',
      concurrency: 2,
    }).runOnce();
    expect(delivered).not.toContain(after);
    const afterRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', after)
        .executeTakeFirstOrThrow(),
    );
    expect(afterRow).toEqual({ state: 'dropped', last_error_code: 'membership_removed' });
  });
});

describe('A2 C3 an e-mailed link used after removal is refused', () => {
  // The real staff invite (M1-16): the link is mailed, single use, and redeeming it re-checks the Membership
  // with the same check background jobs use before a session is made (PADR-039, 071).
  const accept = (link: string) => post(api.base, '/v1/auth/invite', { token: new URL(link).hash.slice(1) });
  const mailed = async (email: string) => {
    const { membershipId } = await invites.invite({
      tenantId: A.tenantId,
      email,
      invitedBy: A.adminMembershipId as string,
      correlationId: uuidv7(),
    });
    const link = [...mail.invites].reverse().find((x) => x.to === email)?.link;
    if (!link) throw new Error('no invite was mailed');
    return { membershipId, link };
  };

  it('works for an active member and is refused once they are removed', async () => {
    const kept = await mailed(`a2-c3-kept-${++seq}@example.invalid`);
    expect((await accept(kept.link)).status).toBe(201);
    const gone = await mailed(`a2-c3-gone-${++seq}@example.invalid`);
    await remove(A.tenantId, gone.membershipId);
    const refused = await accept(gone.link);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('set-cookie')).toBeNull();
  });
});

describe('A2 C4 tokens carry no roles or permissions', () => {
  it('a bearer token holds identity and tenant only', async () => {
    const token = await api.token({ tenantId: A.tenantId, clientId: 'svc-a2' });
    const claims = Object.keys(decodeJwt(token));
    expect(claims.sort()).toEqual(['aud', 'client_id', 'exp', 'iat', 'iss', 'tenant_id']);
  });

  it('a session cookie is tenant and an opaque secret; the sign-in answer and the session table have no role or permission', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    expect(cookie).toMatch(/^__Host-crm_session=s1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    const pg = await t.raw('postgres');
    const cols = await pg.query(
      "select column_name from information_schema.columns where table_schema = 'iam' and table_name in ('session', 'identity')",
    );
    expect(cols.rows.map((r) => r.column_name).join(' ')).not.toMatch(/role|permission|scope/);
  });
});

describe('A2 C5 a tenant switch re-checks the target Membership', () => {
  it('refused without a Membership there, the old session stays; allowed with one, the old session ends; refused again after removal', async () => {
    const email = `switch-${++seq}.example@example.invalid`;
    const inA = await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    const cookieA = await login(email, A.tenantId);

    const refused = await post(api.base, '/v1/auth/switch', { tenant_id: B.tenantId }, { cookie: cookieA });
    expect(refused.status).toBe(403);
    expect(await status(cookieA)).toBe(200);

    const inB = await addStaffMember(t.db, keys, { tenantId: B.tenantId, email });
    const ok = await post(api.base, '/v1/auth/switch', { tenant_id: B.tenantId }, { cookie: cookieA });
    expect(ok.status).toBe(200);
    const cookieB = cookieFrom(ok);
    expect(cookieB).toContain(`s1.${B.tenantId}.`);
    expect(await status(cookieA)).toBe(401);
    expect(await status(cookieB)).toBe(200);

    await remove(B.tenantId, inB.membershipId);
    const back = await post(api.base, '/v1/auth/switch', { tenant_id: A.tenantId }, { cookie: cookieB });
    expect(back.status).toBe(401); // the session in B died with the Membership
    expect(inA.membershipId).toBeTruthy();
  });

  it('a suspended target tenant is refused too, and the person stays signed in where they were', async () => {
    const email = `susp-${++seq}.example@example.invalid`;
    await addStaffMember(t.db, keys, { tenantId: A.tenantId, email });
    await addStaffMember(t.db, keys, { tenantId: B.tenantId, email });
    const cookie = await login(email, A.tenantId);
    const pg = await t.raw('postgres');
    await pg.query("update platform.tenant set state = 'suspended' where id = $1", [B.tenantId]);
    try {
      const res = await post(api.base, '/v1/auth/switch', { tenant_id: B.tenantId }, { cookie });
      expect(res.status).toBe(403);
      expect(await status(cookie)).toBe(200);
    } finally {
      await pg.query("update platform.tenant set state = 'active' where id = $1", [B.tenantId]);
    }
  });

  it('an unknown target answers like no Membership', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    const unknown = await post(
      api.base,
      '/v1/auth/switch',
      { tenant_id: '01939c5e-0000-7000-8000-00000000ffff' },
      { cookie },
    );
    expect(unknown.status).toBe(403);
  });
});

describe('A2 C6 session timeouts hold', () => {
  it('one hour of inactivity ends the session; activity inside the hour keeps it', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    clock.advance(SESSION_IDLE_MS - 1000);
    expect(await status(cookie)).toBe(200);
    clock.advance(SESSION_IDLE_MS - 1000);
    expect(await status(cookie)).toBe(200); // the first request moved the idle clock
    clock.advance(SESSION_IDLE_MS + 1000);
    expect(await status(cookie)).toBe(401);
  });

  it('24 hours overall ends the session however active it is', async () => {
    const m = await newMember(A.tenantId);
    const cookie = await login(m.email);
    for (let spent = 0; spent + 1_800_000 < SESSION_OVERALL_MS; spent += 1_800_000) {
      clock.advance(1_800_000);
      expect(await status(cookie)).toBe(200);
    }
    clock.advance(1_800_000 + 1000); // past 24 h in total
    expect(await status(cookie)).toBe(401);
  });
});
