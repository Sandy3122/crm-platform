// Rollup kind funnel_source (M7-07; PADR-052 "funnel by source", 038, 018): per Location, month and first-touch source
// category, the funnel on two bases side by side:
//  - activity: each step counted in the month it happened (Inquiries created, first booked, first attended), as
//    funnel_activity does, so the sum over sources equals funnel_activity for a (month, Location);
//  - cohort: of the Inquiries CREATED in the month, how many have booked and how many have attended since. These grow as
//    the cohort matures, so the read shows the cohort's age (maturity in months) next to them.
// The imported share (an Inquiry whose first touch came from an import, `imported:<system>`) is counted separately on the
// activity basis, so captured and imported add up to the whole. The first touch is written once and never changes, so an
// Inquiry never moves between sources. A source that is not known is its own bucket (dimension '', shown as null).
// The inactivity rule versions behind the automatic closes of the cohort are kept as stored (PADR-038), never re-derived.
// No revenue here: revenue by source needs the finance link verified (Q-018) and the link-method view (M7-16).
import { sql, type TenantTx } from '../db/index.ts';
import type { Access } from '../policy/index.ts';
import type { RollupImpl, RollupKey } from './engine.ts';
import { inquiryMonths } from './funnel.ts';
import type { RollupKind } from './rollups.ts';
import { servedVersion } from './served.ts';

export const FUNNEL_SOURCE: RollupKind = {
  name: 'funnel_source',
  module: 'reporting',
  definitionVersion: 1,
  // `inquiry.stage_changed`: the inactivity close writes the rule version the cohort row keeps (PADR-038)
  dirtyingEvents: ['inquiry.created', 'inquiry.linked', 'attendance.changed', 'inquiry.stage_changed'],
  dimensions: ['source_category'],
  pool: 'd',
};

const EVENTS = new Set(FUNNEL_SOURCE.dirtyingEvents);

export interface StepCounts {
  inquiries: number;
  booked: number;
  attended: number;
}
export interface FunnelSourceValues {
  activity: StepCounts;
  cohort: StepCounts;
  imported: StepCounts;
  ruleVersions: number[];
}

export const funnelSourceImpl: RollupImpl = {
  kind: FUNNEL_SOURCE,

  async keysFor(tx, ev) {
    if (!EVENTS.has(ev.type)) return [];
    const keys = new Map<string, RollupKey>();
    for (const r of await inquiryMonths(tx, ev.entityType, ev.entityId)) {
      const months = [r.created_month, r.booked_month, r.attended_month].filter(
        (m): m is string => m !== null,
      );
      // a booking at another Location moves the row there: both Locations are marked, as for the funnel
      for (const locationId of new Set([r.location_id, r.inquiry_location]))
        for (const period of months)
          keys.set(`${period}|${locationId}|${r.source_category ?? ''}`, {
            period,
            locationId,
            dimension: r.source_category ?? '',
          });
    }
    return [...keys.values()];
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string; source: string }>`
      select location_id, m::text as period, source from (
        select location_id, created_month as m, coalesce(source_category, '') as source from platform.rv_funnel_inquiry
        union select location_id, booked_month, coalesce(source_category, '') from platform.rv_funnel_inquiry
        union select location_id, attended_month, coalesce(source_category, '') from platform.rv_funnel_inquiry) x
      where m is not null`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: x.source }));
  },

  async compute(tx, key) {
    const r = await sql<{
      a_inq: number;
      a_booked: number;
      a_att: number;
      c_booked: number;
      c_att: number;
      i_inq: number;
      i_booked: number;
      i_att: number;
      rule_versions: number[] | null;
    }>`
      select
        count(*) filter (where created_month = ${key.period}::date)::int as a_inq,
        count(*) filter (where booked_month = ${key.period}::date)::int as a_booked,
        count(*) filter (where attended_month = ${key.period}::date)::int as a_att,
        count(*) filter (where created_month = ${key.period}::date and booked_month is not null)::int as c_booked,
        count(*) filter (where created_month = ${key.period}::date and attended_month is not null)::int as c_att,
        count(*) filter (where created_month = ${key.period}::date
                           and attribution_provenance like 'imported:%')::int as i_inq,
        count(*) filter (where booked_month = ${key.period}::date
                           and attribution_provenance like 'imported:%')::int as i_booked,
        count(*) filter (where attended_month = ${key.period}::date
                           and attribution_provenance like 'imported:%')::int as i_att,
        array_agg(distinct outcome_rule_version order by outcome_rule_version)
          filter (where created_month = ${key.period}::date and outcome_rule_version is not null) as rule_versions
      from platform.rv_funnel_inquiry
      where location_id = ${key.locationId} and coalesce(source_category, '') = ${key.dimension}`.execute(
      tx.db,
    );
    const x = r.rows[0];
    const values: FunnelSourceValues = {
      activity: { inquiries: x?.a_inq ?? 0, booked: x?.a_booked ?? 0, attended: x?.a_att ?? 0 },
      // the cohort's own size is the number created in the month
      cohort: { inquiries: x?.a_inq ?? 0, booked: x?.c_booked ?? 0, attended: x?.c_att ?? 0 },
      imported: { inquiries: x?.i_inq ?? 0, booked: x?.i_booked ?? 0, attended: x?.i_att ?? 0 },
      ruleVersions: x?.rule_versions ?? [],
    };
    return { ...values };
  },
};

export interface FunnelSourceRow {
  period: string;
  locationId: string;
  /** null: the source is not known */
  sourceCategory: string | null;
  activity: StepCounts;
  /** captured = activity minus imported, so the two add up to the whole */
  captured: StepCounts;
  imported: StepCounts;
  cohort: StepCounts;
  ruleVersions: number[];
  /** true while a recompute for this cell is waiting */
  pending: boolean;
}
export interface FunnelSourceReport {
  dataAsOf: Date | null;
  rows: FunnelSourceRow[];
}

const minus = (a: StepCounts, b: StepCounts): StepCounts => ({
  inquiries: a.inquiries - b.inquiries,
  booked: a.booked - b.booked,
  attended: a.attended - b.attended,
});

/** The stored numbers of the months `from` to `to` (`YYYY-MM-01`), cut down to the Locations where the viewer has reports.view. */
export async function readFunnelBySource(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
): Promise<FunnelSourceReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    dimension: string;
    values: FunnelSourceValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, dimension, "values", data_as_of from platform.rollup
    where kind = ${FUNNEL_SOURCE.name} and definition_version = ${await servedVersion(tx, FUNNEL_SOURCE)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id, dimension`.execute(tx.db);
  const waiting = await sql<{ period: string; location_id: string; dimension: string }>`
    select period::text as period, location_id, dimension from platform.rollup_dirty
    where kind = ${FUNNEL_SOURCE.name} and definition_version = ${FUNNEL_SOURCE.definitionVersion}
      and period between ${q.from}::date and ${q.to}::date`.execute(tx.db);
  const pendingCells = new Set(waiting.rows.map((w) => `${w.period}|${w.location_id}|${w.dimension}`));
  const rows: FunnelSourceRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue; // the viewer's scope, applied on read
    rows.push({
      period: x.period,
      locationId: x.location_id,
      sourceCategory: x.dimension === '' ? null : x.dimension,
      activity: x.values.activity,
      captured: minus(x.values.activity, x.values.imported),
      imported: x.values.imported,
      cohort: x.values.cohort,
      ruleVersions: x.values.ruleVersions,
      pending: pendingCells.has(`${x.period}|${x.location_id}|${x.dimension}`),
    });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}
