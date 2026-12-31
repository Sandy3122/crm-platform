export { type Access, createAccess } from './access.ts';
export {
  type AdminRoleResult,
  type AdminRoleTopUpResult,
  ensureTenantAdminRole,
  TENANT_ADMIN_ROLE,
  topUpTenantAdminRoles,
} from './admin-role.ts';
export {
  activeBreakGlassGrant,
  BREAK_GLASS_ALERT_INTERVAL_MS,
  BREAK_GLASS_DEFAULT_MINUTES,
  BREAK_GLASS_MAX_MINUTES,
  BREAK_GLASS_NOTE_MAX,
  BREAK_GLASS_REASONS,
  type BreakGlassAlert,
  type BreakGlassGrantRow,
  type BreakGlassReason,
  breakGlassAlert,
  breakGlassGrants,
  claimUseAlert,
  createBreakGlassGrant,
  getBreakGlassGrant,
  holdsBreakGlass,
  listActiveBreakGlassGrants,
  revokeBreakGlassGrant,
  scrubBreakGlassGrantsOfContacts,
} from './break-glass.ts';
export {
  ADMIN_TIER_PERMISSIONS,
  CLIENT_FORBIDDEN_PERMISSIONS,
  FIELD_VISIBILITY_PERMISSIONS,
  isAdminTierMembership,
  PermissionCatalogue,
  type PermissionDef,
  platformPermissions,
  ROLE_ASSIGN_PERMISSIONS,
  ROLE_SWITCH_PERMISSIONS,
  SCOPE_TYPES,
  type ScopeType,
} from './catalogue.ts';
export { ALL_TIERS, type Classification, FieldCatalogue, type FieldDef, visibleTiers } from './fields.ts';
export {
  type Actor,
  type Grant,
  type GrantScope,
  Grants,
  type LocationFilter,
  loadGrants,
  OPERATOR_SUPPORT_PERMISSIONS,
} from './grants.ts';
export { tenantWideHolders } from './holders.ts';
export {
  type BackfillResult,
  backfillRoleTemplates,
  ensureRoleTemplates,
  PROGRAM_ROLE_NAMES,
  ROLE_TEMPLATES,
  type RoleTemplate,
  type RoleTemplatesResult,
} from './role-templates.ts';
export {
  addPermissionToRole,
  assignRole,
  createRole,
  editRole,
  lockTenantAdmins,
  moveHoldersDecision,
  moveRoleAssignments,
  operatorApprovalDecision,
  type RoleCtx,
  type RoleDecision,
  removePermissionFromRole,
  replaceAssignments,
  roleMarks,
  takeAwayDecision,
  tenantAdminCount,
  wouldRemoveLastAdmin,
} from './roles.ts';
