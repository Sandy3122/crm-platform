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
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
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
import { createAccess } from '../../src/platform/policy/index.ts';
import { enqueue, type PermissionAtFence, WorkerPool, WorkRegistry } from '../../src/platform/work/index.ts';
import { type ApiHarness, grantPermissions, startApi } from '../support/api.ts';
import { createTestDb, makeTenant, type TestDb } from '../support/db.ts';
import { addStaffMember, cookieFrom, OutboxMailer, post, testKeys } from '../support/identity.ts';
import { setStamp } from '../support/second-factor.ts';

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
const resultsDeleted: string[] = [];
const deleterFailedOnce = new Set<string>();
let slowStarted: (() => void) | undefined;
let slowProceed: (() => void) | undefined;
let lockGateStarted: (() => void) | undefined;
let lockGateProceed: (() => void) | undefined;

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
    // No Membership check here on purpose: the platform worker re-checks before any handler runs, and
    // deliverIn re-checks again at the completion and delivery fence (PADR-074) before the handoff.
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        await ctx.deliverIn(tx, () => {
          delivered.push(String(refId));
        });
        return { status: 'done' } as const;
      });
    },
  });
  // PADR-074 Decision 3, the permission half: a kind whose result is handed to the person who started it and whose
  // route checked a permission to start it declares that permission, and the fence asks for it again.
  registry.register({
    name: 'test.permissioned_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    deliverPermission: 'export.run',
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        await ctx.deliverIn(tx, () => {
          delivered.push(String(refId));
        });
        return { status: 'done' } as const;
      });
    },
  });
  // M11-11: a kind whose delivery needs SEVERAL permissions (a list): the requester must hold every one at the fence.
  registry.register({
    name: 'test.permissioned_list_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    deliverPermission: ['export.run', 'health_data.view'],
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        await ctx.deliverIn(tx, () => {
          delivered.push(String(refId));
        });
        return { status: 'done' } as const;
      });
    },
  });
  // A declaring kind that tries to finish through plain completeIn. The platform must refuse the path, not
  // trust the handler to pick the right one (M6-02 open limit 2, closed 2026-12-05).
  registry.register({
    name: 'test.bypass_complete',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    deliverPermission: 'export.run',
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        await ctx.completeIn(tx); // the wrong path for a declaring kind
        delivered.push(String(refId));
        return { status: 'done' } as const;
      });
    },
  });
  // A declaring kind that returns done without going through the fence at all.
  registry.register({
    name: 'test.bypass_done',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    deliverPermission: 'export.run',
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      delivered.push(String(refId));
      return { status: 'done' } as const;
    },
  });
  // A declaring kind whose deleter fails the first time it is asked: proves a result that cannot be deleted is
  // not written off as finished (isolation-auditor, 2026-12-05, medium M1).
  registry.register({
    name: 'test.stubborn_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    deliverPermission: 'export.run',
    deleteWithheldResult: async (tx, item) => {
      const r = await tx.db
        .selectFrom('platform.work_item')
        .select('ref_id')
        .where('id', '=', item.id)
        .executeTakeFirstOrThrow();
      const ref = String(r.ref_id);
      if (!deleterFailedOnce.has(ref)) {
        deleterFailedOnce.add(ref);
        throw new Error('the result store is unreachable');
      }
      resultsDeleted.push(ref);
    },
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        await ctx.deliverIn(tx, () => {
          delivered.push(String(refId));
        });
        return { status: 'done' } as const;
      });
    },
  });
  // A declaring kind that stores its result, so the fence has something to delete when it withholds
  // (PADR-074 Decision 3, "a result holding patient data is deleted").
  registry.register({
    name: 'test.deleting_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 30_000,
    timeoutMs: 10_000,
    deadLetterOwner: 'tenant_admin',
    deliverPermission: 'export.run',
    // A real deleter removes the stored result through this very transaction; here it records that it ran,
    // reading the item's own row so the test also proves the deleter is given a usable tenant transaction.
    deleteWithheldResult: async (tx, item) => {
      const r = await tx.db
        .selectFrom('platform.work_item')
        .select('ref_id')
        .where('id', '=', item.id)
        .executeTakeFirstOrThrow();
      resultsDeleted.push(String(r.ref_id));
    },
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx.inTenant(async (tx) => {
        await ctx.deliverIn(tx, () => {
          delivered.push(String(refId));
        });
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
        await ctx.deliverIn(tx, () => {
          delivered.push(String(refId));
        });
        return { status: 'done' } as const;
      });
    },
  });
  registry.register({
    name: 'test.locking_export',
    pool: 'd',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'after', ms: 3_600_000 },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 1, baseDelayMs: 1000, maxDelayMs: 10_000 },
    leaseMs: 60_000,
    timeoutMs: 30_000,
    deadLetterOwner: 'tenant_admin',
    // deliverIn has already taken the fence lock and the Membership FOR SHARE lock by the time
    // deliver() runs: this kind holds deliver() open on a gate so a test can race a removal against it.
    handler: async (ctx) => {
      const { refId } = await ctx.details();
      return ctx
        .inTenant(async (tx) =>
          ctx.deliverIn(tx, async () => {
            lockGateStarted?.();
            await new Promise<void>((resolve) => {
              lockGateProceed = resolve;
            });
            delivered.push(String(refId));
          }),
        )
        .then(() => ({ status: 'done' }) as const);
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
    // M10-04b: an operator session is gated unless it carries a second-factor stamp; this test is about the expiry, so stamp it
    await setStamp(t, cookie.replace('__Host-crm_session=', ''), clock.now());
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

    // The handler finished (PADR-074), but its result is held back at the completion and delivery
    // fence: nothing is handed to the removed person.
    expect(delivered).not.toContain(mid);
    const midRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', mid)
        .executeTakeFirstOrThrow(),
    );
    expect(midRow).toEqual({ state: 'withheld', last_error_code: 'membership_removed' });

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

  it('system work (no Membership id) is never withheld, even with a removed Membership in the same tenant', async () => {
    const m = await newMember(A.tenantId);
    await remove(A.tenantId, m.membershipId);
    const sys = '01939c5e-0000-7000-8000-000000000005';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.user_export',
        correlationId: sys,
        refId: sys,
        // no membershipId: this item carries no Membership, as a workflow run does (PADR-074 scope).
      }),
    );
    await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-sys',
      concurrency: 2,
    }).runOnce();
    expect(delivered).toContain(sys);
    const sysRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', sys)
        .executeTakeFirstOrThrow(),
    );
    expect(sysRow).toEqual({ state: 'done', last_error_code: null });
  });

  it('a claim lost to another worker mid-handler never delivers through deliverIn (fenced by attempt, not Membership)', async () => {
    const m = await newMember(A.tenantId);
    const lost = '01939c5e-0000-7000-8000-000000000006';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.slow_export',
        correlationId: lost,
        refId: lost,
        membershipId: m.membershipId,
      }),
    );
    const handlerStarted = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const fenced: string[] = [];
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-lost',
      concurrency: 2,
      onOutcome: (_i, o) => fenced.push(o.status),
    });
    const claimed = await pool.dispatchOnce();
    expect(claimed.map((c) => c.kind)).toContain('test.slow_export');
    await handlerStarted;

    // Simulate another worker reclaiming the lease (a lost heartbeat) while this handler still runs:
    // bump the stored attempt directly, so this handler's attempt no longer matches when it finishes.
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db.updateTable('platform.work_item').set({ attempt: 2 }).where('ref_id', '=', lost).execute(),
    );

    slowProceed?.();
    await pool.stop();

    // The fence is checked BEFORE deliver(): a lost claim never hands anything over.
    expect(delivered).not.toContain(lost);
    expect(fenced).toEqual(['fenced']);

    // Clean up directly (not through the real pool: test.slow_export's handler would block again on
    // the shared slowProceed gate): mark the simulated "other worker"'s attempt 2 done, so this item
    // does not sit claimed forever and starve later tests sharing this registry and pool.
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .updateTable('platform.work_item')
        .set({ state: 'done', finished_at: clock.now(), lease_until: null, last_error_code: null })
        .where('ref_id', '=', lost)
        .execute(),
    );
  });

  it("another tenant's Membership id on a work item is never active: nothing in A's session can see it, so it never delivers", async () => {
    const other = await newMember(B.tenantId);
    const crossTenant = '01939c5e-0000-7000-8000-000000000007';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.user_export',
        correlationId: crossTenant,
        refId: crossTenant,
        // Tenant B's membership id placed on a tenant-A item (no FK enforces this at the database
        // level today — see PADR-003 RLS as the actual boundary): under A's RLS session this id
        // resolves to no row, so it must never be treated as active, at the pre-run check and
        // (were it ever to reach it) at the deliverIn fence, which reads the same table the same way.
        membershipId: other.membershipId,
      }),
    );
    await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-cross',
      concurrency: 2,
    }).runOnce();
    expect(delivered).not.toContain(crossTenant);
    const crossRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', crossTenant)
        .executeTakeFirstOrThrow(),
    );
    // Caught by the pre-run check (same RLS-scoped lookup the deliverIn fence uses) before the
    // handler ever starts, so the item is dropped, never withheld.
    expect(crossRow).toEqual({ state: 'dropped', last_error_code: 'membership_removed' });
  });

  it('deliverIn holds a lock on the Membership row: a removal racing the delivery blocks until it commits, and the already-checked item still delivers', async () => {
    const m = await newMember(A.tenantId);
    const raced = '01939c5e-0000-7000-8000-000000000008';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.locking_export',
        correlationId: raced,
        refId: raced,
        membershipId: m.membershipId,
      }),
    );
    const gateReached = new Promise<void>((resolve) => {
      lockGateStarted = resolve;
    });
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-race',
      concurrency: 2,
    });
    const claimed = await pool.dispatchOnce();
    expect(claimed.map((c) => c.kind)).toContain('test.locking_export');
    await gateReached; // deliverIn has already taken its FOR UPDATE and FOR SHARE locks by now

    // Fire the removal while deliver() is still gated open: without the FOR SHARE lock this would
    // complete immediately (a plain SELECT-then-UPDATE with nothing to wait for).
    let removed = false;
    const removal = remove(A.tenantId, m.membershipId).then(() => {
      removed = true;
    });
    try {
      await new Promise((r) => setTimeout(r, 300));
      expect(removed).toBe(false); // still blocked: the lock from deliverIn's check is held
    } finally {
      // Always release the gate, even if the assertion above throws (a regression here must fail
      // this test red, not hang the suite forever on an open transaction).
      lockGateProceed?.();
    }
    await pool.stop();
    await removal;
    expect(removed).toBe(true);

    // The check ran, and committed its decision, before the removal could proceed: so the item
    // that was already mid-delivery still delivers, and the removal only takes effect afterwards.
    expect(delivered).toContain(raced);
    const racedRow = await t.db.withTenant(A.tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', raced)
        .executeTakeFirstOrThrow(),
    );
    expect(racedRow).toEqual({ state: 'done', last_error_code: null });
  });

  it('a withheld result is reported to onOutcome as withheld, not as done', async () => {
    const m = await newMember(A.tenantId);
    const mid2 = '01939c5e-0000-7000-8000-000000000009';
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.slow_export',
        correlationId: mid2,
        refId: mid2,
        membershipId: m.membershipId,
      }),
    );
    const handlerStarted = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const outcomes: string[] = [];
    const pool = new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: 'w-mid2',
      concurrency: 2,
      onOutcome: (_i, o) => outcomes.push(o.status),
    });
    const claimed = await pool.dispatchOnce();
    expect(claimed.map((c) => c.kind)).toContain('test.slow_export');
    await handlerStarted;
    await remove(A.tenantId, m.membershipId);
    slowProceed?.();
    await pool.stop();
    expect(outcomes).toEqual(['withheld']); // not 'done': the metrics must match the database state
  });
});

describe('A2 C2 the fence re-checks the permission too, not only the Membership (PADR-074 Decision 3)', () => {
  // The real enforcement point, bound to the real permission catalogue: these tests prove the wiring the worker
  // uses (src/app/worker.ts), not a stand-in. The work queue never reads grants itself.
  const catalogue = buildPermissionCatalogue();
  // Exactly what src/app/worker.ts wires, the Location included: the fence asks about the scope the route
  // checked, so a right held at one Location answers for an item scoped to that Location.
  const realCheck: PermissionAtFence = (tx, membershipId, permission, locationId) =>
    createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }).can(
      permission,
      locationId ?? undefined,
    );

  const arm = async (tenantId: string, membershipId: string, ref: string) => {
    await t.db.withTenant(tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.permissioned_export',
        correlationId: ref,
        refId: ref,
        membershipId,
      }),
    );
  };
  const run = async (ref: string, holdsPermission?: PermissionAtFence) => {
    const claimed = await new WorkerPool(t.db, registry, clock, {
      pool: 'd',
      workerId: `perm-${ref.slice(-4)}`,
      concurrency: 1,
      ...(holdsPermission ? { holdsPermission } : {}),
    }).runOnce();
    return claimed;
  };
  const itemOf = (tenantId: string, ref: string) =>
    t.db.withTenant(tenantId, ({ db }) =>
      db
        .selectFrom('platform.work_item')
        .select(['state', 'last_error_code'])
        .where('ref_id', '=', ref)
        .executeTakeFirstOrThrow(),
    );

  it('the person still holding the permission gets the result; the work runs and the item is done', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await arm(A.tenantId, m.membershipId, ref);
    expect((await run(ref, realCheck)).map((c) => c.kind)).toContain('test.permissioned_export');
    expect(delivered).toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({ state: 'done', last_error_code: null });
  });

  it('the right taken away while the handler ran holds the result back: withheld, permission_removed, and the handler still ran', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await arm(A.tenantId, m.membershipId, ref);
    // the role assignment goes before the item runs: the Membership stays ACTIVE, only the right is gone
    await t.db.withTenant(A.tenantId, ({ db }) =>
      db.deleteFrom('iam.role_assignment').where('membership_id', '=', m.membershipId).execute(),
    );
    expect((await run(ref, realCheck)).map((c) => c.kind)).toContain('test.permissioned_export');
    expect(delivered).not.toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
    // the Membership itself is untouched, so this withholding is about the permission and nothing else
    expect(
      await t.db.withTenant(A.tenantId, (tx) => isMembershipActive(tx, m.membershipId, clock.now())),
    ).toBe(true);
  });

  it('a person who never held the permission is held back the same way (the fence is not only about a change)', async () => {
    const m = await newMember(A.tenantId);
    const ref = uuidv7();
    await arm(A.tenantId, m.membershipId, ref);
    await run(ref, realCheck);
    expect(delivered).not.toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
  });

  it('a kind whose delivery permission is a LIST: delivered when the requester holds every entry, withheld when any one is missing', async () => {
    const both = ['export.run', 'health_data.view'];
    const armList = (tenantId: string, membershipId: string, ref: string) =>
      t.db.withTenant(tenantId, (tx) =>
        enqueue(tx, registry, clock, {
          kind: 'test.permissioned_list_export',
          correlationId: ref,
          refId: ref,
          membershipId,
        }),
      );
    const cases = [
      { held: both, delivered: true },
      { held: ['export.run'], delivered: false },
      { held: ['health_data.view'], delivered: false },
      { held: [], delivered: false },
    ];
    for (const c of cases) {
      const m = await newMember(A.tenantId);
      await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, c.held);
      const ref = uuidv7();
      await armList(A.tenantId, m.membershipId, ref);
      expect((await run(ref, realCheck)).map((k) => k.kind)).toContain('test.permissioned_list_export');
      expect(delivered.includes(ref), `held ${c.held.join(',') || 'nothing'}`).toBe(c.delivered);
      expect(await itemOf(A.tenantId, ref)).toEqual(
        c.delivered
          ? { state: 'done', last_error_code: null }
          : { state: 'withheld', last_error_code: 'permission_removed' },
      );
    }
  });

  it('a deployment that wired no permission check withholds rather than delivers: the fence fails closed', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await arm(A.tenantId, m.membershipId, ref);
    await run(ref); // no holdsPermission at all
    expect(delivered).not.toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_check_missing',
    });
  });

  it("the same permission granted in ANOTHER tenant counts for nothing: the fence reads the item's own tenant", async () => {
    const m = await newMember(A.tenantId);
    const other = await newMember(B.tenantId);
    // B's member holds it; A's does not. The ids differ, and the grant is in B's rows.
    await grantPermissions(t.db, B.tenantId, { kind: 'membership', id: other.membershipId }, ['export.run']);
    const ref = uuidv7();
    await arm(A.tenantId, m.membershipId, ref);
    await run(ref, realCheck);
    expect(delivered).not.toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
    // and B's own item, armed for the member who does hold it, is delivered
    const good = uuidv7();
    await arm(B.tenantId, other.membershipId, good);
    await run(good, realCheck);
    expect(delivered).toContain(good);
    expect(await itemOf(B.tenantId, good)).toEqual({ state: 'done', last_error_code: null });
  });

  it('a kind that declares no permission is untouched by any of this, wired or not', async () => {
    const m = await newMember(A.tenantId);
    const ref = uuidv7();
    await t.db.withTenant(A.tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind: 'test.user_export',
        correlationId: ref,
        refId: ref,
        membershipId: m.membershipId,
      }),
    );
    await run(ref, realCheck); // the member holds nothing, and it still delivers
    expect(delivered).toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({ state: 'done', last_error_code: null });
  });

  // The two ways a declaring kind could once go around its own fence (M6-02's open limit 2, closed 2026-12-05).
  // Both are now refused by the platform, so a kind cannot ask for the check and then take another path. These
  // matter because the handler, not the fence, used to decide: one wrong call and a result reached a person whose
  // right had been taken away.
  const armKind = async (
    kind: string,
    tenantId: string,
    membershipId: string,
    ref: string,
    deliverLocationId?: string,
  ) => {
    await t.db.withTenant(tenantId, (tx) =>
      enqueue(tx, registry, clock, {
        kind,
        correlationId: ref,
        refId: ref,
        membershipId,
        ...(deliverLocationId ? { deliverLocationId } : {}),
      }),
    );
  };

  it('a declaring kind that calls completeIn is refused: nothing is handed over and the item is dead, not done', async () => {
    const m = await newMember(A.tenantId);
    // The person DOES hold the right: the point is the path, not the permission.
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await armKind('test.bypass_complete', A.tenantId, m.membershipId, ref);
    await run(ref, realCheck);
    expect(delivered).not.toContain(ref); // completeIn threw before the push
    expect(await itemOf(A.tenantId, ref)).toEqual({ state: 'dead', last_error_code: 'fence_required' });
  });

  it('a declaring kind that returns done without the fence ends dead with fence_bypassed, never done', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await armKind('test.bypass_done', A.tenantId, m.membershipId, ref);
    await run(ref, realCheck);
    // The handler did push (we cannot un-run a handler), but the item is NOT recorded as a delivery:
    // the permission was never re-checked, so the dead-letter owner is told instead.
    expect(await itemOf(A.tenantId, ref)).toEqual({ state: 'dead', last_error_code: 'fence_bypassed' });
  });

  // PADR-074 Decision 3, last part: "a result holding patient data is deleted".
  it('a withheld result is deleted in the same transaction as the withholding', async () => {
    const m = await newMember(A.tenantId); // holds nothing: the fence will withhold
    const ref = uuidv7();
    await armKind('test.deleting_export', A.tenantId, m.membershipId, ref);
    await run(ref, realCheck);
    expect(delivered).not.toContain(ref);
    expect(resultsDeleted).toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
  });

  // The scope the route checked, carried on the item (M6-02's open limit 1, closed 2026-12-05). Before this, the
  // fence asked tenant-wide, so clinic staff who hold a right at ONE Location - the usual setup - had their own
  // results withheld as if the right had been taken away. That is the case this pair pins down.
  it('a Location-scoped grant delivers when the item carries that Location', async () => {
    const m = await newMember(A.tenantId);
    const locationId = A.locationIds[0] as string;
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['export.run'],
      locationId,
    );
    const ref = uuidv7();
    await armKind('test.permissioned_export', A.tenantId, m.membershipId, ref, locationId);
    await run(ref, realCheck);
    expect(delivered).toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({ state: 'done', last_error_code: null });
  });

  it('the same grant does NOT deliver an item scoped to another Location, nor one asking tenant-wide', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['export.run'],
      A.locationIds[0] as string,
    );
    // A Location this grant does not cover. It is also a Location that does not exist, which is the second
    // thing worth pinning: the column carries no foreign key, and an ID that leads nowhere must fail CLOSED.
    const other = uuidv7();
    await armKind('test.permissioned_export', A.tenantId, m.membershipId, other, other);
    await run(other, realCheck);
    expect(delivered).not.toContain(other);
    expect(await itemOf(A.tenantId, other)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
    // and no Location at all still means tenant-wide, which this person does not hold
    const wide = uuidv7();
    await armKind('test.permissioned_export', A.tenantId, m.membershipId, wide);
    await run(wide, realCheck);
    expect(delivered).not.toContain(wide);
    expect(await itemOf(A.tenantId, wide)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
  });

  // The composite foreign key on iam.role_assignment means a tenant-A grant can never name a tenant-B Location,
  // so B's real Location id on an A item can only make the check false. Pinned here rather than argued
  // (isolation-auditor, 2026-12-05, low L5).
  it("tenant B's REAL Location id on one of A's items delivers nothing", async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(
      t.db,
      A.tenantId,
      { kind: 'membership', id: m.membershipId },
      ['export.run'],
      A.locationIds[0] as string,
    );
    const ref = uuidv7();
    await armKind('test.permissioned_export', A.tenantId, m.membershipId, ref, B.locationIds[0] as string);
    await run(ref, realCheck);
    expect(delivered).not.toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'withheld',
      last_error_code: 'permission_removed',
    });
  });

  it('a result that cannot be deleted leaves the item unfinished, and it is deleted on the next try', async () => {
    const m = await newMember(A.tenantId); // holds nothing, so the fence withholds
    const ref = uuidv7();
    await armKind('test.stubborn_export', A.tenantId, m.membershipId, ref);
    await run(ref, realCheck); // the deleter throws: nothing recorded, nothing deleted
    expect(resultsDeleted).not.toContain(ref);
    const afterFirst = await itemOf(A.tenantId, ref);
    // not finished: neither handed over nor written off while its result is still there
    expect(['ready', 'claimed']).toContain(afterFirst.state);
    // the lease runs out and the item is tried again; this time the deleter works
    clock.advance(60_000);
    await run(ref, realCheck);
    expect(resultsDeleted).toContain(ref);
    expect(delivered).not.toContain(ref);
  });

  // The hole the medium finding named: an item can reach a terminal state without ever reaching the fence, and a
  // result an earlier attempt built would then outlive it. Here the Membership is removed BEFORE the handler runs,
  // so the platform drops the item and the fence is never entered.
  it('a result is deleted even when the item is DROPPED before its handler runs', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await armKind('test.deleting_export', A.tenantId, m.membershipId, ref);
    await remove(A.tenantId, m.membershipId); // gone before the worker gets to it
    await run(ref, realCheck);
    expect(delivered).not.toContain(ref);
    expect(resultsDeleted).toContain(ref); // the result does not survive the drop
    expect(await itemOf(A.tenantId, ref)).toEqual({
      state: 'dropped',
      last_error_code: 'membership_removed',
    });
  });

  it('a result that IS delivered is never deleted', async () => {
    const m = await newMember(A.tenantId);
    await grantPermissions(t.db, A.tenantId, { kind: 'membership', id: m.membershipId }, ['export.run']);
    const ref = uuidv7();
    await armKind('test.deleting_export', A.tenantId, m.membershipId, ref);
    await run(ref, realCheck);
    expect(delivered).toContain(ref);
    expect(resultsDeleted).not.toContain(ref);
    expect(await itemOf(A.tenantId, ref)).toEqual({ state: 'done', last_error_code: null });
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
