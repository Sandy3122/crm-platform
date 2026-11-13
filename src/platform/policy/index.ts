export { type Access, createAccess } from './access.ts';
export { type AdminRoleResult, ensureTenantAdminRole, TENANT_ADMIN_ROLE } from './admin-role.ts';
export {
  PermissionCatalogue,
  type PermissionDef,
  platformPermissions,
  SCOPE_TYPES,
  type ScopeType,
} from './catalogue.ts';
export { type Classification, FieldCatalogue, type FieldDef, visibleTiers } from './fields.ts';
export {
  type Actor,
  type Grant,
  type GrantScope,
  Grants,
  type LocationFilter,
  loadGrants,
} from './grants.ts';
export {
  addPermissionToRole,
  assignRole,
  createRole,
  lockTenantAdmins,
  type RoleCtx,
  type RoleDecision,
  replaceAssignments,
  takeAwayDecision,
  wouldRemoveLastAdmin,
} from './roles.ts';
