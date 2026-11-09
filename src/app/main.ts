// Composition root for the API process: the one place that joins the platform and the feature modules (the
// platform never imports a module). Start, then stop cleanly on SIGTERM or SIGINT (rolling deploys send SIGTERM).

import {
  companyErasureHook,
  companyMergeMover,
  registerCompanyPermissions,
  registerCompanyRoutes,
} from '../modules/company/index.ts';
import {
  registerContactGuards,
  registerContactKinds,
  registerContactPermissions,
  registerContactRoutes,
  registerErasureRoutes,
  registerMergeRoutes,
  registerRetentionRoutes,
} from '../modules/contact/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import { loadConfig } from '../platform/config/index.ts';
import { Database } from '../platform/db/index.ts';
import { buildServer } from '../platform/http/server.ts';
import { createLogger } from '../platform/log/index.ts';
import { platformPermissions } from '../platform/policy/index.ts';
import { fingerprintKeys } from '../platform/retention/index.ts';
import { buildRuntime } from '../platform/runtime/index.ts';

const config = loadConfig();
const log = createLogger({ clock: systemClock }).with({ tenantId: 'platform', correlationId: 'api-process' });
const { registry, automation } = buildRuntime(systemClock);
const db = new Database(config.db);
// module work kinds: the API enqueues them, the worker runs them
registerContactKinds(registry, db);
// module guards a workflow may name when it is published (A4 (a)); the worker registers the same set
registerContactGuards(automation);
const permissions = registerCompanyPermissions(registerContactPermissions(platformPermissions()));
const server = buildServer({ db, config: config.http, log, registry, permissions });
registerContactRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
// later modules (Inquiry, notes, Deal) add their merge movers here
registerCompanyRoutes(server.app, server.pipeline, { clock: systemClock, registry, permissions });
registerMergeRoutes(server.app, server.pipeline, {
  clock: systemClock,
  registry,
  mergeMovers: [companyMergeMover],
});
registerRetentionRoutes(server.app, server.pipeline, { clock: systemClock, registry });
const keys = config.retention.fingerprintRootKey
  ? fingerprintKeys(config.retention.fingerprintRootKey)
  : undefined;
registerErasureRoutes(server.app, server.pipeline, {
  clock: systemClock,
  registry,
  keys,
  hooks: [companyErasureHook],
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    server.shutdown().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
await server.listen();
