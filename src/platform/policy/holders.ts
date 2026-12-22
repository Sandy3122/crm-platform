// Who is told about a platform notice (M11-04 usage, M11-06 renewal): the staff Memberships that hold a permission
// tenant-wide. A cheap query narrows the candidates; the one enforcement point (createAccess) decides for each, so a
// grant the policy would not honour never receives a notice. Membership ids only: the caller reads addresses at send time.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { createAccess } from './access.ts';
import type { PermissionCatalogue } from './catalogue.ts';

/** Active, unexpired staff Memberships holding `permission` tenant-wide, ordered by id. */
export async function tenantWideHolders(
  tx: TenantTx,
  clock: Clock,
  catalogue: PermissionCatalogue,
  permission: string,
): Promise<string[]> {
  const now = clock.now();
  const r = await sql<{ id: string }>`
    select distinct m.id
      from iam.membership m
      join iam.role_assignment a on a.membership_id = m.id and a.tenant_id = m.tenant_id
      join iam.role_permission p on p.role_id = a.role_id and p.tenant_id = a.tenant_id
     where m.kind = 'staff' and m.status = 'active' and m.removed_at is null
       and (m.expires_at is null or m.expires_at > ${now})
       and a.scope_type = 'tenant' and (a.expires_at is null or a.expires_at > ${now})
       and p.permission = ${permission}
     order by m.id`.execute(tx.db);
  const out: string[] = [];
  for (const { id } of r.rows) {
    const access = createAccess({ tx, catalogue, actor: { kind: 'membership', id }, clock });
    if (await access.can(permission)) out.push(id);
  }
  return out;
}
