// Read paths on stored rollups (PADR-052): dashboards, drill-down, the portfolio view and the referral report.
// Every path applies the viewer's own permissions and Location scope on read. Revenue is OMITTED, never shown as 0,
// for anyone without `revenue.view` for that Location: on dashboards, shared dashboards (they use the viewer's
// permissions), drill-down and the portfolio view. "Data as of" is the oldest transaction time among the rows shown.
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { type Access, createAccess, type PermissionCatalogue } from '../policy/index.ts';
import type { ReferralCell, Step } from './funnel.ts';
import { FUNNEL_ACTIVITY, REFERRAL_COUNTS, referralCells, referralCountsImpl } from './funnel.ts';
import { servedVersion } from './served.ts';

export interface FunnelRow {
  period: string;
  locationId: string;
  inquiries: number;
  booked: number;
  attended: number;
  /** true while a recompute for this cell is waiting: the numbers may be about to change (PADR-052) */
  pending: boolean;
  /** minor units per currency; absent without `revenue.view` */
  revenue?: Record<string, number>;
}
export interface FunnelReport {
  dataAsOf: Date | null;
  rows: FunnelRow[];
}

interface RollupRow {
  period: string;
  location_id: string;
  values: { inquiries: number; booked: number; attended: number; revenue?: Record<string, number> };
  data_as_of: Date;
}

export interface ReadOptions {
  /**
   * Whether revenue may appear at all. Required, no default: a caller must say. The HTTP routes pass the platform
   * switch, which is false until the owner decides how revenue shows before the finance link is verified (Q-018).
   * Even when true, only a viewer with `revenue.view` for the Location sees it.
   */
  revenueVisible: boolean;
}

/** The one revenue gate: the platform switch AND the viewer's `revenue.view` for that Location. */
export async function mayShowRevenue(
  access: Access,
  opts: ReadOptions,
  locationId: string,
): Promise<boolean> {
  return opts.revenueVisible && (await access.can('revenue.view', locationId));
}

export async function readFunnel(
  tx: TenantTx,
  access: Access,
  range: { from: string; to: string },
  opts: ReadOptions,
): Promise<FunnelReport> {
  const r = await sql<RollupRow>`
    select period::text as period, location_id, "values", data_as_of from platform.rollup
    where kind = ${FUNNEL_ACTIVITY.name} and definition_version = ${await servedVersion(tx, FUNNEL_ACTIVITY)}
      and period between ${range.from}::date and ${range.to}::date
    order by period, location_id`.execute(tx.db);
  // a key waiting for its recompute marks its cell (one dirty row per key; a missing rollup row has no cell to mark)
  const waiting = await sql<{ period: string; location_id: string }>`
    select period::text as period, location_id from platform.rollup_dirty
    where kind = ${FUNNEL_ACTIVITY.name} and definition_version = ${FUNNEL_ACTIVITY.definitionVersion}
      and period between ${range.from}::date and ${range.to}::date`.execute(tx.db);
  const pendingCells = new Set(waiting.rows.map((w) => `${w.period}|${w.location_id}`));
  const rows: FunnelRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue; // the viewer's scope, applied on read
    const row: FunnelRow = {
      period: x.period,
      locationId: x.location_id,
      inquiries: x.values.inquiries,
      booked: x.values.booked,
      attended: x.values.attended,
      pending: pendingCells.has(`${x.period}|${x.location_id}`),
    };
    if (await mayShowRevenue(access, opts, x.location_id)) row.revenue = x.values.revenue ?? {};
    rows.push(row);
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}

export interface DrillDown {
  inquiries: { id: string; patientKind: string }[];
  /** only with `revenue.view` */
  invoices?: { id: string; amountMinor: number; currency: string }[];
}

/** Drill-down goes to the records behind one cell; amounts appear only for a viewer who may see revenue. */
export async function drillDownFunnel(
  tx: TenantTx,
  access: Access,
  cell: { locationId: string; period: string; step: Step },
  opts: ReadOptions,
): Promise<DrillDown> {
  await access.require('reports.view', cell.locationId);
  const col = sql.ref(
    { enquiries: 'created_month', booked: 'booked_month', attended: 'attended_month' }[cell.step],
  );
  const inq = await sql<{ inquiry_id: string; patient_kind: string }>`
    select inquiry_id, patient_kind from platform.rv_funnel_inquiry
    where location_id = ${cell.locationId} and ${col} = ${cell.period}::date order by inquiry_id`.execute(
    tx.db,
  );
  const out: DrillDown = {
    inquiries: inq.rows.map((x) => ({ id: x.inquiry_id, patientKind: x.patient_kind })),
  };
  if (await mayShowRevenue(access, opts, cell.locationId)) {
    const inv = await sql<{ invoice_id: string; amount_minor: string; currency: string }>`
      select invoice_id, amount_minor::text as amount_minor, currency from platform.rv_invoice_visit
      where location_id = ${cell.locationId} and visit_month = ${cell.period}::date order by invoice_id`.execute(
      tx.db,
    );
    out.invoices = inv.rows.map((x) => ({
      id: x.invoice_id,
      amountMinor: Number(x.amount_minor),
      currency: x.currency,
    }));
  }
  return out;
}

export interface PortfolioReport {
  tenants: { tenantId: string; tenantName: string; report: FunnelReport }[];
  totals: { inquiries: number; booked: number; attended: number; revenue?: Record<string, number> };
}

type Actor = { kind: 'membership' | 'service_client'; id: string };

/**
 * One tenant transaction per tenant, combined in memory; nothing is stored or cached (PADR-052). The caller builds the
 * viewer list from the authenticated person's own tenants, never from a request. Each entry names the actor outright
 * (`actor`) or resolves it INSIDE the tenant's own transaction (`resolve`, which returns null when the person has no
 * usable Membership there or the tenant is not active): the check and the read then see one snapshot, so a Membership
 * removed a moment ago is not served. An actor with no membership in a tenant has no grants there and the tenant is
 * left out; so is a tenant where the viewer lacks `reports.portfolio`. Revenue is in the combined totals only when the
 * viewer may see revenue in EVERY tenant shown, including a tenant with no rows in the range: a partial sum would read
 * as the whole.
 */
export async function readPortfolio(
  db: Database,
  deps: { clock: Clock; catalogue: PermissionCatalogue; revenueVisible: boolean },
  viewer: ({ tenantId: string } & (
    | { actor: Actor }
    | { resolve: (tx: TenantTx) => Promise<Actor | null> }
  ))[],
  range: { from: string; to: string },
): Promise<PortfolioReport> {
  const tenants: PortfolioReport['tenants'] = [];
  let everyRevenue = true;
  for (const v of viewer) {
    const shown = await db.withTenant(v.tenantId, async (tx) => {
      const actor = 'actor' in v ? v.actor : await v.resolve(tx);
      if (!actor) return null;
      const access = createAccess({ tx, catalogue: deps.catalogue, actor, clock: deps.clock });
      if (!(await access.can('reports.portfolio'))) return null;
      const report = await readFunnel(tx, access, range, { revenueVisible: deps.revenueVisible });
      const revenueOk =
        report.rows.length > 0
          ? report.rows.every((r) => r.revenue !== undefined)
          : deps.revenueVisible && (await access.can('revenue.view'));
      // the name is read in the same snapshot, and only for a tenant that is shown
      const named = await tx.db.selectFrom('platform.tenant').select('name').executeTakeFirst();
      return { report, revenueOk, tenantName: named?.name ?? '' };
    });
    if (!shown) continue;
    tenants.push({ tenantId: v.tenantId, tenantName: shown.tenantName, report: shown.report });
    if (!shown.revenueOk) everyRevenue = false;
  }
  const totals: PortfolioReport['totals'] = { inquiries: 0, booked: 0, attended: 0 };
  const revenue: Record<string, number> = {};
  for (const t of tenants)
    for (const r of t.report.rows) {
      totals.inquiries += r.inquiries;
      totals.booked += r.booked;
      totals.attended += r.attended;
      for (const [cur, n] of Object.entries(r.revenue ?? {})) revenue[cur] = (revenue[cur] ?? 0) + n; // one currency at a time
    }
  if (tenants.length > 0 && everyRevenue) totals.revenue = revenue;
  return { tenants, totals };
}

// ---- referral report ----------------------------------------------------------------------------------------------

type Counts = Record<Step, { new: number; existing: number }>;
export interface ReferralReport {
  month: string;
  closed: boolean;
  /** a closed month: when it was closed; an open one: the oldest recompute time among the rows shown (null when none) */
  dataAsOf: Date | null;
  /** `''` is "no referrer" */
  byReferrer: Record<string, Counts>;
  /** +1 / -1 lines from earlier closed months that landed in this month */
  adjustments: {
    sourceMonth: string;
    referrerId: string;
    step: Step;
    patientKind: string;
    inquiryId: string;
    delta: number;
  }[];
}

const emptyCounts = (): Counts => ({
  enquiries: { new: 0, existing: 0 },
  booked: { new: 0, existing: 0 },
  attended: { new: 0, existing: 0 },
});

function tally(cells: ReferralCell[]): Record<string, Counts> {
  const out: Record<string, Counts> = {};
  for (const c of [...cells].sort((a, b) =>
    (a.referrerId + a.step + a.patientKind).localeCompare(b.referrerId + b.step + b.patientKind),
  )) {
    let counts = out[c.referrerId];
    if (!counts) {
      counts = emptyCounts();
      out[c.referrerId] = counts;
    }
    counts[c.step][c.patientKind] += c.ids.length;
  }
  return out;
}

export async function closeReferralMonth(
  tx: TenantTx,
  deps: { clock: Clock },
  access: Access,
  input: { month: string },
): Promise<{ closed: boolean }> {
  await access.require('referral_report.close');
  // only a finished month can be frozen: a frozen month is never rewritten, so closing a running one would lock in a part
  const now = deps.clock.now();
  const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-01$/.test(input.month) || input.month >= thisMonth)
    throw new ProblemError('bad_request', { errors: [{ field: 'month', code: 'invalid' }] });
  const done = await sql`select 1 from platform.referral_close where month = ${input.month}::date`.execute(
    tx.db,
  );
  if (done.rows.length > 0) return { closed: false }; // closing twice changes nothing
  // freeze from the live views, not from rollups that may be waiting to be recomputed
  const keys = (await referralCountsImpl.allKeys(tx)).filter((k) => k.period === input.month);
  const frozen: ReferralCell[] = [];
  for (const key of keys) frozen.push(...(await referralCells(tx, key)));
  // a concurrent close of the same month loses quietly: the first one stands
  const ins = await sql`insert into platform.referral_close (month, closed_at, frozen)
            values (${input.month}::date, ${now}, ${JSON.stringify(frozen)}::jsonb)
            on conflict do nothing`.execute(tx.db);
  return { closed: ins.numAffectedRows === 1n };
}

export async function readReferralReport(
  tx: TenantTx,
  access: Access,
  input: { month: string },
): Promise<ReferralReport> {
  const visible = async (locationId: string) => access.can('referral_report.view', locationId);
  const closed = await sql<{ frozen: ReferralCell[]; closed_at: Date }>`
    select frozen, closed_at from platform.referral_close where month = ${input.month}::date`.execute(tx.db);
  let cells: ReferralCell[] = [];
  let dataAsOf: Date | null = null;
  const seen = new Map<string, Date>(); // the recompute time of each Location's rows
  if (closed.rows[0]) {
    cells = closed.rows[0].frozen;
    dataAsOf = new Date(closed.rows[0].closed_at);
  } else {
    const r = await sql<{
      location_id: string;
      dimension: string;
      values: { ids?: Record<string, string[]> };
      data_as_of: Date;
    }>`
      select location_id, dimension, "values", data_as_of from platform.rollup
      where kind = ${REFERRAL_COUNTS.name} and definition_version = ${await servedVersion(tx, REFERRAL_COUNTS)}
        and period = ${input.month}::date`.execute(tx.db);
    for (const x of r.rows) {
      const at = new Date(x.data_as_of);
      const had = seen.get(x.location_id);
      if (!had || at < had) seen.set(x.location_id, at);
      for (const [k, ids] of Object.entries(x.values.ids ?? {})) {
        const [step, patientKind] = k.split(':') as [Step, ReferralCell['patientKind']];
        cells.push({ locationId: x.location_id, referrerId: x.dimension, step, patientKind, ids });
      }
    }
  }
  const shown: ReferralCell[] = [];
  for (const c of cells) if (await visible(c.locationId)) shown.push(c);
  // an open month's "data as of" is the oldest recompute among the Locations the viewer may see
  for (const [loc, at] of seen) if (await visible(loc)) if (!dataAsOf || at < dataAsOf) dataAsOf = at;
  const adj = await sql<{
    source_month: string;
    location_id: string;
    referrer_id: string | null;
    step: Step;
    patient_kind: string;
    inquiry_id: string;
    delta: number;
  }>`select source_month::text as source_month, location_id, referrer_id, step, patient_kind, inquiry_id, delta
     from platform.referral_adjustment where target_month = ${input.month}::date
     order by source_month, location_id, referrer_id, step, patient_kind, inquiry_id`.execute(tx.db);
  const adjustments: ReferralReport['adjustments'] = [];
  for (const a of adj.rows)
    if (await visible(a.location_id))
      adjustments.push({
        sourceMonth: a.source_month,
        referrerId: a.referrer_id ?? '',
        step: a.step,
        patientKind: a.patient_kind,
        inquiryId: a.inquiry_id,
        delta: a.delta,
      });
  return {
    month: input.month,
    closed: closed.rows.length > 0,
    dataAsOf,
    byReferrer: tally(shown),
    adjustments,
  };
}
