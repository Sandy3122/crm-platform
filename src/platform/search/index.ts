// Search table interface (PADR-053, A7). The owning module writes search rows through this interface in
// the SAME transaction as its record change; nothing is built from events. One row per (record, tier).
// A reader passes the tiers and Location scope the enforcement point gave it; held records never come
// back from findCandidates (only from the audited findHeld). Limits: names need 2+ characters, phone
// suffixes 6+ digits, pages are at most 50 with a cursor and no totals. Search text never goes to logs.

import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid } from '../ids.ts';
import { normalizePhone } from '../locale/phone.ts';
import {
  type Classification,
  type FieldCatalogue,
  type Grants,
  type LocationFilter,
  visibleTiers,
} from '../policy/index.ts';
import { treatedContactIds } from '../relationship/index.ts';
import { detectScript, normalizeArabic, normalizeForScript } from './scripts.ts';
import { expandNameKeys, PARTICLES, resolveQueryTerm } from './variants.ts';

export const MIN_NAME_CHARS = 2;
export const MIN_PHONE_DIGITS = 6;
export const MAX_PAGE = 50;
export const SEARCH_STATEMENT_TIMEOUT_MS = 5_000;

export interface SearchRow {
  entityType: string;
  recordId: string;
  tier: Classification;
  /** raw name; expanded to variant keys automatically */
  nameKeys?: string[];
  /** free text for trigram / full-text; only fields whose `searchable` flag allows this tier */
  text?: string;
  /** E.164 from the locale component */
  phone?: string;
  /** External Reference values staff type (e.g. the Unite PIN with its clinic) */
  externalRefs?: string[];
  /** Values of searchable fields, by field id. Only a named-field filter can match them (PADR-036). */
  fieldValues?: Record<string, string>;
  locationIds?: string[];
}

const fieldValueKey = (fieldId: string, value: string) =>
  `${fieldId}=${value.normalize('NFKC').toLowerCase().trim()}`;

const digits = (s: string) => s.replace(/\D/g, '');

function normalizeNameKeys(keys: string[]): string[] {
  const all = new Set<string>();
  for (const raw of keys) {
    for (const k of expandNameKeys(raw)) all.add(k);
    const script = detectScript(raw);
    if (script === 'arabic') {
      const normalized = normalizeArabic(raw).toLowerCase();
      if (normalized.length > 0) all.add(normalized);
      const tokens = normalized.split(/\s+/).filter((t) => t.length > 0);
      for (const t of tokens) all.add(t);
    } else if (script === 'indic') {
      const normalized = raw.normalize('NFKC').trim();
      if (normalized.length > 0) all.add(normalized);
      const tokens = normalized.split(/\s+/).filter((t) => t.length > 0);
      for (const t of tokens) all.add(t);
    }
  }
  return [...all].filter((k) => k.length > 0);
}

export async function writeSearchRow(tx: TenantTx, clock: Clock, row: SearchRow): Promise<void> {
  const phone = row.phone ? digits(row.phone) : null;
  const nameKeys = normalizeNameKeys(row.nameKeys ?? []);
  const trigramText = normalizeForScript(row.text ?? '');
  const values = {
    entity_type: row.entityType,
    record_id: row.recordId,
    tier: row.tier,
    name_keys: nameKeys,
    trigram_text: trigramText,
    phone_digits: phone,
    phone_reversed: phone ? [...phone].reverse().join('') : null,
    external_refs: row.externalRefs ?? [],
    field_values: Object.entries(row.fieldValues ?? {}).map(([id, v]) => fieldValueKey(id, v)),
    location_ids: row.locationIds ?? [],
    updated_at: clock.now(),
  };
  await tx.db
    .insertInto('platform.search_entry')
    .values({
      ...values,
      tsv: sql`to_tsvector('simple', ${values.trigram_text})`,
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
        field_values: eb.ref('excluded.field_values'),
        location_ids: eb.ref('excluded.location_ids'),
        updated_at: eb.ref('excluded.updated_at'),
      })),
    )
    .execute();
}

/** Write a search row with phone normalized through the locale component. */
export async function writeSearchRowWithPhone(
  tx: TenantTx,
  clock: Clock,
  row: SearchRow & { rawPhone?: string; phoneCountry?: string },
): Promise<void> {
  let phone = row.phone;
  if (!phone && row.rawPhone && row.phoneCountry) {
    const norm = normalizePhone(row.rawPhone, row.phoneCountry);
    if (norm) phone = norm.e164;
  }
  return writeSearchRow(tx, clock, { ...row, phone });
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
export interface Viewer {
  readonly [viewerBrand]: true;
  readonly tiers: Classification[];
  readonly locations: LocationFilter;
  readonly canViewHeld: boolean;
  /**
   * The treating-doctor reach (M2-08): Contacts that the Resources linked to this Membership treat at `now`, in the
   * tiers the viewer may read for a treated Contact. null when the viewer has no treating grant of the permission.
   */
  readonly treating: { membershipId: string; now: Date; tiers: Classification[] } | null;
  /** May this viewer filter on the field? Fails closed: no catalogue, unknown or archived field, no permission. */
  readonly canFilterField: (fieldId: string) => boolean;
}

export function viewerFor(
  grants: Grants,
  locationPermission: string,
  fields?: FieldCatalogue,
  /** the caller's Membership and the platform clock's now: honoured only with a treating grant of the permission */
  treating?: { membershipId: string; now: Date },
): Viewer {
  const locations = grants.locations(locationPermission);
  // A tenant-wide grant of the field permission, or (for a Location-scoped viewer) the grant in every Location
  // the search covers: results never reveal a value the viewer could not read where the record lives.
  const canFilterField = (fieldId: string): boolean => {
    if (!fields) return false;
    if (fields.canRead(grants, fieldId)) return true;
    if (locations === 'all' || locations === 'none') return false;
    return (
      locations.locationIds.length > 0 &&
      locations.locationIds.every((l) => fields.canRead(grants, fieldId, l))
    );
  };
  return {
    tiers: visibleTiers(grants),
    locations,
    canViewHeld: grants.has('retention_hold.view'),
    treating:
      treating && grants.hasTreating(locationPermission)
        ? { ...treating, tiers: visibleTiers(grants.asTreating()) }
        : null,
    canFilterField,
  } as unknown as Viewer;
}

export interface Query {
  entityType?: string;
  /** name prefix, 2+ characters */
  name?: string;
  /** phone suffix, 6+ digits */
  phoneSuffix?: string;
  /** phone in a local format, with the Location's default country for normalization */
  rawPhone?: string;
  phoneCountry?: string;
  /** exact external ref match (e.g. PIN) */
  externalRef?: string;
  /** named field filter — if the viewer cannot read this field, 403 */
  namedFieldFilter?: { fieldId: string; value: string };
  limit?: number;
  after?: { entityType: string; recordId: string };
}

export class SearchQueryRejected extends Error {}

/** The query's name tokens; every one must match a stored key as a prefix (S17-30: AND, not OR). */
function queryNameTokens(name: string): string[] {
  const script = detectScript(name);
  const split = (s: string) => s.split(/\s+/).filter((t) => t.length > 0);
  if (script === 'arabic') return split(normalizeArabic(name).toLowerCase());
  if (script === 'indic') return split(name.normalize('NFKC').trim());
  return resolveQueryTerm(name);
}

function nameCondition(name: string) {
  const tokens = queryNameTokens(name);
  if (tokens.length === 0) throw new SearchQueryRejected('no name word'); // e.g. only hyphens
  const conditions = tokens.map((term) => {
    const like = `${term.replace(/[\\%_]/g, '\\$&')}%`;
    return sql<boolean>`exists (select 1 from unnest(name_keys) k where k like ${like})`;
  });
  return sql<boolean>`(${sql.join(conditions, sql` and `)})`;
}

export async function findCandidates(
  tx: TenantTx,
  viewer: Viewer,
  q: Query,
): Promise<{ recordId: string; entityType: string }[]> {
  const name = q.name === undefined ? undefined : q.name.normalize('NFKC').toLowerCase().trim();
  let suffix = q.phoneSuffix === undefined ? undefined : digits(q.phoneSuffix);
  if (!suffix && q.rawPhone && q.phoneCountry) {
    const norm = normalizePhone(q.rawPhone, q.phoneCountry);
    if (norm) suffix = digits(norm.e164);
  }
  const hasName = name !== undefined && name.length > 0;
  const hasSuffix = suffix !== undefined && suffix.length > 0;
  const hasRef = q.externalRef !== undefined && q.externalRef.length > 0;
  const filter = q.namedFieldFilter;
  // A filter on a field the viewer cannot read is 403, never silently dropped (PADR-036); checked before anything runs.
  if (filter && !viewer.canFilterField(filter.fieldId)) {
    throw new ProblemError('filter_not_permitted', {
      errors: [{ field: filter.fieldId, code: 'not_permitted' }],
    });
  }
  const hasFilter = filter !== undefined && filter.value.trim().length > 0;
  if (!hasName && !hasSuffix && !hasRef && !hasFilter) throw new SearchQueryRejected('no search term');
  if (hasName && (name as string).length < MIN_NAME_CHARS) throw new SearchQueryRejected('name too short');
  if (hasSuffix && (suffix as string).length < MIN_PHONE_DIGITS)
    throw new SearchQueryRejected('phone too short');
  if ((viewer.locations === 'none' && !viewer.treating) || viewer.tiers.length === 0) return [];
  if (q.after && !isUuid(q.after.recordId)) throw new SearchQueryRejected('bad cursor');
  const limit = Math.min(Math.max(q.limit ?? MAX_PAGE, 1), MAX_PAGE);

  await tx.db.executeQuery(
    sql`set local statement_timeout = ${sql.raw(String(SEARCH_STATEMENT_TIMEOUT_MS))}`.compile(tx.db),
  );

  let b = tx.db
    .selectFrom('platform.search_entry')
    .select(['record_id', 'entity_type'])
    .where('held', '=', false);
  // The viewer's reach, inside the statement: a row is a candidate through a Location the viewer covers, or - for a
  // Contact row only - through a valid relationship with a Resource linked to the viewer's Membership (M2-08). Each
  // door has its own tiers. A viewer with no door gets nothing.
  const throughLocations =
    viewer.locations === 'none'
      ? sql<boolean>`false`
      : viewer.locations === 'all'
        ? sql<boolean>`tier in (${sql.join(viewer.tiers)})`
        : sql<boolean>`(tier in (${sql.join(viewer.tiers)}) and location_ids && ${viewer.locations.locationIds}::uuid[])`;
  const throughTreating = viewer.treating
    ? sql<boolean>`(entity_type = 'contact' and tier in (${sql.join(viewer.treating.tiers)})
        and record_id in (${treatedContactIds(tx, viewer.treating.membershipId, viewer.treating.now)}))`
    : sql<boolean>`false`;
  b = b.where(sql<boolean>`(${throughLocations} or ${throughTreating})`);
  if (q.entityType) b = b.where('entity_type', '=', q.entityType);
  if (q.after)
    b = b.where(sql<boolean>`(record_id, entity_type) > (${q.after.recordId}::uuid, ${q.after.entityType})`);
  if (hasName) b = b.where(nameCondition(name as string));
  if (hasSuffix) {
    const rev = [...(suffix as string)]
      .reverse()
      .join('')
      .replace(/[\\%_]/g, '\\$&');
    b = b.where(sql<boolean>`phone_reversed like ${`${rev}%`}`);
  }
  if (hasRef) {
    b = b.where(sql<boolean>`${q.externalRef as string} = any(external_refs)`);
  }
  if (filter && hasFilter) {
    b = b.where(sql<boolean>`${fieldValueKey(filter.fieldId, filter.value)} = any(field_values)`);
  }
  const rows = await b
    .groupBy(['record_id', 'entity_type'])
    .orderBy('record_id')
    .orderBy('entity_type')
    .limit(limit)
    .execute();
  return rows.map((r) => ({ recordId: r.record_id, entityType: r.entity_type }));
}

/** Audited held-records search, only for retention_hold.view holders. */
/** Who is searching held records; recorded in the audit log with the result count, never the search text. */
export interface HeldSearchActor {
  actorId: string;
  correlationId: string;
}

export async function findHeld(
  tx: TenantTx,
  viewer: Viewer,
  q: Pick<Query, 'name' | 'entityType' | 'limit' | 'after'>,
  actor: HeldSearchActor,
): Promise<{ recordId: string; entityType: string }[]> {
  if (!viewer.canViewHeld) {
    throw new ProblemError('forbidden', { detail: 'retention_hold.view required' });
  }
  if (viewer.locations === 'none' || viewer.tiers.length === 0) return [];
  const name = q.name === undefined ? undefined : q.name.normalize('NFKC').toLowerCase().trim();
  if (name === undefined || name.length < MIN_NAME_CHARS) throw new SearchQueryRejected('name too short');
  if (q.after && !isUuid(q.after.recordId)) throw new SearchQueryRejected('bad cursor');
  const limit = Math.min(Math.max(q.limit ?? MAX_PAGE, 1), MAX_PAGE);

  await tx.db.executeQuery(
    sql`set local statement_timeout = ${sql.raw(String(SEARCH_STATEMENT_TIMEOUT_MS))}`.compile(tx.db),
  );

  let b = tx.db
    .selectFrom('platform.search_entry')
    .select(['record_id', 'entity_type'])
    .where('tier', 'in', viewer.tiers)
    .where('held', '=', true)
    .where(nameCondition(name));
  if (viewer.locations !== 'all') {
    b = b.where(sql<boolean>`location_ids && ${viewer.locations.locationIds}::uuid[]`);
  }
  if (q.entityType) b = b.where('entity_type', '=', q.entityType);
  if (q.after)
    b = b.where(sql<boolean>`(record_id, entity_type) > (${q.after.recordId}::uuid, ${q.after.entityType})`);
  const rows = await b
    .groupBy(['record_id', 'entity_type'])
    .orderBy('record_id')
    .orderBy('entity_type')
    .limit(limit)
    .execute();
  // Same transaction as the read: if the caller rolls back, the audit row goes too; if the audit fails, no result.
  await audit(tx, {
    actorType: 'membership',
    actorId: actor.actorId,
    action: 'search.held_read',
    entityType: q.entityType,
    correlationId: actor.correlationId,
    data: { results: rows.length },
  });
  return rows.map((r) => ({ recordId: r.record_id, entityType: r.entity_type }));
}

/**
 * Erasure name sweep: find records whose name_keys mention any of the given names.
 * Returns record IDs for a review list (retention.manage holders review, never automatic edits).
 */
export async function nameSweep(
  tx: TenantTx,
  viewer: Viewer,
  names: string[],
  limit = MAX_PAGE,
): Promise<{ recordId: string; entityType: string }[]> {
  if (!viewer.canViewHeld) {
    throw new ProblemError('forbidden', { detail: 'retention_hold.view required' });
  }
  if (viewer.locations === 'none' || viewer.tiers.length === 0) return [];
  if (names.length === 0) return [];
  const allTerms = new Set<string>();
  for (const n of names) {
    for (const k of expandNameKeys(n)) allTerms.add(k);
  }
  const conditions = [...allTerms]
    .filter((t) => t.length >= MIN_NAME_CHARS && !PARTICLES.has(t)) // "al" alone would list most records
    .map((term) => {
      const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
      return sql<boolean>`exists (select 1 from unnest(name_keys) k where k like ${like})`;
    });
  if (conditions.length === 0) return [];

  await tx.db.executeQuery(
    sql`set local statement_timeout = ${sql.raw(String(SEARCH_STATEMENT_TIMEOUT_MS))}`.compile(tx.db),
  );

  let b = tx.db
    .selectFrom('platform.search_entry')
    .select(['record_id', 'entity_type'])
    .where('tier', 'in', viewer.tiers)
    .where(sql<boolean>`(${sql.join(conditions, sql` or `)})`);
  if (viewer.locations !== 'all') {
    b = b.where(sql<boolean>`location_ids && ${viewer.locations.locationIds}::uuid[]`);
  }
  const cap = Math.min(Math.max(limit, 1), MAX_PAGE);
  const rows = await b.groupBy(['record_id', 'entity_type']).orderBy('record_id').limit(cap).execute();
  return rows.map((r) => ({ recordId: r.record_id, entityType: r.entity_type }));
}

/** Assert that a named-field filter is permitted for this viewer (403 filter_not_permitted). */
export function assertFilterPermitted(
  grants: Grants,
  fieldId: string,
  fieldPermission: string | undefined,
): void {
  if (!fieldPermission || !grants.has(fieldPermission)) {
    throw new ProblemError('filter_not_permitted', {
      errors: [{ field: fieldId, code: 'not_permitted' }],
    });
  }
}

export { detectScript, normalizeArabic, normalizeForScript } from './scripts.ts';
export { expandNameKeys } from './variants.ts';
