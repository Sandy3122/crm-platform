// Role templates (M10-10, PADR-007/040: "vertical modules ship default role templates, copied into the tenant at
// provisioning"). Six ordinary roles for people, the owner-approved matrix of the task's plan (the provenance is the
// owner's approval of 2026-12, not an earlier decision document), and since M12-25 one for a partner's program.
//
// Rules:
//  - CREATE ONLY. A template is created only when no role of that name exists yet in the tenant. A role that already
//    has the name (any `is_system` value, any permissions) is never touched: nothing added, removed or renamed. It is
//    reported as skipped. This is the opposite of `ensureTenantAdminRole`'s top-up rule on purpose: these are
//    ordinary tenant data a person may already have shaped (or narrowed through the field-visibility route), and
//    nothing here may widen what someone holds outside the escalation rule in roles.ts.
//  - No template holds `scheduling.overbook`, `roles.manage` or another right that only the locked "Tenant admin" role
//    has, with one exception: "Partner program" (M12-25) holds `changes.view` and `webhooks.manage`. So only somebody who
//    holds both, today a Tenant admin, can give it (the escalation rule). It is meant for service clients, holds nothing
//    of CLIENT_FORBIDDEN_PERMISSIONS and changes no record.
//    M10-21 (review 3 M4, PADR-033): "Doctor" holds `break_glass.use` (emergency access, audited on every use); a tenant admin switches it per role through `POST /v1/roles/{id}/field-visibility`.
//    M10-20 (owner decisions 2026-12-21, PADR-096): "Clinic admin" holds `roles.assign` (and
//    `forms.submit`) so it can give the people it invites a role, and take roles away, under the escalation rule
//    (roles.ts): it can give Manager, Front desk, Call centre and Clinic admin, never Doctor (clinical data),
//    Marketing (integrations, workflows) or Tenant admin, which it does not hold. It cannot change what a role holds
//    (field visibility) or revoke break-glass grants: those stay `roles.manage`. `roles.assign` is admin-tier, so the
//    tenant's sign-in policy applies to its holders.
//  - TOP-UPS (M10-20, owner decision 2026-12-21): a permission added to a template after tenants already got it reaches
//    those tenants ONLY through the operator backfill below (dry run first, operator and ticket, audited), never by
//    itself: provisioning and the worker stay create-only, so a role a person narrowed is never widened behind them.
//    And only a role that still has the template's earlier shape (earlierTemplateWave) is topped up; a role a
//    person made with that name, or one that differs, is reported and left alone. Remove an entry once every tenant
//    has been topped up.
//    WAVES (M16-07 P0): an entry lists its additions in the order they shipped. A role matches when it is the template
//    without the last wave, or without the last two, and so on, so a role that got an earlier wave still gets a later
//    one. Only the missing rights of the matched waves are added; one of them that someone switched off by hand (an
//    audited `role_permission.changed` row) keeps the whole role untouched and reported.
//  - Only permissions present in the live catalogue are written, so a smaller build never errors (the matrix test
//    asserts every key exists in the full catalogue, so a rename fails loudly in CI instead).
//  - One `withTenant` per tenant; the backfill loops over tenants, never one transaction spanning tenants.
//  - One audit row per run that created or topped up something: role names as short codes and counts, never
//    permission text.
//  - The catalogue is a parameter because the platform may not import module code (the composition root passes it).
import { audit } from '../audit/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { tenantStandingIn } from '../tenancy/suspension.ts';
import { type PermissionCatalogue, ROLE_SWITCH_PERMISSIONS } from './catalogue.ts';

export interface RoleTemplate {
  name: string;
  permissions: string[];
  /** made for service clients: never given to a person (roles.ts, and the restore) */
  forPrograms?: true;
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

export const PARTNER_PROGRAM_ROLE = 'Partner program';

/** The owner-approved matrix (M10-10 plan, "Permission matrix") and the partner role of M12-25. */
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
      // M10-21 (review 3 M4, PADR-033): emergency access to one Contact the doctor does not treat; time-limited,
      // reasoned and audited on every use; a tenant admin can take it away per role on the Field visibility screen
      'break_glass.use',
    ],
  },
  { name: 'Manager', permissions: [...MANAGER] },
  {
    name: 'Clinic admin',
    permissions: [
      ...MANAGER,
      'members.manage',
      'roles.assign',
      'forms.submit',
      'integrations.view',
      'custom_fields.manage',
      'sensitive_data.view',
      // M16-07: websites, URL values, their meanings and the source rules
      'tracking.manage',
      // M16-12b: the ad platforms, what is sent to them and the log
      'ad_results.view',
      'ad_results.manage',
      // M15-IX (owner 2027-01-01): the inbox's set-up (teams, chat tags, automatic sharing, the message preview)
      'inbox.manage',
      // M15-IX group C (PADR-110): the AI assistant's set-up (keys, models, automatic replies)
      'ai.assistant.manage',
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
      // M16-07: websites, URL values, their meanings and the source rules
      'tracking.manage',
      // M16-12b: the ad platforms, what is sent to them and the log
      'ad_results.view',
      'ad_results.manage',
    ],
  },
  {
    // M12-25: for a partner's service client. It reads the change feed and the records behind it, and keeps its own webhook
    // endpoints (PADR-043: "a client with the subscription permission"; PADR-099 point 3: its own only). At one Location
    // `webhooks.manage` opens nothing (it counts tenant-wide only), so staff add the endpoint of such a client.
    // `conversations.view` shows that a thread exists, never a message text: that needs a health permission.
    // No Deals and no tasks (the coordinator's choice, not the owner's; on the owner's list): a Deal shows its amount and its
    // lost reason, and a task its title and note, to every holder of the view right.
    name: PARTNER_PROGRAM_ROLE,
    forPrograms: true,
    permissions: [
      'changes.view',
      'webhooks.manage',
      'contacts.view',
      'companies.view',
      'inquiries.view',
      'conversations.view',
    ],
  },
];

/**
 * The names of the roles made for programs (M12-25; the coordinator's choice, not the owner's). The database holds no mark, so
 * such a role is known by its name: renamed there by hand (no route does it) it is not known any more, and a clinic's own role
 * of the same name counts as one. A sure mark needs a column on `iam.role`. The system role never counts.
 */
export const PROGRAM_ROLE_NAMES: readonly string[] = ROLE_TEMPLATES.filter((t) => t.forPrograms).map(
  (t) => t.name,
);

export interface TemplateTopUp {
  name: string;
  /** the additions in the order they shipped, one array per wave (the earliest first) */
  waves: readonly (readonly string[])[];
  /** every addition of every wave (`waves.flat()`) */
  permissions: readonly string[];
}

const topUp = (name: string, ...waves: string[][]): TemplateTopUp => ({
  name,
  waves,
  permissions: waves.flat(),
});

/**
 * Permissions added to a template after it first shipped (M10-20), in waves (M16-07 P0). The operator backfill adds
 * exactly these, and only these, to an existing NON-system role of that name; it never re-adds anything else a person
 * took away. A new addition is a new last wave of its entry, never a change to an earlier wave.
 */
export const TEMPLATE_TOP_UPS: readonly TemplateTopUp[] = [
  topUp(
    'Clinic admin',
    ['roles.assign', 'forms.submit'],
    ['tracking.manage'],
    ['ad_results.view', 'ad_results.manage'],
    ['inbox.manage'],
    ['ai.assistant.manage'],
  ),
  topUp('Doctor', ['break_glass.use']),
  topUp('Marketing', ['tracking.manage'], ['ad_results.view', 'ad_results.manage']),
];

/**
 * From which wave on an existing role still lacks its template's additions, when it has EXACTLY one of the template's
 * earlier shapes (M10-20 review M2; M10-21 review M1; M16-07 P0): the index of the first missing wave, or undefined.
 * Leaving aside the permissions a tenant admin may switch per role (the three field-visibility tiers and
 * break_glass.use, ROLE_SWITCH_PERMISSIONS), the role holds the template without the last wave, or without the last
 * two, and so on: no fewer and no more, and none of the missing waves' additions. The latest shape is tried first, so a
 * role gets as little as it can. A role a person made with the same name (more or other permissions), or one a clinic
 * narrowed, matches no shape and is reported as differing instead. A role whose addition a tenant admin switched off on
 * purpose is caught by the audit check in `pendingTopUps`. Exported for the test.
 */
export function earlierTemplateWave(templateName: string, held: ReadonlySet<string>): number | undefined {
  const tpl = ROLE_TEMPLATES.find((t) => t.name === templateName);
  const extra = TEMPLATE_TOP_UPS.find((t) => t.name === templateName);
  if (!tpl || !extra) return undefined;
  const switchable = new Set<string>(ROLE_SWITCH_PERMISSIONS);
  const rest = [...held].filter((p) => !switchable.has(p));
  for (let from = extra.waves.length - 1; from >= 0; from--) {
    const missing = extra.waves.slice(from).flat();
    if (missing.some((p) => held.has(p))) continue;
    const earlier = new Set(tpl.permissions.filter((p) => !missing.includes(p) && !switchable.has(p)));
    if (rest.length === earlier.size && rest.every((p) => earlier.has(p))) return from;
  }
  return undefined;
}

/**
 * Whether anyone ever switched one of these permissions on or off for this role through the role switch (an audited
 * `role_permission.changed` row): a deliberate choice the top-up must not undo (M10-21 review H2: a Doctor role made
 * after M10-21 whose tenant admin switched emergency access off looks exactly like an older role otherwise).
 */
async function switchedByHand(
  tx: TenantTx,
  roleId: string,
  permissions: readonly string[],
): Promise<boolean> {
  const row = await tx.db
    .selectFrom('platform.audit_log')
    .select('id')
    .where('action', '=', 'role_permission.changed')
    .where('entity_id', '=', roleId)
    .where(sql<string>`data->>'permission'`, 'in', [...permissions])
    .executeTakeFirst();
  return row !== undefined;
}

export interface RoleTemplatesResult {
  /** template names created in this run */
  created: string[];
  /** template names skipped because a role of that name already existed (left untouched by provisioning) */
  skippedNameTaken: string[];
}

export interface TopUp {
  /** the template name of the existing role */
  name: string;
  /** the permissions this run added (or, in a dry run, would add) */
  added: string[];
  /** how many Memberships hold the role (any scope): the people whose access the top-up changes */
  holders: number;
  /**
   * how many active service clients (API keys) hold the role: their access changes too, without a person seeing it, so
   * the operator is shown the number before `--yes` (M16-07 P0 audit). Such a role is still topped up.
   */
  clients: number;
}

export interface BackfillResult extends RoleTemplatesResult {
  tenantId: string;
  /** existing template roles that gained (or in a dry run would gain) their missing TEMPLATE_TOP_UPS permissions */
  toppedUp: TopUp[];
  /**
   * Untouched roles for a person to look at: one of a TEMPLATE_TOP_UPS name that lacks an addition but does not have the
   * template's earlier shape, and a "Partner program" role that holds other permissions than the template (M12-25: a
   * clinic may have made a role of that name itself, and an administrator would give it to a partner by its name)
   */
  differs: string[];
  /** for each name in `differs`: how many Memberships hold that role (any scope) */
  differsHeldBy: Record<string, number>;
  /** present only when the tenant was left alone: in maintenance nothing of it may change (a freeze, a load, a clinic that moved out; M12-02d) */
  skipped?: 'in_maintenance';
  /** present only when this tenant's transaction failed (nothing was written for it) */
  error?: string;
}

/** a role name as an audit code ("Front desk" -> "front_desk"): the audit log takes codes only */
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
const code = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '_');

type AuditActor =
  | { actorType: 'system' }
  | { actorType: 'operator'; operator: string; ticket: string; correlationId: string };

/**
 * What TEMPLATE_TOP_UPS would add in this tenant: per existing non-system role of a template's name that still has the
 * template's earlier shape, the listed permissions (that the live catalogue has). Reads only.
 */
async function pendingTopUps(
  tx: TenantTx,
  live: Set<string> | null,
): Promise<{
  topUps: (TopUp & { roleId: string })[];
  differs: string[];
  differsHeldBy: Record<string, number>;
}> {
  const out: (TopUp & { roleId: string })[] = [];
  const differs: string[] = [];
  const differsHeldBy: Record<string, number> = {};
  const differing = async (name: string, roleId: string) => {
    differs.push(name);
    differsHeldBy[name] = await peopleWith(tx, roleId);
  };
  for (const tpl of TEMPLATE_TOP_UPS) {
    const role = await tx.db
      .selectFrom('iam.role')
      .select('id')
      .where('name', '=', tpl.name)
      .where('is_system', '=', false)
      .executeTakeFirst();
    if (!role) continue;
    const held = new Set(
      (
        await tx.db
          .selectFrom('iam.role_permission')
          .select('permission')
          .where('role_id', '=', role.id)
          .execute()
      ).map((r) => r.permission),
    );
    const missing = tpl.permissions.filter((p) => !held.has(p) && (!live || live.has(p)));
    if (missing.length === 0) continue;
    const from = earlierTemplateWave(tpl.name, held);
    // only the missing waves' rights are added, and only those are checked for a hand switch. The rows an earlier
    // backfill wrote for the waves it gave are not told apart from a person's: they are left out because those rights
    // are held now, so they are not in `added`
    const later = from === undefined ? [] : tpl.waves.slice(from).flat();
    const added = missing.filter((p) => later.includes(p));
    if (added.length === 0 || (await switchedByHand(tx, role.id, added))) {
      await differing(tpl.name, role.id);
      continue;
    }
    out.push({
      roleId: role.id,
      name: tpl.name,
      added,
      holders: await peopleWith(tx, role.id),
      clients: await clientsWith(tx, role.id),
    });
  }
  const own = await differingPartnerRole(tx, live);
  if (own) await differing(PARTNER_PROGRAM_ROLE, own);
  return { topUps: out, differs, differsHeldBy };
}

/** How many Memberships hold the role, in any scope. */
async function peopleWith(tx: TenantTx, roleId: string): Promise<number> {
  const holders = await tx.db
    .selectFrom('iam.role_assignment')
    .select((eb) => eb.fn.count<string>('membership_id').distinct().as('n'))
    .where('role_id', '=', roleId)
    .executeTakeFirstOrThrow();
  return Number(holders.n);
}

/** How many active service clients (API keys) hold the role, in any scope; a disabled one can never act again. */
async function clientsWith(tx: TenantTx, roleId: string): Promise<number> {
  const held = await tx.db
    .selectFrom('iam.role_assignment as a')
    .innerJoin('iam.service_client as c', (j) =>
      j.onRef('c.id', '=', 'a.service_client_id').onRef('c.tenant_id', '=', 'a.tenant_id'),
    )
    .select((eb) => eb.fn.count<string>('a.service_client_id').distinct().as('n'))
    .where('a.role_id', '=', roleId)
    .where('c.status', '=', 'active')
    .executeTakeFirstOrThrow();
  return Number(held.n);
}

/** The id of the tenant's role named "Partner program" when it does not hold exactly the template's permissions. Reads only. */
async function differingPartnerRole(tx: TenantTx, live: Set<string> | null): Promise<string | null> {
  const role = await tx.db
    .selectFrom('iam.role')
    .select('id')
    .where('name', '=', PARTNER_PROGRAM_ROLE)
    .executeTakeFirst();
  if (!role) return null;
  const rows = await tx.db
    .selectFrom('iam.role_permission')
    .select('permission')
    .where('role_id', '=', role.id)
    .execute();
  const template = ROLE_TEMPLATES.find((t) => t.name === PARTNER_PROGRAM_ROLE)?.permissions ?? [];
  const wanted = new Set(live ? template.filter((p) => live.has(p)) : template);
  return rows.length !== wanted.size || rows.some((r) => !wanted.has(r.permission)) ? role.id : null;
}

const NOTHING = { created: [], skippedNameTaken: [], toppedUp: [], differs: [], differsHeldBy: {} };

/** Of the backfill, first in its transaction: under the lock the answer holds until the transaction ends. */
async function mustSkip(tx: TenantTx): Promise<boolean> {
  await lifecycleLock(tx, tx.tenantId, 'shared');
  return (await tenantStandingIn(tx)).maintenance;
}

async function ensureFor(
  db: Database,
  tenantId: string,
  catalogue: PermissionCatalogue | undefined,
  actor: AuditActor,
  topUp: boolean,
): Promise<Omit<BackfillResult, 'tenantId' | 'error'>> {
  const live = catalogue ? new Set(catalogue.list().map((p) => p.key)) : null;
  return db.withTenant(tenantId, async (tx) => {
    if (topUp && (await mustSkip(tx))) return { ...NOTHING, skipped: 'in_maintenance' as const };
    const created: string[] = [];
    const skippedNameTaken: string[] = [];
    const toppedUp: TopUp[] = [];
    let differs: string[] = [];
    let differsHeldBy: Record<string, number> = {};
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
    // the operator backfill only: an existing role of a template's name gains that template's later additions
    if (topUp) {
      const pending = await pendingTopUps(tx, live);
      differs = pending.differs;
      differsHeldBy = pending.differsHeldBy;
      for (const p of pending.topUps) {
        const rows = await tx.db
          .insertInto('iam.role_permission')
          .values(p.added.map((permission) => ({ role_id: p.roleId, permission })))
          .onConflict((oc) => oc.doNothing())
          .returning('permission')
          .execute();
        if (rows.length === 0) continue;
        toppedUp.push({
          name: p.name,
          added: rows.map((r) => r.permission),
          holders: p.holders,
          clients: p.clients,
        });
        // the role's own history shows the change too (M10-21 review L4), the same row the role switch writes
        for (const r of rows)
          await audit(tx, {
            actorType: actor.actorType,
            actorId: null,
            action: 'role_permission.changed',
            entityType: 'role',
            entityId: p.roleId,
            correlationId: actor.actorType === 'operator' ? actor.correlationId : uuidv7(),
            data: { permission: r.permission, granted: true },
          });
      }
    }
    if (created.length > 0 || toppedUp.length > 0) {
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
          topped_up: toppedUp.map((u) => code(u.name)),
          permissions_added_count: toppedUp.reduce((n, u) => n + u.added.length, 0),
          ...(actor.actorType === 'operator' ? { operator: actor.operator, ticket: actor.ticket } : {}),
        },
      });
    }
    return { created, skippedNameTaken, toppedUp, differs, differsHeldBy };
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
  const { created, skippedNameTaken } = await ensureFor(
    db,
    input.tenantId,
    input.catalogue,
    { actorType: 'system' },
    false,
  );
  return { created, skippedNameTaken };
}

/**
 * The one-time backfill for existing tenants (tools/ops/backfill-role-templates.ts), one transaction per tenant. A
 * tenant whose run fails is recorded with its error and does not stop the rest. Audit rows carry the operator and
 * ticket codes. It also adds TEMPLATE_TOP_UPS to an existing non-system role of a template's name (M10-20; the
 * Tenant admin system role is never touched here). `dryRun` reads only: it reports which names would be created,
 * which are taken and which roles would gain which permissions. A tenant in maintenance is skipped and named. The
 * catalogue filter applies when one is given (the command passes the full one).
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
        const live = input.catalogue ? new Set(input.catalogue.list().map((p) => p.key)) : null;
        const found = await db.withTenant(tenantId, async (tx) =>
          (await mustSkip(tx))
            ? null
            : {
                taken: new Set(
                  (
                    await tx.db.selectFrom('iam.role').select('name').where('name', 'in', names).execute()
                  ).map((r) => r.name),
                ),
                pending: await pendingTopUps(tx, live),
              },
        );
        if (!found) {
          results.push({ tenantId, ...NOTHING, skipped: 'in_maintenance' });
          continue;
        }
        const { taken, pending } = found;
        results.push({
          tenantId,
          created: names.filter((n) => !taken.has(n)),
          skippedNameTaken: names.filter((n) => taken.has(n)),
          toppedUp: pending.topUps.map(({ name, added, holders, clients }) => ({
            name,
            added,
            holders,
            clients,
          })),
          differs: pending.differs,
          differsHeldBy: pending.differsHeldBy,
        });
        continue;
      }
      const r = await ensureFor(
        db,
        tenantId,
        input.catalogue,
        { actorType: 'operator', operator: input.operator, ticket: input.ticket, correlationId },
        true,
      );
      results.push({ tenantId, ...r });
    } catch (e) {
      results.push({
        tenantId,
        ...NOTHING,
        error: e instanceof Error ? e.message : 'unknown error',
      });
    }
  }
  return results;
}
