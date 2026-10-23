// Role administration with the escalation rule (PADR-040): nobody can give out more than they hold. Blocked on
// every route: granting a permission you lack, adding one to a role you hold yourself, creating a role with
// more than you hold, assigning a role to yourself. A denied attempt is written to the audit log; the caller
// must RETURN the denial (not throw), or the transaction rolls the audit entry back. Telling the other
// admins is a follow-up (needs messaging).
import { audit } from '../audit/index.ts';
import type { TenantTx } from '../db/index.ts';
import type { PermissionCatalogue } from './catalogue.ts';
import type { Actor, GrantScope, Grants } from './grants.ts';

export type RoleDecision = { ok: true } | { ok: false; reason: 'not_allowed' | 'escalation' | 'self_assign' };

interface Ctx {
  tx: TenantTx;
  catalogue: PermissionCatalogue;
  actor: Actor;
  actorGrants: Grants;
  correlationId: string;
}

const covers = (g: Grants, permission: string, scope: GrantScope) =>
  scope.type === 'tenant' ? g.has(permission) : g.has(permission, scope.locationId);

async function deny(
  c: Ctx,
  reason: 'escalation' | 'self_assign' | 'not_allowed',
  action: string,
  permissions: string[],
) {
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'access.escalation_denied',
    correlationId: c.correlationId,
    data: { attempted: action, reason, permissions },
  });
  return { ok: false, reason } as const;
}

async function permissionsOf(tx: TenantTx, roleId: string): Promise<string[]> {
  const rows = await tx.db
    .selectFrom('iam.role_permission')
    .select('permission')
    .where('role_id', '=', roleId)
    .execute();
  return rows.map((r) => r.permission);
}

export async function createRole(
  c: Ctx,
  name: string,
  permissions: string[],
): Promise<RoleDecision & { roleId?: string }> {
  for (const p of permissions) if (!c.catalogue.has(p)) throw new Error(`unknown permission "${p}"`);
  if (!c.actorGrants.has('roles.manage')) return deny(c, 'not_allowed', 'create_role', permissions);
  if (permissions.some((p) => !c.actorGrants.has(p)))
    return deny(c, 'escalation', 'create_role', permissions);
  const role = await c.tx.db
    .insertInto('iam.role')
    .values({ name })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (permissions.length > 0) {
    await c.tx.db
      .insertInto('iam.role_permission')
      .values(permissions.map((permission) => ({ role_id: role.id, permission })))
      .execute();
  }
  return { ok: true, roleId: role.id };
}

export async function addPermissionToRole(c: Ctx, roleId: string, permission: string): Promise<RoleDecision> {
  if (!c.catalogue.has(permission)) throw new Error(`unknown permission "${permission}"`);
  if (!c.actorGrants.has('roles.manage')) return deny(c, 'not_allowed', 'add_permission', [permission]);
  if (!c.actorGrants.has(permission)) return deny(c, 'escalation', 'add_permission', [permission]);
  // a role you hold yourself would raise your own access
  const mine = await c.tx.db
    .selectFrom('iam.role_assignment')
    .select('id')
    .where('role_id', '=', roleId)
    .where(c.actor.kind === 'membership' ? 'membership_id' : 'service_client_id', '=', c.actor.id)
    .executeTakeFirst();
  if (mine) return deny(c, 'self_assign', 'add_permission', [permission]);
  await c.tx.db
    .insertInto('iam.role_permission')
    .values({ role_id: roleId, permission })
    .onConflict((oc) => oc.doNothing())
    .execute();
  return { ok: true };
}

export async function assignRole(
  c: Ctx,
  target: Actor,
  roleId: string,
  scope: GrantScope,
  expiresAt?: Date,
): Promise<RoleDecision> {
  const permissions = await permissionsOf(c.tx, roleId);
  if (!c.actorGrants.has('roles.manage')) return deny(c, 'not_allowed', 'assign_role', permissions);
  if (target.kind === c.actor.kind && target.id === c.actor.id)
    return deny(c, 'self_assign', 'assign_role', permissions);
  if (permissions.some((p) => !covers(c.actorGrants, p, scope)))
    return deny(c, 'escalation', 'assign_role', permissions);
  await c.tx.db
    .insertInto('iam.role_assignment')
    .values({
      role_id: roleId,
      membership_id: target.kind === 'membership' ? target.id : null,
      service_client_id: target.kind === 'service_client' ? target.id : null,
      scope_type: scope.type,
      location_id: scope.type === 'location' ? scope.locationId : null,
      expires_at: expiresAt ?? null,
    })
    .execute();
  return { ok: true };
}
