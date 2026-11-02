// Process entry for the worker: runs the work-queue pools, stops cleanly on SIGTERM or SIGINT.
import { randomUUID } from 'node:crypto';
import { systemClock } from '../clock/index.ts';
import { loadConfig } from '../config/index.ts';
import { Database } from '../db/index.ts';
import { createLogger } from '../log/index.ts';
import { buildRuntime, startWorkers } from './index.ts';

const config = loadConfig();
const log = createLogger({ clock: systemClock }).with({
  tenantId: 'platform',
  correlationId: 'worker-process',
});
const db = new Database(config.db);
const workers = startWorkers(db, buildRuntime(systemClock), systemClock, { workerId: randomUUID(), log });
log.info('worker.started');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    workers.stop().then(
      () => db.close().then(() => process.exit(0)),
      () => process.exit(1),
    );
  });
}
