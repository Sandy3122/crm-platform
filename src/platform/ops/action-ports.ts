// What the operator console's state, close and move actions (M17-09, M17-10) need from the application that src/platform
// cannot build itself: the API's work registry (the lifecycle notice and the tenant export are registered there), the
// Conversation module's count for the impact preview, the workflow engine's hand-on, the permission catalogue, the files
// helper, the secret store and the outside systems of a deletion. src/app/ops-business-actions.ts builds them from the same
// pieces the commands tools/ops/tenant-lifecycle.ts and offboard-tenant.ts build, so the panel and the command run the SAME
// functions (src/platform/tenancy/lifecycle.ts, offboarding.ts, src/platform/restore) with the same inputs.
import type { HandOn } from '../automation/engine.ts';
import type { Files } from '../files/index.ts';
import type { PermissionCatalogue } from '../policy/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import type { LeadFates } from '../tenancy/entries-left.ts';
import type { ImpactPorts } from '../tenancy/lifecycle.ts';
import type { OutsideSystemStep } from '../tenancy/offboarding.ts';
import type { WorkRegistry } from '../work/index.ts';

export interface OpsActionPorts {
  /** the API's work registry: the lifecycle notice kind and the tenant export kind are registered in it */
  registry: WorkRegistry;
  /** the impact preview's open Conversations (a count only) */
  impact: ImpactPorts;
  /** end maintenance: a reminder run that ends at the opening starts the later Setup of its automation */
  handOn?: HandOn | undefined;
  /** end maintenance of a moved clinic: which Meta leads its first sweep brings */
  leadFates?: LeadFates | undefined;
  /** the whole permission catalogue (the export needs a permission of the conversation module) */
  permissions: PermissionCatalogue;
  /** the one files helper; absent: confirm and delete are refused files_unavailable, as for the command */
  files?: Files | undefined;
  /** the secret store; absent: delete is refused secrets_unavailable, as for the command */
  secrets?: Pick<SecretStore, 'removeAllOf'> | undefined;
  /** the outside systems a deletion removes the business from (WhatsApp, Meta Pages, ...) */
  outside: () => readonly OutsideSystemStep[];
}
