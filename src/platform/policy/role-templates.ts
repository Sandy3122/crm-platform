// Role templates (M10-10, PADR-007/040: "vertical modules ship default role templates, copied into the tenant at
// provisioning"). Six ordinary roles, the owner-approved matrix of the task's plan; the provenance is the owner's
// approval of 2026-12, not an earlier decision document.
//
// Rules:
//  - CREATE ONLY. A template is created only when no role of that name exists yet in the tenant. A role that already
//    has the name (any `is_system` value, any permissions) is never touched: nothing added, removed or renamed. It is
//    reported as skipped. This is the opposite of `ensureTenantAdminRole`'s top-up rule on purpose: these six are
//    ordinary tenant data a person may already have shaped (or narrowed through the field-visibility route), and
//    nothing here may widen what someone holds outside the escalation rule in roles.ts.
//  - No template holds `scheduling.overbook` or anything only the locked "Tenant admin" role holds.
//  - Only permissions present in the live catalogue are written, so a smaller build never errors (the matrix test
//    asserts every key exists in the full catalogue, so a rename fails loudly in CI instead).
//  - One `withTenant` per tenant; the backfill loops over tenants, never one transaction spanning tenants.
//  - One audit row per run that created something: role names as short codes and counts, never permission text.
//  - The catalogue is a parameter because the platform may not import module code (the composition root passes it).
import { audit } from '../audit/index.ts';
import type { Database } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import type { PermissionCatalogue } from './catalogue.ts';

export interface RoleTemplate {
  name: string;
  permissions: string[];
}

const MANAGER: string[] = [
  'contacts.manage',
  'contacts.view',
  'companies.manage',
  'companies.view',
  'inquiries.manage',
  'inquiries.view',
  'inquiries.bulk',
  'bookings.manage',
  'bookings.view',
  'scheduling.view',
  'conversations.manage',
  'conversations.view',
  'tasks.manage',
  'tasks.view',
  'deals.manage',
  'deals.view',
  'reports.view',
  'reports.portfolio',
  'revenue.view',
  'retention.manage',
  'retention_hold.view',
  'referral_report.view',
  'referral_report.close',
  'export.run',
];

/** The owner-approved matrix (M10-10 plan, "Permission matrix"). */
export const ROLE_TEMPLATES: readonly RoleTemplate[] = [
  {
    name: 'Front desk',
    permissions: [
      'contacts.manage',
      'contacts.view',
      'inquiries.manage',
      'inquiries.view',
      'bookings.manage',
      'bookings.view',
      'scheduling.view',
      'conversations.manage',
      'conversations.view',
      'tasks.manage',
      'tasks.view',
      'companies.view',
      'forms.submit',
    ],
  },
  {
    name: 'Call centre',
    permissions: [
      'contacts.manage',
      'contacts.view',
      'inquiries.manage',
      'inquiries.view',
      'inquiries.bulk',
      'bookings.view',
      'conversations.manage',
      'conversations.view',
      'tasks.manage',
      'tasks.view',
      'deals.view',
      'companies.view',
      'forms.submit',
    ],
  },
  {
    name: 'Doctor',
    permissions: [
      'contacts.view',
      'bookings.view',
      'scheduling.view',
      'tasks.manage',
      'tasks.view',
      'clinical_record.view',
      'health_data.view',
      'sensitive_data.view',
    ],
  },
  { name: 'Manager', permissions: [...MANAGER] },
  {
    name: 'Clinic admin',
    permissions: [
      ...MANAGER,
      'members.manage',
      'integrations.view',
      'custom_fields.manage',
      'sensitive_data.view',
    ],
  },
  {
    name: 'Marketing',
    permissions: [
      'contacts.view',
      'companies.view',
      'inquiries.view',
      'deals.view',
      'conversations.view',
      'reports.view',
      'referral_report.view',
      'forms.submit',
      'integrations.manage',
      'integrations.view',
      'workflows.view',
      'workflows.manage',
      'workflows.publish',
    ],
  },
];

export interface RoleTemplatesResult {
  /** template names created in this run */
  created: string[];
  /** template names skipped because a role of that name already existed (left untouched) */
  skippedNameTaken: string[];
}

export interface BackfillResult extends RoleTemplatesResult {
  tenantId: string;
  /** present only when this tenant's transaction failed (nothing was written for it) */
  error?: string;
}

/** a role name as an audit code ("Front desk" -> "front_desk"): the audit log takes codes only */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const code = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_');

type AuditActor =
  | { actorType: 'system' }
  | { actorType: 'operator'; operator: string; ticket: string; correlationId: string };

async function ensureFor(
  db: Database,
  tenantId: string,
  catalogue: PermissionCatalogue | undefined,
  actor: AuditActor,
): Promise<RoleTemplatesResult> {
  const live = catalogue ? new Set(catalogue.list().map((p) => p.key)) : null;
  return db.withTenant(tenantId, async (tx) => {
    const created: string[] = [];
    const skippedNameTaken: string[] = [];
    // fixed order, so two runs at the same moment for one tenant wait on each other instead of deadlocking
    for (const tpl of ROLE_TEMPLATES) {
      const row = await tx.db
        .insertInto('iam.role')
        .values({ name: tpl.name, is_system: false })
        .onConflict((oc) => oc.columns(['tenant_id', 'name']).doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!row) {
        skippedNameTaken.push(tpl.name);
        continue;
      }
      const permissions = live ? tpl.permissions.filter((p) => live.has(p)) : tpl.permissions;
      if (permissions.length > 0)
        await tx.db
          .insertInto('iam.role_permission')
          .values(permissions.map((permission) => ({ role_id: row.id, permission })))
          .execute();
      created.push(tpl.name);
    }
    if (created.length > 0) {
      await audit(tx, {
        actorType: actor.actorType,
        actorId: null,
        action: 'access.role_templates_ensured',
        entityType: 'role',
        correlationId: actor.actorType === 'operator' ? actor.correlationId : uuidv7(),
        data: {
          created: created.map(code),
          skipped: skippedNameTaken.map(code),
          created_count: created.length,
          skipped_count: skippedNameTaken.length,
          ...(actor.actorType === 'operator' ? { operator: actor.operator, ticket: actor.ticket } : {}),
        },
      });
    }
    return { created, skippedNameTaken };
  });
}

/**
 * Creates every template whose name is still free in the tenant (provisioning; a system actor). Safe to repeat: a
 * second run finds every name taken and changes nothing.
 */
export async function ensureRoleTemplates(
  db: Database,
  input: { tenantId: string; catalogue: PermissionCatalogue },
): Promise<RoleTemplatesResult> {
  return ensureFor(db, input.tenantId, input.catalogue, { actorType: 'system' });
}

/**
 * The one-time backfill for existing tenants (tools/ops/backfill-role-templates.ts), one transaction per tenant. A
 * tenant whose run fails is recorded with its error and does not stop the rest. Audit rows carry the operator and
 * ticket codes. `dryRun` reads only: it reports which names would be created and which are taken. The catalogue
 * filter applies when one is given (the command passes the full one).
 */
export async function backfillRoleTemplates(
  db: Database,
  input: {
    tenantIds: readonly string[];
    operator: string;
    ticket: string;
    catalogue?: PermissionCatalogue;
    correlationId?: string;
    dryRun?: boolean;
  },
): Promise<BackfillResult[]> {
  // checked once up front: the audit log takes codes only, so a bad handle would otherwise fail every tenant
  if (!CODE.test(input.operator) || !CODE.test(input.ticket))
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
  const correlationId = input.correlationId ?? uuidv7();
  const names = ROLE_TEMPLATES.map((t) => t.name);
  const results: BackfillResult[] = [];
  for (const tenantId of input.tenantIds) {
    try {
      if (input.dryRun) {
        const taken = new Set(
          await db.withTenant(tenantId, async (tx) =>
            (await tx.db.selectFrom('iam.role').select('name').where('name', 'in', names).execute()).map(
              (r) => r.name,
            ),
          ),
        );
        results.push({
          tenantId,
          created: names.filter((n) => !taken.has(n)),
          skippedNameTaken: names.filter((n) => taken.has(n)),
        });
        continue;
      }
      const r = await ensureFor(db, tenantId, input.catalogue, {
        actorType: 'operator',
        operator: input.operator,
        ticket: input.ticket,
        correlationId,
      });
      results.push({ tenantId, ...r });
    } catch (e) {
      results.push({
        tenantId,
        created: [],
        skippedNameTaken: [],
        error: e instanceof Error ? e.message : 'unknown error',
      });
    }
  }
  return results;
}
