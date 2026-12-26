// What the operator console's billing screens read (M17-11): one business's bundles and invoice records, and the invoice
// records of every business. Reads only; every write goes through admin.ts (the same functions as tools/ops/record-bundle.ts)
// or online.ts. Bundles and invoices are tenant tables (row level security), so each business is read in its own tenant
// transaction, the way the business list reads them (src/platform/ops/businesses.ts). Codes, ids, dates, amounts in integer
// minor units and the business's own name only: never a customer, never a person.
import type { Database, TenantTx } from '../db/index.ts';
import { sql } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { businessIdPage } from '../tenancy/index.ts';
import { openPaymentAttention, type PaymentAttentionView } from './online.ts';

export interface PanelBundle {
  id: string;
  termMonths: number;
  startsOn: string;
  endsOn: string;
  /** derived like the CRM's own reader: recorded unpaid reads paid once its payment row exists; void when replaced */
  paymentState: 'recorded_paid' | 'recorded_unpaid' | 'void';
  /** the correction that replaced this bundle (and its invoice), or null */
  replacedBy: string | null;
  /** the bundle this one corrects, or null */
  replaces: string | null;
  recordedAt: string;
  invoice: { number: number; amountMinor: number; currency: string; state: 'issued' | 'void' } | null;
}

/** Every bundle of the business (current, replaced and void), the newest first, each with its invoice record. */
export async function bundlesIn(tx: TenantTx): Promise<PanelBundle[]> {
  const r = await sql<{
    id: string;
    term_months: number;
    starts_on: string;
    ends_on: string;
    payment_state: 'recorded_paid' | 'recorded_unpaid' | 'void';
    paid: boolean;
    replaced_by: string | null;
    replaces_id: string | null;
    recorded_at: Date;
    number: string | null;
    amount_minor: string | null;
    currency: string | null;
    invoice_state: 'issued' | 'void' | null;
    invoice_replaced: boolean | null;
  }>`
    select b.id, b.term_months, b.starts_on::text as starts_on, b.ends_on::text as ends_on, b.payment_state,
           exists (select 1 from platform.tenant_bundle_payment p where p.tenant_id = b.tenant_id and p.bundle_id = b.id)
             as paid,
           (select r.id from platform.tenant_bundle r where r.tenant_id = b.tenant_id and r.replaces_id = b.id limit 1)
             as replaced_by,
           b.replaces_id, b.recorded_at,
           i.number::text as number, i.amount_minor::text as amount_minor, i.currency, i.state as invoice_state,
           exists (select 1 from platform.tenant_invoice ri where ri.tenant_id = i.tenant_id and ri.replaces_id = i.id)
             as invoice_replaced
      from platform.tenant_bundle b
      left join platform.tenant_invoice i on i.tenant_id = b.tenant_id and i.bundle_id = b.id
     order by b.recorded_at desc, b.id desc`.execute(tx.db);
  return r.rows.map((b) => ({
    id: b.id,
    termMonths: b.term_months,
    startsOn: b.starts_on,
    endsOn: b.ends_on,
    paymentState:
      b.payment_state === 'void' || b.replaced_by !== null
        ? 'void'
        : b.paid || b.payment_state === 'recorded_paid'
          ? 'recorded_paid'
          : 'recorded_unpaid',
    replacedBy: b.replaced_by,
    replaces: b.replaces_id,
    recordedAt: new Date(b.recorded_at).toISOString(),
    invoice:
      b.number === null
        ? null
        : {
            number: Number(b.number),
            amountMinor: Number(b.amount_minor),
            currency: b.currency as string,
            state: b.invoice_replaced ? 'void' : (b.invoice_state ?? 'issued'),
          },
  }));
}

export interface InvoiceRow {
  businessId: string;
  businessName: string;
  number: number;
  periodStart: string;
  periodEnd: string;
  amountMinor: number;
  currency: string;
  state: 'issued' | 'void';
  issuedAt: string;
  /** the bundle is paid (its payment recorded, by hand or by a provider) */
  paid: boolean;
}

async function invoicesIn(tx: TenantTx, businessId: string): Promise<InvoiceRow[]> {
  const r = await sql<{
    name: string;
    number: string;
    period_start: string;
    period_end: string;
    amount_minor: string;
    currency: string;
    state: 'issued' | 'void';
    issued_at: Date;
    replaced: boolean;
    paid: boolean;
  }>`
    select t.name, i.number::text as number, i.period_start::text as period_start, i.period_end::text as period_end,
           i.amount_minor::text as amount_minor, i.currency, i.state, i.issued_at,
           exists (select 1 from platform.tenant_invoice r where r.tenant_id = i.tenant_id and r.replaces_id = i.id)
             as replaced,
           (b.payment_state = 'recorded_paid'
             or exists (select 1 from platform.tenant_bundle_payment p where p.tenant_id = i.tenant_id and p.bundle_id = i.bundle_id))
             as paid
      from platform.tenant_invoice i
      join platform.tenant t on t.id = i.tenant_id
      left join platform.tenant_bundle b on b.tenant_id = i.tenant_id and b.id = i.bundle_id
     where i.tenant_id = ${businessId}
     order by i.number desc`.execute(tx.db);
  return r.rows.map((i) => ({
    businessId,
    businessName: i.name,
    number: Number(i.number),
    periodStart: i.period_start,
    periodEnd: i.period_end,
    amountMinor: Number(i.amount_minor),
    currency: i.currency,
    state: i.replaced ? 'void' : i.state,
    issuedAt: new Date(i.issued_at).toISOString(),
    paid: i.paid,
  }));
}

/** the businesses walked per call at most; past it the answer says `complete: false` (launch scale is far below) */
export const INVOICE_SCAN_LIMIT = 5000;
const CHUNK = 200;

/**
 * The invoice records of every business, the newest number first, one page of them. Each business is read in its own tenant
 * transaction (ids first, as the dispatcher role); one that cannot be read is counted in `unreadable`, never failing the list.
 */
export async function allInvoices(
  db: Database,
  page: { page: number; pageSize: number },
): Promise<{ items: InvoiceRow[]; total: number; unreadable: number; complete: boolean }> {
  const all: InvoiceRow[] = [];
  let unreadable = 0;
  let offset = 0;
  let complete = true;
  for (;;) {
    const { rows } = await businessIdPage(db, { offset, limit: CHUNK });
    for (const row of rows) {
      try {
        all.push(...(await db.withTenant(row.id, (tx) => invoicesIn(tx, row.id))));
      } catch {
        unreadable++;
      }
    }
    offset += rows.length;
    if (rows.length < CHUNK) break;
    if (offset >= INVOICE_SCAN_LIMIT) {
      complete = false;
      break;
    }
  }
  all.sort((a, b) => b.number - a.number);
  const start = (page.page - 1) * page.pageSize;
  return { items: all.slice(start, start + page.pageSize), total: all.length, unreadable, complete };
}

/** One business's bundles, inside its own transaction; null for an id that is not a uuid. */
export async function businessBundles(db: Database, businessId: string): Promise<PanelBundle[] | null> {
  if (!isUuid(businessId)) return null;
  return db.withTenant(businessId, (tx) => bundlesIn(tx));
}

/**
 * The payment half of "Needs a decision" (M17-13): every open payment matter with the business's own name, read in that
 * business's tenant transaction. A business whose name cannot be read (leaving, gone) keeps its entry with no name and is
 * counted in `unreadable`, so the caller can log it; the list never fails for one business.
 */
export async function paymentIssues(
  db: Database,
): Promise<{ items: (PaymentAttentionView & { businessName: string | null })[]; unreadable: number }> {
  const open = await openPaymentAttention(db);
  const names = new Map<string, string>();
  let unreadable = 0;
  for (const id of new Set(open.map((a) => a.businessId))) {
    try {
      const name = await db.withTenant(
        id,
        async (tx) =>
          (await sql<{ name: string }>`select name from platform.tenant where id = ${id}`.execute(tx.db))
            .rows[0]?.name,
      );
      if (name === undefined) unreadable++;
      else names.set(id, name);
    } catch {
      unreadable++;
    }
  }
  return { items: open.map((a) => ({ ...a, businessName: names.get(a.businessId) ?? null })), unreadable };
}
