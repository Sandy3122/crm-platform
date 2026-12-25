// M12-20: the checks the worker makes at its start and every hour. One that never runs is silent: nothing fails, personal data stays
// too long or a chain that died never starts again. So each is seen to run for a clinic where every one of them fails, each says so by
// its own code, and the next clinic still gets its work, at the start and an hour later. What a check does: in its own test file.
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { composeWorkerRuntime, startHourlySweeps } from '../src/app/worker.ts';
import { TASK_OVERDUE_SWEEP_KIND } from '../src/modules/task/overdue.ts';
import { TestClock } from '../src/platform/clock/index.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import type { Database, TenantTx } from '../src/platform/db/index.ts';
import { createLogger } from '../src/platform/log/index.ts';
import { platformPermissions } from '../src/platform/policy/index.ts';
import { freezeTenant, requestOffboarding } from '../src/platform/tenancy/offboarding.ts';
import { createTestDb, makeTenant, type TestDb } from './support/db.ts';

const RAW_PURGE = 'inbound.raw_message_purge_arm_failed';
const CLICK_PURGE = 'inquiry.click_id_purge_arm_failed';
const CHAT_CLICK_PURGE = 'conversation.click_id_purge_arm_failed'; // M16-06a
const TAP_PURGE = 'inbound.whatsapp_tap_purge_arm_failed'; // M16-06a
/** one code for each check of a clinic: a check added to the worker is added here */
const CHECKS = [
  'access.admin_role_topup_failed',
  CLICK_PURGE,
  CHAT_CLICK_PURGE,
  TAP_PURGE,
  'inquiry.inactivity_arm_failed',
  'inquiry.tracking_setup_arm_failed', // M16-03a
  'inquiry.working_source_arm_failed', // M16-08c
  'task.overdue_arm_failed',
  'usage.daily_notice_arm_failed',
  'billing.renewal_arm_failed',
  RAW_PURGE,
  'feed.purge_arm_failed',
  'client_usage.purge_arm_failed',
  'webhook.key_sweep_arm_failed',
  'unite.watch_arm_failed',
  'unite.quiet_check_failed',
  'webhook.senders_arm_failed',
  'webhook.purge_arm_failed',
  'ad_results.rule_check_failed', // M16-11b
  'contact.search_rebuild_arm_failed',
  'company.search_rebuild_arm_failed',
  'inquiry.search_rebuild_arm_failed',
  'messaging.checks_arm_failed',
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
  });
  try {
    await round();
    expect(failed(broken).sort()).toEqual([...CHECKS].sort());
    expect(new Set(lines.filter((l) => l.tenant_id === broken).map((l) => l.error_code))).toEqual(
      new Set(['synthetic']),
    );
    expect(failed(leaving)).toEqual([RAW_PURGE, CLICK_PURGE, CHAT_CLICK_PURGE, TAP_PURGE]);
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
