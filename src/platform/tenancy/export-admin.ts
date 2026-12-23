// May this person receive a whole export of the clinic? The one check of the operator's commands that name a tenant admin: step 3 of an
// offboarding, and the export for a move (PADR-074, PADR-100 point 4). The delivery fence asks again when the export is handed over.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';
import { EXPORT_PERMISSIONS } from '../export/core.ts';
import { isUuid } from '../ids.ts';
import { createAccess, type PermissionCatalogue } from '../policy/index.ts';

/** An active staff Membership of the caller's tenant with every export permission, tenant-wide. Another tenant's id: false. */
export async function mayReceiveExport(
  tx: TenantTx,
  i: { membershipId: string; permissions: PermissionCatalogue; clock: Clock },
): Promise<boolean> {
  if (!isUuid(i.membershipId)) return false;
  const member = await tx.db
    .selectFrom('iam.membership')
    .select('id')
    .where('id', '=', i.membershipId)
    .where('kind', '=', 'staff')
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!member) return false;
  const access = createAccess({
    tx,
    catalogue: i.permissions,
    actor: { kind: 'membership', id: i.membershipId },
    clock: i.clock,
  });
  for (const p of EXPORT_PERMISSIONS) if (!(await access.can(p))) return false;
  return true;
}
