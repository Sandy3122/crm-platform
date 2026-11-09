// Process entry for the worker: runs the work-queue pools, stops cleanly on SIGTERM or SIGINT. Lives in src/app
// (the composition root) because it joins the platform and the feature modules (the platform never imports one).
import { randomUUID } from 'node:crypto';
import { registerContactGuards, registerContactKinds } from '../modules/contact/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import { loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { createLogger } from '../platform/log/index.ts';
import { buildRuntime, startWorkers } from '../platform/runtime/index.ts';

const config = loadConfig();
const log = createLogger({ clock: systemClock }).with({
  tenantId: 'platform',
  correlationId: 'worker-process',
});
const db = new Database(config.db);
const runtime = buildRuntime(systemClock);
// module guards the workflow engine checks before an action (A4 (a)); the API registers the same set
registerContactGuards(runtime.automation);
// module work kinds (the API registers the same set to enqueue them)
registerContactKinds(runtime.registry, db);
const workers = startWorkers(db, runtime, systemClock, { workerId: randomUUID(), log });
log.info('worker.started');

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    workers.stop().then(
      () => db.close().then(() => process.exit(0)),
      () => process.exit(1),
    );
  });
}
