// The campaign report (M16-09; PADR-012, 034, 052, 101): leads, qualified, booked, visited and customers of the leads CREATED in
// the months asked for, grouped by the option of one choice field the business maps URL values to (campaign, source, medium or
// any other name it keeps). Read live at the time of asking, not a stored rollup kind.
//
// It reads published views only, plus this module's own tables: platform.rv_funnel_inquiry (the months and the Location, exactly
// as the funnel report counts them, so the totals agree), platform.rv_field_value (the option), platform.rv_inquiry_qualified
// (ever in a marked stage), inquiry.url_value_map (which names are mapped) and inquiry.touch_value, only to ask WHETHER a lead
// has a value for a mapped name. It never selects a value, a page, a referrer, a visitor id or a click id: only option ids,
// yes or no, and counts leave it. Each lead is in exactly one row, so the rows add up to the total.
//
// Held leads (isolation audit): the total counts them, as the funnel does. For a viewer without `retention_hold.view` where the
// lead's Contact is, a held lead is only in a row of its own (`held`), never under an option, `not_mapped` or `no_value`, so no
// difference of two answers shows its value. A viewer with the right sees it under its option, and the route writes the same
// audit row as the breakdown (`inquiry.held_breakdown_read`, the field and the count only).
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { type FieldDefinition, listFieldDefinitions } from '../../platform/fields/index.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { notHeld } from '../../platform/retention/index.ts';
import { createdWindow } from './breakdown.ts';
import { listUrlValueMaps } from './tracking.ts';

export interface CampaignCounts {
  leads: number;
  qualified: number;
  booked: number;
  visited: number;
  customers: number;
}

export type CampaignRowKind = 'option' | 'not_mapped' | 'no_value' | 'held';

export interface CampaignRow extends CampaignCounts {
  kind: CampaignRowKind;
  /** the option; null on the `not_mapped`, `no_value` and `held` rows */
  optionId: string | null;
  /** the option's label as the business wrote it in the field definition, never anything a visitor sent */
  label: string | null;
  retired: boolean;
}

export type CampaignReport =
  /** a field outside the set `/groups` offers (campaignFields), unknown or another tenant's: all answer alike */
  | { kind: 'omitted' }
  /** the index is being rebuilt (M7-12b): counting now would read missing options as empty */
  | { kind: 'index_building' }
  | {
      kind: 'counts';
      def: FieldDefinition;
      /** false while no stage counts as qualified: `qualified` is then 0, and the screen shows a dash, not 0 */
      qualifiedMarked: boolean;
      total: CampaignCounts;
      rows: CampaignRow[];
      /** held leads counted under their option for a viewer with `retention_hold.view` (the route audits a count above 0) */
      heldSeen: number;
    };

/** One field the report can group by. */
export interface CampaignField {
  def: FieldDefinition;
  /** the names of the URL values mapped to it: settings, never what a visitor sent */
  urlNames: string[];
}

/**
 * The ONE set of fields the campaign report groups by, for `/groups` and for the report alike: a filterable single-choice field
 * of the leads with at least one URL mapping, of normal classification and with no field permission of its own (so whoever has
 * `reports.view` may read it). An archived field stays in it. Any other field is answered like an unknown one.
 */
export async function campaignFields(tx: TenantTx): Promise<CampaignField[]> {
  const names = new Map<string, Set<string>>();
  for (const m of await listUrlValueMaps(tx)) {
    const set = names.get(m.fieldId) ?? new Set<string>();
    set.add(m.urlName);
    names.set(m.fieldId, set);
  }
  if (names.size === 0) return [];
  return (await listFieldDefinitions(tx, 'inquiry'))
    .filter(
      (d) =>
        names.has(d.id) &&
        d.type === 'choice' &&
        d.filterable &&
        d.classification === 'normal' &&
        d.permission === null,
    )
    .map((def) => ({ def, urlNames: [...(names.get(def.id) ?? [])].sort() }))
    .sort((a, b) =>
      a.def.label < b.def.label ? -1 : a.def.label > b.def.label ? 1 : a.def.id < b.def.id ? -1 : 1,
    );
}

const DAY = 24 * 60 * 60 * 1000;
const zero = (): CampaignCounts => ({ leads: 0, qualified: 0, booked: 0, visited: 0, customers: 0 });

/**
 * The five numbers per group, for the leads created in the months `from` to `to` (first-of-month dates; each lead's month in
 * the time zone of its Location, as in the funnel report) at the Locations given (`all`, or a list the caller already cut to
 * the viewer's scope). Held leads are counted, as in the funnel report. The caller has taken the live-read guards.
 */
export async function readCampaignReport(
  tx: TenantTx,
  q: { fieldId: string; range: { from: string; to: string }; locations: 'all' | string[]; grants: Grants },
): Promise<CampaignReport> {
  const field = (await campaignFields(tx)).find((f) => f.def.id === q.fieldId);
  if (!field) return { kind: 'omitted' };
  const def = field.def;
  if (!def.indexReady) return { kind: 'index_building' };
  // where the viewer may see held Contacts: tenant-wide, some Locations (by the Contact's own Location, as visibleInquiryIds
  // decides it), or nowhere
  const hold = q.grants.locations('retention_hold.view');
  const holdAll = hold === 'all';
  const holdIds = hold === 'all' || hold === 'none' ? [] : hold.locationIds;
  const marked = await sql<{ marked: boolean }>`
    select exists (select 1 from inquiry.stage where counts_as_qualified) as marked`.execute(tx.db);
  const qualifiedMarked = marked.rows[0]?.marked === true;
  const mapped = field.urlNames;
  const all = q.locations === 'all';
  const ids = q.locations === 'all' ? [] : q.locations;
  const rows =
    !all && ids.length === 0
      ? []
      : (
          await sql<{ kind: CampaignRowKind; option_id: string | null; held_seen: number } & CampaignCounts>`
            with win as materialized (
              -- the view's rows of the leads created in the UTC window, a day wider on each side (a Location's time zone is at
              -- most 14 hours from UTC, so a lead outside it can never be in range). Month and Location are filtered AFTER the
              -- view's rows, in "lead": the first-booking look-up then runs once per lead, not once per lead and Location.
              select f.inquiry_id, f.contact_id, f.booked_month, f.attended_month, f.outcome, f.created_month, f.location_id
              from platform.rv_funnel_inquiry f
              where f.inquiry_id in (select i.id from inquiry.inquiry i
                                      where i.created_at >= ${new Date(createdWindow(q.range).from.getTime() - DAY)}
                                        and i.created_at < ${new Date(createdWindow(q.range).before.getTime() + DAY)})
            ), lead as (
              select w.inquiry_id, w.contact_id, w.booked_month, w.attended_month, w.outcome from win w
              where w.created_month between ${q.range.from}::date and ${q.range.to}::date
                and (${all} or w.location_id = any(${ids}::uuid[]))
            ), shown as (
              -- the Contact's Location is looked up only for a held lead (a case is evaluated in order): a join for every lead
              -- cost 0.5 s on 36 months of 100,000 leads
              select l.*, h.held,
                     case when not h.held or ${holdAll} then false
                          else not coalesce((select c.location_id from contact.contact c where c.id = l.contact_id)
                                              = any(${holdIds}::uuid[]), false)
                     end as hidden
              from lead l
              cross join lateral (select not ${notHeld('contact', 'l.contact_id')} as held) h
            ), grouped as (
              select l.booked_month, l.attended_month, l.outcome,
                     case when l.hidden then null else v.option_id end as option_id,
                     mk.inquiry_id is not null as qualified,
                     l.held and not l.hidden as held_seen,
                     case when l.hidden then 'held'
                          when v.option_id is not null then 'option'
                          when exists (select 1 from inquiry.touch_value t
                                        where t.inquiry_id = l.inquiry_id and t.name = any(${mapped}::text[]))
                            then 'not_mapped'
                          else 'no_value' end as kind
              from shown l
              left join platform.rv_field_value v
                on v.entity_type = 'inquiry' and v.field_id = ${def.id}::uuid and v.field_type = 'choice'
               and v.record_id = l.inquiry_id
              left join platform.rv_inquiry_qualified mk on mk.inquiry_id = l.inquiry_id
            )
            select kind, option_id,
                   count(*)::int as leads,
                   (count(*) filter (where qualified))::int as qualified,
                   (count(*) filter (where booked_month is not null))::int as booked,
                   (count(*) filter (where attended_month is not null))::int as visited,
                   (count(*) filter (where outcome = 'won'))::int as customers,
                   (count(*) filter (where held_seen))::int as held_seen
            from grouped
            group by kind, option_id`.execute(tx.db)
        ).rows;
  const total = zero();
  const counts = (r: CampaignCounts): CampaignCounts => ({
    leads: r.leads,
    qualified: r.qualified,
    booked: r.booked,
    visited: r.visited,
    customers: r.customers,
  });
  for (const r of rows) for (const k of Object.keys(total) as (keyof CampaignCounts)[]) total[k] += r[k];
  // every option of the field in its own order, with 0 when it brought no lead (a retired one only when it has leads), then an
  // option no longer in the definition; the two special rows last, always
  const byOption = new Map(
    rows.filter((r) => r.kind === 'option' && r.option_id !== null).map((r) => [r.option_id, r]),
  );
  const options: CampaignRow[] = def.options
    .filter((o) => !o.retired || byOption.has(o.id))
    .map((o) => {
      const r = byOption.get(o.id);
      return {
        kind: 'option',
        optionId: o.id,
        label: o.label,
        retired: o.retired,
        ...(r ? counts(r) : zero()),
      };
    });
  const known = new Set(def.options.map((o) => o.id));
  for (const [id, r] of [...byOption].sort(([a], [b]) => String(a).localeCompare(String(b))))
    if (id !== null && !known.has(id))
      options.push({ kind: 'option', optionId: id, label: null, retired: false, ...counts(r) });
  const special = (kind: 'not_mapped' | 'no_value' | 'held'): CampaignRow => {
    const r = rows.find((x) => x.kind === kind);
    return { kind, optionId: null, label: null, retired: false, ...(r ? counts(r) : zero()) };
  };
  return {
    kind: 'counts',
    def,
    qualifiedMarked,
    total,
    // the `held` row is there for a viewer who may not see held Contacts everywhere, always (0 or more); never for a holder
    rows: [...options, special('not_mapped'), special('no_value'), ...(holdAll ? [] : [special('held')])],
    heldSeen: rows.reduce((n, r) => n + r.held_seen, 0),
  };
}
