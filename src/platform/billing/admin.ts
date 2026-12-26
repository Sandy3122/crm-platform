// The operator command that records a bundle purchase and issues its invoice record (PADR-097 point 1, M11-06): the
// manual adapter's one write. Not an HTTP route: tools/ops/record-bundle.ts is a thin command line over it. Every
// refusal is decided before anything is written, on a dry run too, and the table checks refuse the same values again
// (23514). A real run writes the bundle, its invoice and ONE audit row in the tenant, with codes, dates and ids only
// (operator handle, ticket, term, dates, payment state, currency, invoice number); never the amount or a name.
// A correction is a new entry: `replacesBundleId` names the bundle (and so its invoice) the new one replaces. Nothing is
// ever updated or deleted; the replaced rows read as void from then on.
import { type Clock, systemClock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { sql } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { writeBundle, writeBundlePayment } from '../tenancy/billing.ts';
import { tenantStateOf } from '../tenancy/index.ts';

export const BUNDLE_TERMS = [3, 6, 12] as const;
export type BundleTerm = (typeof BUNDLE_TERMS)[number];
export const BUNDLE_RECORDED = 'billing.bundle_recorded';
export const PAYMENT_RECORDED = 'billing.payment_recorded';
/** the tenant states an operator may record billing for; a tenant leaving or gone answers `unknown_tenant` */
const BILLABLE_STATES = ['provisioning', 'active', 'suspended'];

export type RecordBundleRefusal =
  | 'bad_term'
  | 'bad_start'
  | 'bad_amount'
  | 'bad_currency'
  | 'unknown_tenant'
  | 'unknown_bundle'
  | 'already_replaced'
  | 'already_paid'
  | 'overlapping_bundle';

export class RecordBundleRefused extends Error {
  readonly code: RecordBundleRefusal;
  constructor(code: RecordBundleRefusal) {
    super(`record bundle refused: ${code}`);
    this.code = code;
    this.name = 'RecordBundleRefused';
  }
}

export interface RecordBundleInput {
  tenantId: string;
  termMonths: number;
  /** yyyy-mm-dd, the first day of the bundle */
  startsOn: string;
  /** what the operator recorded, in integer minor units (prices are the owner's data, never in the repository) */
  amountMinor: number;
  /** ISO 4217, three capital letters */
  currency: string;
  /** the payment was received (bank transfer, or an invoice paid outside the CRM) */
  paid: boolean;
  /** a correction: the bundle this entry replaces (its invoice is replaced too) */
  replacesBundleId?: string | undefined;
  /** short codes only (letters, digits, . _ : -): they are stored in the tenant's audit log */
  actor: { operator: string; ticket: string };
  /** false = dry run: the same checks, nothing written, no audit row */
  confirm: boolean;
  clock?: Clock;
  /** the online adapters only (PROVIDER_RECORDER): allows a `razorpay:` or `stripe:` recorder */
  recorder?: typeof PROVIDER_RECORDER | undefined;
}

export interface RecordBundleResult {
  applied: boolean;
  termMonths: BundleTerm;
  startsOn: string;
  endsOn: string;
  paymentState: 'recorded_paid' | 'recorded_unpaid';
  bundleId?: string;
  invoiceNumber?: number;
}

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
/** `razorpay:` and `stripe:` recorders are the online adapters' (one per provider payment): never an operator's handle */
const PROVIDER_HANDLE = /^(razorpay|stripe):/i;
/** Passed only by src/platform/billing/online-work.ts (not exported from the module's index) to record as a provider. */
export const PROVIDER_RECORDER: unique symbol = Symbol('billing provider recorder');
function checkActor(actor: { operator: string; ticket: string }, recorder: unknown): void {
  if (!CODE.test(actor.operator) || !CODE.test(actor.ticket))
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
  if (PROVIDER_HANDLE.test(actor.operator) && recorder !== PROVIDER_RECORDER)
    throw new Error(
      'operator handles starting with razorpay: or stripe: are reserved for the payment providers',
    );
}
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** startsOn + months, the way PostgreSQL adds a month interval to a date (the 31st becomes the month's last day). */
export function addMonths(startsOn: string, months: number): string {
  const m = DATE.exec(startsOn);
  if (!m) throw new RecordBundleRefused('bad_start');
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const target = new Date(Date.UTC(y, mo + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

function validDate(s: string): boolean {
  const m = DATE.exec(s);
  if (!m) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * One recording per business at a time in this process (M17-11 review): the overlap check and the write are separate
 * transactions (the provisioning role that writes cannot read a business's bundles), so two confirmed requests at the same
 * moment, a double click or two operators, could otherwise both pass the check and write two bundles. Each waits for the
 * one before it, then checks again against what that one wrote.
 */
const recording = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
  const before = recording.get(tenantId) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(fn);
  const settled = mine.catch(() => undefined);
  recording.set(tenantId, settled);
  try {
    return await mine;
  } finally {
    if (recording.get(tenantId) === settled) recording.delete(tenantId);
  }
}

export async function recordBundle(db: Database, input: RecordBundleInput): Promise<RecordBundleResult> {
  if (!input.confirm) return recordBundleNow(db, input);
  return oneAtATime(input.tenantId, () => recordBundleNow(db, input));
}

async function recordBundleNow(db: Database, input: RecordBundleInput): Promise<RecordBundleResult> {
  const { tenantId, termMonths, startsOn, amountMinor, currency, actor, confirm } = input;
  if (!isUuid(tenantId)) throw new Error('tenant id must be a uuid');
  checkActor(actor, input.recorder);
  if (!(BUNDLE_TERMS as readonly number[]).includes(termMonths)) throw new RecordBundleRefused('bad_term');
  if (!validDate(startsOn)) throw new RecordBundleRefused('bad_start');
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new RecordBundleRefused('bad_amount');
  if (!/^[A-Z]{3}$/.test(currency)) throw new RecordBundleRefused('bad_currency');
  if (input.replacesBundleId !== undefined && !isUuid(input.replacesBundleId))
    throw new RecordBundleRefused('unknown_bundle');

  const term = termMonths as BundleTerm;
  const endsOn = addMonths(startsOn, term);
  const paymentState = input.paid ? ('recorded_paid' as const) : ('recorded_unpaid' as const);

  // the tenant first, as the dispatcher role (ids and state only), dry run included: nothing for a tenant that is gone
  await requireBillableTenant(db, tenantId);

  // read as the tenant (row level security): a correction names one of THIS tenant's current bundles, and the new
  // dates must not overlap another current bundle. The unique keys on replaces_id refuse a racing second correction.
  const replacesId = input.replacesBundleId;
  const seen = await db.withTenant(tenantId, async (tx) => {
    const target = replacesId
      ? (
          await sql<{ invoice_id: string | null; replaced: boolean }>`
            select (select i.id from platform.tenant_invoice i where i.bundle_id = b.id) as invoice_id,
                   exists (select 1 from platform.tenant_bundle r where r.replaces_id = b.id) as replaced
              from platform.tenant_bundle b where b.id = ${replacesId}`.execute(tx.db)
        ).rows[0]
      : undefined;
    const overlap = await sql<{ n: string }>`
      select count(*)::text as n from platform.tenant_bundle b
       where b.payment_state <> 'void'
         and not exists (select 1 from platform.tenant_bundle r where r.tenant_id = b.tenant_id and r.replaces_id = b.id)
         and b.starts_on < ${endsOn}::date and ${startsOn}::date < b.ends_on
         and b.id is distinct from ${replacesId ?? null}::uuid`.execute(tx.db);
    return { target, overlaps: Number(overlap.rows[0]?.n ?? 0) };
  });
  let replaces: { bundleId: string; invoiceId: string | null } | undefined;
  if (replacesId) {
    if (!seen.target) throw new RecordBundleRefused('unknown_bundle');
    if (seen.target.replaced) throw new RecordBundleRefused('already_replaced');
    replaces = { bundleId: replacesId, invoiceId: seen.target.invoice_id };
  }
  if (seen.overlaps > 0) throw new RecordBundleRefused('overlapping_bundle');

  const result: RecordBundleResult = { applied: false, termMonths: term, startsOn, endsOn, paymentState };
  if (!confirm) return result;

  const now = (input.clock ?? systemClock).now();
  const written = await writeBundleOrRefuse(db, tenantId, {
    termMonths: term,
    startsOn,
    endsOn,
    paid: input.paid,
    amountMinor,
    currency,
    now,
    recordedBy: actor.operator,
    replaces,
    audit: {
      action: BUNDLE_RECORDED,
      correlationId: uuidv7(),
      data: {
        operator: actor.operator,
        ticket: actor.ticket,
        term_months: term,
        starts_on: startsOn,
        ends_on: endsOn,
        payment_state: paymentState,
        currency,
        replaces_bundle_id: replaces?.bundleId ?? null,
      },
    },
  });
  return {
    ...result,
    applied: true,
    bundleId: written.bundleId,
    invoiceNumber: written.invoiceNumber,
  };
}

/**
 * writeBundle, with the database's own refusal said like the check's: an entry overlapping another one for the business
 * (exclusion constraint tenant_bundle_no_overlap, 23P01; a write from another process at the same moment, or the edge where
 * a correction moved a bundle) is `overlapping_bundle`, never a 500.
 */
async function writeBundleOrRefuse(...args: Parameters<typeof writeBundle>): ReturnType<typeof writeBundle> {
  try {
    return await writeBundle(...args);
  } catch (e) {
    if ((e as { code?: unknown }).code === '23P01') throw new RecordBundleRefused('overlapping_bundle');
    throw e;
  }
}

async function requireBillableTenant(db: Database, tenantId: string): Promise<void> {
  const state = await tenantStateOf(db, tenantId);
  if (state === null || !BILLABLE_STATES.includes(state)) throw new RecordBundleRefused('unknown_tenant');
}

export interface RecordPaymentInput {
  tenantId: string;
  /** the bundle recorded unpaid whose payment arrived */
  bundleId: string;
  /** short codes only (letters, digits, . _ : -): they are stored in the tenant's audit log */
  actor: { operator: string; ticket: string };
  /** false = dry run: the same checks, nothing written, no audit row */
  confirm: boolean;
  clock?: Clock;
  /** the online adapters only (PROVIDER_RECORDER): allows a `razorpay:` or `stripe:` recorder */
  recorder?: typeof PROVIDER_RECORDER | undefined;
}

/**
 * Records that a bundle recorded unpaid has been paid (bank transfer, or an invoice paid outside the CRM). One payment
 * row and ONE audit row (`billing.payment_recorded`); the invoice is NOT re-issued and the bundle is not updated: readers
 * derive `recorded_paid` from the payment row. Refused for another tenant's bundle or an unknown one (`unknown_bundle`),
 * a replaced one (`already_replaced`: record the payment against the correction) and a paid one (`already_paid`; the
 * unique key refuses a racing second payment too).
 */
export async function recordBundlePayment(
  db: Database,
  input: RecordPaymentInput,
): Promise<{ applied: boolean; bundleId: string }> {
  const { tenantId, bundleId, actor, confirm } = input;
  if (!isUuid(tenantId)) throw new Error('tenant id must be a uuid');
  checkActor(actor, input.recorder);
  if (!isUuid(bundleId)) throw new RecordBundleRefused('unknown_bundle');
  await requireBillableTenant(db, tenantId);
  const found = await db.withTenant(tenantId, async (tx) => {
    const r = await sql<{ payment_state: string; replaced: boolean; paid: boolean }>`
      select b.payment_state,
             exists (select 1 from platform.tenant_bundle r where r.replaces_id = b.id) as replaced,
             exists (select 1 from platform.tenant_bundle_payment p where p.bundle_id = b.id) as paid
        from platform.tenant_bundle b where b.id = ${bundleId}`.execute(tx.db);
    return r.rows[0];
  });
  if (!found || found.payment_state === 'void') throw new RecordBundleRefused('unknown_bundle');
  if (found.replaced) throw new RecordBundleRefused('already_replaced');
  if (found.paid || found.payment_state === 'recorded_paid') throw new RecordBundleRefused('already_paid');
  if (!confirm) return { applied: false, bundleId };
  try {
    await writeBundlePayment(db, tenantId, {
      bundleId,
      now: (input.clock ?? systemClock).now(),
      recordedBy: actor.operator,
      audit: {
        action: PAYMENT_RECORDED,
        correlationId: uuidv7(),
        data: { operator: actor.operator, ticket: actor.ticket, bundle_id: bundleId },
      },
    });
  } catch (e) {
    // a racing second payment of the same bundle meets the unique key: the same refusal as a paid bundle, never a 500
    if ((e as { code?: unknown }).code === '23505') throw new RecordBundleRefused('already_paid');
    throw e;
  }
  return { applied: true, bundleId };
}
