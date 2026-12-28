// The write half of the tenant's plan (PADR-097, M11-02). platform.tenant_plan is written only by the provisioning role
// (crm_app may only read it): at provisioning (src/platform/tenancy/index.ts) and through the operator command
// (src/platform/limits/admin.ts, tools/ops/set-plan.ts), which arrives here. The provisioning role cannot read tenant
// data, so the row is updated blind (row level security keeps it to this tenant's one row) and inserted when there was
// none. The override trigger refuses a value outside the plan's bounds (23514) whatever the caller checked first.
import { type AuditValue, audit } from '../audit/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';

export interface TenantPlanWrite {
  plan: string;
  overrides: Record<string, number>;
  effectiveFrom: string; // yyyy-mm-dd
  now: Date;
  /** an operator handle (a short code), never a name or an e-mail address */
  updatedBy: string;
  audit: { action: string; correlationId: string; data: Record<string, AuditValue | AuditValue[]> };
}

/** The plan 1 row a new tenant starts on; inside the provisioning transaction, and a no-op when the row exists. */
export async function insertStartingPlan(tx: TenantTx, now: Date): Promise<void> {
  await tx.db
    .insertInto('platform.tenant_plan')
    .values({
      plan_code: 'plan1',
      overrides: '{}',
      effective_from: now.toISOString().slice(0, 10),
      updated_at: now,
      updated_by: 'provisioning',
    })
    .onConflict((oc) => oc.doNothing())
    .execute();
}

/**
 * M17-08: the one lock a plan change and a business's plan change share (the plan editor's save and set-plan), so a
 * change of bounds and an override cannot pass each other's checks at the same time: whichever comes second waits, then
 * checks against what the first committed (set-plan through the override trigger, the editor by counting again).
 */
export async function lockPlanCatalogue(tx: Pick<TenantTx, 'db'>): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended('platform.plan-catalogue', 0))`.execute(tx.db);
}

/** Sets the tenant's plan and overrides and writes one audit row, in one transaction. */
export async function writeTenantPlan(db: Database, tenantId: string, w: TenantPlanWrite): Promise<void> {
  await db.withProvisioner(tenantId, async (tx) => {
    // the override trigger then reads the bounds as the plan editor last committed them
    await lockPlanCatalogue(tx);
    const values = {
      plan_code: w.plan,
      overrides: JSON.stringify(w.overrides),
      effective_from: w.effectiveFrom,
      updated_at: w.now,
      updated_by: w.updatedBy,
    };
    // no WHERE: row level security limits the update to this tenant's single row (a WHERE would need SELECT)
    const updated = await tx.db.updateTable('platform.tenant_plan').set(values).executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0)
      await tx.db.insertInto('platform.tenant_plan').values(values).execute();
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: w.audit.action,
      entityType: 'tenant_plan',
      entityId: tenantId,
      correlationId: w.audit.correlationId,
      data: w.audit.data,
    });
  });
}
