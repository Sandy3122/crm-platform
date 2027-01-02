// Role administration with the escalation rule (PADR-040): nobody can give out more than they hold. Blocked on
// every route: granting a permission you lack, adding one to a role you hold yourself, creating a role with
// more than you hold, assigning a role to yourself. Its mirror (UI1-13): nobody can take away what they could not
// give (removing a Membership or replacing its roles needs the right to grant every assignment that goes). Since
// M10-07 the mirror also covers a role's permissions: removing a permission from a role needs the same right as
// adding it (`roles.manage`, the permission itself, and not a role you hold). The tenant's system role (Tenant
// admin, `is_system`) is locked for everyone: no permission is added to or removed from it here. A lawful change of
// a role's permissions is audited (`role_permission.changed`, ids and codes only). A denied attempt is written to the audit log; the caller must RETURN the denial (not throw), or the transaction
// rolls the audit entry back. Telling the other admins is a follow-up (needs messaging).
//
// The last-admin guard lives here too: a tenant always keeps one active staff Membership that holds both
// `roles.manage` and `members.manage` tenant-wide. Lock order for the callers: lockTenantAdmins FIRST, then any
// Membership row lock (FOR UPDATE), so two changes in one tenant queue on the advisory lock and never deadlock
// on each other's rows.
//
// A service client is not given the three field-visibility tiers (M12-25; the coordinator's choice, not yet the owner's; a client
// that held one before keeps it until it is taken away): a role
// that holds one is not given to a client, and a tier is not switched on for a role a client holds. Both lock the role's row
// before they look, so the two at the same moment cannot both pass. Taking such a role away from a client always works.
// The other way round, a role made for programs (`forPrograms` on its template) is not given to a person.
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { TENANT_ADMIN_ROLE } from './admin-role.ts';
import {
  CLIENT_FORBIDDEN_PERMISSIONS,
  FIELD_VISIBILITY_PERMISSIONS,
  type PermissionCatalogue,
  ROLE_ASSIGN_PERMISSIONS,
} from './catalogue.ts';
import type { Actor, GrantScope, Grants } from './grants.ts';
import { PROGRAM_ROLE_NAMES } from './role-templates.ts';

export type RoleDecision = { ok: true } | { ok: false; reason: 'not_allowed' | 'escalation' | 'self_assign' };

export interface RoleCtx {
  tx: TenantTx;
  catalogue: PermissionCatalogue;
  actor: Actor;
  actorGrants: Grants;
  correlationId: string;
}

// May the caller give this permission in this scope? Tenant-wide needs it tenant-wide; one Location needs it there (or
// tenant-wide); treating scope needs it tenant-wide or as a treating doctor (it is narrower than tenant-wide).
const covers = (g: Grants, permission: string, scope: GrantScope) =>
  scope.type === 'tenant'
    ? g.has(permission)
    : scope.type === 'location'
      ? g.has(permission, scope.locationId)
      : g.has(permission) || g.hasTreating(permission);

async function deny(
  c: RoleCtx,
  reason: 'escalation' | 'self_assign' | 'not_allowed',
  action: string,
  permissions: string[],
  /** the Membership, service client or role the attempt was about (ids only) */
  target?: Actor | { kind: 'role'; id: string },
) {
  await audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'access.escalation_denied',
    entityType: target?.kind,
    entityId: target?.id,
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
  c: RoleCtx,
  name: string,
  permissions: string[],
): Promise<RoleDecision & { roleId?: string }> {
  for (const p of permissions) if (!c.catalogue.has(p)) throw new Error(`unknown permission "${p}"`);
  if (!c.actorGrants.has('roles.manage')) return deny(c, 'not_allowed', 'create_role', permissions);
  // the name of the tenant's system role (src/platform/policy/admin-role.ts) is reserved
  if (name === TENANT_ADMIN_ROLE) return deny(c, 'not_allowed', 'create_role_reserved_name', permissions);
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

export async function addPermissionToRole(
  c: RoleCtx,
  roleId: string,
  permission: string,
): Promise<RoleDecision> {
  if (!c.catalogue.has(permission)) throw new Error(`unknown permission "${permission}"`);
  const role = { kind: 'role', id: roleId } as const;
  if (!c.actorGrants.has('roles.manage')) return deny(c, 'not_allowed', 'add_permission', [permission], role);
  if (await isSystemRole(c.tx, roleId)) return deny(c, 'not_allowed', 'edit_system_role', [permission], role);
  if (!c.actorGrants.has(permission)) return deny(c, 'escalation', 'add_permission', [permission], role);
  // a role you hold yourself would raise your own access
  if (await holdsRole(c, roleId)) return deny(c, 'self_assign', 'add_permission', [permission], role);
  if (isTier(permission)) {
    await lockRoles(c.tx, [roleId]);
    if (await aClientHolds(c.tx, roleId))
      return deny(c, 'not_allowed', 'add_permission_to_client_role', [permission], role);
  }
  const added = await c.tx.db
    .insertInto('iam.role_permission')
    .values({ role_id: roleId, permission })
    .onConflict((oc) => oc.doNothing())
    .returning('permission')
    .executeTakeFirst();
  // a permission the role already holds is a success, but nothing changed, so nothing is audited
  if (added) await auditPermissionChange(c, roleId, permission, true);
  return { ok: true };
}

/**
 * The mirror of addPermissionToRole (M10-07, PADR-040): nobody takes away what they could not give. The caller
 * must check first that the role belongs to the tenant (404 otherwise); this function only reads its `is_system`.
 */
export async function removePermissionFromRole(
  c: RoleCtx,
  roleId: string,
  permission: string,
): Promise<RoleDecision> {
  if (!c.catalogue.has(permission)) throw new Error(`unknown permission "${permission}"`);
  const role = { kind: 'role', id: roleId } as const;
  if (!c.actorGrants.has('roles.manage'))
    return deny(c, 'not_allowed', 'remove_permission', [permission], role);
  if (await isSystemRole(c.tx, roleId)) return deny(c, 'not_allowed', 'edit_system_role', [permission], role);
  if (!c.actorGrants.has(permission)) return deny(c, 'escalation', 'remove_permission', [permission], role);
  // taking a permission from a role you hold yourself changes your own access
  if (await holdsRole(c, roleId)) return deny(c, 'self_assign', 'remove_permission', [permission], role);
  const removed = await c.tx.db
    .deleteFrom('iam.role_permission')
    .where('role_id', '=', roleId)
    .where('permission', '=', permission)
    .returning('permission')
    .executeTakeFirst();
  // a permission the role does not hold is a success, but nothing changed, so nothing is audited
  if (removed) await auditPermissionChange(c, roleId, permission, false);
  return { ok: true };
}

/**
 * The tenant's system role (Tenant admin) is locked for everyone. The role must exist in the tenant (the caller
 * checked it): a row deleted in between surfaces as a real error, never as a wrong refusal.
 */
async function isSystemRole(tx: TenantTx, roleId: string): Promise<boolean> {
  const role = await tx.db
    .selectFrom('iam.role')
    .select('is_system')
    .where('id', '=', roleId)
    .executeTakeFirstOrThrow();
  return role.is_system;
}

async function holdsRole(c: RoleCtx, roleId: string): Promise<boolean> {
  const mine = await c.tx.db
    .selectFrom('iam.role_assignment')
    .select('id')
    .where('role_id', '=', roleId)
    .where(c.actor.kind === 'membership' ? 'membership_id' : 'service_client_id', '=', c.actor.id)
    .executeTakeFirst();
  return mine !== undefined;
}

const TIERS: ReadonlySet<string> = new Set(FIELD_VISIBILITY_PERMISSIONS);
const isTier = (permission: string) => TIERS.has(permission);

const CLIENT_NEVER: ReadonlySet<string> = new Set(CLIENT_FORBIDDEN_PERMISSIONS);

/**
 * What `GET /v1/roles` says about a role beyond what it holds (M12-25b), from the same rules the grant routes use, so a screen
 * never has to copy them. `for_programs`: made for programs, so not given to a person (known by name, as `isForPrograms`).
 * `client_allowed`: nothing in the role stops it from being given to a service client (not the locked admin role, no permission
 * from CLIENT_FORBIDDEN_PERMISSIONS, no field-visibility tier). It does not say the caller may give it: the escalation rule decides that.
 */
export function roleMarks(role: { name: string; is_system: boolean }, permissions: readonly string[]) {
  return {
    for_programs: !role.is_system && PROGRAM_ROLE_NAMES.includes(role.name),
    client_allowed: !role.is_system && !permissions.some((p) => CLIENT_NEVER.has(p) || isTier(p)),
  };
}

/** Until the end of the transaction, in the order of the ids. What is read after this call is what the other one left. */
async function lockRoles(tx: TenantTx, roleIds: readonly string[]): Promise<void> {
  if (roleIds.length === 0) return;
  await tx.db
    .selectFrom('iam.role')
    .select('id')
    .where('id', 'in', [...roleIds])
    .orderBy('id')
    .forNoKeyUpdate()
    .execute();
}

/** Any assignment counts, of a disabled client or an ended one too: a client's roles can always be taken away first. */
async function aClientHolds(tx: TenantTx, roleId: string): Promise<boolean> {
  const held = await tx.db
    .selectFrom('iam.role_assignment')
    .select('id')
    .where('role_id', '=', roleId)
    .where('service_client_id', 'is not', null)
    .executeTakeFirst();
  return held !== undefined;
}

const auditPermissionChange = (c: RoleCtx, roleId: string, permission: string, granted: boolean) =>
  audit(c.tx, {
    actorType: c.actor.kind,
    actorId: c.actor.id,
    action: 'role_permission.changed',
    entityType: 'role',
    entityId: roleId,
    correlationId: c.correlationId,
    data: { permission, granted },
  });

/** The escalation rule for one assignment (PADR-040): null when allowed, else the reason. Writes nothing. */
async function assignDenial(
  c: RoleCtx,
  target: Actor,
  permissions: string[],
  scope: GrantScope,
): Promise<'not_allowed' | 'self_assign' | 'escalation' | null> {
  // roles.manage or, since M10-20 (PADR-096), roles.assign: either may give a role, never more than the caller holds
  if (!ROLE_ASSIGN_PERMISSIONS.some((p) => c.actorGrants.has(p))) return 'not_allowed';
  if (target.kind === c.actor.kind && target.id === c.actor.id) return 'self_assign';
  if (permissions.some((p) => !covers(c.actorGrants, p, scope))) return 'escalation';
  return null;
}

async function isForPrograms(tx: TenantTx, roleId: string): Promise<boolean> {
  const role = await tx.db
    .selectFrom('iam.role')
    .select('id')
    .where('id', '=', roleId)
    .where('is_system', '=', false)
    .where('name', 'in', [...PROGRAM_ROLE_NAMES])
    .executeTakeFirst();
  return role !== undefined;
}

/**
 * `assignDenial`, and what is only for the other kind: a field-visibility tier is not for a service client, a role made for
 * programs is not for a person. Not used for taking a role away: that must stay possible.
 */
async function giveDenial(
  c: RoleCtx,
  target: Actor,
  roleId: string,
  permissions: string[],
  scope: GrantScope,
) {
  const denial = await assignDenial(c, target, permissions, scope);
  if (denial) return denial;
  const wrongKind =
    target.kind === 'service_client' ? permissions.some(isTier) : await isForPrograms(c.tx, roleId);
  return wrongKind ? 'not_allowed' : null;
}

async function insertAssignment(
  c: RoleCtx,
  target: Actor,
  roleId: string,
  scope: GrantScope,
  expiresAt?: Date,
): Promise<void> {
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
}

export async function assignRole(
  c: RoleCtx,
  target: Actor,
  roleId: string,
  scope: GrantScope,
  expiresAt?: Date,
): Promise<RoleDecision> {
  if (target.kind === 'service_client') await lockRoles(c.tx, [roleId]);
  const permissions = await permissionsOf(c.tx, roleId);
  const denial = await giveDenial(c, target, roleId, permissions, scope);
  if (denial) return deny(c, denial, 'assign_role', permissions);
  await insertAssignment(c, target, roleId, scope, expiresAt);
  return { ok: true };
}

/**
 * Replaces the whole set of a target's role assignments (UI1-13). Every new assignment is checked against the
 * escalation rule BEFORE anything is written, so a denial changes nothing; the first denial is audited and
 * returned (the caller must return it, not throw, so the audit row commits). The roles and Locations must
 * already have been checked to belong to the tenant.
 */
export async function replaceAssignments(
  c: RoleCtx,
  target: Actor,
  assignments: readonly { roleId: string; scope: GrantScope }[],
): Promise<RoleDecision> {
  const checked: { roleId: string; scope: GrantScope }[] = [];
  if (target.kind === 'service_client')
    await lockRoles(
      c.tx,
      assignments.map((a) => a.roleId),
    );
  for (const a of assignments) {
    const permissions = await permissionsOf(c.tx, a.roleId);
    const denial = await giveDenial(c, target, a.roleId, permissions, a.scope);
    if (denial) return deny(c, denial, 'assign_role', permissions, target);
    checked.push(a);
  }
  // an empty new set is still a change of roles: the caller needs roles.manage or roles.assign and may not clear its own
  const emptyDenial = assignments.length === 0 ? await assignDenial(c, target, [], { type: 'tenant' }) : null;
  if (emptyDenial) return deny(c, emptyDenial, 'assign_role', [], target);
  await c.tx.db
    .deleteFrom('iam.role_assignment')
    .where(target.kind === 'membership' ? 'membership_id' : 'service_client_id', '=', target.id)
    .execute();
  for (const a of checked) await insertAssignment(c, target, a.roleId, a.scope);
  return { ok: true };
}

/**
 * The escalation rule for operator access (M10-02, PADR-007/040): approving gives an operator a fixed set of permissions
 * tenant-wide, so the approver must hold every one of them tenant-wide (the same `covers` test as assigning a role).
 * A denial is audited (`access.escalation_denied`) and returned: return it, do not throw, so the audit row commits.
 * Writes nothing on success.
 */
export async function operatorApprovalDecision(
  c: RoleCtx,
  permissions: readonly string[],
): Promise<RoleDecision> {
  if (permissions.some((p) => !covers(c.actorGrants, p, { type: 'tenant' })))
    return deny(c, 'escalation', 'approve_operator_access', [...permissions]);
  return { ok: true };
}

const scopeKey = (roleId: string, scope: GrantScope) =>
  `${roleId.toLowerCase()}@${scope.type === 'location' ? scope.locationId.toLowerCase() : scope.type === 'treating_doctor' ? 'treating' : '*'}`;

/**
 * "You may only take away what you could give" (UI1-13, the mirror of PADR-040): the caller must be allowed to
 * GRANT every live assignment of the target that the change removes, by the same escalation rule as assignRole.
 * `keep` is the target's new set (null for a removal: everything goes). A target with nothing to lose needs no
 * grant right at all. The first denial is audited with the target as its entity and returned (return it, do not
 * throw, so the audit row commits). Writes nothing on success.
 */
export async function takeAwayDecision(
  c: RoleCtx,
  target: Actor,
  keep: readonly { roleId: string; scope: GrantScope }[] | null,
  now: Date,
): Promise<RoleDecision> {
  const kept = new Set((keep ?? []).map((a) => scopeKey(a.roleId, a.scope)));
  const rows = await c.tx.db
    .selectFrom('iam.role_assignment')
    .select(['role_id', 'scope_type', 'location_id'])
    .where(target.kind === 'membership' ? 'membership_id' : 'service_client_id', '=', target.id)
    .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]))
    .orderBy('id')
    .execute();
  for (const r of rows) {
    // an assignment in a scope that grants nothing today (fails closed in loadGrants) is checked as tenant-wide
    const scope: GrantScope =
      r.scope_type === 'location' && r.location_id
        ? { type: 'location', locationId: r.location_id }
        : r.scope_type === 'treating_doctor'
          ? { type: 'treating_doctor' }
          : { type: 'tenant' };
    if (kept.has(scopeKey(r.role_id, scope))) continue;
    const permissions = await permissionsOf(c.tx, r.role_id);
    const denial = await assignDenial(c, target, permissions, scope);
    if (denial)
      return deny(c, denial, keep === null ? 'remove_member' : 'unassign_role', permissions, target);
  }
  return { ok: true };
}

const ADMIN_PERMISSIONS = ['roles.manage', 'members.manage'] as const;

/**
 * Serialises every change that can take admin rights away in the caller's tenant (a transaction-scoped advisory
 * lock, keyed on the tenant from the session, released at commit). Take it BEFORE any Membership row lock.
 */
export async function lockTenantAdmins(tx: TenantTx): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('tenant-admins:' || platform.current_tenant_id()::text, 0))`.execute(
    tx.db,
  );
}

/**
 * The last-admin guard (UI1-13): true when the change would take admin rights (both `roles.manage` and
 * `members.manage` tenant-wide) from the target while no OTHER active, unexpired staff Membership holds them.
 * `keep` is the target's new set of assignments (null for a removal). Call it after lockTenantAdmins, inside the
 * write transaction. Only staff Memberships count (not service clients or platform support), only live tenant-wide
 * assignments, only active Memberships (a removed one with a leftover assignment does not count).
 */
export async function wouldRemoveLastAdmin(
  tx: TenantTx,
  membershipId: string,
  keep: readonly { roleId: string; scope: GrantScope }[] | null,
  now: Date,
): Promise<boolean> {
  const admins = await sql<{ id: string }>`
    select m.id
      from iam.membership m
      join iam.role_assignment a on a.membership_id = m.id and a.tenant_id = m.tenant_id
      join iam.role_permission p on p.role_id = a.role_id and p.tenant_id = a.tenant_id
     where m.kind = 'staff' and m.status = 'active' and m.removed_at is null
       and (m.expires_at is null or m.expires_at > ${now})
       and a.scope_type = 'tenant' and (a.expires_at is null or a.expires_at > ${now})
       and p.permission in (${sql.join([...ADMIN_PERMISSIONS])})
     group by m.id
    having count(distinct p.permission) = ${ADMIN_PERMISSIONS.length}`.execute(tx.db);
  const ids = admins.rows.map((r) => r.id);
  if (!ids.includes(membershipId)) return false; // the target is not an admin now: nothing to lose
  if (ids.some((id) => id !== membershipId)) return false; // another admin remains
  if (keep === null) return true;
  const roleIds = [...new Set(keep.filter((a) => a.scope.type === 'tenant').map((a) => a.roleId))];
  if (roleIds.length === 0) return true;
  const held = await tx.db
    .selectFrom('iam.role_permission')
    .select('permission')
    .where('role_id', 'in', roleIds)
    .where('permission', 'in', [...ADMIN_PERMISSIONS])
    .execute();
  return new Set(held.map((h) => h.permission)).size < ADMIN_PERMISSIONS.length;
}

// ---- custom roles: edit, and moving a role's holders to another before it is deleted (M15-DEL3; PADR-107 point 10) ---------

/**
 * Changes a role's name and/or its whole set of permissions. The rules of addPermissionToRole and removePermissionFromRole,
 * checked for EVERY change before anything is written, so a denial leaves the role as it was: `roles.manage`; not the
 * locked system role; the caller holds each permission given or taken (tenant-wide); not a role the caller holds itself
 * (a rename alone is allowed: it changes nobody's access); a field-visibility tier or a permission a service client may
 * never have (CLIENT_FORBIDDEN_PERMISSIONS) is not added to a role a client holds. A denial is audited and returned (return
 * it, do not throw). The caller checked that the role is the tenant's, the name is free and every key is in the catalogue;
 * the last-admin guard is the caller's too (it compares before and after).
 */
export async function editRole(
  c: RoleCtx,
  roleId: string,
  change: { name?: string; permissions?: readonly string[] },
): Promise<RoleDecision & { added?: string[]; removed?: string[] }> {
  const role = { kind: 'role', id: roleId } as const;
  if (!c.actorGrants.has('roles.manage')) return deny(c, 'not_allowed', 'edit_role', [], role);
  if (await isSystemRole(c.tx, roleId)) return deny(c, 'not_allowed', 'edit_system_role', [], role);
  if (change.name === TENANT_ADMIN_ROLE) return deny(c, 'not_allowed', 'edit_role_reserved_name', [], role);
  let added: string[] = [];
  let removed: string[] = [];
  if (change.permissions !== undefined) {
    for (const p of change.permissions) if (!c.catalogue.has(p)) throw new Error(`unknown permission "${p}"`);
    await lockRoles(c.tx, [roleId]);
    const current = new Set(await permissionsOf(c.tx, roleId));
    const wanted = new Set(change.permissions);
    added = [...wanted].filter((p) => !current.has(p)).sort();
    removed = [...current].filter((p) => !wanted.has(p)).sort();
    const touched = [...added, ...removed];
    if (touched.length > 0) {
      if (touched.some((p) => !c.actorGrants.has(p)))
        return deny(c, 'escalation', 'edit_role', touched, role);
      if (await holdsRole(c, roleId)) return deny(c, 'self_assign', 'edit_role', touched, role);
      if (added.some((p) => isTier(p) || CLIENT_NEVER.has(p)) && (await aClientHolds(c.tx, roleId)))
        return deny(c, 'not_allowed', 'add_permission_to_client_role', added, role);
    }
  }
  if (change.name !== undefined)
    await c.tx.db.updateTable('iam.role').set({ name: change.name }).where('id', '=', roleId).execute();
  if (added.length > 0)
    await c.tx.db
      .insertInto('iam.role_permission')
      .values(added.map((permission) => ({ role_id: roleId, permission })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  if (removed.length > 0)
    await c.tx.db
      .deleteFrom('iam.role_permission')
      .where('role_id', '=', roleId)
      .where('permission', 'in', removed)
      .execute();
  for (const p of added) await auditPermissionChange(c, roleId, p, true);
  for (const p of removed) await auditPermissionChange(c, roleId, p, false);
  return { ok: true, added, removed };
}

/**
 * May the caller move every holder of `fromId` to `toId` (a role's "move and delete")? Per assignment, in its own scope: the
 * mirror rule for what goes (the caller could give `fromId` there) and the escalation rule for what comes (the caller could
 * give `toId` there, never to itself; a tier, an admin role or a permission a client may never have is not given to a client;
 * a role made for programs is not given to a person). Expired assignments are moved too and checked the same. The first
 * denial is audited with the role as its entity and returned (return it, do not throw). Writes nothing on success.
 */
export async function moveHoldersDecision(c: RoleCtx, fromId: string, toId: string): Promise<RoleDecision> {
  const rows = await c.tx.db
    .selectFrom('iam.role_assignment')
    .select(['membership_id', 'service_client_id', 'scope_type', 'location_id'])
    .where('role_id', '=', fromId)
    .orderBy('id')
    .execute();
  if (rows.length === 0) return { ok: true };
  if (!ROLE_ASSIGN_PERMISSIONS.some((p) => c.actorGrants.has(p)))
    return deny(c, 'not_allowed', 'move_role_holders', [], { kind: 'role', id: fromId });
  if (rows.some((r) => r.service_client_id !== null)) await lockRoles(c.tx, [fromId, toId]);
  const goes = await permissionsOf(c.tx, fromId);
  const comes = await permissionsOf(c.tx, toId);
  const toSystem = await isSystemRole(c.tx, toId);
  for (const r of rows) {
    const target: Actor =
      r.membership_id !== null
        ? { kind: 'membership', id: r.membership_id }
        : { kind: 'service_client', id: r.service_client_id as string };
    const scope: GrantScope =
      r.scope_type === 'location' && r.location_id
        ? { type: 'location', locationId: r.location_id }
        : r.scope_type === 'treating_doctor'
          ? { type: 'treating_doctor' }
          : { type: 'tenant' };
    const denial =
      (await assignDenial(c, target, goes, scope)) ??
      (await giveDenial(c, target, toId, comes, scope)) ??
      (target.kind === 'service_client' && (toSystem || comes.some((p) => CLIENT_NEVER.has(p)))
        ? 'not_allowed'
        : null);
    if (denial) return deny(c, denial, 'move_role_holders', comes, { kind: 'role', id: fromId });
  }
  return { ok: true };
}

/**
 * Moves the holders of one kind (people or service clients) from one role to another, scope and end date kept; a holder who
 * already has the other role in that scope, for at least as long, keeps that one. Answers how many assignments moved. The
 * decision above comes first; this only writes (role assignments are never updated: added, then deleted).
 */
export async function moveRoleAssignments(
  tx: TenantTx,
  fromId: string,
  toId: string,
  holder: 'membership' | 'service_client',
): Promise<number> {
  const col = sql.ref(holder === 'membership' ? 'membership_id' : 'service_client_id');
  await sql`
    insert into iam.role_assignment (membership_id, service_client_id, role_id, scope_type, location_id, expires_at)
    select a.membership_id, a.service_client_id, ${toId}, a.scope_type, a.location_id, a.expires_at
      from iam.role_assignment a
     where a.role_id = ${fromId} and a.${col} is not null
       and not exists (
         select 1 from iam.role_assignment b
          where b.role_id = ${toId} and b.${col} = a.${col} and b.scope_type = a.scope_type
            and b.location_id is not distinct from a.location_id
            and (b.expires_at is null or (a.expires_at is not null and b.expires_at >= a.expires_at)))
     order by a.id`.execute(tx.db);
  const gone = await sql`
    delete from iam.role_assignment where role_id = ${fromId} and ${col} is not null`.execute(tx.db);
  return Number(gone.numAffectedRows ?? 0n);
}

/** How many active, unexpired staff Memberships hold both admin permissions tenant-wide (the last-admin guard's count). */
export async function tenantAdminCount(tx: TenantTx, now: Date): Promise<number> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from (
      select m.id
        from iam.membership m
        join iam.role_assignment a on a.membership_id = m.id and a.tenant_id = m.tenant_id
        join iam.role_permission p on p.role_id = a.role_id and p.tenant_id = a.tenant_id
       where m.kind = 'staff' and m.status = 'active' and m.removed_at is null
         and (m.expires_at is null or m.expires_at > ${now})
         and a.scope_type = 'tenant' and (a.expires_at is null or a.expires_at > ${now})
         and p.permission in (${sql.join([...ADMIN_PERMISSIONS])})
       group by m.id
      having count(distinct p.permission) = ${ADMIN_PERMISSIONS.length}) x`.execute(tx.db);
  return r.rows[0]?.n ?? 0;
}
