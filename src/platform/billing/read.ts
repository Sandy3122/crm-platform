// The read half of billing (PADR-097, M11-06): what the tenant's bundles and invoices mean today. Runs as the tenant
// (crm_app, row level security), so it only ever sees the caller's own rows. Append-only rows: a row another row
// replaces (`replaces_id`) counts as void; a bundle recorded as `void` never counts.
import { sql, type TenantTx } from '../db/index.ts';

export const DAY_MS = 86_400_000;

/** The UTC calendar day of `now`, yyyy-mm-dd. */
export const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

/** Whole days from `from` to `to` (both yyyy-mm-dd); negative when `to` is earlier. */
export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

export interface EffectiveBundle {
  id: string;
  term_months: number;
  starts_on: string;
  ends_on: string;
  payment_state: 'recorded_paid' | 'recorded_unpaid';
}

/**
 * The bundles that count (not replaced, not void), the latest end first. The payment state is derived: a bundle recorded
 * unpaid reads `recorded_paid` once its payment row exists (platform.tenant_bundle_payment; nothing is ever updated).
 */
export async function effectiveBundles(tx: TenantTx): Promise<EffectiveBundle[]> {
  const r = await sql<EffectiveBundle>`
    select b.id, b.term_months, b.starts_on::text as starts_on, b.ends_on::text as ends_on,
           case when b.payment_state = 'recorded_paid'
                  or exists (select 1 from platform.tenant_bundle_payment p
                              where p.tenant_id = b.tenant_id and p.bundle_id = b.id)
                then 'recorded_paid' else b.payment_state end as payment_state
      from platform.tenant_bundle b
     where b.payment_state <> 'void'
       and not exists (select 1 from platform.tenant_bundle r where r.tenant_id = b.tenant_id and r.replaces_id = b.id)
     order by b.ends_on desc, b.recorded_at desc, b.id desc`.execute(tx.db);
  return r.rows;
}

/**
 * The bundle a renewal is measured against: the one that ends last. A bundle with a successor (any counting bundle that
 * ends later, paid or not) is never it, so a recorded renewal stops the reminders and keeps the tenant off the list.
 */
export async function lastBundle(tx: TenantTx): Promise<EffectiveBundle | null> {
  return (await effectiveBundles(tx))[0] ?? null;
}

export interface BillingAnswer {
  bundle: (EffectiveBundle & { days_left: number }) | null;
  next_bundle: EffectiveBundle | null;
  invoices: {
    number: number;
    period_start: string;
    period_end: string;
    amount_minor: number;
    currency: string;
    state: 'issued' | 'void';
    issued_at: string;
  }[];
}

/**
 * GET /v1/billing: the current bundle (the one running today, or else the one that ended last or starts next), the
 * one recorded after it (null when none), and every invoice record, the newest first, void when it was replaced.
 */
export async function readBilling(tx: TenantTx, now: Date): Promise<BillingAnswer> {
  const today = dayOf(now);
  const bundles = await effectiveBundles(tx);
  const running = bundles.filter((b) => b.starts_on <= today && today < b.ends_on);
  const ended = bundles.filter((b) => b.ends_on <= today);
  // the running one that ends last; else the one that ended last; else the earliest future one
  const current =
    running[0] ?? ended[0] ?? [...bundles].sort((a, b) => a.starts_on.localeCompare(b.starts_on))[0] ?? null;
  const next = current
    ? ([...bundles]
        .filter((b) => b.ends_on > current.ends_on)
        .sort((a, b) => a.starts_on.localeCompare(b.starts_on))[0] ?? null)
    : null;
  const inv = await sql<{
    number: string;
    period_start: string;
    period_end: string;
    amount_minor: string;
    currency: string;
    state: 'issued' | 'void';
    issued_at: Date;
    replaced: boolean;
  }>`
    select i.number::text as number, i.period_start::text as period_start, i.period_end::text as period_end,
           i.amount_minor::text as amount_minor, i.currency, i.state, i.issued_at,
           exists (select 1 from platform.tenant_invoice r where r.tenant_id = i.tenant_id and r.replaces_id = i.id)
             as replaced
      from platform.tenant_invoice i
     order by i.number desc`.execute(tx.db);
  return {
    bundle: current ? { ...current, days_left: Math.max(0, daysBetween(today, current.ends_on)) } : null,
    next_bundle: next,
    invoices: inv.rows.map((i) => ({
      number: Number(i.number),
      period_start: i.period_start,
      period_end: i.period_end,
      amount_minor: Number(i.amount_minor),
      currency: i.currency,
      state: i.replaced ? 'void' : i.state,
      issued_at: new Date(i.issued_at).toISOString(),
    })),
  };
}
