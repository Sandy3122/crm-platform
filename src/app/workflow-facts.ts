// The workflow `fact` condition's read path (M16-08b; PADR-051, 101). The composition root joins the workflow engine to
// the facts a module declares about its record type, so the platform engine imports no module (the same shape as
// `workflow-visits.ts`). Registered in the API (compose.ts) AND the worker (worker.ts): a port wired only in the API
// would let a Setup be published and then block on every run.
import { inquiryConditionFacts } from '../modules/inquiry/index.ts';
import type { AutomationRegistry } from '../platform/automation/registry.ts';
import type { PermissionCatalogue } from '../platform/policy/index.ts';

/** `permissions`: the one permission catalogue; the lead's URL values follow the rule of their mapped fields (M16-08b part 2). */
export function registerWorkflowFacts(
  automation: AutomationRegistry,
  permissions: PermissionCatalogue,
): AutomationRegistry {
  automation.registerRecordFacts(inquiryConditionFacts(permissions));
  return automation;
}
