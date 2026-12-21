// Role bootstrap (M2-03a, owner decision 4 of M2): a new tenant has no role, and every role helper needs an actor who
// already holds `roles.manage`, so nobody could ever hold the first permission. This is the one path that breaks the
// circle: a "Tenant admin" role holding every permission of the catalogue, given tenant-wide to the first admin.
//
// Rules:
//  - It runs as the tenant (`withTenant`), not as the provisioning role: that role has no rights on the role tables
//    or the audit log, and widening it would need a privilege migration. So it is a second step after
//    `provisionTenant`, and it is idempotent: run it again and it only adds what is missing.
//  - The role holds exactly what the catalogue lists when it runs. A permission added later reaches the role through
//    `topUpTenantAdminRoles`, which the worker runs at start and every hour (M10-12, `keepAdminRolesCurrent` in
//    src/app/worker.ts); permissions are never removed here.
//  - The role is the one marked `is_system`; a person-made role with the same name makes this refuse (and createRole
//    reserves the name), so naming a role "Tenant admin" can never earn every permission.
//  - It never revokes or edits any other role, and it writes one audit row (a system actor, IDs and codes only).
//  - The catalogue is a parameter because the platform may not import module code (the composition root passes it).
import { audit } from '../audit/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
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

    const added = await addMissing(tx, roleId, wanted);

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

    if (added.length > 0 || !already) {
      await audit(tx, {
        actorType: 'system',
        actorId: null,
        action: 'access.admin_role_ensured',
        entityType: 'role',
        entityId: roleId,
        correlationId: uuidv7(),
        data: { permissions_added: added.length, membership_id: input.membershipId, assigned: !already },
      });
    }
    return { roleId, added: added.length, assigned: !already };
  });
}

/**
 * Adds the wanted permissions the role does not hold yet and returns the keys this run really wrote. `on conflict do
 * nothing`: a second writer of the same key (two workers at start, an admin action) makes this wait on the key and then
 * skip it, never fail, and the returned list holds only what this run added.
 */
async function addMissing(tx: TenantTx, roleId: string, wanted: readonly string[]): Promise<string[]> {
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
  if (missing.length === 0) return [];
  const rows = await tx.db
    .insertInto('iam.role_permission')
    .values(missing.map((permission) => ({ role_id: roleId, permission })))
    .onConflict((oc) => oc.doNothing())
    .returning('permission')
    .execute();
  return rows.map((r) => r.permission);
}

export interface AdminRoleTopUpResult {
  tenantId: string;
  /** permissions this run added to the tenant's locked admin role */
  added: number;
  /** the tenant has no locked (`is_system`) admin role: nothing is created, nothing changed */
  skipped?: 'no_admin_role';
  /** the tenant's run failed and was rolled back whole: a short error code (SQLSTATE or `unknown`), never a message */
  error?: string;
}

const errorCode = (e: unknown): string => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(c) ? c.toLowerCase() : 'unknown';
};

/**
 * Keeps every listed tenant's locked "Tenant admin" role current with the catalogue (M10-12): after an upgrade the role
 * gains the permissions it lacks, and never loses one. One transaction per tenant. Only the role marked `is_system`
 * is touched; a tenant without one is skipped (never created here, never given to anyone). One audit row (system
 * actor, codes only) when something was added; no business event and no change entry (a platform parameter change).
 * A tenant that fails is recorded with an error code and does not stop the rest.
 */
export async function topUpTenantAdminRoles(
  db: Database,
  input: { tenantIds: readonly string[]; catalogue: PermissionCatalogue },
): Promise<AdminRoleTopUpResult[]> {
  const wanted = input.catalogue.list().map((p) => p.key);
  const results: AdminRoleTopUpResult[] = [];
  for (const tenantId of input.tenantIds) {
    try {
      results.push(
        await db.withTenant(tenantId, async (tx): Promise<AdminRoleTopUpResult> => {
          const role = await tx.db
            .selectFrom('iam.role')
            .select('id')
            // is_system alone is unique per tenant (000032 role_one_system): a renamed admin role is still topped up
            .where('is_system', '=', true)
            .executeTakeFirst();
          if (!role) return { tenantId, added: 0, skipped: 'no_admin_role' };
          const added = await addMissing(tx, role.id, wanted);
          if (added.length > 0) {
            await audit(tx, {
              actorType: 'system',
              actorId: null,
              action: 'access.admin_role_ensured',
              entityType: 'role',
              entityId: role.id,
              correlationId: uuidv7(),
              data: { permissions_added: added.length, permissions: added, assigned: false },
            });
          }
          return { tenantId, added: added.length };
        }),
      );
    } catch (e) {
      results.push({ tenantId, added: 0, error: errorCode(e) });
    }
  }
  return results;
}
