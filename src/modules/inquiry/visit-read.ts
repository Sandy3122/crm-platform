// The visit of one Lead as people and later tasks read it (M16-03b; PADR-018, 052, 101): the first and the latest touch, each
// with its cleaned page and referring site and the URL values the business keeps, with their labels. Shared with M16-08b and
// M16-08c: one reader, one rule for first and latest.
//
// It selects named columns of inquiry.touch and inquiry.touch_value only. Never the visitor id, never a click id (the database
// keeps them out of touch_value; a click name is left out here as well), never the result seed or the Meta lead id, and it
// never reads the click-id tables. The caller decides who may see the Lead; nothing here logs.
import type { TenantTx } from '../../platform/db/index.ts';
import { catalogueId, catalogueWithPurgedFor } from '../../platform/fields/index.ts';
import type { Grants, PermissionCatalogue } from '../../platform/policy/index.ts';
import { OTHER_CLICK_IDS, VISIT_CLICK_IDS } from './visit.ts';

export interface VisitValue {
  name: string;
  label: string | null;
  value: string;
}

export interface VisitTouch {
  at: Date;
  page: string | null;
  referrer: string | null;
  /** by name */
  values: VisitValue[];
}

export interface Visit {
  first: VisitTouch | null;
  latest: VisitTouch | null;
}

/** names whose value is a click id: never shown, even if one were stored */
const CLICK_NAMES: ReadonlySet<string> = new Set<string>([
  ...VISIT_CLICK_IDS,
  ...OTHER_CLICK_IDS,
  'ctwa_clid',
]);

/** The visit of a Lead in the caller's tenant transaction; both touches null when it came without one. */
export async function readVisit(tx: TenantTx, inquiryId: string): Promise<Visit> {
  const touches = await tx.db
    .selectFrom('inquiry.touch')
    .select(['kind', 'page', 'referrer', 'touched_at'])
    .where('inquiry_id', '=', inquiryId)
    .execute();
  const out: Visit = { first: null, latest: null };
  if (touches.length === 0) return out;
  const values = await tx.db
    .selectFrom('inquiry.touch_value as v')
    .leftJoin('inquiry.url_value as u', 'u.name', 'v.name')
    .select(['v.kind', 'v.name', 'v.value', 'u.label'])
    .where('v.inquiry_id', '=', inquiryId)
    .orderBy('v.name')
    .execute();
  for (const t of touches)
    out[t.kind] = {
      at: new Date(t.touched_at),
      page: t.page,
      referrer: t.referrer,
      values: values
        .filter((v) => v.kind === t.kind && !CLICK_NAMES.has(v.name))
        .map((v) => ({ name: v.name, label: v.label ?? null, value: v.value })),
    };
  return out;
}

/**
 * THE rule for who sees which URL values of a visit (M16-03b; shared with M16-08b and M16-08c): a value is left out when any
 * mapping of its URL name points to a field the reader may not read at the Lead's Location. That is judged by the field's
 * own right through the one field catalogue, also when the field is archived or purged (its stored right); a field that is
 * gone altogether counts as not readable. The answer does not say that something was left out.
 */
export async function visitShownTo(
  tx: TenantTx,
  visit: Visit,
  reader: { grants: Grants; permissions: PermissionCatalogue; locationId: string },
): Promise<Visit> {
  if (!visit.first?.values.length && !visit.latest?.values.length) return visit;
  const maps = await tx.db.selectFrom('inquiry.url_value_map').select(['url_name', 'field_id']).execute();
  if (maps.length === 0) return visit;
  const catalogue = await catalogueWithPurgedFor(tx, reader.permissions, 'inquiry');
  const shut = new Set(
    maps
      .filter(
        (m) =>
          !catalogue.permits(
            reader.grants,
            catalogueId({ entityType: 'inquiry', id: m.field_id }),
            reader.locationId,
          ),
      )
      .map((m) => m.url_name),
  );
  if (shut.size === 0) return visit;
  const keep = (t: VisitTouch | null) => t && { ...t, values: t.values.filter((v) => !shut.has(v.name)) };
  return { first: keep(visit.first), latest: keep(visit.latest) };
}

/** The one rule for the URL values a later task sends on (M16-08c): the latest touch, or the only one there is. */
export const latestOrOnly = (v: Visit): VisitTouch | null => v.latest ?? v.first;
