// Provisioning a tenant the way an operator does it (owner decision 4 of M2): the tenant, its Locations and first admin
// (`provisionTenant`, run by the provisioning role), then the "Tenant admin" role for that admin
// (`ensureTenantAdminRole`, run as the tenant: the provisioning role has no rights on the role tables or the audit
// log). Separate transactions, so a failure of a later step leaves a tenant whose admin holds nothing; run the steps
// again to repair it (each is idempotent). The catalogue is the whole one (every module).
// M10-13a: `provisionTenantForEmailAdmin` is the supported path (tools/ops/create-tenant.ts): the admin is added by e-mail
// address (`addStaffMember`, the same path an invite uses) and signs in with the e-mailed code (PADR-071). The tenant's
// sign-in policy is left at its default, e-mail code only (PADR-095): no policy row is written here.

import { ensureTrackingRows } from '../modules/inquiry/index.ts';
import { audit } from '../platform/audit/index.ts';
import { seedStarterWorkflows } from '../platform/automation/starters.ts';
import type { Clock } from '../platform/clock/index.ts';
import { systemClock } from '../platform/clock/index.ts';
import { type Database, sql, type TenantTx } from '../platform/db/index.ts';
import {
  addStaffMember,
  ensureIdentity,
  type IdentityKeys,
  identityIdByEmail,
  joinTenant,
} from '../platform/identity/index.ts';
import { isUuid, uuidv7 } from '../platform/ids.ts';
import { setTenantPlan } from '../platform/limits/admin.ts';
import { ensureRoleTemplates, ensureTenantAdminRole, TENANT_ADMIN_ROLE } from '../platform/policy/index.ts';
import { type Provisioned, type ProvisionInput, provisionTenant } from '../platform/tenancy/index.ts';
import { buildPermissionCatalogue, composeRuntime } from './compose.ts';

export async function provisionTenantWithAdmin(
  db: Database,
  input: ProvisionInput,
  clock: Clock = systemClock,
): Promise<Provisioned> {
  const out = await provisionTenant(db, input, clock);
  await finishTenant(db, { tenantId: out.tenantId, adminMembershipId: out.adminMembershipId }, clock);
  return out;
}

/** Who asked for the tenant (short codes only: they are stored in the new tenant's audit log). */
export interface ProvisionedBy {
  operator: string;
  ticket: string;
  correlationId: string;
}

/** Who-asked codes: the audit log takes ids and short codes only, never free text, a name or an address. */
const SHORT_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A provisioning request refused before anything was changed; `code` is a short reason code (never a value). */
export class ProvisioningRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function checkBy(by: ProvisionedBy): void {
  if (!SHORT_CODE.test(by.operator) || !SHORT_CODE.test(by.ticket))
    throw new ProvisioningRefused(
      'not_a_code',
      'the operator handle and the ticket must be short codes (letters, digits, . _ : -)',
    );
}

/**
 * A new tenant whose first admin is a staff member added by e-mail address. Returns ids only. With `by` (checked first:
 * short codes only), one audit row `tenant.provisioned` is written in the new tenant (operator handle, ticket, Location
 * ids; never the address) BEFORE the admin steps, so a run that stops half way can be repaired with
 * `resumeTenantForEmailAdmin` (which accepts only a tenant carrying that row).
 */
export async function provisionTenantForEmailAdmin(
  db: Database,
  keys: IdentityKeys,
  input: { tenant: Omit<ProvisionInput, 'firstAdmin' | 'kind'>; adminEmail: string; by?: ProvisionedBy },
  clock: Clock = systemClock,
): Promise<Provisioned & { adminMembershipId: string }> {
  if (input.by) checkBy(input.by);
  // no issuer/subject admin: the admin is the e-mail staff member added below
  const { name, countryCode, locations, tenantId } = input.tenant;
  const made = await provisionTenant(
    db,
    { name, countryCode, locations, ...(tenantId !== undefined ? { tenantId } : {}) },
    clock,
  );
  let step: ProvisioningStep = 'audit';
  try {
    if (input.by)
      await auditProvisioning(db, made.tenantId, 'tenant.provisioned', input.by, {
        location_ids: made.locationIds,
      });
    step = 'admin';
    const adminMembershipId = await ensureEmailAdmin(
      db,
      keys,
      { tenantId: made.tenantId, adminEmail: input.adminEmail },
      clock,
    );
    return { ...made, adminMembershipId };
  } catch (e) {
    // the tenant exists but a later step failed: say which tenant, so the operator can repair it with --resume
    throw new ProvisioningIncomplete(made.tenantId, e, step);
  }
}

/** M15-S4: which later step of making a tenant failed (a fixed word, logged as `step`; never data) */
export type ProvisioningStep = 'audit' | 'admin' | 'finish' | 'plan' | 'claim' | 'sample_data';

/** The tenant was made but a later (idempotent) step failed; `resumeTenantForEmailAdmin` on `tenantId` repairs it. */
export class ProvisioningIncomplete extends Error {
  readonly tenantId: string;
  readonly step: ProvisioningStep;
  constructor(tenantId: string, cause: unknown, step: ProvisioningStep = 'finish') {
    super('the tenant was made but a later provisioning step failed', { cause });
    this.tenantId = tenantId;
    this.step = step;
  }
}

type ResumeRefusal = 'not_resumable' | 'already_finished' | 'tenant_in_use' | 'membership_not_active';

const REFUSAL_TEXT: Record<ResumeRefusal, string> = {
  not_resumable: 'no tenant made by this tool has that id',
  already_finished: 'that tenant already has its Tenant admin: nothing to resume',
  tenant_in_use:
    'that tenant already has other active staff: add the admin through an invite and the Team screen',
  membership_not_active:
    'that address was removed from the tenant (or is not staff there): --resume never brings a person back',
};

/**
 * The `--resume` rule, read inside the caller's tenant transaction: null when the tenant was made by the tool (a
 * `tenant.provisioned` audit row), has no active system "Tenant admin" assignment, has no active staff Membership other
 * than the address's own (an address with no identity: every active staff Membership counts), and the address has no
 * removed or non-staff Membership there. Otherwise the reason code.
 */
async function resumeRefusal(tx: TenantTx, identityId: string | null): Promise<ResumeRefusal | null> {
  // M11-14 (PADR-031): an offboarding or deleted tenant (a tombstone) is never provisioned again; same answer as unknown
  const tenant = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
  if (!tenant || tenant.state === 'offboarding' || tenant.state === 'deleted') return 'not_resumable';
  const provisioned = await tx.db
    .selectFrom('platform.audit_log')
    .select('id')
    .where('action', '=', 'tenant.provisioned')
    .executeTakeFirst();
  // an unknown id reads as no row too: the same refusal, so the answer does not say whether the tenant exists
  if (!provisioned) return 'not_resumable';
  const admin = await tx.db
    .selectFrom('iam.role_assignment as a')
    .innerJoin('iam.role as r', 'r.id', 'a.role_id')
    .innerJoin('iam.membership as m', 'm.id', 'a.membership_id')
    .select('a.membership_id')
    .where('r.name', '=', TENANT_ADMIN_ROLE)
    .where('r.is_system', '=', true)
    .where('m.status', '=', 'active')
    .executeTakeFirst();
  if (admin) return 'already_finished';
  let others = tx.db
    .selectFrom('iam.membership')
    .select('id')
    .where('kind', '=', 'staff')
    .where('status', '=', 'active');
  if (identityId) others = others.where('identity_id', '!=', identityId);
  if (await others.executeTakeFirst()) return 'tenant_in_use';
  if (identityId) {
    const m = await tx.db
      .selectFrom('iam.membership')
      .select(['kind', 'status'])
      .where('identity_id', '=', identityId)
      .executeTakeFirst();
    if (m && (m.kind !== 'staff' || m.status !== 'active')) return 'membership_not_active';
  }
  return null;
}

const refuse = (code: ResumeRefusal): never => {
  throw new ProvisioningRefused(code, REFUSAL_TEXT[code]);
};

/**
 * Whether `--resume` may run for this tenant and address (the rule of `resumeRefusal`); throws ProvisioningRefused
 * (nothing changed) otherwise. Reads only. Without the rule the flag would hand "Tenant admin" of any tenant to any
 * address. `resumeTenantForEmailAdmin` checks it again inside the transaction that adds the admin.
 */
export async function assertResumable(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; adminEmail: string },
): Promise<void> {
  if (!isUuid(input.tenantId)) refuse('not_resumable');
  const identityId = await identityIdByEmail(db, keys, input.adminEmail);
  const refusal = await db.withTenant(input.tenantId, (tx) => resumeRefusal(tx, identityId));
  if (refusal) refuse(refusal);
}

/**
 * Joins the first admin under the `--resume` rule and returns the Membership (it holds no role yet: `finishTenant`). One at a
 * time per tenant: of two runs at the same moment with two addresses, the second finds the first one's Membership and is refused.
 */
export async function joinFirstAdmin(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; adminEmail: string },
): Promise<string> {
  await assertResumable(db, keys, input);
  const identityId = await ensureIdentity(db, keys, { tenantId: input.tenantId, email: input.adminEmail });
  return db.withTenant(input.tenantId, async (tx) => {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`first-admin:${input.tenantId}`}, 0))`.execute(
      tx.db,
    );
    const refusal = await resumeRefusal(tx, identityId);
    if (refusal) refuse(refusal);
    const joined = await joinTenant(tx, identityId);
    // removed between the check and here: throwing rolls the reactivation back (the transaction ends with nothing)
    if (joined.outcome === 'reactivated') refuse('membership_not_active');
    return joined.membershipId;
  });
}

/**
 * The repair of a tenant whose provisioning stopped half way (`create-tenant --resume`): checked first
 * (`assertResumable`), then the admin is joined in ONE tenant transaction that checks the rule again and refuses a
 * Membership that would be reactivated (a person removed after the first check), so nothing is granted then. Then the
 * idempotent tail (admin role, templates, starters) and one audit row `tenant.provision_resumed` (operator handle, ticket,
 * ids). A failure after the join throws ProvisioningIncomplete (run it again).
 */
export async function resumeTenantForEmailAdmin(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; adminEmail: string; by: ProvisionedBy },
  clock: Clock = systemClock,
): Promise<{ adminMembershipId: string }> {
  checkBy(input.by);
  const adminMembershipId = await joinFirstAdmin(db, keys, input);
  try {
    await finishTenant(db, { tenantId: input.tenantId, adminMembershipId }, clock);
    await auditProvisioning(db, input.tenantId, 'tenant.provision_resumed', input.by, {
      admin_membership_id: adminMembershipId,
    });
    return { adminMembershipId };
  } catch (e) {
    throw new ProvisioningIncomplete(input.tenantId, e, 'finish');
  }
}

async function auditProvisioning(
  db: Database,
  tenantId: string,
  action: string,
  by: ProvisionedBy,
  ids: Record<string, string | string[]>,
): Promise<void> {
  await db.withTenant(tenantId, (tx) =>
    audit(tx, {
      actorType: 'operator',
      actorId: null,
      action,
      entityType: 'tenant',
      entityId: tenantId,
      correlationId: by.correlationId,
      data: { operator: by.operator, ticket: by.ticket, ...ids },
    }),
  );
}

/**
 * The idempotent admin steps for an existing tenant (also the repair path, `--resume`): the admin by e-mail (an existing
 * Membership is reused, never a second one), the "Tenant admin" role, the role templates and the starters.
 */
export async function ensureEmailAdmin(
  db: Database,
  keys: IdentityKeys,
  input: { tenantId: string; adminEmail: string },
  clock: Clock = systemClock,
): Promise<string> {
  const { membershipId } = await addStaffMember(db, keys, {
    tenantId: input.tenantId,
    email: input.adminEmail,
  });
  await finishTenant(db, { tenantId: input.tenantId, adminMembershipId: membershipId }, clock);
  return membershipId;
}

/** The shared tail of both provisioning paths: admin role and templates (with an admin only), then the starters. */
export async function finishTenant(
  db: Database,
  input: { tenantId: string; adminMembershipId: string | undefined },
  clock: Clock,
): Promise<void> {
  if (input.adminMembershipId) {
    const catalogue = buildPermissionCatalogue();
    await ensureTenantAdminRole(db, {
      tenantId: input.tenantId,
      membershipId: input.adminMembershipId,
      catalogue,
    });
    // The role templates (M10-10), create-only. Its own transaction, after the admin role: a failure here leaves
    // the admin role intact, and `ensureRoleTemplates` can simply be run again (an existing name is never touched).
    // Only with a first admin, like the admin role: a tenant without one has no roles at all.
    await ensureRoleTemplates(db, { tenantId: input.tenantId, catalogue });
  }
  // The starter automations, as drafts (M6-14). A further transaction, so a failure here leaves a working tenant with
  // no starters; running `seedStarterWorkflows` again fills them in (it is idempotent). Every tenant gets them: the
  // product has one vertical today, and nothing on a tenant says which vertical it is. When a second vertical
  // arrives this is the line that becomes conditional.
  const automation = composeRuntime(db, clock).automation;
  await db.withTenant(input.tenantId, async (tx) => {
    await seedStarterWorkflows(tx, { clock, automation });
  });
  // M16-03a: the starting URL values and source rules (its own transaction too; safe to run again, `--resume` repairs it)
  await db.withTenant(input.tenantId, async (tx) => {
    await ensureTrackingRows(tx, clock, { actorType: 'system', actorId: null, correlationId: uuidv7() });
  });
}

/** M17-07: what a new business is made from, by the operator console's "New business" form and by tools/ops/create-tenant.ts. */
export interface NewBusiness {
  name: string;
  countryCode: string;
  /** the first Location's name (the form's optional field; the business name when left out) */
  locations: string[];
  /** the first Location's time zone and currency; the country pack's when left out */
  timeZone?: string | undefined;
  currency?: string | undefined;
  /** a plan other than the starting plan (plan1): set right after, through setTenantPlan (tools/ops/set-plan.ts) */
  planCode?: string | undefined;
  adminEmail: string;
  by: ProvisionedBy;
  /** M17-07: the business's id when the caller chose it first (the console logs its 'attempted' row under it) */
  tenantId?: string | undefined;
}

export const STARTING_PLAN = 'plan1';

/**
 * The ONE way our team makes a business (M17-07, PADR-102 point 9): the command and the console both call it. The tenant,
 * its Locations and its first admin by e-mail (provisionTenantForEmailAdmin, its `tenant.provisioned` audit row), then the
 * plan when another one was chosen (setTenantPlan, its `tenant.plan_set` audit row). An unknown plan is refused before
 * anything is made. The console sends the admin's invite after this (the command does not: the admin signs in with the
 * e-mailed code either way).
 */
export async function createBusiness(
  db: Database,
  keys: IdentityKeys,
  input: NewBusiness,
  clock: Clock = systemClock,
): Promise<Provisioned & { adminMembershipId: string }> {
  checkBy(input.by);
  const plan = input.planCode && input.planCode !== STARTING_PLAN ? input.planCode : null;
  if (plan) {
    const known = await db.withPlatform(({ db: tx }) =>
      tx.selectFrom('platform.plan').select('code').where('code', '=', plan).executeTakeFirst(),
    );
    if (!known) throw new ProvisioningRefused('unknown_plan', 'no plan has that code');
  }
  const made = await provisionTenantForEmailAdmin(
    db,
    keys,
    {
      tenant: {
        name: input.name,
        countryCode: input.countryCode,
        locations: input.locations.map((name) => ({
          name,
          countryCode: input.countryCode,
          ...(input.timeZone ? { timeZone: input.timeZone } : {}),
          ...(input.currency ? { currency: input.currency } : {}),
        })),
        ...(input.tenantId !== undefined ? { tenantId: input.tenantId } : {}),
      },
      adminEmail: input.adminEmail,
      by: input.by,
    },
    clock,
  );
  if (plan) {
    try {
      await setTenantPlan(db, {
        tenantId: made.tenantId,
        plan,
        overrides: {},
        actor: { operator: input.by.operator, ticket: input.by.ticket },
        confirm: true,
        clock,
      });
    } catch (e) {
      throw new ProvisioningIncomplete(made.tenantId, e, 'plan');
    }
  }
  return made;
}
