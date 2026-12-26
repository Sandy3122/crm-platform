// The write half of billing (PADR-097, M11-06). platform.tenant_bundle and platform.tenant_invoice are written only by
// the provisioning role (crm_app may only read them), through the operator command (src/platform/billing/admin.ts,
// tools/ops/record-bundle.ts), which arrives here. Insert only: a correction is a new row naming the replaced one, and
// a replaced row is never updated (the provisioning role cannot read tenant data, so it could not target an UPDATE).
// The invoice number is taken from the one platform-wide sequence inside this transaction, so it is never reused.
// A later payment of an unpaid bundle is its own row (platform.tenant_bundle_payment): no new invoice, no update.
import { type AuditValue, audit } from '../audit/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';

export interface BundleWrite {
  termMonths: 3 | 6 | 12;
  /** yyyy-mm-dd */
  startsOn: string;
  /** yyyy-mm-dd, startsOn + termMonths (the table's check refuses anything else) */
  endsOn: string;
  paid: boolean;
  amountMinor: number;
  currency: string;
  now: Date;
  /** an operator handle (a short code), never a name or an e-mail address */
  recordedBy: string;
  audit: { action: string; correlationId: string; data: Record<string, AuditValue | AuditValue[]> };
}

export interface BundleWritten {
  bundleId: string;
  invoiceId: string;
  invoiceNumber: number;
}

/** What the check found: for a correction, the bundle and the invoice it replaces (read as the tenant). */
export interface BundleChecked {
  replaces?: { bundleId: string; invoiceId: string | null } | undefined;
}

/**
 * Writes one bundle, its invoice record and ONE audit row, in one transaction: the ONE path every bundle takes (the panel,
 * tools/ops/record-bundle.ts, corrections and the online renewal all arrive here through recordBundle). The business's
 * bundle lock is taken first, then `check` (the overlap and correction checks, as the tenant) runs while it is held, then
 * the rows are written; so two writers of the same business, in any process, cannot both pass the check (M17-11 review).
 */
export async function writeBundle(
  db: Database,
  tenantId: string,
  w: BundleWrite,
  check: (read: TenantTx) => Promise<BundleChecked>,
): Promise<BundleWritten> {
  return db.withProvisionerChecked(tenantId, `tenant_bundle:${tenantId}`, check, async (tx, checked) => {
    const bundleId = uuidv7();
    const invoiceId = uuidv7();
    const seq = await sql<{ n: string }>`select nextval('platform.invoice_number_seq')::text as n`.execute(
      tx.db,
    );
    const invoiceNumber = Number(seq.rows[0]?.n);
    if (!Number.isSafeInteger(invoiceNumber) || invoiceNumber < 1)
      throw new Error('invoice number unavailable');
    await tx.db
      .insertInto('platform.tenant_bundle')
      .values({
        id: bundleId,
        term_months: w.termMonths,
        starts_on: w.startsOn,
        ends_on: w.endsOn,
        payment_state: w.paid ? 'recorded_paid' : 'recorded_unpaid',
        replaces_id: checked.replaces?.bundleId ?? null,
        recorded_at: w.now,
        recorded_by: w.recordedBy,
      })
      .execute();
    await tx.db
      .insertInto('platform.tenant_invoice')
      .values({
        id: invoiceId,
        number: invoiceNumber,
        bundle_id: bundleId,
        period_start: w.startsOn,
        period_end: w.endsOn,
        amount_minor: w.amountMinor,
        currency: w.currency,
        state: 'issued',
        issued_at: w.now,
        replaces_id: checked.replaces?.invoiceId ?? null,
      })
      .execute();
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: w.audit.action,
      entityType: 'tenant_bundle',
      entityId: bundleId,
      correlationId: w.audit.correlationId,
      data: { ...w.audit.data, invoice_number: invoiceNumber },
    });
    return { bundleId, invoiceId, invoiceNumber };
  });
}

export interface PaymentWrite {
  bundleId: string;
  now: Date;
  /** an operator handle (a short code), never a name or an e-mail address */
  recordedBy: string;
  audit: { action: string; correlationId: string; data: Record<string, AuditValue | AuditValue[]> };
}

/** Records the payment of one bundle and ONE audit row, in one transaction; a second payment of it is refused (23505). */
export async function writeBundlePayment(db: Database, tenantId: string, w: PaymentWrite): Promise<string> {
  return db.withProvisioner(tenantId, async (tx) => {
    const id = uuidv7();
    await tx.db
      .insertInto('platform.tenant_bundle_payment')
      .values({ id, bundle_id: w.bundleId, recorded_at: w.now, recorded_by: w.recordedBy })
      .execute();
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: w.audit.action,
      entityType: 'tenant_bundle',
      entityId: w.bundleId,
      correlationId: w.audit.correlationId,
      data: w.audit.data,
    });
    return id;
  });
}
