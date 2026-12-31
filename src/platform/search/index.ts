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
  ALL_TIERS,
  type Classification,
  type FieldCatalogue,
  type Grants,
  type LocationFilter,
  visibleTiers,
} from '../policy/index.ts';
import { treatedContactIds } from '../relationship/index.ts';
import { INDEX_VERSION, READABLE_INDEX_VERSIONS } from './packs.ts';
import { normalizeArabic, normalizeForScript, scriptRuns } from './scripts.ts';
import type { SearchQueryKind, SearchTelemetry } from './telemetry.ts';
import { expandNameKeys, PARTICLES, resolveQueryTerm } from './variants.ts';

export const MIN_NAME_CHARS = 2;
export const MIN_PHONE_DIGITS = 6;
export const MAX_PAGE = 50;
export const SEARCH_STATEMENT_TIMEOUT_MS = 5_000;
/**
 * Typo tolerance (M8-03, PADR-053 "thresholds set by measurement"): a name word of at least TYPO_MIN_CHARS letters also
 * matches a stored word whose pg_trgm word similarity is at least TYPO_THRESHOLD. The values are checked by the typo
 * tests in test/search-ranking.test.ts (misspellings that must be found, different names that must not); the results
 * are in docs/build/TASKS-M8.md (M8-03). Exact keys always rank above prefixes, and prefixes above similar spellings.
 */
export const TYPO_MIN_CHARS = 5;
// measured 2026-11-16 (TASKS-M8 M8-03): misspellings score 0.50-0.90, different names up to 0.50 (ashok/asha, and a
// longer word holding a shorter one: stalehold/stale). 0.6 shows no different name in the measured sets and misses
// three short-word misspellings (fatma/fatima, rashida/rasheida, priyanka/prianka), kept as known misses in the tests.
export const TYPO_THRESHOLD = 0.6;
/** Rank of one query word: an exact stored key, a prefix of one, or (below 2) the similarity of a misspelling. */
const RANK_EXACT = 3;
const RANK_PREFIX = 2;

/** The field-values key a Lead row carries for its Contact's Location (`contact_location=<id>`, or `=none`). */
export const CONTACT_LOCATION = 'contact_location';
/**
 * The field-values key of a row whose hold is another record's (M8 gap 3): a Lead row carries `held_by=contact:<id>`,
 * and `setHeld` on that Contact sets the Lead row's flag in the same statement. Like CONTACT_LOCATION it is no custom
 * field id, so a named-field filter can never reach it (the catalogue check fails closed first).
 */
export const HELD_BY = 'held_by';
export const heldByKey = (entityType: string, recordId: string) =>
  `${HELD_BY}=${entityType}:${recordId.toLowerCase()}`;
/**
 * The entity types whose rows follow another type's hold (isolation review M8 gap 3, medium): `setHeld` looks for
 * followers only among these types, so the (tenant, entity type) index narrows the statement instead of a scan of every
 * search row of the tenant. A type that writes `heldBy` must be named here.
 */
const HELD_FOLLOWERS: Readonly<Record<string, readonly string[]>> = { contact: ['inquiry'] };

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
  /**
   * The row's held flag, written on insert and on update (M8 gap 3). Left out, a new row takes the flag of the record's
   * other rows and an update keeps it (a Contact's own rows: the hold is set by `setHeld`).
   */
  held?: boolean;
  /** the record whose retention hold this row follows (a Lead: its Contact); `setHeld` on it moves this row too */
  heldBy?: { entityType: string; recordId: string };
}

const fieldValueKey = (fieldId: string, value: string) =>
  `${fieldId}=${value.normalize('NFKC').toLowerCase().trim()}`;

const digits = (s: string) => s.replace(/\D/g, '');

/**
 * The stored name keys. The whole name is expanded as before; each script run then adds the keys of its own pack (M8 gap
 * 7): a Latin run its variant keys, an Arabic run its normalised letters, an Indic run its NFKC form, each whole and per
 * word. A single-script name is one run, so its keys are what they always were; a mixed name ("Mohammed محمد") is
 * found by either part written in its own script.
 */
function normalizeNameKeys(keys: string[]): string[] {
  const all = new Set<string>();
  const addWords = (normalized: string) => {
    if (normalized.length > 0) all.add(normalized);
    for (const t of normalized.split(/\s+/)) if (t.length > 0) all.add(t);
  };
  for (const raw of keys) {
    for (const k of expandNameKeys(raw)) all.add(k);
    const runs = scriptRuns(raw.normalize('NFKC'));
    for (const run of runs) {
      if (run.script === 'arabic') addWords(normalizeArabic(run.text).toLowerCase());
      else if (run.script === 'indic') addWords(run.text.normalize('NFKC').trim());
      // a Latin run of a mixed name gets its own variant keys (the whole name's expansion already covers a Latin name)
      else if (runs.length > 1) for (const k of expandNameKeys(run.text)) all.add(k);
    }
  }
  return [...all].filter((k) => k.length > 0);
}

export async function writeSearchRow(tx: TenantTx, clock: Clock, row: SearchRow): Promise<void> {
  // a follower setHeld would never look for is a row whose hold never moves: refuse it at once
  if (row.heldBy && !(HELD_FOLLOWERS[row.heldBy.entityType] ?? []).includes(row.entityType)) {
    throw new Error(`search: ${row.entityType} rows do not follow ${row.heldBy.entityType} holds`);
  }
  const phone = row.phone ? digits(row.phone) : null;
  const nameKeys = normalizeNameKeys(row.nameKeys ?? []);
  const trigramText = normalizeForScript(row.text ?? '');
  const values = {
    entity_type: row.entityType,
    record_id: row.recordId,
    tier: row.tier,
    name_keys: nameKeys,
    name_text: nameKeys.join(' '),
    index_version: INDEX_VERSION,
    trigram_text: trigramText,
    phone_digits: phone,
    phone_reversed: phone ? [...phone].reverse().join('') : null,
    external_refs: row.externalRefs ?? [],
    field_values: [
      ...Object.entries(row.fieldValues ?? {}).map(([id, v]) => fieldValueKey(id, v)),
      ...(row.heldBy ? [heldByKey(row.heldBy.entityType, row.heldBy.recordId)] : []),
    ],
    location_ids: row.locationIds ?? [],
    updated_at: clock.now(),
  };
  await tx.db
    .insertInto('platform.search_entry')
    .values({
      ...values,
      tsv: sql`to_tsvector('simple', ${values.trigram_text})`,
      held:
        row.held !== undefined
          ? row.held
          : sql<boolean>`coalesce((select bool_or(h.held) from platform.search_entry h where h.entity_type = ${row.entityType} and h.record_id = ${row.recordId}), false)`,
    })
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'entity_type', 'record_id', 'tier']).doUpdateSet((eb) => ({
        name_keys: eb.ref('excluded.name_keys'),
        name_text: eb.ref('excluded.name_text'),
        index_version: eb.ref('excluded.index_version'),
        trigram_text: eb.ref('excluded.trigram_text'),
        tsv: eb.ref('excluded.tsv'),
        phone_digits: eb.ref('excluded.phone_digits'),
        phone_reversed: eb.ref('excluded.phone_reversed'),
        external_refs: eb.ref('excluded.external_refs'),
        field_values: eb.ref('excluded.field_values'),
        location_ids: eb.ref('excluded.location_ids'),
        updated_at: eb.ref('excluded.updated_at'),
        ...(row.held !== undefined ? { held: eb.ref('excluded.held') } : {}),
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

/** One tier's row of a record (the record no longer has searchable content of that tier). */
export async function deleteSearchTier(
  tx: TenantTx,
  entityType: string,
  recordId: string,
  tier: Classification,
): Promise<void> {
  await tx.db
    .deleteFrom('platform.search_entry')
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .where('tier', '=', tier)
    .execute();
}

/**
 * A Location's records moved to another one (M15-DEL1, PADR-107: "move and delete"): every search row that names the old
 * Location names the replacement instead, in the moving transaction, both in its Location list and in a Lead's
 * `contact_location` key. Only ids change; the rows keep matching what they matched.
 */
export async function replaceSearchLocation(
  tx: TenantTx,
  clock: Clock,
  fromLocationId: string,
  toLocationId: string,
): Promise<void> {
  const from = fromLocationId.toLowerCase();
  const to = toLocationId.toLowerCase();
  await sql`
    update platform.search_entry
       set location_ids = (select coalesce(array_agg(distinct x), '{}') from unnest(array_replace(location_ids, ${from}::uuid, ${to}::uuid)) x),
           field_values = (select coalesce(array_agg(distinct y), '{}')
                             from unnest(array_replace(field_values, ${`${CONTACT_LOCATION}=${from}`}, ${`${CONTACT_LOCATION}=${to}`})) y),
           updated_at = ${clock.now()}
     where location_ids @> array[${from}::uuid]
        or field_values @> array[${`${CONTACT_LOCATION}=${from}`}]::text[]`.execute(tx.db);
}

/**
 * Mark every row of an entity type stale (M8-06): a field definition changed what is searchable (today: archived; the
 * API cannot change the flag, the classification or the permission of a definition). A stale row stops matching free
 * text and field filters at once (findCandidates reads those only from rows of the build's index version) and keeps
 * matching by name, phone and reference; the owning module's rebuild rewrites it, found by the worker's hourly check.
 */
export async function markSearchStale(tx: TenantTx, entityType: string): Promise<void> {
  await tx.db
    .updateTable('platform.search_entry')
    .set({ index_version: '' })
    .where('entity_type', '=', entityType)
    .execute();
}

/**
 * A retention hold is set in the hold's own transaction; held records are excluded from every result. The rows that
 * follow this record's hold (`heldBy`, a Lead's row for its Contact: M8 gap 3) move with it in the same transaction, so
 * a held Contact's Leads are left out by the row itself and come back when the hold is released. Only their flag
 * changes: their `updated_at` says when their content was written, and a rebuild reads it to find a row older than its
 * Contact (a Contact re-indexed after a rename must not make its Leads' old-name rows look fresh).
 *
 * The followers are looked for only when the record's own flag actually changed (a hold placed or released), and only
 * among the follower types (HELD_FOLLOWERS): every re-index of a Contact calls this with an unchanged flag, and must not
 * read the Lead rows of the whole tenant each time (isolation review, medium). A follower that drifted while its
 * record's flag stood still is put right by the owning module's rebuild, which compares the flag with the hold.
 */
export async function setHeld(
  tx: TenantTx,
  clock: Clock,
  entityType: string,
  recordId: string,
  held: boolean,
) {
  const changed = await tx.db
    .updateTable('platform.search_entry')
    .set({ held, updated_at: clock.now() })
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .where('held', '!=', held)
    .executeTakeFirst();
  const followers = HELD_FOLLOWERS[entityType] ?? [];
  if (Number(changed.numUpdatedRows) === 0 || followers.length === 0) return;
  await tx.db
    .updateTable('platform.search_entry')
    .set({ held })
    .where('entity_type', 'in', followers)
    .where(sql<boolean>`field_values @> array[${heldByKey(entityType, recordId)}]::text[]`)
    .where('held', '!=', held)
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
  readonly treating: {
    membershipId: string;
    now: Date;
    tiers: Classification[];
    textPermissions: string[];
  } | null;
  /** May this viewer filter on the field? Fails closed: no catalogue, unknown or archived field, no permission. */
  readonly canFilterField: (fieldId: string) => boolean;
  /** The same for the treating door: the field must be readable with the treating grants (asTreating). */
  readonly canFilterFieldTreating: (fieldId: string) => boolean;
  /** The tier permissions held tenant-wide: a free-text word stored under one of them may match (M8-06 review H1). */
  readonly textPermissions: string[];
}

/**
 * The visibility permissions a free-text word of a sensitive or health field is stored under (M8-06 review H1): the
 * health tier opens to `health_data.view` OR `clinical_record.view`, so the tier alone cannot tell which of the two may
 * read a field. Each word of such a field is stored as `~<permission>~<word>`; a viewer matches it only while holding
 * that permission tenant-wide (the record read path's rule, `canRead` without a Location). A query word never contains
 * `~` (words are split on punctuation), so it can match neither a tag nor a tagged word by accident.
 */
export const TEXT_PERMISSIONS = ['sensitive_data.view', 'health_data.view', 'clinical_record.view'] as const;

/** Free text of a field read under `permission` (null: no permission of its own), as the search row stores it. */
export function protectedText(permission: string | null, text: string): string {
  if (permission === null) return text;
  return text
    .split(/\s+/)
    .filter((w) => w.length > 0)
    .map((w) => `~${permission}~${w}`)
    .join(' ');
}

const textPermissionsOf = (grants: Grants) => TEXT_PERMISSIONS.filter((p) => grants.has(p));

export function viewerFor(
  grants: Grants,
  locationPermission: string,
  fields?: FieldCatalogue,
  /** the caller's Membership and the platform clock's now: honoured only with a treating grant of the permission */
  treating?: { membershipId: string; now: Date },
): Viewer {
  const locations = grants.locations(locationPermission);
  // Exactly the record read path's rule (M8-06 review H2): GET shows a custom field only with a tenant-wide grant of its
  // permission (`canRead` without a Location), so the filter asks the same; a Location-scoped grant of the field
  // permission is not enough. The treating door asks the treating grants, as the read of a treated Contact does.
  const canFilterField = (fieldId: string): boolean => !!fields && fields.canRead(grants, fieldId);
  const treatingGrants = grants.asTreating();
  const canFilterFieldTreating = (fieldId: string): boolean =>
    !!fields && fields.canRead(treatingGrants, fieldId);
  return {
    tiers: visibleTiers(grants),
    locations,
    canViewHeld: grants.has('retention_hold.view'),
    treating:
      treating && grants.hasTreating(locationPermission)
        ? {
            ...treating,
            tiers: visibleTiers(treatingGrants),
            textPermissions: textPermissionsOf(treatingGrants),
          }
        : null,
    canFilterField,
    canFilterFieldTreating,
    textPermissions: textPermissionsOf(grants),
  } as unknown as Viewer;
}

/**
 * The viewer of the held-records search (M8 gap 5): the record reach of `locationPermission` cut down to the Locations
 * where the caller also holds `retention_hold.view` - the same per-Location rule a single held record's read applies
 * (`grants.has('retention_hold.view', locationId)`). A Contact without a Location needs both tenant-wide. Held reach is
 * open when the permission is held in any scope; the query then stays inside the cut-down Locations.
 */
export function heldViewerFor(grants: Grants, locationPermission: string): Viewer {
  const base = viewerFor(grants, locationPermission);
  const hold = grants.locations('retention_hold.view');
  const reach = base.locations;
  let locations: LocationFilter;
  if (hold === 'none' || reach === 'none') locations = 'none';
  else if (hold === 'all') locations = reach;
  else if (reach === 'all') locations = hold;
  else {
    const ids = reach.locationIds.filter((id) => hold.locationIds.includes(id));
    locations = ids.length > 0 ? { locationIds: ids } : 'none';
  }
  return { ...base, locations, canViewHeld: hold !== 'none', treating: null } as Viewer;
}

/**
 * The viewer of a tenant-wide entity type (M8-09): a Company has no Location, and the Company list lets every holder of
 * the permission in any scope see every Company. A Location-scoped viewer would never match a row without Locations,
 * so the reach is all or nothing here; tiers and held come from the grants as for every viewer.
 */
export function tenantWideViewer(grants: Grants, permission: string): Viewer {
  const viewer: Omit<Viewer, typeof viewerBrand> = {
    tiers: visibleTiers(grants),
    locations: grants.hasAny(permission) ? 'all' : 'none',
    canViewHeld: grants.has('retention_hold.view'),
    treating: null,
    canFilterField: () => false,
    canFilterFieldTreating: () => false,
    textPermissions: [],
  };
  return viewer as Viewer;
}

/**
 * For a module's rebuild query (M8-09): does the record in `idColumn` need its search rows rewritten? A live record
 * needs one when it has no row of this build's index version (or, with `sinceColumn`, none written at or after that
 * time: a Lead's row carries its Contact's name, so a newer Contact means a stale row); a record that is not live needs
 * one when any row is left. A record that rightly has no row never counts, so the hourly check finds nothing to do.
 */
export function searchRowsStale(
  entityType: string,
  idColumn: string,
  live: ReturnType<typeof sql<boolean>>,
  sinceColumn?: string,
) {
  const id = sql.ref(idColumn);
  const fresh = sinceColumn ? sql<boolean>`s.updated_at >= ${sql.ref(sinceColumn)}` : sql<boolean>`true`;
  return sql<boolean>`(case when ${live}
    then not exists (select 1 from platform.search_entry s where s.entity_type = ${entityType} and s.record_id = ${id}
                     and s.index_version = ${INDEX_VERSION} and ${fresh})
    else exists (select 1 from platform.search_entry s where s.entity_type = ${entityType} and s.record_id = ${id})
    end)`;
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
  /**
   * More default countries to read `rawPhone` with (M8-05): the phone countries of the tenant's Locations. A number
   * that reads as a valid full number in any of them is matched exactly; the digits as typed also match as last digits.
   */
  phoneCountries?: string[];
  /** exact external ref match (e.g. PIN) */
  externalRef?: string;
  /**
   * Words of searchable free text (M8-06): each word, 2+ characters, must start a word of the text of a row the viewer
   * may read. Text of a tier the viewer does not hold is never matched, counted or ranked (PADR-036).
   */
  text?: string;
  /**
   * A second Location reach a row must also meet (isolation audit H1): a Lead row carries its Contact's Location as
   * `contact_location=<id>` (or `=none`) and the caller must hold `contacts.view` there as well as `inquiries.view` at
   * the Lead's own Location. 'all' adds nothing; 'none' finds nothing.
   */
  alsoContactIn?: LocationFilter;
  /** named field filter — if the viewer cannot read this field, 403 */
  namedFieldFilter?: { fieldId: string; value: string };
  limit?: number;
  /** the last candidate of the previous page; `score` is its rank (0 when the query has no name) */
  after?: { entityType: string; recordId: string; score?: number };
}

/** A candidate with its rank: higher first, then by record id (the keyset the cursor carries). */
export interface Candidate {
  recordId: string;
  entityType: string;
  score: number;
}

export class SearchQueryRejected extends Error {}

/**
 * The query's name tokens; every one must match a stored key as a prefix (S17-30: AND, not OR). Each script run is read
 * with its own pack (M8 gap 7): "Muhammad محمد" asks for the Latin variant key and the normalised Arabic word. A
 * single-script query is one run and reads exactly as before.
 */
function queryNameTokens(name: string): string[] {
  const split = (s: string) => s.split(/\s+/).filter((t) => t.length > 0);
  return scriptRuns(name).flatMap((run) => {
    if (run.script === 'arabic') return split(normalizeArabic(run.text).toLowerCase());
    if (run.script === 'indic') return split(run.text.normalize('NFKC').trim());
    return resolveQueryTerm(run.text);
  });
}

const likeEscape = (term: string) => term.replace(/[\\%_]/g, '\\$&');

/** Free text and field filters read rows of the current and the previous engine version (READABLE_INDEX_VERSIONS). */
const readableVersion = sql<boolean>`index_version in (${sql.join([...READABLE_INDEX_VERSIONS])})`;

/** Prefix match of one word against the stored keys (the S17-30 rule: every query word must match). */
const prefixOf = (term: string) =>
  sql<boolean>`exists (select 1 from unnest(name_keys) k where k like ${`${likeEscape(term)}%`})`;

function nameCondition(name: string) {
  const tokens = queryNameTokens(name);
  if (tokens.length === 0) throw new SearchQueryRejected('no name word'); // e.g. only hyphens
  return sql<boolean>`(${sql.join(tokens.map(prefixOf), sql` and `)})`;
}

/**
 * The ranked name match of findCandidates (M8-03). Under row-level security PostgreSQL cannot use an index for LIKE,
 * array containment or trigram operators (they are not leakproof), so the cost is per row of the tenant: stage 1 keeps
 * every per-row test cheap, and the costly similarity runs only when stage 1 cannot fill the page.
 *   stage 1: every word is a prefix of a stored word (`' ' || name_text like '% word%'`); rank per word: exact key 3,
 *            prefix 2. A stage-1 rank is therefore at least 2 per word.
 *   stage 2: the rest, where some word only matches as a similar spelling (`word <% name_text`, from TYPO_MIN_CHARS
 *            letters); a word written right ranks 1, a similar spelling its similarity (below 1), so every stage-2 rank
 *            is at most 1 per word, below the stage-1 floor of 2 per word.
 * One cursor (rank, id) orders both stages: its rank says which stage to resume in.
 */
/**
 * A similar spelling of one word, cheapest test first: the similarity runs only on rows that share at least one
 * three-letter piece with the word (a plain LIKE; a stored word with a word similarity of 0.6 or more always shares
 * several). `case` fixes the order: PostgreSQL would otherwise be free to run the similarity first.
 */
function similarSpelling(term: string) {
  const letters = [...term];
  const pieces = new Set<string>();
  for (let i = 0; i + 3 <= letters.length; i++) pieces.add(letters.slice(i, i + 3).join(''));
  const anyPiece = sql.join(
    [...pieces].map((p) => sql<boolean>`name_text like ${`%${likeEscape(p)}%`}`),
    sql` or `,
  );
  // A stored word that is a shorter form of the query word (Khalid for "khalida", Samir for "samira", Rashid for
  // "rashida") is a different person, not a misspelling: such a row is never a typo match (independent review M4,
  // patient safety: masculine and feminine Arabic names score 0.67-0.86). The query word's own proper prefixes of
  // 3+ letters are checked as whole stored words.
  const shorter = letters
    .slice(0, -1)
    .map((_, i) => letters.slice(0, i + 1).join(''))
    .filter((p) => [...p].length >= 3);
  const shorterForm =
    shorter.length === 0
      ? sql<boolean>`false`
      : sql<boolean>`(${sql.join(
          shorter.map((p) => sql<boolean>`((' ' || name_text || ' ') like ${`% ${likeEscape(p)} %`})`),
          sql` or `,
        )})`;
  return sql<boolean>`(case when (${anyPiece}) and not ${shorterForm}
    then platform.word_similar(${term}, name_text) else false end)`;
}

function nameStages(name: string) {
  const tokens = queryNameTokens(name);
  if (tokens.length === 0) throw new SearchQueryRejected('no name word');
  const prefix = (term: string) => sql<boolean>`((' ' || name_text) like ${`% ${likeEscape(term)}%`})`;
  const exact = (term: string) => sql<boolean>`(name_keys @> array[${term}]::text[])`;
  const typoAble = tokens.filter((t) => [...t].length >= TYPO_MIN_CHARS);
  const allPrefix = sql<boolean>`(${sql.join(tokens.map(prefix), sql` and `)})`;
  const stage1 = {
    where: allPrefix,
    rank: sql<number>`(${sql.join(
      tokens.map(
        (t) =>
          sql<number>`(case when ${exact(t)} then ${sql.raw(String(RANK_EXACT))} else ${sql.raw(String(RANK_PREFIX))} end)`,
      ),
      sql` + `,
    )})::numeric`,
  };
  const stage2 =
    typoAble.length === 0
      ? undefined
      : {
          where: sql<boolean>`(not ${allPrefix} and ${sql.join(
            tokens.map((t) =>
              typoAble.includes(t) ? sql<boolean>`(${prefix(t)} or ${similarSpelling(t)})` : prefix(t),
            ),
            sql` and `,
          )})`,
          rank: sql<number>`round((${sql.join(
            tokens.map(
              (t) =>
                // every word ranks at most 1 here (a word written right 1, a similar spelling its similarity below
                // 1), so a stage-2 rank stays below the stage-1 floor of 2 per word and one cursor orders both stages
                // (independent review H2: an exact word scoring 3 here broke paging for queries of 3+ words)
                sql<number>`(case when ${prefix(t)} then 1 else platform.word_similarity(${t}, name_text) end)`,
            ),
            sql` + `,
          )})::numeric, 4)`,
        };
  return { stage1, stage2, floor: RANK_PREFIX * tokens.length };
}

/** The kind a query is counted under in the telemetry (one per query, by its leading term). */
export function queryKindOf(q: Query): SearchQueryKind {
  if (q.name !== undefined && q.name.trim().length > 0) return 'name';
  if ((q.phoneSuffix ?? '').length > 0 || (q.rawPhone ?? '').length > 0) return 'phone';
  if ((q.externalRef ?? '').length > 0) return 'ref';
  if (q.text !== undefined && q.text.trim().length > 0) return 'text';
  return 'filter';
}

/**
 * The one candidate query (M8-03, M8-06), measured when the caller passes the search telemetry (M8-08): the latency,
 * a statement timeout and the result-count range per query kind. A refused query (too short, no term, a hidden
 * filter) never ran and is not measured. Nothing of the query's text reaches the telemetry.
 */
export async function findCandidates(
  tx: TenantTx,
  viewer: Viewer,
  q: Query,
  observe?: { telemetry: SearchTelemetry; kind?: 'suggest' },
): Promise<Candidate[]> {
  if (!observe) return runCandidateQuery(tx, viewer, q);
  const { telemetry } = observe;
  const kind: SearchQueryKind = observe.kind ?? queryKindOf(q);
  const started = telemetry.clock.now().getTime();
  const elapsed = () => telemetry.clock.now().getTime() - started;
  try {
    const found = await runCandidateQuery(tx, viewer, q);
    telemetry.done(kind, elapsed(), found.length);
    return found;
  } catch (e) {
    if (e instanceof SearchQueryRejected || e instanceof ProblemError) throw e;
    telemetry.failed(
      kind,
      elapsed(),
      (e as { code?: unknown } | null)?.code === '57014' ? 'timeout' : 'error',
    );
    throw e;
  }
}

async function runCandidateQuery(tx: TenantTx, viewer: Viewer, q: Query): Promise<Candidate[]> {
  const name = q.name === undefined ? undefined : q.name.normalize('NFKC').toLowerCase().trim();
  const suffix = q.phoneSuffix === undefined ? undefined : digits(q.phoneSuffix);
  // a phone typed in a local or international format ("050 123 4567", "+971 50 123 4567", "0091 98...") is read with
  // each default country it may belong to; every valid reading is matched as the full number
  const fullPhones = new Set<string>();
  if (q.rawPhone) {
    for (const country of new Set([q.phoneCountry, ...(q.phoneCountries ?? [])])) {
      const norm = country === undefined ? null : normalizePhone(q.rawPhone, country);
      if (norm) fullPhones.add(digits(norm.e164));
    }
    if (q.rawPhone.trim().startsWith('+')) {
      const norm = normalizePhone(q.rawPhone, '');
      if (norm) fullPhones.add(digits(norm.e164));
    }
  }
  const hasName = name !== undefined && name.length > 0;
  const hasSuffix = suffix !== undefined && suffix.length > 0;
  const hasFull = fullPhones.size > 0;
  const hasRef = q.externalRef !== undefined && q.externalRef.length > 0;
  const filter = q.namedFieldFilter;
  // A filter on a field the viewer cannot read is 403, never silently dropped (PADR-036); checked before anything runs.
  const filterThroughLocations = !filter || viewer.canFilterField(filter.fieldId);
  const filterThroughTreating =
    !filter || (viewer.treating !== null && viewer.canFilterFieldTreating(filter.fieldId));
  if (filter && !filterThroughLocations && !filterThroughTreating) {
    throw new ProblemError('filter_not_permitted', {
      errors: [{ field: filter.fieldId, code: 'not_permitted' }],
    });
  }
  const hasFilter = filter !== undefined && filter.value.trim().length > 0;
  const textWords =
    q.text === undefined
      ? []
      : [
          ...new Set(
            normalizeForScript(q.text)
              .split(/[\s\p{P}]+/u)
              .filter((w) => w.length > 0),
          ),
        ];
  const hasText = textWords.length > 0;
  if (hasText && textWords.some((w) => [...w].length < MIN_NAME_CHARS))
    throw new SearchQueryRejected('text too short');
  if (!hasName && !hasSuffix && !hasFull && !hasRef && !hasFilter && !hasText)
    throw new SearchQueryRejected('no search term');
  if (hasName && (name as string).length < MIN_NAME_CHARS) throw new SearchQueryRejected('name too short');
  if (hasSuffix && !hasFull && (suffix as string).length < MIN_PHONE_DIGITS)
    throw new SearchQueryRejected('phone too short');
  if ((viewer.locations === 'none' && !viewer.treating) || viewer.tiers.length === 0) return [];
  if (q.after && !isUuid(q.after.recordId)) throw new SearchQueryRejected('bad cursor');
  if (q.after?.score !== undefined && !Number.isFinite(q.after.score))
    throw new SearchQueryRejected('bad cursor');
  const alsoContact = q.alsoContactIn;
  if (alsoContact === 'none') return [];
  const limit = Math.min(Math.max(q.limit ?? MAX_PAGE, 1), MAX_PAGE);

  await tx.db.executeQuery(
    sql`set local statement_timeout = ${sql.raw(String(SEARCH_STATEMENT_TIMEOUT_MS))}`.compile(tx.db),
  );
  const stages = hasName ? nameStages(name as string) : undefined;

  // The filters every stage shares: the viewer's reach, inside the statement. A row is a candidate through a Location
  // the viewer covers, or - for a Contact row only - through a valid relationship with a Resource linked to the
  // viewer's Membership (M2-08). Each door has its own tiers; a viewer with no door gets nothing. The rank is the best
  // over the rows the viewer may read, so a hidden tier never raises a record's place (PADR-036).
  // Free text per door (M8-06 review H1): an untagged word matches as written; a protected word only through a
  // permission this door holds. Text and field filters read only rows of a readable index version (review M1; the
  // current and the previous engine, M8 gap 7): a row marked stale (a field archived) stops matching at once and comes
  // back when the rebuild rewrites it.
  const textFor = (permissions: string[]) => {
    if (!hasText) return sql<boolean>`true`;
    const words = textWords.map((w) => {
      const ways = [sql<boolean>`((' ' || trigram_text) like ${`% ${likeEscape(w)}%`})`];
      for (const p of permissions) {
        ways.push(sql<boolean>`((' ' || trigram_text) like ${`% ~${likeEscape(p)}~${likeEscape(w)}%`})`);
      }
      return sql<boolean>`(${sql.join(ways, sql` or `)})`;
    });
    return sql<boolean>`(${readableVersion} and ${sql.join(words, sql` and `)})`;
  };
  const throughLocations =
    viewer.locations === 'none' || !filterThroughLocations
      ? sql<boolean>`false`
      : viewer.locations === 'all'
        ? sql<boolean>`(tier in (${sql.join(viewer.tiers)}) and ${textFor(viewer.textPermissions)})`
        : sql<boolean>`(tier in (${sql.join(viewer.tiers)}) and location_ids && ${viewer.locations.locationIds}::uuid[]
            and ${textFor(viewer.textPermissions)})`;
  const throughTreating =
    viewer.treating && filterThroughTreating
      ? sql<boolean>`(entity_type = 'contact' and tier in (${sql.join(viewer.treating.tiers)})
        and record_id in (${treatedContactIds(tx, viewer.treating.membershipId, viewer.treating.now)})
        and ${textFor(viewer.treating.textPermissions)})`
      : sql<boolean>`false`;
  const page = async (
    match: { where: ReturnType<typeof sql<boolean>>; rank: ReturnType<typeof sql<number>> } | undefined,
    after: Query['after'],
    size: number,
  ): Promise<Candidate[]> => {
    let b = tx.db
      .selectFrom('platform.search_entry')
      .select([
        'record_id',
        'entity_type',
        (match ? sql<string>`max(${match.rank})` : sql<string>`0`).as('score'),
      ])
      .where('held', '=', false)
      .where(sql<boolean>`(${throughLocations} or ${throughTreating})`);
    if (q.entityType) b = b.where('entity_type', '=', q.entityType);
    if (alsoContact && alsoContact !== 'all') {
      const keys = alsoContact.locationIds.map((id) => `${CONTACT_LOCATION}=${id.toLowerCase()}`);
      b = b.where(sql<boolean>`field_values && ${keys}::text[]`);
    }
    if (match) b = b.where(match.where);
    if (hasSuffix || hasFull) {
      const ways: ReturnType<typeof sql<boolean>>[] = [];
      if (hasSuffix && (suffix as string).length >= MIN_PHONE_DIGITS) {
        const rev = likeEscape([...(suffix as string)].reverse().join(''));
        ways.push(sql<boolean>`phone_reversed like ${`${rev}%`}`);
      }
      if (hasFull) ways.push(sql<boolean>`phone_digits in (${sql.join([...fullPhones])})`);
      b = b.where(sql<boolean>`(${sql.join(ways, sql` or `)})`);
    }
    if (hasRef) b = b.where(sql<boolean>`external_refs @> array[${q.externalRef as string}]::text[]`);
    if (filter && hasFilter) {
      b = b.where(
        sql<boolean>`(${readableVersion} and field_values @> array[${fieldValueKey(filter.fieldId, filter.value)}]::text[])`,
      );
    }
    if (!match && after) {
      b = b.where(sql<boolean>`(record_id, entity_type) > (${after.recordId}::uuid, ${after.entityType})`);
    }
    let g = b.groupBy(['record_id', 'entity_type']);
    if (match) {
      if (after) {
        const s = after.score ?? 0;
        g = g.having(
          sql<boolean>`(max(${match.rank}) < ${s}::numeric
            or (max(${match.rank}) = ${s}::numeric
                and (record_id, entity_type) > (${after.recordId}::uuid, ${after.entityType})))`,
        );
      }
      g = g.orderBy(sql`max(${match.rank})`, 'desc');
    }
    const rows = await g.orderBy('record_id').orderBy('entity_type').limit(size).execute();
    return rows.map((r) => ({ recordId: r.record_id, entityType: r.entity_type, score: Number(r.score) }));
  };

  if (!stages) return page(undefined, q.after, limit);
  const inStage2 = q.after !== undefined && (q.after.score ?? 0) < stages.floor;
  const first = inStage2 ? [] : await page(stages.stage1, q.after, limit);
  if (first.length >= limit || !stages.stage2) return first;
  await tx.db.executeQuery(
    sql`set local pg_trgm.word_similarity_threshold = ${sql.raw(String(TYPO_THRESHOLD))}`.compile(tx.db),
  );
  const second = await page(stages.stage2, inStage2 ? q.after : undefined, limit - first.length);
  return [...first, ...second];
}

/** Audited held-records search, only for retention_hold.view holders. */
/** Who is searching held records; recorded in the audit log with the result count, never the search text. */
export interface HeldSearchActor {
  /** a staff Membership unless said otherwise; a service client's search is recorded as its own (M8 gap 5) */
  actorType?: 'membership' | 'service_client';
  actorId: string;
  correlationId: string;
}

/**
 * One audit row for a held-records search: the result count only, never the search text. Same transaction as the read:
 * if the caller rolls back, the audit row goes too; if the audit fails, no result. A route that re-checks the candidates
 * records the count it shows (isolation audit L1), after the re-check.
 */
export async function auditHeldRead(
  tx: TenantTx,
  actor: HeldSearchActor,
  entityType: string | undefined,
  results: number,
): Promise<void> {
  await audit(tx, {
    actorType: actor.actorType ?? 'membership',
    actorId: actor.actorId,
    action: 'search.held_read',
    entityType,
    correlationId: actor.correlationId,
    data: { results },
  });
}

export async function findHeld(
  tx: TenantTx,
  viewer: Viewer,
  /** `alsoContactIn`: a held Lead also needs its Contact inside this reach (contacts.view AND retention_hold.view) */
  q: Pick<Query, 'name' | 'entityType' | 'limit' | 'after' | 'alsoContactIn'>,
  actor: HeldSearchActor,
  /** `audit: false`: the caller records the use itself, after its own re-check (see `auditHeldRead`) */
  opts: { audit?: boolean } = {},
): Promise<{ recordId: string; entityType: string }[]> {
  if (!viewer.canViewHeld) {
    throw new ProblemError('forbidden', { detail: 'retention_hold.view required' });
  }
  // the request is checked before the reach: an empty reach never turns a bad name or cursor into a 200
  const name = q.name === undefined ? undefined : q.name.normalize('NFKC').toLowerCase().trim();
  if (name === undefined || name.length < MIN_NAME_CHARS) throw new SearchQueryRejected('name too short');
  if (q.after && !isUuid(q.after.recordId)) throw new SearchQueryRejected('bad cursor');
  const alsoContact = q.alsoContactIn;
  if (viewer.locations === 'none' || viewer.tiers.length === 0 || alsoContact === 'none') return [];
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
  if (alsoContact && alsoContact !== 'all') {
    const keys = alsoContact.locationIds.map((id) => `${CONTACT_LOCATION}=${id.toLowerCase()}`);
    b = b.where(sql<boolean>`field_values && ${keys}::text[]`);
  }
  if (q.after)
    b = b.where(sql<boolean>`(record_id, entity_type) > (${q.after.recordId}::uuid, ${q.after.entityType})`);
  const rows = await b
    .groupBy(['record_id', 'entity_type'])
    .orderBy('record_id')
    .orderBy('entity_type')
    .limit(limit)
    .execute();
  if (opts.audit !== false) await auditHeldRead(tx, actor, q.entityType, rows.length);
  return rows.map((r) => ({ recordId: r.record_id, entityType: r.entity_type }));
}

/**
 * Erasure name sweep: find records whose name_keys or free text (trigram_text) mention any word of the given names
 * (`%word%`, particles left out). The names stay in memory, in this statement's parameters only; it returns record IDs
 * for a review list (retention.manage holders review, never automatic edits).
 */
export async function nameSweep(
  tx: TenantTx,
  viewer: Viewer,
  names: string[],
  limit = MAX_PAGE,
): Promise<{ recordId: string; entityType: string }[]> {
  return (await nameSweepReview(tx, viewer, names, { limit })).records;
}

/**
 * The sweep with a `truncated` flag (isolation audit M1): the list is capped at one page, and a cut list says so instead
 * of stopping silently. Free text is read as findCandidates reads it (`textFor`): an untagged word matches at the start
 * of a word of the text; a protected word (`~<permission>~<word>`, M8-06) only through a permission the viewer holds
 * tenant-wide, and a name word never matches inside a tag. `excludeEntityTypes` leaves out types whose rows only repeat
 * a Contact's name (a Lead's row holds its Contact's name; the Contact's own row is already in the list).
 */
export interface NameSweepReview {
  records: { recordId: string; entityType: string }[];
  /** the page was cut at its cap: more records mention the name */
  truncated: boolean;
  /**
   * This reader cannot see every row the sweep could have matched: they lack a tier permission
   * (`sensitive_data.view`, `health_data.view` / `clinical_record.view`) or they are scoped to some Locations. The
   * list is then incomplete FOR THEM and somebody with the wider reach should look as well. It is derived only
   * from the reader's own grants, so it says nothing about whether a hidden mention actually exists.
   */
  limited: boolean;
}

export async function nameSweepReview(
  tx: TenantTx,
  viewer: Viewer,
  names: string[],
  opts: {
    limit?: number;
    excludeEntityTypes?: string[];
    /** records left out in SQL (the erased chain's own rows), so they never use up the page */
    excludeRecords?: { entityType: string; recordIds: string[] };
  } = {},
): Promise<NameSweepReview> {
  if (!viewer.canViewHeld) {
    throw new ProblemError('forbidden', { detail: 'retention_hold.view required' });
  }
  // Whether this list can be complete FOR THIS READER (M8-12 review, medium M2: protected text the eraser may not
  // read was left out and nothing said so). Computed from the reader's own grants and from nothing in the data, so
  // it tells them only what they already know about themselves: it never says whether a hidden mention exists.
  //
  // The text permissions, not the tier count, are the question (isolation audit 2026-12-05, medium M-1). The health
  // TIER opens on `health_data.view` OR `clinical_record.view`, but each protected word is stored under ONE of them
  // (`protectedText`), so an eraser holding sensitive + health_data reaches all three tiers while every clinical
  // note that names the person stays invisible to them. Counting tiers called that list complete. Counting the
  // permissions the words are actually stored under does not.
  const limited =
    viewer.tiers.length < ALL_TIERS.length ||
    viewer.textPermissions.length < TEXT_PERMISSIONS.length ||
    viewer.locations !== 'all';
  if (viewer.locations === 'none' || viewer.tiers.length === 0)
    return { records: [], truncated: false, limited };
  if (names.length === 0) return { records: [], truncated: false, limited };
  const allTerms = new Set<string>();
  // the words as free text stores them (trigram_text is normalizeForScript of the text): a note that mentions the name
  const textWords = new Set<string>();
  for (const n of names) {
    for (const k of expandNameKeys(n)) allTerms.add(k);
    for (const w of normalizeForScript(n).split(/[\s\p{P}]+/u)) textWords.add(w);
    for (const w of expandNameKeys(n)) if (!/\s/.test(w)) textWords.add(w);
  }
  const keep = (t: string) => [...t].length >= MIN_NAME_CHARS && !PARTICLES.has(t); // "al" alone would list most records
  const like = (term: string) => `%${likeEscape(term)}%`;
  // `ilike`, not `like` (M8 gap 7): a row of the previous engine version stored mixed-script text as one script, so
  // its Latin words kept their capitals ("Zafirah ... زارت"); the review list must not miss them before the rebuild
  // reaches that row. Current rows are lowercase already, and Arabic and Indic letters have no case.
  const textWord = (word: string) => {
    const ways = [sql<boolean>`((' ' || trigram_text) ilike ${`% ${likeEscape(word)}%`})`];
    for (const p of viewer.textPermissions) {
      ways.push(sql<boolean>`((' ' || trigram_text) ilike ${`% ~${likeEscape(p)}~${likeEscape(word)}%`})`);
    }
    return sql<boolean>`(${sql.join(ways, sql` or `)})`;
  };
  const conditions = [
    ...[...allTerms]
      .filter(keep)
      .map((term) => sql<boolean>`exists (select 1 from unnest(name_keys) k where k like ${like(term)})`),
    ...[...textWords].filter(keep).map(textWord),
  ];
  if (conditions.length === 0) return { records: [], truncated: false, limited };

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
  if (opts.excludeEntityTypes && opts.excludeEntityTypes.length > 0) {
    b = b.where('entity_type', 'not in', opts.excludeEntityTypes);
  }
  if (opts.excludeRecords && opts.excludeRecords.recordIds.length > 0) {
    const { entityType, recordIds } = opts.excludeRecords;
    b = b.where(sql<boolean>`not (entity_type = ${entityType} and record_id = any(${recordIds}::uuid[]))`);
  }
  const cap = Math.min(Math.max(opts.limit ?? MAX_PAGE, 1), MAX_PAGE);
  // one more than the cap tells whether the list was cut
  const rows = await b
    .groupBy(['record_id', 'entity_type'])
    .orderBy('record_id')
    .orderBy('entity_type')
    .limit(cap + 1)
    .execute();
  return {
    records: rows.slice(0, cap).map((r) => ({ recordId: r.record_id, entityType: r.entity_type })),
    truncated: rows.length > cap,
    limited,
  };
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

export { INDEX_VERSION, type NamePack, PACKS } from './packs.ts';
export {
  detectScript,
  normalizeArabic,
  normalizeForScript,
  type ScriptRun,
  scriptRuns,
} from './scripts.ts';
export {
  allowedLabel,
  RESULT_RANGES,
  resultRange,
  SEARCH_OUTCOMES,
  SEARCH_QUERY_KINDS,
  type SearchQueryKind,
  type SearchTelemetry,
  searchTelemetry,
} from './telemetry.ts';
export { expandNameKeys } from './variants.ts';
