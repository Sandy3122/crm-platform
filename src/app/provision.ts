// Provisioning a tenant the way an operator does it (owner decision 4 of M2): the tenant, its Locations and first admin
// (`provisionTenant`, run by the provisioning role), then the "Tenant admin" role for that admin
// (`ensureTenantAdminRole`, run as the tenant: the provisioning role has no rights on the role tables or the audit
// log). Two transactions, so a failure of the second leaves a tenant whose admin holds nothing; run
// `ensureTenantAdminRole` again to repair it (it is idempotent). The catalogue is the whole one (every module).
import { seedStarterWorkflows } from '../platform/automation/starters.ts';
import type { Clock } from '../platform/clock/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import { ensureRoleTemplates, ensureTenantAdminRole } from '../platform/policy/index.ts';
import { type Provisioned, type ProvisionInput, provisionTenant } from '../platform/tenancy/index.ts';
import { buildPermissionCatalogue, composeRuntime } from './compose.ts';

export async function provisionTenantWithAdmin(
  db: Database,
  input: ProvisionInput,
  clock: Clock = systemClock,
): Promise<Provisioned> {
  const out = await provisionTenant(db, input, clock);
  if (out.adminMembershipId) {
    const catalogue = buildPermissionCatalogue();
    await ensureTenantAdminRole(db, {
      tenantId: out.tenantId,
      membershipId: out.adminMembershipId,
      catalogue,
    });
    // The six role templates (M10-10), create-only. Its own transaction, after the admin role: a failure here leaves
    // the admin role intact, and `ensureRoleTemplates` can simply be run again (an existing name is never touched).
    // Only with a first admin, like the admin role: a tenant without one has no roles at all.
    await ensureRoleTemplates(db, { tenantId: out.tenantId, catalogue });
  }
  // The starter automations, as drafts (M6-14). A third transaction, so a failure here leaves a working tenant with
  // no starters; running `seedStarterWorkflows` again fills them in (it is idempotent). Every tenant gets them: the
  // product has one vertical today, and nothing on a tenant says which vertical it is. When a second vertical
  // arrives this is the line that becomes conditional.
  const automation = composeRuntime(db, clock).automation;
  await db.withTenant(out.tenantId, async (tx) => {
    await seedStarterWorkflows(tx, { clock, automation });
  });
  return out;
}
