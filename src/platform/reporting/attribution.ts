// Rollup kinds on the published views of M7-15 (PADR-052 05d 222-230, 034):
//  - inquiry_attribution: per Location, month and Meta campaign / ad set / ad (the first touch of each Inquiry), the funnel on
//    the activity basis (each step in the month it happened) and the cohort basis (of the leads created in the month, how many
//    booked and attended since), exactly as funnel_source counts them. The key is the three ids joined by "/" (an empty part is
//    "not known at that level"); an Inquiry with no ad ids at all is the empty key. Names are NOT stored: they are fetched from
//    Meta at read time. The click id and the lead id are never read: they are not in the published view.
//  - activity_origin: per Location, month and ORIGIN (user, integration, automation, ...), how many stage changes, Referrer
//    changes and tasks were made. Staff activity is origin `user` only; the other origins are reported apart.
import { sql, type TenantTx } from '../db/index.ts';
import type { Access } from '../policy/index.ts';
import type { RollupImpl, RollupKey } from './engine.ts';
import { inquiryMonths } from './funnel.ts';
import type { RollupKind } from './rollups.ts';
import { servedVersion } from './served.ts';
import type { StepCounts } from './source.ts';

// ---- ad-level attribution -------------------------------------------------------------------------------------------

export const INQUIRY_ATTRIBUTION: RollupKind = {
  name: 'inquiry_attribution',
  module: 'reporting',
  definitionVersion: 1,
  dirtyingEvents: ['inquiry.created', 'inquiry.linked', 'attendance.changed'],
  dimensions: ['attribution'],
  pool: 'd',
};

const ATTRIBUTION_EVENTS = new Set(INQUIRY_ATTRIBUTION.dirtyingEvents);

/** The key part of a first touch: "campaign/adset/ad", empty when none of the three is known. */
const KEY_SQL = sql`(case when campaign_id is null and adset_id is null and ad_id is null then ''
  else coalesce(campaign_id, '') || '/' || coalesce(adset_id, '') || '/' || coalesce(ad_id, '') end)`;

export interface AttributionValues {
  activity: StepCounts;
  cohort: StepCounts;
}

export const inquiryAttributionImpl: RollupImpl = {
  kind: INQUIRY_ATTRIBUTION,

  async keysFor(tx, ev) {
    if (!ATTRIBUTION_EVENTS.has(ev.type)) return [];
    const keys = new Map<string, RollupKey>();
    for (const r of await inquiryMonths(tx, ev.entityType, ev.entityId)) {
      const k = await sql<{ key: string }>`
        select ${KEY_SQL} as key from platform.rv_inquiry_attribution where inquiry_id = ${r.inquiry_id}`.execute(
        tx.db,
      );
      const dimension = k.rows[0]?.key ?? '';
      const months = [r.created_month, r.booked_month, r.attended_month].filter(
        (m): m is string => m !== null,
      );
      // a booking at another Location moves the row there: both Locations are marked, as for the funnel
      for (const locationId of new Set([r.location_id, r.inquiry_location]))
        for (const period of months)
          keys.set(`${period}|${locationId}|${dimension}`, { period, locationId, dimension });
    }
    return [...keys.values()];
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string; key: string }>`
      select location_id, m::text as period, key from (
        select location_id, created_month as m, ${KEY_SQL} as key from platform.rv_inquiry_attribution
        union select location_id, booked_month, ${KEY_SQL} from platform.rv_inquiry_attribution
        union select location_id, attended_month, ${KEY_SQL} from platform.rv_inquiry_attribution) x
      where m is not null`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: x.key }));
  },

  async compute(tx, key) {
    const r = await sql<{ a_inq: number; a_booked: number; a_att: number; c_booked: number; c_att: number }>`
      select
        count(*) filter (where created_month = ${key.period}::date)::int as a_inq,
        count(*) filter (where booked_month = ${key.period}::date)::int as a_booked,
        count(*) filter (where attended_month = ${key.period}::date)::int as a_att,
        count(*) filter (where created_month = ${key.period}::date and booked_month is not null)::int as c_booked,
        count(*) filter (where created_month = ${key.period}::date and attended_month is not null)::int as c_att
      from platform.rv_inquiry_attribution
      where location_id = ${key.locationId} and ${KEY_SQL} = ${key.dimension}`.execute(tx.db);
    const x = r.rows[0];
    const values: AttributionValues = {
      activity: { inquiries: x?.a_inq ?? 0, booked: x?.a_booked ?? 0, attended: x?.a_att ?? 0 },
      cohort: { inquiries: x?.a_inq ?? 0, booked: x?.c_booked ?? 0, attended: x?.c_att ?? 0 },
    };
    return { ...values };
  },
};

export interface AttributionRow {
  period: string;
  locationId: string;
  /** null where the level is not known (an organic or untagged lead has all three null) */
  campaignId: string | null;
  adsetId: string | null;
  adId: string | null;
  activity: StepCounts;
  cohort: StepCounts;
  pending: boolean;
}
export interface AttributionReport {
  dataAsOf: Date | null;
  rows: AttributionRow[];
}

const part = (s: string | undefined): string | null => (s === undefined || s === '' ? null : s);

/** The stored attribution rows of the months `from` to `to`, cut down to the Locations where the viewer has reports.view. */
export async function readAttribution(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
): Promise<AttributionReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    dimension: string;
    values: AttributionValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, dimension, "values", data_as_of from platform.rollup
    where kind = ${INQUIRY_ATTRIBUTION.name} and definition_version = ${await servedVersion(tx, INQUIRY_ATTRIBUTION)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id, dimension`.execute(tx.db);
  const waiting = await sql<{ period: string; location_id: string; dimension: string }>`
    select period::text as period, location_id, dimension from platform.rollup_dirty
    where kind = ${INQUIRY_ATTRIBUTION.name} and definition_version = ${INQUIRY_ATTRIBUTION.definitionVersion}
      and period between ${q.from}::date and ${q.to}::date`.execute(tx.db);
  const pendingCells = new Set(waiting.rows.map((w) => `${w.period}|${w.location_id}|${w.dimension}`));
  const rows: AttributionRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue;
    const [campaign, adset, ad] = x.dimension === '' ? [] : x.dimension.split('/');
    rows.push({
      period: x.period,
      locationId: x.location_id,
      campaignId: part(campaign),
      adsetId: part(adset),
      adId: part(ad),
      activity: x.values.activity,
      cohort: x.values.cohort,
      pending: pendingCells.has(`${x.period}|${x.location_id}|${x.dimension}`),
    });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}

// ---- activity by origin ---------------------------------------------------------------------------------------------

export const ACTIVITY_ORIGIN: RollupKind = {
  name: 'activity_origin',
  module: 'reporting',
  definitionVersion: 1,
  // `inquiry.created` is also what an Inquiry command marks, before and after, when it moves to another Location.
  // A task has no event here: tasks created are counted by the nightly rebuild of the last three months, so that count
  // can be up to about 26 hours behind while `pending` is false (named in the API description and the task file).
  dirtyingEvents: ['inquiry.created', 'inquiry.stage_changed', 'inquiry.referrer_changed'],
  dimensions: ['origin'],
  pool: 'd',
};

const ACTIVITY_EVENTS = new Set(ACTIVITY_ORIGIN.dirtyingEvents);

export interface ActivityValues {
  stageChanges: number;
  referrerChanges: number;
  tasksCreated: number;
}

export const activityOriginImpl: RollupImpl = {
  kind: ACTIVITY_ORIGIN,

  async keysFor(tx, ev) {
    if (!ACTIVITY_EVENTS.has(ev.type) || ev.entityType !== 'inquiry') return [];
    const r = await sql<{ location_id: string; period: string; origin: string }>`
      select distinct location_id, activity_month::text as period, origin from platform.rv_activity_origin
      where inquiry_id = ${ev.entityId}`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: x.origin }));
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string; origin: string }>`
      select distinct location_id, activity_month::text as period, origin from platform.rv_activity_origin`.execute(
      tx.db,
    );
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: x.origin }));
  },

  async compute(tx, key) {
    const r = await sql<{ stage_changes: number; referrer_changes: number; tasks_created: number }>`
      select count(*) filter (where kind = 'stage_change')::int as stage_changes,
             count(*) filter (where kind = 'referrer_change')::int as referrer_changes,
             count(*) filter (where kind = 'task_created')::int as tasks_created
      from platform.rv_activity_origin
      where location_id = ${key.locationId} and activity_month = ${key.period}::date and origin = ${key.dimension}`.execute(
      tx.db,
    );
    const x = r.rows[0];
    const values: ActivityValues = {
      stageChanges: x?.stage_changes ?? 0,
      referrerChanges: x?.referrer_changes ?? 0,
      tasksCreated: x?.tasks_created ?? 0,
    };
    return { ...values };
  },
};

export interface ActivityRow extends ActivityValues {
  period: string;
  locationId: string;
  origin: string;
  pending: boolean;
}
export interface ActivityReport {
  dataAsOf: Date | null;
  rows: ActivityRow[];
}

/** The stored activity rows of the months `from` to `to`, cut down to the Locations where the viewer has reports.view. */
export async function readActivityByOrigin(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
): Promise<ActivityReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    dimension: string;
    values: ActivityValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, dimension, "values", data_as_of from platform.rollup
    where kind = ${ACTIVITY_ORIGIN.name} and definition_version = ${await servedVersion(tx, ACTIVITY_ORIGIN)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id, dimension`.execute(tx.db);
  const waiting = await sql<{ period: string; location_id: string; dimension: string }>`
    select period::text as period, location_id, dimension from platform.rollup_dirty
    where kind = ${ACTIVITY_ORIGIN.name} and definition_version = ${ACTIVITY_ORIGIN.definitionVersion}
      and period between ${q.from}::date and ${q.to}::date`.execute(tx.db);
  const pendingCells = new Set(waiting.rows.map((w) => `${w.period}|${w.location_id}|${w.dimension}`));
  const rows: ActivityRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue;
    rows.push({
      period: x.period,
      locationId: x.location_id,
      origin: x.dimension,
      stageChanges: x.values.stageChanges,
      referrerChanges: x.values.referrerChanges,
      tasksCreated: x.values.tasksCreated,
      pending: pendingCells.has(`${x.period}|${x.location_id}|${x.dimension}`),
    });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}
