// Rollup kinds on the published read views (PADR-052, 034, 018):
// - funnel_activity: per Location and month, each step counted in the month it happened (Inquiries created, booked,
//   attended) and revenue per currency in the month of the visit. Revenue is in the numbers and omitted on read for
//   anyone without `revenue.view`.
// - referral_counts: per referrer, Location and month, enquiries, booked and attended, each split new / existing,
//   counted on the activity basis. A closed month is frozen (referral_close); a late change to it becomes +1 / -1
//   adjustment lines in the next open month, never a rewrite.
import { sql, type TenantTx } from '../db/index.ts';
import type { RollupImpl, RollupKey } from './engine.ts';
import type { RollupKind } from './rollups.ts';

export const FUNNEL_ACTIVITY: RollupKind = {
  name: 'funnel_activity',
  module: 'reporting',
  definitionVersion: 1,
  dirtyingEvents: [
    'inquiry.created',
    'inquiry.linked',
    'attendance.changed',
    'invoice.changed',
    'booking.rescheduled',
    'booking.rebooked',
  ],
  dimensions: [],
  pool: 'd',
};

export const REFERRAL_COUNTS: RollupKind = {
  name: 'referral_counts',
  module: 'reporting',
  definitionVersion: 1,
  dirtyingEvents: ['inquiry.created', 'inquiry.linked', 'attendance.changed'],
  dimensions: ['referrer'],
  pool: 'd',
};

/** The published read views reporting reads; a test checks that each one compiles (PADR-034). */
export const PUBLISHED_VIEWS = [
  'platform.rv_funnel_inquiry',
  'platform.rv_invoice_visit',
  'platform.rv_inquiry_attendee',
  'platform.rv_inquiry_attribution',
  'platform.rv_activity_origin',
  'platform.rv_contact_invoice',
  // M6-04b: the visits a Contact has, read by the workflow `visit` condition (src/app/workflow-visits.ts)
  'platform.rv_contact_visit',
  'platform.rv_field_value',
  // M16-09: the leads that are or ever were in a stage marked "counts as qualified", read by the campaign report
  'platform.rv_inquiry_qualified',
] as const;

export const STEPS = ['enquiries', 'booked', 'attended'] as const;
export type Step = (typeof STEPS)[number];
export const PATIENT_KINDS = ['new', 'existing'] as const;
export type PatientKind = (typeof PATIENT_KINDS)[number];
export type ReferralCell = {
  locationId: string;
  referrerId: string;
  step: Step;
  patientKind: PatientKind;
  ids: string[];
};

const uniqKeys = (keys: RollupKey[]): RollupKey[] => {
  const m = new Map<string, RollupKey>();
  for (const k of keys) m.set(`${k.period}|${k.locationId}|${k.dimension}`, k);
  return [...m.values()];
};

export interface InquiryMonths {
  inquiry_id: string;
  location_id: string;
  inquiry_location: string;
  referrer_id: string | null;
  created_month: string;
  booked_month: string | null;
  attended_month: string | null;
  /** an Inquiry of the Inquiry module (the proof stub's rows have no stage) */
  has_stage: boolean;
  /** the first-touch source (written once, never changes); null for a row that has none */
  source_category: string | null;
}

/**
 * The inquiry an event is about: the inquiry itself, or the one an attendee is linked to. Reads the published views
 * only (the stub Inquiries and the Inquiry module's are one union there).
 */
export async function inquiryMonths(
  tx: TenantTx,
  entityType: string,
  entityId: string,
): Promise<InquiryMonths[]> {
  const r = await sql<InquiryMonths>`
    select f.inquiry_id, f.location_id, f.inquiry_location_id as inquiry_location, f.referrer_id,
           f.created_month::text as created_month, f.booked_month::text as booked_month,
           f.attended_month::text as attended_month, f.stage_id is not null as has_stage,
           f.source_category
    from platform.rv_funnel_inquiry f
    where f.inquiry_id = case when ${entityType} = 'inquiry' then ${entityId}::uuid
      else (select inquiry_id from platform.rv_inquiry_attendee where booking_attendee_id = ${entityId}::uuid
         order by inquiry_id limit 1) end`.execute(tx.db);
  return r.rows;
}

const monthsOf = (r: InquiryMonths) =>
  [r.created_month, r.booked_month, r.attended_month].filter((m): m is string => m !== null);
const locationsOf = (r: InquiryMonths) => [...new Set([r.location_id, r.inquiry_location])];

export const funnelActivityImpl: RollupImpl = {
  kind: FUNNEL_ACTIVITY,

  async keysFor(tx, ev) {
    const keys: RollupKey[] = [];
    if (['inquiry.created', 'inquiry.linked', 'attendance.changed'].includes(ev.type)) {
      for (const r of await inquiryMonths(tx, ev.entityType, ev.entityId))
        for (const locationId of locationsOf(r))
          for (const period of monthsOf(r)) keys.push({ period, locationId, dimension: '' });
    } else if (ev.type === 'invoice.changed') {
      const r = await sql<{ location_id: string; visit_month: string }>`
        select location_id, visit_month::text as visit_month from platform.rv_invoice_visit
        where invoice_id = ${ev.entityId}`.execute(tx.db);
      for (const x of r.rows) keys.push({ period: x.visit_month, locationId: x.location_id, dimension: '' });
    } else if (ev.type === 'booking.rebooked') {
      // old keys: the month the cancelled booking's invoices sat in; new keys: where they sit now
      const oldKeys = await sql<{ location_id: string; month: string }>`
        select b.location_id, date_trunc('month', b.starts_at at time zone loc.time_zone)::date::text as month
        from platform.booking b join platform.location loc on loc.tenant_id = b.tenant_id and loc.id = b.location_id
        where b.id = ${ev.entityId} and exists (select 1 from platform.invoice i where i.booking_id = b.id)`.execute(
        tx.db,
      );
      for (const x of oldKeys.rows) keys.push({ period: x.month, locationId: x.location_id, dimension: '' });
      const newKeys = await sql<{ location_id: string; visit_month: string }>`
        select v.location_id, v.visit_month::text as visit_month from platform.rv_invoice_visit v
        join platform.invoice i on i.tenant_id = v.tenant_id and i.id = v.invoice_id
        where i.booking_id = ${ev.entityId}`.execute(tx.db);
      for (const x of newKeys.rows)
        keys.push({ period: x.visit_month, locationId: x.location_id, dimension: '' });
    } else if (ev.type === 'booking.rescheduled') {
      // the old month is no longer visible in the source: mark the neighbouring months too, which covers a move
      // across a month boundary; a longer move is caught by the nightly rebuild of the last three months
      const r = await sql<{ location_id: string; visit_month: string }>`
        select location_id, visit_month::text as visit_month from platform.rv_invoice_visit
        where booking_id = ${ev.entityId}`.execute(tx.db);
      for (const x of r.rows)
        for (const n of [-1, 0, 1])
          keys.push({ period: addMonth(x.visit_month, n), locationId: x.location_id, dimension: '' });
    }
    return uniqKeys(keys);
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string }>`
      select location_id, m::text as period from (
        select location_id, created_month as m from platform.rv_funnel_inquiry
        union select location_id, booked_month from platform.rv_funnel_inquiry
        union select location_id, attended_month from platform.rv_funnel_inquiry
        union select location_id, visit_month from platform.rv_invoice_visit) x
      where m is not null`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: '' }));
  },

  async compute(tx, key) {
    const c = await sql<{ inquiries: number; booked: number; attended: number }>`
      select
        (select count(*)::int from platform.rv_funnel_inquiry
          where location_id = ${key.locationId} and created_month = ${key.period}::date) as inquiries,
        (select count(*)::int from platform.rv_funnel_inquiry
          where location_id = ${key.locationId} and booked_month = ${key.period}::date) as booked,
        (select count(*)::int from platform.rv_funnel_inquiry
          where location_id = ${key.locationId} and attended_month = ${key.period}::date) as attended`.execute(
      tx.db,
    );
    const rev = await sql<{ currency: string; total: string }>`
      select currency, sum(amount_minor)::text as total from platform.rv_invoice_visit
      where location_id = ${key.locationId} and visit_month = ${key.period}::date
      group by currency order by currency`.execute(tx.db);
    const revenue: Record<string, number> = {};
    for (const x of rev.rows) revenue[x.currency] = Number(x.total);
    return { ...c.rows[0], revenue };
  },
};

const STEP_MONTH: Record<Step, string> = {
  enquiries: 'created_month',
  booked: 'booked_month',
  attended: 'attended_month',
};

const dimensionOf = (referrerId: string | null) => referrerId ?? '';
const referrerOf = (dimension: string) => (dimension === '' ? null : dimension);

const addMonth = (iso: string, n: number) => {
  const d = new Date(`${iso}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 10);
};

export async function isMonthClosed(tx: TenantTx, month: string): Promise<boolean> {
  const r = await sql`select 1 from platform.referral_close where month = ${month}::date`.execute(tx.db);
  return r.rows.length > 0;
}

/** The first month after `month` that is not closed. */
async function nextOpenMonth(tx: TenantTx, month: string): Promise<string> {
  let m = addMonth(month, 1);
  for (let i = 0; i < 120 && (await isMonthClosed(tx, m)); i++) m = addMonth(m, 1);
  return m;
}

/** The live cells of one (Location, referrer, month): who counts at which step, split new / existing. */
export async function referralCells(tx: TenantTx, key: RollupKey): Promise<ReferralCell[]> {
  const out: ReferralCell[] = [];
  for (const step of STEPS) {
    const col = sql.ref(STEP_MONTH[step]);
    const r = await sql<{ patient_kind: PatientKind; ids: string[] }>`
      select patient_kind, array_agg(inquiry_id::text order by inquiry_id) as ids
      from platform.rv_funnel_inquiry
      where location_id = ${key.locationId} and referrer_id is not distinct from ${referrerOf(key.dimension)}::uuid
        and ${col} = ${key.period}::date
      group by patient_kind`.execute(tx.db);
    for (const x of r.rows)
      out.push({
        locationId: key.locationId,
        referrerId: key.dimension,
        step,
        patientKind: x.patient_kind,
        ids: x.ids,
      });
  }
  return out;
}

export const referralCountsImpl: RollupImpl = {
  kind: REFERRAL_COUNTS,

  async keysFor(tx, ev) {
    const keys: RollupKey[] = [];
    for (const r of await inquiryMonths(tx, ev.entityType, ev.entityId))
      for (const locationId of locationsOf(r))
        for (const period of monthsOf(r))
          keys.push({ period, locationId, dimension: dimensionOf(r.referrer_id) });
    return uniqKeys(keys);
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string; referrer_id: string | null }>`
      select location_id, m::text as period, referrer_id from (
        select location_id, referrer_id, created_month as m from platform.rv_funnel_inquiry
        union select location_id, referrer_id, booked_month from platform.rv_funnel_inquiry
        union select location_id, referrer_id, attended_month from platform.rv_funnel_inquiry) x
      where m is not null`.execute(tx.db);
    return r.rows.map((x) => ({
      period: x.period,
      locationId: x.location_id,
      dimension: dimensionOf(x.referrer_id),
    }));
  },

  async compute(tx, key) {
    const cells = await referralCells(tx, key);
    const counts: Record<string, Record<string, number>> = {};
    const ids: Record<string, string[]> = {};
    for (const step of STEPS) counts[step] = { new: 0, existing: 0 };
    for (const c of cells) {
      (counts[c.step] as Record<string, number>)[c.patientKind] = c.ids.length;
      ids[`${c.step}:${c.patientKind}`] = c.ids;
    }
    return { ...counts, ids };
  },

  /**
   * A closed month never changes. If the live numbers of a closed month differ from what was frozen (plus the
   * adjustment lines that already landed in other closed months), the difference is written as +1 / -1 lines in the
   * next open month. Rewritten whole for this key, so repeating it gives the same lines.
   */
  async onComputed(tx, key, _values, now) {
    const closed = await sql<{ frozen: ReferralCell[] }>`
      select frozen from platform.referral_close where month = ${key.period}::date`.execute(tx.db);
    const frozenRow = closed.rows[0];
    if (!frozenRow) return;
    const ref = referrerOf(key.dimension);
    // adjustment lines that landed in an already closed month are part of that month's frozen result
    const settled = await sql<{ step: Step; patient_kind: PatientKind; inquiry_id: string; delta: number }>`
      select a.step, a.patient_kind, a.inquiry_id, a.delta from platform.referral_adjustment a
      join platform.referral_close c on c.tenant_id = a.tenant_id and c.month = a.target_month
      where a.source_month = ${key.period}::date and a.location_id = ${key.locationId}
        and a.referrer_id is not distinct from ${ref}::uuid`.execute(tx.db);
    const live = await referralCells(tx, key);
    const cellKey = (step: string, kind: string) => `${step}:${kind}`;
    const baseline = new Map<string, Set<string>>();
    for (const c of frozenRow.frozen)
      if (c.locationId === key.locationId && c.referrerId === key.dimension)
        baseline.set(cellKey(c.step, c.patientKind), new Set(c.ids));
    for (const s of settled.rows) {
      const set = baseline.get(cellKey(s.step, s.patient_kind)) ?? new Set<string>();
      if (s.delta > 0) set.add(s.inquiry_id);
      else set.delete(s.inquiry_id);
      baseline.set(cellKey(s.step, s.patient_kind), set);
    }
    const liveMap = new Map(live.map((c) => [cellKey(c.step, c.patientKind), new Set(c.ids)]));
    const target = await nextOpenMonth(tx, key.period);
    await sql`delete from platform.referral_adjustment
              where source_month = ${key.period}::date and location_id = ${key.locationId}
                and referrer_id is not distinct from ${ref}::uuid
                and target_month not in (select month from platform.referral_close)`.execute(tx.db);
    for (const step of STEPS)
      for (const kind of PATIENT_KINDS) {
        const was = baseline.get(cellKey(step, kind)) ?? new Set<string>();
        const is = liveMap.get(cellKey(step, kind)) ?? new Set<string>();
        for (const id of is)
          if (!was.has(id)) await insertAdjustment(tx, key, ref, step, kind, id, 1, target, now);
        for (const id of was)
          if (!is.has(id)) await insertAdjustment(tx, key, ref, step, kind, id, -1, target, now);
      }
  },
};

async function insertAdjustment(
  tx: TenantTx,
  key: RollupKey,
  ref: string | null,
  step: Step,
  kind: PatientKind,
  inquiryId: string,
  delta: 1 | -1,
  target: string,
  now: Date,
): Promise<void> {
  await sql`
    insert into platform.referral_adjustment
      (source_month, target_month, location_id, referrer_id, step, patient_kind, inquiry_id, delta, created_at)
    values (${key.period}::date, ${target}::date, ${key.locationId}, ${ref}::uuid, ${step}, ${kind}, ${inquiryId}::uuid,
            ${delta}, ${now})
    on conflict do nothing`.execute(tx.db);
}
