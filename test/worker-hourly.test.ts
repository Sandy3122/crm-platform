// M12-20: the checks the worker makes at its start and every hour. One that never runs is silent: nothing fails, personal data stays
// too long or a chain that died never starts again. So each is seen to run for a clinic where every one of them fails, each says so by
// its own code, and the next clinic still gets its work, at the start and an hour later. What a check does: in its own test file.
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { secretReferenceCensus } from '../src/app/secret-references.ts';
import { composeWorkerRuntime, startHourlySweeps } from '../src/app/worker.ts';
import { TASK_OVERDUE_SWEEP_KIND } from '../src/modules/task/overdue.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import type { Database, TenantTx } from '../src/platform/db/index.ts';
import { createFiles } from '../src/platform/files/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { fingerprintKeys } from '../src/platform/retention/index.ts';
import type { SecretStore } from '../src/platform/secrets/index.ts';
import { secretOrphansKind } from '../src/platform/secrets/orphans.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { HOUR, insertConnection } from './support/ad-connection.ts';
import { SpyStore } from './support/ad-connection-rig.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const RAW_PURGE = 'inbound.raw_message_purge_arm_failed';
const CLICK_PURGE = 'inquiry.click_id_purge_arm_failed';
const CHAT_CLICK_PURGE = 'conversation.click_id_purge_arm_failed'; // M16-06a
const TAP_PURGE = 'inbound.whatsapp_tap_purge_arm_failed'; // M16-06a
const AI_LOG_PURGE = 'conversation.ai_log_purge_arm_failed'; // M15-IX group C
const CONNECTION_CLEANUP = 'ad_results.connection_cleanup_failed'; // M16 C0
/** one code for each check of a clinic: a check added to the worker is added here */
const CHECKS = [
  'access.admin_role_topup_failed',
  CLICK_PURGE,
  CHAT_CLICK_PURGE,
  TAP_PURGE,
  AI_LOG_PURGE,
  'inquiry.inactivity_arm_failed',
  'inquiry.tracking_setup_arm_failed', // M16-03a
  'inquiry.working_source_arm_failed', // M16-08c
  'task.overdue_arm_failed',
  'notice.mail_arm_failed', // M17-22
  'usage.daily_notice_arm_failed',
  'billing.renewal_arm_failed',
  RAW_PURGE,
  'export.files_expiry_arm_failed', // M12-20-F4 (armed only where files are stored)
  'feed.purge_arm_failed',
  'client_usage.purge_arm_failed',
  'webhook.key_sweep_arm_failed',
  'unite.watch_arm_failed',
  'unite.quiet_check_failed',
  'webhook.senders_arm_failed',
  'webhook.purge_arm_failed',
  'secrets.orphan_sweep_arm_failed', // M15 C1 review (armed only with a store that lists its own secrets)
  'ad_results.rule_check_failed', // M16-11b
  'ad_results.sender_check_failed', // M16-12a
  'ad_results.none_accepted_check_failed', // M16-12a part 2b
  'contact.search_rebuild_arm_failed',
  'company.search_rebuild_arm_failed',
  'inquiry.search_rebuild_arm_failed',
  'messaging.checks_arm_failed',
  CONNECTION_CLEANUP,
  'retention.erasure_key_check_failed', // M12-20-F2 (review M3)
];
const LAST = 'messaging.checks_arm_failed';

const clock = new TestClock('2026-12-24T06:00:00Z');
let t: TestDb;
let root: Awaited<ReturnType<TestDb['raw']>>;
beforeAll(async () => {
  t = await createTestDb();
  root = await t.raw('postgres');
}, 90_000);
afterAll(async () => {
  vi.useRealTimers();
  await t?.dispose();
});

it('each check runs at the start and an hour later, and goes on after an error: the next clinic gets its work', async () => {
  const broken = (await makeTenant(t.db, 'Hourly broken', 'AE')).tenantId;
  const fine = (await makeTenant(t.db, 'Hourly fine', 'AE')).tenantId;
  const leaving = (await makeTenant(t.db, 'Hourly leaving', 'AE')).tenantId;
  const actor = { tenantId: leaving, operator: 'ops.handle', ticket: 'OPS-1220', clock };
  await requestOffboarding(t.db, actor);
  await freezeTenant(t.db, actor);

  const lines: { level: string; event: string; tenant_id: string; error_code?: string }[] = [];
  const baseLog = createLogger({
    clock,
    destination: { write: (l: string) => lines.push(JSON.parse(l)) > 0 } as never,
  });
  let asked = 0; // transactions opened for the broken clinic
  const db = {
    withDispatcher: (fn: never) => t.db.withDispatcher(fn),
    // M17-12/13: the daily decision-due list reads the open payment matters first; M17-16/17: the founder-look sweep
    withPlatform: (fn: never) => t.db.withPlatform(fn),
    withTenant: (id: string, fn: (tx: TenantTx) => Promise<unknown>) => {
      if (id === fine) return t.db.withTenant(id, fn);
      if (id === broken) asked++;
      // a check that reads or writes nothing here would not be noticed as failing, and its code would be missing below
      return fn({
        tenantId: id,
        get db(): never {
          throw Object.assign(new Error('synthetic failure'), { code: 'synthetic' });
        },
      } as unknown as TenantTx);
    },
  } as unknown as Database;
  const { registry } = composeWorkerRuntime({
    config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0' }),
    db: t.db,
    clock,
    logger: baseLog,
  });
  // as the worker does with a store that lists its own secrets (AWS): the kind is registered and the check arms it
  const lister = { listOwn: async () => [] } as unknown as SecretStore; // never called: only the check runs
  registry.register(secretOrphansKind({ secrets: lister, census: secretReferenceCensus, logger: baseLog }));
  const failed = (id: string) =>
    lines.filter((l) => l.level === 'warn' && l.tenant_id === id).map((l) => l.event);
  const round = async () => {
    for (let i = 0; !failed(broken).includes(LAST); i++) {
      if (i > 400) throw new Error(`the round did not end: ${failed(broken).join(', ')}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const overdueOfFine = async () =>
    (
      await root.query(
        "select 1 from platform.work_item where tenant_id = $1 and kind = $2 and state = 'ready'",
        [fine, TASK_OVERDUE_SWEEP_KIND],
      )
    ).rows.length;

  lines.length = 0;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const timer = startHourlySweeps({
    db,
    registry,
    catalogue: platformPermissions(),
    clock,
    log: baseLog.with({ tenantId: 'platform', correlationId: 'test' }),
    baseLog,
    erasureKeys: fingerprintKeys(Buffer.alloc(32, 9)),
    files: createFiles({ dir: tmpdir(), encryptionKey: randomBytes(32) }), // never written: only the check runs
    secrets: lister,
  });
  try {
    await round();
    expect(failed(broken).sort()).toEqual([...CHECKS].sort());
    expect(new Set(lines.filter((l) => l.tenant_id === broken).map((l) => l.error_code))).toEqual(
      new Set(['synthetic']),
    );
    expect(failed(leaving)).toEqual([RAW_PURGE, CLICK_PURGE, CHAT_CLICK_PURGE, TAP_PURGE, AI_LOG_PURGE]);
    expect(failed(fine)).toEqual([]);
    expect(await overdueOfFine()).toBe(1);
    // one more than the codes: the operator's list of overdue bundles, once a day
    expect(asked).toBe(CHECKS.length + 1);

    // the chain of the fine clinic dies; the next hour starts it again
    await root.query("update platform.work_item set state = 'dead' where tenant_id = $1", [fine]);
    lines.length = 0;
    asked = 0;
    vi.advanceTimersByTime(3_599_000);
    expect(asked).toBe(0);
    vi.advanceTimersByTime(1_000);
    await round();
    expect(failed(broken).sort()).toEqual([...CHECKS].sort());
    expect(await overdueOfFine()).toBe(1);
    expect(asked).toBe(CHECKS.length);
  } finally {
    clearInterval(timer);
  }
}, 60_000);

// M16 C0: the check that ends the connections nobody finishes and deletes the tokens nobody uses. The test above shows that it RUNS for every
// clinic and says so by its code when it fails; this one shows what it DOES, in the worker's own timer, on the real store.
it('the hourly clean-up of ad connections deletes the token of a removed or never finished connection, says so when the store is down, and tries again an hour later', async () => {
  const { tenantId: one } = await makeTenant(t.db, 'Hourly ad connection one', 'AE');
  const { tenantId: two } = await makeTenant(t.db, 'Hourly ad connection two', 'AE');
  const store = new SpyStore();
  const old = new Date(clock.now().getTime() - 2 * HOUR);
  const seed = async (tenantId: string, o: Parameters<typeof insertConnection>[2]) => {
    const row = await insertConnection(root, tenantId, o);
    if (row.secretRef) await store.putAt(tenantId, row.secretRef as never, `tok${tenantId.slice(0, 8)}`);
    return row;
  };
  const removed = await seed(one, {
    platform: 'meta',
    purpose: 'results',
    status: 'removed',
    createdAt: old,
  });
  const stale = await seed(one, { platform: 'meta', purpose: 'test', status: 'pending', createdAt: old });
  const young = await seed(one, {
    platform: 'google',
    purpose: 'results',
    status: 'pending',
    // being made when the second round runs (the clock is moved an hour and a minute before it)
    createdAt: new Date(clock.now().getTime() + HOUR),
  });
  const working = await seed(one, {
    platform: 'meta',
    purpose: 'whatsapp',
    status: 'active',
    createdAt: clock.now(),
  });
  const other = await seed(two, { platform: 'meta', purpose: 'results', status: 'removed', createdAt: old });
  const refOf = async (id: string) =>
    (await root.query('select secret_ref, status from adresult.connection where id = $1', [id])).rows[0] as {
      secret_ref: string | null;
      status: string;
    };
  const lines: { level: string; event: string; tenant_id: string; error_code?: string }[] = [];
  const baseLog = createLogger({
    clock,
    destination: { write: (l: string) => lines.push(JSON.parse(l)) > 0 } as never,
  });
  const { registry } = composeWorkerRuntime({
    config: loadConfig({ ...process.env, CRM_HTTP_PORT: '0' }),
    db: t.db,
    clock,
    logger: baseLog,
  });
  const until = async (what: () => Promise<boolean>, why: string) => {
    for (let i = 0; i < 400; i++) {
      if (await what()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`never: ${why}`);
  };
  const cleanupLines = (tenantId: string) =>
    lines.filter((l) => l.event === CONNECTION_CLEANUP && l.tenant_id === tenantId);

  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // a store that is down: the token stays, the reference stays, the line has a code and no reference or token
  store.before.remove = () => Promise.reject(new Error(`store down near ${removed.secretRef}`));
  const down = startHourlySweeps({
    db: t.db,
    registry,
    catalogue: platformPermissions(),
    clock,
    log: baseLog.with({ tenantId: 'platform', correlationId: 'test' }),
    baseLog,
    secrets: store,
  });
  try {
    await until(async () => cleanupLines(one).length > 0, 'the clean-up said the store is down');
    expect(cleanupLines(one)[0]?.error_code).toEqual(expect.any(String));
    expect(JSON.stringify(lines)).not.toContain(removed.secretRef as string);
    expect(store.live.has(removed.secretRef as string), 'the token is still there').toBe(true);
    expect((await refOf(removed.id)).secret_ref, 'and its row still names it').toBe(removed.secretRef);
  } finally {
    clearInterval(down);
  }
  // the store is back; an hour later the same worker's next round deletes it, secret first and then the reference
  store.heal();
  clock.advance(HOUR + 60_000);
  const up = startHourlySweeps({
    db: t.db,
    registry,
    catalogue: platformPermissions(),
    clock,
    log: baseLog.with({ tenantId: 'platform', correlationId: 'test' }),
    baseLog,
    secrets: store,
  });
  try {
    await until(
      async () => (await refOf(removed.id)).secret_ref === null,
      'the removed one forgot its token',
    );
    await until(async () => (await refOf(stale.id)).secret_ref === null, 'the stale pending one ended');
    expect(await refOf(stale.id)).toMatchObject({ status: 'removed', secret_ref: null });
    await until(
      async () => (await refOf(other.id)).secret_ref === null,
      "the other business's removed one too",
    );
    expect(store.live.has(removed.secretRef as string)).toBe(false);
    expect(store.live.has(stale.secretRef as string)).toBe(false);
    expect(store.live.has(other.secretRef as string)).toBe(false);
    // what is working or being made now is left alone, with its token
    expect(await refOf(working.id)).toMatchObject({ status: 'active', secret_ref: working.secretRef });
    expect(await refOf(young.id)).toMatchObject({ secret_ref: young.secretRef });
    expect(store.live.has(working.secretRef as string)).toBe(true);
    expect(store.live.has(young.secretRef as string)).toBe(true);
  } finally {
    clearInterval(up);
    vi.useRealTimers();
  }
}, 60_000);
