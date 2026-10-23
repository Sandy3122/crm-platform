// Search table interface (PADR-053). The owning module writes search rows through this interface in the SAME
// transaction as its record change; nothing is built from events. One row per (record, tier). A reader passes
// the tiers and Location scope the enforcement point gave it; held records never come back. Limits: names need
// 2+ characters, phone suffixes 6+ digits, pages are at most 50 with a cursor and no totals. Search text never
// goes to logs. The engine (trigram / full-text ranking, name variants) comes later, behind this interface.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { type Classification, type Grants, type LocationFilter, visibleTiers } from '../policy/index.ts';

export const MIN_NAME_CHARS = 2;
export const MIN_PHONE_DIGITS = 6;
export const MAX_PAGE = 50;

export interface SearchRow {
  entityType: string;
  recordId: string;
  tier: Classification;
  /** normalized name keys (lower case); the module decides what a name key is */
  nameKeys?: string[];
  /** free text for trigram / full-text; only fields whose `searchable` flag allows this tier */
  text?: string;
  /** E.164 from the locale component */
  phone?: string;
  /** External Reference values staff type (e.g. the Unite PIN with its clinic) */
  externalRefs?: string[];
  locationIds?: string[];
}

const digits = (s: string) => s.replace(/\D/g, '');
const normName = (s: string) => s.normalize('NFKC').toLowerCase().trim();

export async function writeSearchRow(tx: TenantTx, clock: Clock, row: SearchRow): Promise<void> {
  const phone = row.phone ? digits(row.phone) : null;
  const values = {
    entity_type: row.entityType,
    record_id: row.recordId,
    tier: row.tier,
    name_keys: (row.nameKeys ?? []).map(normName).filter((k) => k.length > 0),
    trigram_text: normName(row.text ?? ''),
    phone_digits: phone,
    phone_reversed: phone ? [...phone].reverse().join('') : null,
    external_refs: row.externalRefs ?? [],
    location_ids: row.locationIds ?? [],
    updated_at: clock.now(),
  };
  await tx.db
    .insertInto('platform.search_entry')
    .values({
      ...values,
      tsv: sql`to_tsvector('simple', ${values.trigram_text})`,
      // a new tier row of a held record starts held; a re-index never changes the hold (only setHeld does)
      held: sql<boolean>`coalesce((select bool_or(h.held) from platform.search_entry h where h.entity_type = ${row.entityType} and h.record_id = ${row.recordId}), false)`,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'entity_type', 'record_id', 'tier']).doUpdateSet((eb) => ({
        name_keys: eb.ref('excluded.name_keys'),
        trigram_text: eb.ref('excluded.trigram_text'),
        tsv: eb.ref('excluded.tsv'),
        phone_digits: eb.ref('excluded.phone_digits'),
        phone_reversed: eb.ref('excluded.phone_reversed'),
        external_refs: eb.ref('excluded.external_refs'),
        location_ids: eb.ref('excluded.location_ids'),
        updated_at: eb.ref('excluded.updated_at'),
      })),
    )
    .execute();
}

/** Erasure and deletion: all tiers of the record, in the same transaction. */
export async function deleteSearchRows(tx: TenantTx, entityType: string, recordId: string): Promise<void> {
  await tx.db
    .deleteFrom('platform.search_entry')
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .execute();
}

/** A retention hold is set in the hold's own transaction; held records are excluded from every result. */
export async function setHeld(
  tx: TenantTx,
  clock: Clock,
  entityType: string,
  recordId: string,
  held: boolean,
) {
  await tx.db
    .updateTable('platform.search_entry')
    .set({ held, updated_at: clock.now() })
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .execute();
}

declare const viewerBrand: unique symbol;
/** Built only from the viewer's grants (viewerFor), so a caller cannot widen its own tiers or Locations. */
export interface Viewer {
  readonly [viewerBrand]: true;
  readonly tiers: Classification[];
  readonly locations: LocationFilter;
}

export function viewerFor(grants: Grants, locationPermission: string): Viewer {
  return {
    tiers: visibleTiers(grants),
    locations: grants.locations(locationPermission),
  } as unknown as Viewer;
}

export interface Query {
  entityType?: string;
  /** name prefix, 2+ characters */
  name?: string;
  /** phone suffix, 6+ digits */
  phoneSuffix?: string;
  limit?: number;
  /** continue after this result (the last one of the previous page) */
  after?: { entityType: string; recordId: string };
}

export class SearchQueryRejected extends Error {}

export async function findCandidates(
  tx: TenantTx,
  viewer: Viewer,
  q: Query,
): Promise<{ recordId: string; entityType: string }[]> {
  const name = q.name === undefined ? undefined : normName(q.name);
  const suffix = q.phoneSuffix === undefined ? undefined : digits(q.phoneSuffix);
  if (name === undefined && suffix === undefined) throw new SearchQueryRejected('no search term');
  if (name !== undefined && name.length < MIN_NAME_CHARS) throw new SearchQueryRejected('name too short');
  if (suffix !== undefined && suffix.length < MIN_PHONE_DIGITS)
    throw new SearchQueryRejected('phone too short');
  if (viewer.locations === 'none' || viewer.tiers.length === 0) return [];
  if (q.after && !isUuid(q.after.recordId)) throw new SearchQueryRejected('bad cursor');
  const limit = Math.min(Math.max(q.limit ?? MAX_PAGE, 1), MAX_PAGE);
  let b = tx.db
    .selectFrom('platform.search_entry')
    .select(['record_id', 'entity_type'])
    .where('tier', 'in', viewer.tiers)
    .where('held', '=', false);
  if (viewer.locations !== 'all') {
    b = b.where(sql<boolean>`location_ids && ${viewer.locations.locationIds}::uuid[]`);
  }
  if (q.entityType) b = b.where('entity_type', '=', q.entityType);
  if (q.after)
    b = b.where(sql<boolean>`(record_id, entity_type) > (${q.after.recordId}::uuid, ${q.after.entityType})`);
  if (name !== undefined) {
    const like = `${name.replace(/[\\%_]/g, '\\$&')}%`;
    b = b.where(sql<boolean>`exists (select 1 from unnest(name_keys) k where k like ${like})`);
  }
  if (suffix !== undefined) {
    const rev = [...suffix]
      .reverse()
      .join('')
      .replace(/[\\%_]/g, '\\$&');
    b = b.where(sql<boolean>`phone_reversed like ${`${rev}%`}`);
  }
  const rows = await b
    .groupBy(['record_id', 'entity_type'])
    .orderBy('record_id')
    .orderBy('entity_type')
    .limit(limit)
    .execute();
  return rows.map((r) => ({ recordId: r.record_id, entityType: r.entity_type }));
}
