// Composition root for the API process: the one place that joins the platform and the feature modules (the
// platform never imports a module). Start, then stop cleanly on SIGTERM or SIGINT (rolling deploys send SIGTERM).

import { registerContactPermissions, registerContactRoutes } from '../modules/contact/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import { loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { buildServer } from '../platform/http/server.ts';
import { createLogger } from '../platform/log/index.ts';
import { platformPermissions } from '../platform/policy/index.ts';
import { buildRuntime } from '../platform/runtime/index.ts';

const config = loadConfig();
const log = createLogger({ clock: systemClock }).with({ tenantId: 'platform', correlationId: 'api-process' });
const { registry } = buildRuntime(systemClock);
const permissions = registerContactPermissions(platformPermissions());
const server = buildServer({ db: new Database(config.db), config: config.http, log, registry, permissions });
registerContactRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
await server.listen();
