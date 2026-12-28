// The operator console's state and close ports (M17-09, M17-10; src/platform/ops/action-ports.ts), built from the API's own
// runtime and configuration with the same pieces the commands build: tools/ops/tenant-lifecycle.ts (lifecycleImpactPorts,
// the lead fates, the engine's hand-on, the lifecycle notice through the registry) and tools/ops/offboard-tenant.ts (the
// permission catalogue, the files helper, the secret store, offboardingOutsideSteps).
import { existingInquiries, inquiriesOfLeads } from '../modules/inquiry/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Config } from '../platform/config/index.ts';
import type { Database } from '../platform/db/index.ts';
import type { OpsActionPorts } from '../platform/ops/action-ports.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';
import { leadFates } from '../platform/restore/leads-left.ts';
import type { Runtime } from '../platform/runtime/index.ts';
import type { SecretStore } from '../platform/secrets/index.ts';
import { WorkRegistry } from '../platform/work/index.ts';
import { lifecycleImpactPorts } from './lifecycle-notices.ts';
import { offboardingOutsideSteps } from './offboarding.ts';
import { filesFromConfig } from './stores.ts';

export function opsActionPorts(deps: {
  db: Database;
  clock: Clock;
  config: Config;
  runtime: Runtime;
  secrets?: SecretStore | undefined;
  /** the whole catalogue (compose.ts buildPermissionCatalogue; passed in, so this file does not import compose) */
  permissions: PermissionCatalogue;
}): OpsActionPorts {
  const { db, clock, config, runtime, secrets, permissions } = deps;
  const files = filesFromConfig(config);
  const meta =
    config.meta?.appId !== undefined
      ? { appId: config.meta.appId, graphVersion: config.meta.graphVersion }
      : undefined;
  return {
    registry: runtime.registry,
    impact: lifecycleImpactPorts,
    handOn: runtime.workflow.handOn,
    leadFates: leadFates({ db, leads: { inquiriesOfLeads, existingInquiries } }),
    permissions,
    files,
    secrets,
    // as the command: the outside steps queue nothing of their own (a fresh registry), the same options otherwise
    outside: () =>
      offboardingOutsideSteps({
        db,
        clock,
        registry: new WorkRegistry(),
        secrets,
        publicBaseUrl: config.http.publicBaseUrl,
        meta,
      }),
  };
}
