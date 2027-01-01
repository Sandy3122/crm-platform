// Permission catalogue (PADR-007, 040): permissions and scope types are defined in platform and vertical code
// and registered here. A tenant composes roles from them; it never creates a permission, a scope type or a
// per-field permission. Registering is idempotent for an identical definition and an error for a clash.

export interface PermissionDef {
  /** `area.action`, lower case, e.g. `contacts.view`, `export.run` */
  key: string;
  /** the module that owns it */
  module: string;
  description: string;
}

/**
 * Scope types. `tenant`, `location` and `treating_doctor` (M2-08) are enforced; the others are registered so roles
 * and the enforcement point can be extended without a schema change (05e §3: launch scope, built after S17-11).
 * `break_glass` stays unimplemented as a role scope: break-glass access is its own table of time-limited grants.
 */
export const SCOPE_TYPES = {
  tenant: { implemented: true },
  location: { implemented: true },
  break_glass: { implemented: false },
  treating_doctor: { implemented: true },
  guardian: { implemented: false },
  representative: { implemented: false },
} as const;
export type ScopeType = keyof typeof SCOPE_TYPES;

const KEY = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

export class PermissionCatalogue {
  readonly #defs = new Map<string, PermissionDef>();

  register(def: PermissionDef): this {
    if (!KEY.test(def.key)) throw new Error(`permission key "${def.key}" must look like area.action`);
    const seen = this.#defs.get(def.key);
    if (seen && (seen.module !== def.module || seen.description !== def.description)) {
      throw new Error(`permission "${def.key}" is already registered by ${seen.module}`);
    }
    this.#defs.set(def.key, def);
    return this;
  }

  has(key: string): boolean {
    return this.#defs.has(key);
  }

  list(): PermissionDef[] {
    return [...this.#defs.values()];
  }
}

/**
 * The field-visibility tier permissions (M10-07): the only permissions the role field-visibility route may grant or
 * take away. Kept apart from every other list on purpose, so a change elsewhere never widens that route.
 */
export const FIELD_VISIBILITY_PERMISSIONS = [
  'sensitive_data.view',
  'health_data.view',
  'clinical_record.view',
] as const;

/**
 * The permissions one role switch may turn on or off (`POST /v1/roles/{id}/field-visibility`): the three tiers and,
 * since M10-21 (PADR-033), emergency access. Deliberately narrow: roles.manage, members.manage and the last-admin guard
 * are never reached from there.
 */
export const ROLE_SWITCH_PERMISSIONS = [...FIELD_VISIBILITY_PERMISSIONS, 'break_glass.use'] as const;

/**
 * The admin-tier permissions (M10-04b, PADR-091 Future Migration Path 1): a Membership holding ANY of these tenant-wide is a
 * tenant-admin identity, so the tenant's sign-in policy (`required_methods`) applies to its sessions. One named list, read
 * from resolved grants (never a role name), so a custom role built with the same powers is caught too.
 */
export const ADMIN_TIER_PERMISSIONS = [
  'roles.manage',
  'roles.assign',
  'operator_access.manage',
  'service_clients.manage',
  'sign_in_policy.manage',
] as const;

/**
 * Permissions a service client may never be given (M10-22, owner decision 2026-12-21): the admin tier plus managing
 * people and the tenant's security settings. A client is a key, not a person: it cannot answer the sign-in policy's
 * second factor, and a leaked key must not carry admin powers. `PUT /v1/service-clients/{id}/grants` refuses a role
 * that holds any of these (and the locked Tenant admin role).
 */
export const CLIENT_FORBIDDEN_PERMISSIONS = [
  ...ADMIN_TIER_PERMISSIONS,
  'members.manage',
  'security.manage',
] as const;

/**
 * Either permission lets a caller read the tenant's roles and give or take them away (M10-20, PADR-096), always under
 * the escalation rule. Only `roles.manage` also changes what a role holds (the field-visibility route), revokes
 * another person's break-glass grant and counts for the last-admin guard; `roles.assign` does none of those.
 */
export const ROLE_ASSIGN_PERMISSIONS = ['roles.manage', 'roles.assign'] as const;

/**
 * Whether the caller's resolved grants hold an admin-tier permission tenant-wide (a grant at one Location does not count).
 * Used only by the sign-in second-factor gate in the request pipeline. Takes the request's `Access` (structurally, so this
 * file needs no import of the enforcement point), whose grants are loaded once per request and reused by the handler.
 */
export async function isAdminTierMembership(access: {
  grants(): Promise<{ has(permission: string): boolean }>;
}): Promise<boolean> {
  const grants = await access.grants();
  return ADMIN_TIER_PERMISSIONS.some((p) => grants.has(p));
}

/** Permissions the platform itself owns. Modules and verticals register their own on top. */
export function platformPermissions(): PermissionCatalogue {
  const c = new PermissionCatalogue();
  const p = (key: string, description: string) => c.register({ key, module: 'platform', description });
  p('roles.manage', 'Create roles, change what a role holds and assign roles');
  p('roles.assign', 'See roles and give or take them away, never more than you hold yourself');
  p('members.manage', 'Invite staff and remove Memberships');
  p('locations.view', 'See Locations');
  p('locations.manage', 'Change Locations and their settings');
  p('sensitive_data.view', 'See fields classed as sensitive');
  p('health_data.view', 'See fields classed as health data');
  p('clinical_record.view', 'See clinical records');
  p('export.run', 'Run exports');
  p('revenue.view', 'See revenue figures');
  p('retention_hold.view', 'See records under retention hold');
  p('retention.manage', 'Place and release retention holds and decide erasure requests');
  p('integrations.manage', 'Manage integrations');
  p('mappings.manage', 'Manage field mappings');
  p('custom_fields.manage', 'Define, change and archive custom fields');
  p('workflows.view', 'See workflows');
  p('workflows.manage', 'Edit workflows');
  p('workflows.publish', 'Publish workflows');
  p('workflows.publish_chained', 'Publish workflows that start other workflows');
  p('scheduling.overbook', 'Book past the normal limit');
  p('break_glass.use', 'Open one Contact you do not treat, briefly, with a reason (audited)');
  p('reports.view', 'See reports and dashboards');
  p('reports.portfolio', 'See the portfolio view across tenants');
  p('referral_report.view', 'See the referral report');
  p('referral_report.close', 'Close a month of the referral report');
  p('changes.view', 'Read the change feed');
  p('security.manage', "Change the tenant's security settings, such as the IP allow-list");
  p('operator_access.manage', 'Approve, deny and revoke platform operator access to this tenant');
  // M10-05 (PADR-092 Decision 8): Tenant admin only (ensureTenantAdminRole picks up every platform permission)
  p(
    'service_clients.manage',
    'Create, rotate the key of, end the key overlap of and disable service clients',
  );
  // M12-12b (PADR-043): Tenant admin only (the same way). A service client may hold it, for its own endpoints only
  p('webhooks.manage', 'Add, change, rotate the key of and delete webhook endpoints');
  // M16-12b (plan 6.1): what is sent to an ad platform. Both count for the whole business only (a grant at one Location opens
  // nothing). Marketing and Clinic admin get both (TEMPLATE_TOP_UPS); the Tenant admin through the sync
  p('ad_results.view', 'See the ad platforms, the rules of what is sent to them and the log of results');
  p(
    'ad_results.manage',
    'Connect ad platforms, change what is sent to them, go live and send a refused result again',
  );
  // M10-04b (PADR-071 D5/D6): Tenant admin only (ensureTenantAdminRole picks up every platform permission)
  p('sign_in_policy.manage', "Change the tenant's sign-in policy: which second factor its admins must use");
  // M11-04 (PADR-022): the usage answer and the usage notices by e-mail; Tenant admin only through the sync
  p('usage.view', "See the plan's limits, this month's usage and the usage notices");
  // M11-06 (PADR-097 point 7): the bundle, its end date and the invoices, and the renewal reminders; Tenant admin only
  p(
    'billing.view',
    'See the subscription bundle, its end date and the invoices, and get the renewal reminders',
  );
  // M17-14 (PADR-097 amendment 1 point 5): pay a due bundle on the provider's page and switch automatic renewal on or off;
  // Tenant admin only through the sync. No card data passes through the CRM: the provider's own page takes it
  p('billing.pay', 'Pay a due bundle online and switch automatic renewal on or off');
  // M15-IX group C (PADR-110): the business's own AI keys, the model of each job, the job switches and the auto-reply rules.
  // Counts for the whole business only. Clinic admin gets it (a new wave of TEMPLATE_TOP_UPS); the Tenant admin through the sync
  p(
    'ai.assistant.manage',
    "Set up the AI assistant: the business's AI keys, the model of each job and the automatic replies",
  );
  return c;
}
