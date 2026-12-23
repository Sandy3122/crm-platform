// A real worker process for test/work-save-failure.test.ts: the production `startWorkers` with two extra kinds. It ends
// on SIGTERM as the worker does. The database settings come in WORKER_TEST_DB (the test database only).
import { systemClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import { Database } from '../../src/platform/db/index.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import { buildRuntime, type Runtime, startWorkers } from '../../src/platform/runtime/index.ts';

/** the test makes the database refuse to save the outcome of the first kind */
export const UNSAVABLE_KIND = 'test.unsavable';
export const HEALTHY_KIND = 'test.healthy';

export function workerProcessRuntime(): Runtime {
  const runtime = buildRuntime(systemClock);
  for (const name of [UNSAVABLE_KIND, HEALTHY_KIND])
    runtime.registry.register({
      name,
      pool: 'a',
      priority: 0,
      orderingKey: 'none',
      expiry: { kind: 'after', ms: 3_600_000 },
      pause: { maintenance: 'hold', suspended: 'hold' },
      retry: { maxAttempts: 5, baseDelayMs: 1000, maxDelayMs: 60_000 },
      leaseMs: 600_000,
      timeoutMs: 10_000,
      deadLetterOwner: 'platform_operations',
      handler: async () => ({ status: 'done' }),
    });
  return runtime;
}

if (import.meta.main) {
  const db = new Database(JSON.parse(process.env.WORKER_TEST_DB ?? '') as Config['db']);
  const log = createLogger({ clock: systemClock }).with({
    tenantId: 'platform',
    correlationId: 'worker-process',
  });
  const workers = startWorkers(db, workerProcessRuntime(), systemClock, {
    workerId: 'child',
    pollMs: 20,
    log,
  });
  log.info('worker.started');
  process.once('SIGTERM', async () => {
    await workers.stop();
    await db.close();
    process.exit(0);
  });
}
