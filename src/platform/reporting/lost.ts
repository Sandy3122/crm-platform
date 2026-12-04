// Rollup kind inquiry_lost (M7-15; PADR-052 05d, 034): per Location and the month an Inquiry was created, how many are LOST,
// split by the tenant's own lost-reason code (a reason staff chose) or by the workflow version that closed them (an automation
// close). The key is "reason:<code>" or "workflow:<workflow id>:<version>"; an Inquiry lost by inactivity has neither (the
// inactivity rule version is already in `inquiry_outcome`). Computed from the published view's STORED outcome, so renaming
// or retiring a reason or a stage never changes a past number. Only codes and ids are stored, never a label or free text.
import { sql, type TenantTx } from '../db/index.ts';
import type { Access } from '../policy/index.ts';
import type { RollupImpl, RollupKey } from './engine.ts';
import { inquiryMonths } from './funnel.ts';
import type { RollupKind } from './rollups.ts';
import { servedVersion } from './served.ts';

export const INQUIRY_LOST: RollupKind = {
  name: 'inquiry_lost',
  module: 'reporting',
  definitionVersion: 1,
  // attendance.changed: a booking-side change moves the row to another Location, so the lead's cell moves with it
  dirtyingEvents: ['inquiry.created', 'inquiry.stage_changed', 'inquiry.linked', 'attendance.changed'],
  dimensions: ['lost_by'],
  pool: 'd',
};

const LOST_EVENTS = new Set(INQUIRY_LOST.dirtyingEvents);

export interface LostValues {
  lost: number;
}

/** The key of one lost Inquiry: its reason code, or its workflow version, or null when it has neither. */
const KEY_SQL = sql`(case
  when outcome <> 'lost' then null
  when lost_reason_key is not null then 'reason:' || lost_reason_key
  when outcome_workflow_id is not null then 'workflow:' || outcome_workflow_id::text || ':' || coalesce(outcome_workflow_version, 0)::text
  else null end)`;

export const inquiryLostImpl: RollupImpl = {
  kind: INQUIRY_LOST,

  async keysFor(tx, ev) {
    if (!LOST_EVENTS.has(ev.type)) return [];
    const keys = new Map<string, RollupKey>();
    for (const r of await inquiryMonths(tx, ev.entityType, ev.entityId)) {
      if (!r.has_stage) continue;
      const k = await sql<{ key: string | null }>`
        select ${KEY_SQL} as key from platform.rv_funnel_inquiry where inquiry_id = ${r.inquiry_id}`.execute(
        tx.db,
      );
      const current = k.rows[0]?.key ?? null;
      for (const locationId of new Set([r.location_id, r.inquiry_location])) {
        // the cells that exist already for this Location and month are marked too: an Inquiry that was lost and is open
        // again, or lost for another reason now, leaves its OLD cell, which must be counted again
        const old = await sql<{ dimension: string }>`
          select dimension from platform.rollup
          where kind = ${INQUIRY_LOST.name} and definition_version = ${INQUIRY_LOST.definitionVersion}
            and location_id = ${locationId} and period = ${r.created_month}::date`.execute(tx.db);
        const dims = new Set(old.rows.map((x) => x.dimension));
        if (current) dims.add(current);
        for (const dimension of dims)
          keys.set(`${r.created_month}|${locationId}|${dimension}`, {
            period: r.created_month,
            locationId,
            dimension,
          });
      }
    }
    return [...keys.values()];
  },

  async allKeys(tx) {
    const r = await sql<{ location_id: string; period: string; key: string }>`
      select distinct location_id, created_month::text as period, ${KEY_SQL} as key
      from platform.rv_funnel_inquiry
      where stage_id is not null and ${KEY_SQL} is not null`.execute(tx.db);
    return r.rows.map((x) => ({ period: x.period, locationId: x.location_id, dimension: x.key }));
  },

  async compute(tx, key) {
    const r = await sql<{ lost: number }>`
      select count(*)::int as lost from platform.rv_funnel_inquiry
      where stage_id is not null and location_id = ${key.locationId}
        and created_month = ${key.period}::date and ${KEY_SQL} = ${key.dimension}`.execute(tx.db);
    const values: LostValues = { lost: r.rows[0]?.lost ?? 0 };
    return { ...values };
  },
};

export interface LostRow {
  period: string;
  locationId: string;
  /** exactly one of the two is set */
  reasonKey: string | null;
  workflow: { id: string; version: number } | null;
  lost: number;
  pending: boolean;
}
export interface LostReport {
  dataAsOf: Date | null;
  rows: LostRow[];
}

/** The stored lost counts of the months `from` to `to`, cut down to the Locations where the viewer has reports.view. */
export async function readLost(
  tx: TenantTx,
  access: Access,
  q: { from: string; to: string },
): Promise<LostReport> {
  const r = await sql<{
    period: string;
    location_id: string;
    dimension: string;
    values: LostValues;
    data_as_of: Date;
  }>`
    select period::text as period, location_id, dimension, "values", data_as_of from platform.rollup
    where kind = ${INQUIRY_LOST.name} and definition_version = ${await servedVersion(tx, INQUIRY_LOST)}
      and period between ${q.from}::date and ${q.to}::date
    order by period, location_id, dimension`.execute(tx.db);
  const waiting = await sql<{ period: string; location_id: string; dimension: string }>`
    select period::text as period, location_id, dimension from platform.rollup_dirty
    where kind = ${INQUIRY_LOST.name} and definition_version = ${INQUIRY_LOST.definitionVersion}
      and period between ${q.from}::date and ${q.to}::date`.execute(tx.db);
  const pendingCells = new Set(waiting.rows.map((w) => `${w.period}|${w.location_id}|${w.dimension}`));
  const rows: LostRow[] = [];
  let oldest: Date | null = null;
  for (const x of r.rows) {
    if (!(await access.can('reports.view', x.location_id))) continue; // the viewer's scope, applied on read
    const parsed = parseLostKey(x.dimension);
    if (!parsed) continue; // a key this build does not know is not drawn
    if (x.values.lost > 0 || pendingCells.has(`${x.period}|${x.location_id}|${x.dimension}`))
      rows.push({
        period: x.period,
        locationId: x.location_id,
        ...parsed,
        lost: x.values.lost,
        pending: pendingCells.has(`${x.period}|${x.location_id}|${x.dimension}`),
      });
    const at = new Date(x.data_as_of);
    if (!oldest || at < oldest) oldest = at;
  }
  return { dataAsOf: oldest, rows };
}

export function parseLostKey(
  dimension: string,
):
  | { reasonKey: string; workflow: null }
  | { reasonKey: null; workflow: { id: string; version: number } }
  | null {
  const reason = /^reason:([a-z][a-z0-9_]{0,63})$/.exec(dimension);
  if (reason) return { reasonKey: reason[1] as string, workflow: null };
  const m = /^workflow:([0-9a-f-]{36}):(\d+)$/.exec(dimension);
  if (m) return { reasonKey: null, workflow: { id: m[1] as string, version: Number(m[2]) } };
  return null;
}
