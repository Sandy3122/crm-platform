// Provisioning a tenant the way an operator does it (owner decision 4 of M2): the tenant, its Locations and first admin
// (`provisionTenant`, run by the provisioning role), then the "Tenant admin" role for that admin
// (`ensureTenantAdminRole`, run as the tenant: the provisioning role has no rights on the role tables or the audit
// log). Two transactions, so a failure of the second leaves a tenant whose admin holds nothing; run
// `ensureTenantAdminRole` again to repair it (it is idempotent). The catalogue is the whole one (every module).
import type { Clock } from '../platform/clock/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import type { Database } from '../platform/db/index.ts';
import { ensureTenantAdminRole } from '../platform/policy/index.ts';
import { type Provisioned, type ProvisionInput, provisionTenant } from '../platform/tenancy/index.ts';
import { buildPermissionCatalogue } from './compose.ts';

export async function provisionTenantWithAdmin(
  db: Database,
  input: ProvisionInput,
  clock: Clock = systemClock,
): Promise<Provisioned> {
  const out = await provisionTenant(db, input, clock);
  if (out.adminMembershipId)
    await ensureTenantAdminRole(db, {
      tenantId: out.tenantId,
      membershipId: out.adminMembershipId,
      catalogue: buildPermissionCatalogue(),
    });
  return out;
}
