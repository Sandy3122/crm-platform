// Rollup kinds revenue_source and contact_ltv (M7-16; PADR-052 "revenue by source" and lifetime value, 018, 034,
// 087). Both are money reports, and both are built behind the one revenue gate of M7-02: the platform switch
// `revenueVisible` AND the viewer's `revenue.view` for the Location. While the owner's switch is off (PADR-087:
// revenue stays hidden until the finance link is verified) their routes answer 403 for everyone, by design.
//
// WHEN REVENUE IS ATTRIBUTED TO A SOURCE, and when it is not. An invoice belongs to a Booking, a Booking can hold
// several Attendees, and this platform does not know how to divide one invoice between people. So revenue is tied
// to a first-touch source only when all of this holds:
//   - the Booking has exactly ONE Attendee (`rv_contact_invoice.link_method = 'single_attendee'`), and
//   - that Attendee's attendance is linked to an Inquiry (`rv_inquiry_attendee`), and
//   - that Inquiry has a first touch (`rv_funnel_inquiry.source_category`).
// Anything else is UNATTRIBUTED revenue and gets its own row (dimension `~unattributed`), never a split, never a
// guess, and never a silent omission: the sum of every row equals the money the views can see. A visit that IS
// linked to an Inquiry which simply has no first touch recorded is a different thing again, and keeps the empty
// dimension `''` that `funnel_source` already uses for "source not known".
//
// `~unattributed` cannot collide with a real category: `source_category` is a closed list in
// `inquiry.first_touch` and `~` is not in it.
//
// The link method travels with the money (M7-16's point). An amount that rests on an `auto_matched` attendee link
// is weaker evidence than one that rests on an `exact` link, and a reader who cannot see which is which cannot
// judge the number. Every cell carries the counts per method, plus how many invoices arrived through a rebooked
// Booking and how many sat on a group Booking.
//
// KNOWN GAP, named not hidden: an invoice with no Booking at all never reaches these reports, because it has no
// visit and therefore no month and no Location to be counted in (`rv_invoice_visit` has always inner-joined the
// Booking). That revenue is invisible to every report keyed by (month, Location). It is recorded in
// `docs/build/TASKS-M7.md` under M7-16 rather than placed in a cell it does not belong to.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { Access } from '../policy/index.ts';
import type { RollupImpl, RollupKey } from './engine.ts';
import { mayShowRevenue, type ReadOptions } from './read.ts';
import type { RollupKind } from './rollups.ts';
import { servedVersion } from './served.ts';

/** The dimension of revenue that cannot be tied to a first-touch source at all. */
export const UNATTRIBUTED = '~unattributed';
/** The attendee-link methods `inquiry.attendee_link.method` allows (PADR-023's check constraint). */
export const LINK_METHODS = ['exact', 'auto_matched', 'staff_confirmed'] as const;
export type LinkMethod = (typeof LINK_METHODS)[number];

export const REVENUE_SOURCE: RollupKind = {
  name: 'revenue_source',
  module: 'reporting',
  definitionVersion: 1,
  // an invoice changing, a Booking handing its invoices to the one that replaced it, a visit moving month, and the
  // attendee link appearing or changing (which is what moves money between `~unattributed` and a source)
  dirtyingEvents: ['invoice.changed', 'booking.rebooked', 'booking.rescheduled', 'inquiry.linked'],
  dimensions: ['source_category'],
  pool: 'd',
};

export const CONTACT_LTV: RollupKind = {
  name: 'contact_ltv',
  module: 'reporting',
  definitionVersion: 1,
  // a Contact's acquisition cell changes with its Inquiries; its money changes with its invoices
  dirtyingEvents: [
    'inquiry.created',
    'inquiry.linked',
    'attendance.changed',
    'invoice.changed',
    'booking.rebooked',
  ],
  dimensions: ['source_category'],
  pool: 'd',
};

export interface RevenueSourceValues {
  /** minor units per currency; one currency is never added to another */
  revenue: Record<string, number>;
  invoices: number;
  /** of the attributed invoices, how the visit reached its Inquiry */
  linkMethods: Record<string, number>;
  /** invoices that arrived through a Booking that was cancelled and rebooked */
  rebooked: number;
  /** invoices on a Booking with more than one Attendee (money that cannot be assigned to one person) */
  groupBooking: number;
}

/**
 * One row per invoice the views can see, with the dimension it belongs to. The ONE definition of "which source
 * this money came from": both rollups and the rebuild read it, so there is no second rule hiding anywhere.
 */
const INVOICE_SOURCE = sql`
  select ci.invoice_id,
         ci.visit_month::text as visit_month,
         ci.location_id,
         ci.amount_minor,
         ci.currency,
         ci.link_method as booking_link,
         iv.link_method as visit_link,
         al.method as attendee_link,
         -- ONE condition, on purpose: a source can be claimed only through the Attendee's own link to an Inquiry.
         -- A group Booking has no single Attendee, so rv_contact_invoice leaves its booking_attendee_id null,
         -- so this join finds nothing and the money lands in the unattributed row with no second rule saying so.
         case when al.inquiry_id is null then ${UNATTRIBUTED}
              else coalesce(f.source_category, '')  -- linked, but perhaps with no first touch recorded
         end as dimension
  from platform.rv_contact_invoice ci
  join platform.rv_invoice_visit iv on iv.tenant_id = ci.tenant_id and iv.invoice_id = ci.invoice_id
  left join platform.rv_inquiry_attendee al
    on al.tenant_id = ci.tenant_id and al.booking_attendee_id = ci.booking_attendee_id
  left join platform.rv_funnel_inquiry f on f.tenant_id = al.tenant_id and f.inquiry_id = al.inquiry_id`;

interface InvoiceSourceRow {
  invoice_id: string;
  visit_month: string;
  location_id: string;
  amount_minor: string;
  currency: string;
  booking_link: string;
  visit_link: string;
  attendee_link: string | null;
  dimension: string;
}

const emptyValues = (): RevenueSourceValues => ({
  revenue: {},
  invoices: 0,
  linkMethods: {},
  rebooked: 0,
  groupBooking: 0,
});

function addInvoice(v: RevenueSourceValues, r: InvoiceSourceRow): void {
  v.invoices += 1;
  v.revenue[r.currency] = (v.revenue[r.currency] ?? 0) + Number(r.amount_minor);
  if (r.attendee_link !== null) v.linkMethods[r.attendee_link] = (v.linkMethods[r.attendee_link] ?? 0) + 1;
  if (r.visit_link === 'rebooked') v.rebooked += 1;
  if (r.booking_link === 'group_booking') v.groupBooking += 1;
}

const keyOf = (r: { visit_month: string; location_id: string; dimension: string }): RollupKey => ({
  period: r.visit_month,
  locationId: r.location_id,
  dimension: r.dimension,
});

export const revenueSourceImpl: RollupImpl = {
  kind: REVENUE_SOURCE,

  async keysFor(tx, ev) {
    if (!REVENUE_SOURCE.dirtyingEvents.includes(ev.type)) return [];
    // Every event is answered the same way: which cells do the views put this invoice (or this Booking's invoices,
    // or this Attendee's invoices) in RIGHT NOW. The engine's contract is that a command asks before and after a
    // change, so the old cell and the new one are both marked without this having to reason about either.
    const rows = await sql<InvoiceSourceRow>`
      with src as (${INVOICE_SOURCE})
      select * from src where invoice_id = case when ${ev.entityType} = 'invoice' then ${ev.entityId}::uuid end
      union all
      select src.* from src
        join platform.invoice i on i.id = src.invoice_id
        where ${ev.entityType} = 'booking' and i.booking_id = ${ev.entityId}::uuid
      union all
      select src.* from src
        join platform.rv_contact_invoice ci on ci.invoice_id = src.invoice_id
        where ${ev.entityType} = 'booking_attendee'
          and ci.booking_attendee_id = ${ev.entityId}::uuid
      union all
      -- an event about an Inquiry (inquiry.linked): every invoice of the Inquiry's own Contact, whether or not the
      -- link exists YET. Asked before the link it finds the invoice in the unattributed cell, asked after it finds
      -- the same invoice in its source's cell, so both cells are marked and neither keeps a stale number.
      select src.* from src
        join platform.rv_contact_invoice ci on ci.invoice_id = src.invoice_id
        join platform.rv_funnel_inquiry f2 on f2.tenant_id = ci.tenant_id and f2.contact_id = ci.contact_id
        where ${ev.entityType} = 'inquiry' and f2.inquiry_id = ${ev.entityId}::uuid`.execute(tx.db);
    const keys = new Map<string, RollupKey>();
    for (const r of rows.rows) keys.set(`${r.visit_month}|${r.location_id}|${r.dimension}`, keyOf(r));
    // a rebooked Booking's invoices used to sit in the cancelled Booking's month: mark that cell too
    if (ev.entityType === 'booking') {
      const old = await sql<{ location_id: string; month: string }>`
        select b.location_id, date_trunc('month', b.starts_at at time zone loc.time_zone)::date::text as month
        from platform.booking b
        join platform.location loc on loc.tenant_id = b.tenant_id and loc.id = b.location_id
        where b.id = ${ev.entityId} and exists (select 1 from platform.invoice i where i.booking_id = b.id)`.execute(
        tx.db,
      );
      // The dimension is unknown for the cell it LEFT, so every dimension of that (month, Location) is marked -
      // and the ones ALREADY STORED matter most. After a rebook the views show nothing left in the old month, so
      // asking only the views would mark nothing and the old row would keep a number that is no longer true.
      for (const x of old.rows) {
        const there = await sql<{ dimension: string }>`
          select distinct dimension from (${INVOICE_SOURCE}) s
          where visit_month = ${x.month}::text and location_id = ${x.location_id}
          union
          select distinct dimension from platform.rollup
          where kind = ${REVENUE_SOURCE.name} and definition_version = ${REVENUE_SOURCE.definitionVersion}
            and period = ${x.month}::date and location_id = ${x.location_id}`.execute(tx.db);
        for (const d of there.rows)
          keys.set(`${x.month}|${x.location_id}|${d.dimension}`, {
            period: x.month,
            locationId: x.location_id,
            dimension: d.dimension,
          });
      }
    }
    return [...keys.values()];
  },

  async allKeys(tx) {
    const r = await sql<{ visit_month: string; location_id: string; dimension: string }>`
      select distinct visit_month, location_id, dimension from (${INVOICE_SOURCE}) s`.execute(tx.db);
    return r.rows.map(keyOf);
  },

  async compute(tx, key) {
    const r = await sql<InvoiceSourceRow>`
      select * from (${INVOICE_SOURCE}) s
      where visit_month = ${key.period}::text and location_id = ${key.locationId}
        and dimension = ${key.dimension}`.execute(tx.db);
    const values = emptyValues();
    for (const row of r.rows) addInvoice(values, row);
    return { ...values };
  },
};

// ---- contact_ltv ---------------------------------------------------------------------------------------------

/**
 * Where a Contact was acquired: its EARLIEST Inquiry decides the cell, and the cell never moves afterwards unless
 * an even earlier Inquiry turns up. The Location is the one the Inquiry came in at (`inquiry_location_id`), not the
 * one it was later booked at: lifetime value asks where the patient was won, not where they were treated.
 */
const CONTACT_ACQUISITION = sql`
  select distinct on (f.contact_id)
         f.contact_id,
         f.created_month::text as period,
         f.inquiry_location_id as location_id,
         coalesce(f.source_category, '') as dimension
  from platform.rv_funnel_inquiry f
  where f.contact_id is not null and f.created_month is not null
  order by f.contact_id, f.created_month, f.inquiry_id`;

export interface ContactLtvValues {
  /** Contacts acquired in this cell */
  contacts: number;
  /** every invoice those Contacts have ever had, minor units per currency (so a cell grows as the cohort matures) */
  revenue: Record<string, number>;
  invoices: number;
  /** of those Contacts, how many have any revenue at all */
  payingContacts: number;
}

export const contactLtvImpl: RollupImpl = {
  kind: CONTACT_LTV,

  async keysFor(tx, ev) {
    if (!CONTACT_LTV.dirtyingEvents.includes(ev.type)) return [];
    const r = await sql<{ period: string; location_id: string; dimension: string }>`
      with acq as (${CONTACT_ACQUISITION})
      select acq.period, acq.location_id, acq.dimension from acq
        where acq.contact_id in (
          select f.contact_id from platform.rv_funnel_inquiry f
            where ${ev.entityType} = 'inquiry' and f.inquiry_id = ${ev.entityId}::uuid
          union
          select ci.contact_id from platform.rv_contact_invoice ci
            where ${ev.entityType} = 'invoice' and ci.invoice_id = ${ev.entityId}::uuid
          union
          select ci.contact_id from platform.rv_contact_invoice ci
            join platform.invoice i on i.id = ci.invoice_id
            where ${ev.entityType} = 'booking' and i.booking_id = ${ev.entityId}::uuid
          union
          select ba.contact_id from platform.booking_attendee ba
            where ${ev.entityType} = 'booking_attendee' and ba.id = ${ev.entityId}::uuid
          union
          -- the Contacts ON this Booking, not only the ones its invoices currently resolve to: a rebook hands the
          -- money to the Booking that replaced it, whose Attendee may be a different person, and the cohort that
          -- used to hold that money has to be recounted as well
          select ba.contact_id from platform.booking_attendee ba
            where ${ev.entityType} = 'booking' and ba.booking_id = ${ev.entityId}::uuid)`.execute(tx.db);
    const keys = new Map<string, RollupKey>();
    for (const x of r.rows)
      keys.set(`${x.period}|${x.location_id}|${x.dimension}`, {
        period: x.period,
        locationId: x.location_id,
        dimension: x.dimension,
      });
    return [...keys.values()];
  },

  async allKeys(tx) {
    const r = await sql<{ period: string; location_id: string; dimension: string }>`
      select distinct period, location_id, dimension from (${CONTACT_ACQUISITION}) a`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: x.dimension }));
  },

  async compute(tx, key) {
    // the cohort itself: how many Contacts this cell acquired, and how many of them ever paid anything
    const counts = await sql<{ contacts: number; paying: number; invoices: number }>`
      with acq as (${CONTACT_ACQUISITION}),
      cell as (select contact_id from acq
               where period = ${key.period}::text and location_id = ${key.locationId}
                 and dimension = ${key.dimension}),
      money as (select ci.contact_id, ci.invoice_id
                from platform.rv_contact_invoice ci join cell on cell.contact_id = ci.contact_id)
      select (select count(*)::int from cell) as contacts,
             (select count(distinct contact_id)::int from money) as paying,
             (select count(*)::int from money) as invoices`.execute(tx.db);
    // their money, one currency at a time and never added together
    const money = await sql<{ currency: string; total: string }>`
      with acq as (${CONTACT_ACQUISITION}),
      cell as (select contact_id from acq
               where period = ${key.period}::text and location_id = ${key.locationId}
                 and dimension = ${key.dimension})
      select ci.currency, sum(ci.amount_minor)::text as total
      from platform.rv_contact_invoice ci join cell on cell.contact_id = ci.contact_id
      group by ci.currency`.execute(tx.db);
    const values: ContactLtvValues = {
      contacts: counts.rows[0]?.contacts ?? 0,
      payingContacts: counts.rows[0]?.paying ?? 0,
      invoices: counts.rows[0]?.invoices ?? 0,
      revenue: {},
    };
    for (const x of money.rows) values.revenue[x.currency] = Number(x.total);
    return { ...values };
  },
};

// ---- reads ---------------------------------------------------------------------------------------------------

export interface RevenueSourceRow {
  period: string;
  locationId: string;
  /** null: the visit is linked to an Inquiry with no first touch recorded */
  sourceCategory: string | null;
  /** true for the one row that holds revenue no source can be claimed for */
  unattributed: boolean;
  /** minor units per currency */
  revenue: Record<string, number>;
  invoices: number;
  linkMethods: Record<string, number>;
  rebooked: number;
  groupBooking: number;
  pending: boolean;
}
export interface RevenueSourceReport {
  dataAsOf: Date | null;
  rows: RevenueSourceRow[];
}

export interface ContactLtvRow {
  /** the acquisition month */
  period: string;
  locationId: string;
  sourceCategory: string | null;
  contacts: number;
  payingContacts: number;
  invoices: number;
  revenue: Record<string, number>;
  /** whole months from the acquisition month to now: how mature this cohort is (PADR-052) */
  ageMonths: number;
  pending: boolean;
}
export interface ContactLtvReport {
  dataAsOf: Date | null;
  rows: ContactLtvRow[];
}

async function pendingCells(tx: TenantTx, kind: RollupKind, q: { from: string; to: string }) {
  const r = await sql<{ period: string; location_id: string; dimension: string }>`
    select period::text as period, location_id, dimension from platform.rollup_dirty
    where kind = ${kind.name} and definition_version = ${kind.definitionVersion}
      and period between ${q.from}::date and ${q.to}::date`.execute(tx.db);
  return new Set(r.rows.map((w) => `${w.period}|${w.location_id}|${w.dimension}`));
}

/**
 * Revenue by first-touch source, with unattributed revenue as its own row.
 *
 * The revenue gate decides whether a Location appears AT ALL here, not just whether the amounts are dropped: this
 * report is only about money, so a row with its amounts removed would read as "no revenue from this source",
 * which is the one thing it must never say. A Location the viewer may not see money for is left out entirely, and
 * the route refuses a viewer who may see money nowhere.
 */
export async function readRevenueBySource(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
  opts: ReadOptions,
): Promise<RevenueSourceReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    dimension: string;
    values: RevenueSourceValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, dimension, "values", data_as_of from platform.rollup
    where kind = ${REVENUE_SOURCE.name} and definition_version = ${await servedVersion(tx, REVENUE_SOURCE)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id, dimension`.execute(tx.db);
  const waiting = await pendingCells(tx, REVENUE_SOURCE, q);
  const rows: RevenueSourceRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue;
    if (!(await mayShowRevenue(access, opts, x.location_id))) continue;
    rows.push({
      period: x.period,
      locationId: x.location_id,
      sourceCategory: x.dimension === '' || x.dimension === UNATTRIBUTED ? null : x.dimension,
      unattributed: x.dimension === UNATTRIBUTED,
      revenue: x.values.revenue,
      invoices: x.values.invoices,
      linkMethods: x.values.linkMethods,
      rebooked: x.values.rebooked,
      groupBooking: x.values.groupBooking,
      pending: waiting.has(`${x.period}|${x.location_id}|${x.dimension}`),
    });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}

/** Whole months from a `YYYY-MM-01` acquisition month to now; 0 in the month itself, never negative. */
export function ageInMonths(period: string, now: Date): number {
  const [y, m] = period.split('-').map(Number);
  const months = (now.getUTCFullYear() - (y ?? 0)) * 12 + (now.getUTCMonth() + 1 - (m ?? 1));
  return Math.max(0, months);
}

/**
 * Lifetime value by first-touch source and acquisition month, with the cohort's age in months beside it — never
 * mixed into the funnel, which counts steps in the month they happened (PADR-052). Same revenue gate as above.
 *
 * Revenue that belongs to no Contact has no acquisition month and cannot appear here at all; it is reported as the
 * unattributed row of `readRevenueBySource`, which is where the money adds up.
 */
export async function readContactLtv(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
  opts: ReadOptions & { clock: Clock },
): Promise<ContactLtvReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    dimension: string;
    values: ContactLtvValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, dimension, "values", data_as_of from platform.rollup
    where kind = ${CONTACT_LTV.name} and definition_version = ${await servedVersion(tx, CONTACT_LTV)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id, dimension`.execute(tx.db);
  const waiting = await pendingCells(tx, CONTACT_LTV, q);
  const now = opts.clock.now();
  const rows: ContactLtvRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue;
    if (!(await mayShowRevenue(access, opts, x.location_id))) continue;
    rows.push({
      period: x.period,
      locationId: x.location_id,
      sourceCategory: x.dimension === '' ? null : x.dimension,
      contacts: x.values.contacts,
      payingContacts: x.values.payingContacts,
      invoices: x.values.invoices,
      revenue: x.values.revenue,
      ageMonths: ageInMonths(x.period, now),
      pending: waiting.has(`${x.period}|${x.location_id}|${x.dimension}`),
    });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}
