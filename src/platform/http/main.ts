// Process entry for the API: start, then stop cleanly on SIGTERM or SIGINT (rolling deploys send SIGTERM).
import { systemClock } from '../clock/index.ts';
import { loadConfig } from '../config/index.ts';
import { Database } from '../db/index.ts';
import { createLogger } from '../log/index.ts';
import { WorkRegistry } from '../work/index.ts';
import { idempotencyExpireKind } from './idempotency.ts';
import { buildServer } from './server.ts';

const config = loadConfig();
const log = createLogger({ clock: systemClock }).with({ tenantId: 'platform', correlationId: 'api-process' });
const registry: WorkRegistry = new WorkRegistry();
registry.register(idempotencyExpireKind(systemClock, () => registry));
const server = buildServer({ db: new Database(config.db), config: config.http, log, registry });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
await server.listen();
