// Role bootstrap (M2-03a, owner decision 4 of M2): a new tenant has no role, and every role helper needs an actor who
// already holds `roles.manage`, so nobody could ever hold the first permission. This is the one path that breaks the
// circle: a "Tenant admin" role holding every permission of the catalogue, given tenant-wide to the first admin.
//
// Rules:
//  - It runs as the tenant (`withTenant`), not as the provisioning role: that role has no rights on the role tables
//    or the audit log, and widening it would need a privilege migration. So it is a second step after
//    `provisionTenant`, and it is idempotent: run it again and it only adds what is missing.
//  - The role holds exactly what the catalogue lists when it runs. A permission added later reaches the role the next
//    time this runs (`ensureTenantAdminRole` is safe to call at every start); permissions are never removed here.
//  - The role is the one marked `is_system`; a person-made role with the same name makes this refuse (and createRole
//    reserves the name), so naming a role "Tenant admin" can never earn every permission.
//  - It never revokes or edits any other role, and it writes one audit row (a system actor, IDs and codes only).
//  - The catalogue is a parameter because the platform may not import module code (the composition root passes it).
import { audit } from '../audit/index.ts';
import type { Database } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import type { PermissionCatalogue } from './catalogue.ts';

export const TENANT_ADMIN_ROLE = 'Tenant admin';

export interface AdminRoleResult {
  roleId: string;
  /** permissions added to the role in this run */
  added: number;
  /** true when this run gave the role to the Membership */
  assigned: boolean;
}

export async function ensureTenantAdminRole(
  db: Database,
  input: { tenantId: string; membershipId: string; catalogue: PermissionCatalogue },
): Promise<AdminRoleResult> {
  const wanted = input.catalogue.list().map((p) => p.key);
  return db.withTenant(input.tenantId, async (tx) => {
    const existing = await tx.db
      .selectFrom('iam.role')
      .select(['id', 'is_system'])
      .where('name', '=', TENANT_ADMIN_ROLE)
      .executeTakeFirst();
    // a role of that name that a person made is never trusted or topped up: whoever made it holds only what they held
    if (existing && !existing.is_system)
      throw new Error(
        `a role named "${TENANT_ADMIN_ROLE}" exists that is not the system role: rename it first`,
      );
    const roleId =
      existing?.id ??
      (
        await tx.db
          .insertInto('iam.role')
          .values({ name: TENANT_ADMIN_ROLE, is_system: true })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;

    const held = new Set(
      (
        await tx.db
          .selectFrom('iam.role_permission')
          .select('permission')
          .where('role_id', '=', roleId)
          .execute()
      ).map((r) => r.permission),
    );
    const missing = wanted.filter((p) => !held.has(p));
    if (missing.length > 0) {
      await tx.db
        .insertInto('iam.role_permission')
        .values(missing.map((permission) => ({ role_id: roleId, permission })))
        .execute();
    }

    const already = await tx.db
      .selectFrom('iam.role_assignment')
      .select('id')
      .where('role_id', '=', roleId)
      .where('membership_id', '=', input.membershipId)
      .where('scope_type', '=', 'tenant')
      .executeTakeFirst();
    if (!already) {
      await tx.db
        .insertInto('iam.role_assignment')
        .values({
          role_id: roleId,
          membership_id: input.membershipId,
          scope_type: 'tenant',
          location_id: null,
        })
        .execute();
    }

    if (missing.length > 0 || !already) {
      await audit(tx, {
        actorType: 'system',
        actorId: null,
        action: 'access.admin_role_ensured',
        entityType: 'role',
        entityId: roleId,
        correlationId: uuidv7(),
        data: { permissions_added: missing.length, membership_id: input.membershipId, assigned: !already },
      });
    }
    return { roleId, added: missing.length, assigned: !already };
  });
}
