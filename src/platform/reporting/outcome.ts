// Rollup kind inquiry_outcome (M1-11a; PADR-052, 034): per Location and the month an Inquiry was created, how many
// Inquiries there are and how many are open, won and lost, lost split by why (explicit, inactivity, automation),
// and the inactivity rule versions behind the automatic closes. Computed from the published view's STORED outcome,
// never by joining the stage list: retiring or renaming a stage never changes a past number. Only the Inquiry module's
// rows count (`stage_id is not null`): the proof stub's rows have no stage and no stored outcome (expand step; the
// stub goes in a later release).
import { sql, type TenantTx } from '../db/index.ts';
import type { Access } from '../policy/index.ts';
import type { RollupImpl, RollupKey } from './engine.ts';
import { inquiryMonths } from './funnel.ts';
import type { RollupKind } from './rollups.ts';
import { servedVersion } from './served.ts';

export const INQUIRY_OUTCOME: RollupKind = {
  name: 'inquiry_outcome',
  module: 'reporting',
  definitionVersion: 1,
  dirtyingEvents: ['inquiry.created', 'inquiry.stage_changed', 'inquiry.linked'],
  dimensions: [],
  pool: 'd',
};

export interface InquiryOutcomeValues {
  total: number;
  open: number;
  won: number;
  lost: number;
  lostBy: { explicit: number; inactivity: number; automation: number };
  ruleVersions: number[];
}

const OUTCOME_EVENTS = new Set(INQUIRY_OUTCOME.dirtyingEvents);

export const inquiryOutcomeImpl: RollupImpl = {
  kind: INQUIRY_OUTCOME,

  async keysFor(tx, ev) {
    // `inquiry.created` is also what a command passes to mark every key of an Inquiry (a Location change)
    if (!OUTCOME_EVENTS.has(ev.type)) return [];
    const keys = new Map<string, RollupKey>();
    for (const r of await inquiryMonths(tx, ev.entityType, ev.entityId)) {
      if (!r.has_stage) continue; // a proof-stub Inquiry has no stored outcome
      // a booking at another Location moves the row there: both Locations are marked, as for the funnel
      for (const locationId of new Set([r.location_id, r.inquiry_location]))
        keys.set(`${r.created_month}|${locationId}`, { period: r.created_month, locationId, dimension: '' });
    }
    return [...keys.values()];
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string }>`
      select distinct location_id, created_month::text as period from platform.rv_funnel_inquiry
      where stage_id is not null`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: '' }));
  },

  async compute(tx, key) {
    const r = await sql<{
      total: number;
      open: number;
      won: number;
      lost: number;
      explicit: number;
      inactivity: number;
      automation: number;
      rule_versions: number[] | null;
    }>`
      select count(*)::int as total,
             count(*) filter (where outcome = 'open')::int as open,
             count(*) filter (where outcome = 'won')::int as won,
             count(*) filter (where outcome = 'lost')::int as lost,
             count(*) filter (where outcome = 'lost' and outcome_reason = 'explicit')::int as explicit,
             count(*) filter (where outcome = 'lost' and outcome_reason = 'inactivity')::int as inactivity,
             count(*) filter (where outcome = 'lost' and outcome_reason = 'automation')::int as automation,
             array_agg(distinct outcome_rule_version order by outcome_rule_version)
               filter (where outcome_rule_version is not null) as rule_versions
      from platform.rv_funnel_inquiry
      where stage_id is not null and location_id = ${key.locationId}
        and created_month = ${key.period}::date`.execute(tx.db);
    const x = r.rows[0];
    const values: InquiryOutcomeValues = {
      total: x?.total ?? 0,
      open: x?.open ?? 0,
      won: x?.won ?? 0,
      lost: x?.lost ?? 0,
      lostBy: { explicit: x?.explicit ?? 0, inactivity: x?.inactivity ?? 0, automation: x?.automation ?? 0 },
      ruleVersions: x?.rule_versions ?? [],
    };
    return { ...values };
  },
};

export interface InquiryOutcomeRow extends InquiryOutcomeValues {
  period: string;
  locationId: string;
  /** true while a recompute for this cell is waiting: the numbers may be about to change */
  pending: boolean;
}

export interface InquiryOutcomeReport {
  dataAsOf: Date | null;
  rows: InquiryOutcomeRow[];
}

/**
 * The stored outcome numbers of the months `from` to `to` (`YYYY-MM-01`), cut down to the Locations where the viewer
 * has reports.view. Never recomputed on read (PADR-038): a retired stage or a new rule version changes no past number.
 */
export async function readInquiryOutcomeRange(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
): Promise<InquiryOutcomeReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    values: InquiryOutcomeValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, "values", data_as_of from platform.rollup
    where kind = ${INQUIRY_OUTCOME.name} and definition_version = ${await servedVersion(tx, INQUIRY_OUTCOME)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id`.execute(tx.db);
  const waiting = await sql<{ period: string; location_id: string }>`
    select period::text as period, location_id from platform.rollup_dirty
    where kind = ${INQUIRY_OUTCOME.name} and definition_version = ${INQUIRY_OUTCOME.definitionVersion}
      and period between ${q.from}::date and ${q.to}::date`.execute(tx.db);
  const pendingCells = new Set(waiting.rows.map((w) => `${w.period}|${w.location_id}`));
  const rows: InquiryOutcomeRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue; // the viewer's scope, applied on read
    rows.push({
      period: x.period,
      locationId: x.location_id,
      pending: pendingCells.has(`${x.period}|${x.location_id}`),
      ...x.values,
    });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}

/** The stored outcome numbers of one month (`YYYY-MM-01`). */
export async function readInquiryOutcomes(
  tx: TenantTx,
  access: Access,
  q: { month: string },
): Promise<InquiryOutcomeReport> {
  return readInquiryOutcomeRange(tx, access, { from: q.month, to: q.month });
}
