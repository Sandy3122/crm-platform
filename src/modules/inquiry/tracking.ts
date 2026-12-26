// What a visit means when a lead arrives (M16-03a part 2; PADR-017, 018, 037, 051, 101): the URL values a business keeps or
// ignores, its mappings of a value to an option of a choice field, and its source rules.
//
//  * `resolveVisit` runs in the lead's own transaction (src/app/lead-intake.ts), for a website or webhook lead only, never for
//    a Meta form lead. It sets which names are kept and removes the click ids the business ignores (`fbc` and `fbp` follow
//    `fbclid`). The first matching rule by position gives the category; the first matching mapping per field gives the option.
//    A mapping and a rule read the first touch, and the latest only when the first has no such value. Comparison trims, and
//    ignores upper and lower case unless the business switched that on.
//  * Nothing here may stop or delay a lead: one indexed read, no blocking lock (`noteUnknownUrlNames` skips when another
//    lead holds its lock), and what cannot be written is dropped by the one mapper (lead-intake.ts), never refused.
//  * Until the set-up job ran (tracking-setup.ts), a standard name the business has no row for counts as kept, with its
//    starting rule: the first lead keeps its UTM values.
//  * The settings commands (routes in M16-03b) write an audit row each: ids, names and codes, never a pattern or a value.
//    A refusal names the field and a code (`bad_request`), never the input; another tenant's record is `not_found`, and
//    another tenant's option is `option_id: unknown`, as an option that does not exist (options live inside the field).
//    A warning never refuses: the record is saved and the warning returned with it. The URL name of a mapping or rule and
//    the `standard` mark of a rule never change (the application has no right to): delete it and create another.
// No URL value, pattern or click id is logged, audited, put into the change feed or into an error text.
import { type AuditInput, audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { SourceRuleCategory } from '../../platform/db/schema.ts';
import { type FieldDefinition, getFieldDefinition } from '../../platform/fields/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { SOURCE_CATEGORIES } from './commands.ts';
import { mapWritable } from './map-writable.ts';
import {
  ensureTrackingRows,
  STANDARD_SOURCE_RULES,
  STANDARD_TRACKING_NAMES,
  standardRuleId,
} from './tracking-setup.ts';
import {
  looksLikePersonalText,
  OTHER_CLICK_IDS,
  parseVisit,
  STANDARD_CLICK_NAMES,
  VALUES_PER_TOUCH,
  VISIT_CLICK_IDS,
  type VisitInput,
} from './visit.ts';

export { mapWritable };

// ------------------------------------------------------------------------------------------------------------------------
// Names and limits
// ------------------------------------------------------------------------------------------------------------------------

const NAME = /^[a-z][a-z0-9_]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const PATTERN_MAX = 500;
const LABEL_MAX = 120;
/** names a business may have, kept and ignored together (a touch keeps at most this many values) */
export const URL_VALUES_MAX = VALUES_PER_TOUCH;
export const URL_VALUE_MAPS_MAX = 500;
export const SOURCE_RULES_MAX = 50;
/** names seen but not chosen: the one not seen for longest goes */
export const URL_NAMES_SEEN_MAX = 100;
const SEEN_REFRESH_MS = 86_400_000;
/** the advisory lock that keeps two leads from writing the names seen at once (`hashtextextended(tenant, 1604)`) */
const SEEN_LOCK_SEED = 1604;

/** cookies, not URL names: they follow `fbclid`, and the WhatsApp click id comes with the lead itself */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['fbc', 'fbp', 'ctwa_clid']);
/** our click names that come in the URL (a value of them is a click id, never a URL value) */
const OUR_CLICK_NAMES: ReadonlySet<string> = new Set(STANDARD_CLICK_NAMES);
const OTHER_CLICK_NAMES: ReadonlySet<string> = new Set(OTHER_CLICK_IDS);
/** whether a URL name's value is a click id (ours or another platform's): never shown, never mapped */
export const isClickName = (name: string): boolean =>
  OUR_CLICK_NAMES.has(name) || OTHER_CLICK_NAMES.has(name);

/**
 * Names that usually carry a person rather than a marketing value. A business that keeps one sees the warning
 * `personal_name` and may go on; the value is erased with the person (M16-08b part 2 uses this list too).
 */
export const PERSONAL_URL_NAMES: readonly string[] = [
  'email',
  'e_mail',
  'mail',
  'email_address',
  'phone',
  'phone_number',
  'mobile',
  'mobile_number',
  'tel',
  'telephone',
  'whatsapp',
  'name',
  'first_name',
  'last_name',
  'full_name',
  'firstname',
  'lastname',
  'fullname',
  'fname',
  'lname',
  'surname',
  'customer_name',
  'contact_name',
  'address',
  'dob',
  'birthday',
  'date_of_birth',
  'birth_date',
  'national_id',
  'passport',
];
const PERSONAL_EXACT: ReadonlySet<string> = new Set(PERSONAL_URL_NAMES);
/** a part of a name (between `_`) that points to a person */
const PERSONAL_PARTS: ReadonlySet<string> = new Set([
  'email',
  'mail',
  'phone',
  'mobile',
  'tel',
  'telephone',
  'whatsapp',
  'firstname',
  'lastname',
  'fullname',
  'surname',
  'dob',
  'birthday',
  'address',
  'passport',
]);

/** Whether a URL name usually carries a person (a warning only). */
export function isPersonalUrlName(name: string): boolean {
  const n = name.toLowerCase();
  return PERSONAL_EXACT.has(n) || n.split('_').some((p) => PERSONAL_PARTS.has(p));
}

/** The categories a source rule may give (`unknown` is what a lead has without one). */
export const SOURCE_RULE_CATEGORIES: readonly SourceRuleCategory[] = SOURCE_CATEGORIES.filter(
  (c): c is SourceRuleCategory => c !== 'unknown',
);

/** `field_archived` and `option_archived` only in the list of mappings (M16-03b): the mapping does nothing until it is changed */
export type TrackingWarning =
  | 'personal_name'
  | 'looks_personal'
  | 'value_ignored'
  | 'field_archived'
  | 'option_archived';
export type UrlMatch = 'exact' | 'starts_with';
export type RuleMatch = 'present' | UrlMatch;

// ------------------------------------------------------------------------------------------------------------------------
// Reading the settings at intake
// ------------------------------------------------------------------------------------------------------------------------

export interface TrackingValue {
  name: string;
  state: 'kept' | 'ignored';
  standard: boolean;
}
export interface TrackingMap {
  id: string;
  urlName: string;
  fieldId: string;
  optionId: string;
  match: UrlMatch;
  pattern: string;
  caseSensitive: boolean;
}
export interface TrackingRule {
  id: string;
  urlName: string;
  match: RuleMatch;
  pattern: string | null;
  caseSensitive: boolean;
  category: SourceRuleCategory;
}
export interface Tracking {
  values: TrackingValue[];
  /** by position, then id */
  maps: TrackingMap[];
  /** by position, then id */
  rules: TrackingRule[];
}

/**
 * The business's tracking settings in one statement. A standard name without a row (the set-up job has not run) counts as
 * kept, and its starting rule as there: the same rows the job writes.
 */
export async function loadTracking(tx: TenantTx): Promise<Tracking> {
  const r = await sql<{
    vals: TrackingValue[];
    maps: TrackingMap[];
    rules: (TrackingRule & { position: number })[];
  }>`
    select
      (select coalesce(jsonb_agg(jsonb_build_object('name', v.name, 'state', v.state, 'standard', v.standard)
                                 order by v.name), '[]'::jsonb)
         from inquiry.url_value v) as vals,
      (select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'urlName', m.url_name, 'fieldId', m.field_id,
                                                    'optionId', m.option_id, 'match', m.match, 'pattern', m.pattern,
                                                    'caseSensitive', m.case_sensitive)
                                 order by m.position, m.id), '[]'::jsonb)
         from inquiry.url_value_map m) as maps,
      (select coalesce(jsonb_agg(jsonb_build_object('id', s.id, 'urlName', s.url_name, 'match', s.match,
                                                    'pattern', s.pattern, 'caseSensitive', s.case_sensitive,
                                                    'category', s.category, 'position', s.position)
                                 order by s.position, s.id), '[]'::jsonb)
         from inquiry.source_rule s) as rules`.execute(tx.db);
  const row = r.rows[0] ?? { vals: [], maps: [], rules: [] };
  const have = new Set(row.vals.map((v) => v.name));
  const values = [...row.vals];
  for (const name of STANDARD_TRACKING_NAMES)
    if (!have.has(name)) values.push({ name, state: 'kept', standard: true });
  // a starting rule is written only with its name, so one from the code stands for a name the business has no row for yet
  const rules = [
    ...row.rules,
    ...STANDARD_SOURCE_RULES.filter((s) => !have.has(s.urlName)).map((s) => ({
      id: '',
      urlName: s.urlName,
      match: s.match,
      pattern: null,
      caseSensitive: false,
      category: s.category,
      position: s.position,
    })),
  ].sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { values, maps: row.maps, rules: rules.map(({ position: _p, ...rule }) => rule) };
}

/** The kept names, split as the tracking script needs them (M16-04): URL values, and click ids. */
export function keptTrackingNames(t: Tracking): { values: string[]; clicks: string[] } {
  const kept = t.values.filter((v) => v.state === 'kept').map((v) => v.name);
  return { values: kept.filter((n) => !isClickName(n)), clicks: kept.filter(isClickName) };
}

export interface ResolvedVisit {
  /** the visit to store: the kept names set, the ignored click ids removed */
  visit: VisitInput;
  /** the source category of the first matching rule, or null */
  category: SourceRuleCategory | null;
  /** per field, the option of the first matching mapping (written by the one mapper, after the form's answers) */
  fields: { fieldId: string; optionId: string }[];
  /** valid names the business has not chosen, for the list of names seen (the name only) */
  unknownNames: string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether a value matches: present, the same, or starting with the pattern (trimmed; case ignored unless chosen). */
export function matches(
  rule: { match: RuleMatch; pattern: string | null; caseSensitive: boolean },
  value: string,
): boolean {
  const v = value.trim();
  if (v === '') return false;
  if (rule.match === 'present') return true;
  if (rule.pattern === null) return false;
  const norm = (s: string) => (rule.caseSensitive ? s.trim() : s.trim().toLowerCase());
  const p = norm(rule.pattern);
  if (p === '') return false;
  return rule.match === 'exact' ? norm(v) === p : norm(v).startsWith(p);
}

/** What a visit means under these settings (pure; never throws). */
export function resolveWith(t: Tracking, raw: VisitInput, now: Date): ResolvedVisit {
  const keep = new Set(t.values.filter((v) => v.state === 'kept').map((v) => v.name));
  const known = new Set(t.values.map((v) => v.name));
  // a visit that is no object stores nothing (parseVisit counts it)
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return { visit: raw, category: null, fields: [], unknownNames: [] };
  // an ignored click id is never stored: `fbc` and `fbp` are Meta's cookies of the `fbclid` click and follow it
  let clickIds: VisitInput['clickIds'] = raw.clickIds;
  if (isRecord(clickIds)) {
    const dropped = (name: string) =>
      (OUR_CLICK_NAMES.has(name) && !keep.has(name)) ||
      ((name === 'fbc' || name === 'fbp') && !keep.has('fbclid'));
    clickIds = Object.fromEntries(Object.entries(clickIds).filter(([name]) => !dropped(name)));
  }
  const visit: VisitInput = { ...raw, clickIds, keep };
  const parsed = parseVisit(visit, now);
  const first = new Map(parsed.touches.find((x) => x.kind === 'first')?.values.map((x) => [x.name, x.value]));
  const latest = new Map(
    parsed.touches.find((x) => x.kind === 'latest')?.values.map((x) => [x.name, x.value]),
  );
  const valueNamed = (name: string): string | undefined => {
    if ((VISIT_CLICK_IDS as readonly string[]).includes(name))
      return parsed.clickIds[name as (typeof VISIT_CLICK_IDS)[number]] ?? undefined;
    if (OTHER_CLICK_NAMES.has(name)) return parsed.otherClickIds[name as (typeof OTHER_CLICK_IDS)[number]];
    return first.get(name) ?? latest.get(name);
  };

  let category: SourceRuleCategory | null = null;
  for (const rule of t.rules) {
    const v = valueNamed(rule.urlName);
    if (v !== undefined && matches(rule, v)) {
      category = rule.category;
      break;
    }
  }
  return {
    visit,
    category,
    fields: mappedFields(t.maps, valueNamed),
    unknownNames: parsed.unknownNames.filter((n) => !known.has(n)),
  };
}

/**
 * THE mapping rule (the intake and the fill of older leads, M16-03b): by position, the first mapping that matches gives a
 * field its option; `valueNamed` gives a lead's value of a URL name (the first touch, or the latest when the first has none).
 */
export function mappedFields(
  maps: readonly TrackingMap[],
  valueNamed: (name: string) => string | undefined,
): { fieldId: string; optionId: string }[] {
  const fields: { fieldId: string; optionId: string }[] = [];
  const done = new Set<string>();
  for (const m of maps) {
    if (done.has(m.fieldId)) continue;
    const v = valueNamed(m.urlName);
    if (v === undefined || !matches(m, v)) continue;
    done.add(m.fieldId);
    fields.push({ fieldId: m.fieldId, optionId: m.optionId });
  }
  return fields;
}

/** What a lead's visit means for this business: read in the lead's own transaction. */
export async function resolveVisit(tx: TenantTx, clock: Clock, raw: VisitInput): Promise<ResolvedVisit> {
  return resolveWith(await loadTracking(tx), raw, clock.now());
}

/**
 * Lists names a lead brought that the business has not chosen (the name only, never the value). Never waits: when another
 * lead of this business holds the lock, this one is skipped. A name's last time moves at most once a day; above 100 names
 * the one not seen for longest goes, so junk cannot fill the list for good.
 */
export async function noteUnknownUrlNames(
  tx: TenantTx,
  clock: Clock,
  names: readonly string[],
): Promise<void> {
  const valid = [...new Set(names)].filter((n) => NAME.test(n) && !isClickName(n) && !RESERVED_NAMES.has(n));
  if (valid.length === 0) return;
  const got = await sql<{ ok: boolean }>`
    select pg_try_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, ${SEEN_LOCK_SEED})) as ok`.execute(
    tx.db,
  );
  if (!got.rows[0]?.ok) return;
  const now = clock.now();
  const dayAgo = new Date(now.getTime() - SEEN_REFRESH_MS);
  await tx.db
    .insertInto('inquiry.url_name_seen')
    .values(valid.map((name) => ({ name, first_seen_at: now, last_seen_at: now })))
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'name'])
        .doUpdateSet({ last_seen_at: now })
        .where('inquiry.url_name_seen.last_seen_at', '<', dayAgo),
    )
    .execute();
  await sql`
    delete from inquiry.url_name_seen
     where name in (select name from inquiry.url_name_seen
                     order by last_seen_at desc, name offset ${URL_NAMES_SEEN_MAX})`.execute(tx.db);
}

// ------------------------------------------------------------------------------------------------------------------------
// Settings commands (routes in M16-03b)
// ------------------------------------------------------------------------------------------------------------------------

export interface TrackingCtx {
  tx: TenantTx;
  clock: Clock;
  actor: Pick<AuditInput, 'actorType' | 'actorId' | 'correlationId'>;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};
const notFound = (): never => {
  throw new ProblemError('not_found');
};
const checkVersion = (expected: number | undefined, current: number) => {
  if (expected !== undefined && expected !== current) throw new ProblemError('precondition_failed');
};
/** a refused statement names the field, never the value */
async function guarded<T>(field: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '23505') return bad(field, 'taken');
    if (code === '23514') return bad(field, 'invalid');
    if (code === '23503') return notFound();
    throw e;
  }
}

/** The starting rows first (a business whose set-up job has not run yet edits real rows), under the set-up's lock. */
const ready = (c: TrackingCtx) => ensureTrackingRows(c.tx, c.clock, c.actor);

function cleanLabel(label: unknown): string | null {
  if (label === undefined || label === null) return null;
  if (typeof label !== 'string') return bad('label', 'invalid');
  const t = label.trim();
  if (t.length < 1 || [...t].length > LABEL_MAX || CONTROL.test(t)) return bad('label', 'invalid');
  return t;
}

function cleanPattern(pattern: unknown): string {
  if (typeof pattern !== 'string') return bad('pattern', 'invalid');
  const t = pattern.trim();
  if (t.length < 1 || [...t].length > PATTERN_MAX || CONTROL.test(t)) return bad('pattern', 'invalid');
  return t;
}

// ---- URL values ----

export interface UrlValueRecord {
  name: string;
  label: string | null;
  state: 'kept' | 'ignored';
  standard: boolean;
  version: number;
}

/** A saved record with the warnings it was saved with (never a refusal). */
export type Saved<T> = T & { warnings: TrackingWarning[] };
const saved = <T>(record: T, warnings: TrackingWarning[]): Saved<T> => ({ ...record, warnings });

/** The business's URL names, kept and ignored (a standard name without a row yet shows as kept). */
export async function listUrlValues(tx: TenantTx): Promise<UrlValueRecord[]> {
  const rows = await tx.db
    .selectFrom('inquiry.url_value')
    .select(['name', 'label', 'state', 'standard', 'version'])
    .orderBy('name')
    .execute();
  const have = new Set(rows.map((r) => r.name));
  const out: UrlValueRecord[] = rows.map((r) => ({ ...r }));
  for (const name of STANDARD_TRACKING_NAMES)
    if (!have.has(name)) out.push({ name, label: null, state: 'kept', standard: true, version: 1 });
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

async function urlValueRow(tx: TenantTx, name: string, lock = false) {
  if (!NAME.test(name)) return undefined;
  let q = tx.db
    .selectFrom('inquiry.url_value')
    .select(['name', 'label', 'state', 'standard', 'version'])
    .where('name', '=', name);
  if (lock) q = q.forUpdate();
  return q.executeTakeFirst();
}

/** A name the business keeps (default) or ignores. A name like `email` is saved with the warning `personal_name`. */
export async function addUrlValue(
  c: TrackingCtx,
  input: { name: string; label?: string | null; state?: 'kept' | 'ignored' },
): Promise<Saved<UrlValueRecord>> {
  const name = typeof input.name === 'string' ? input.name : '';
  if (!NAME.test(name)) bad('name', 'invalid');
  if (RESERVED_NAMES.has(name)) bad('name', 'reserved_click_id');
  const state = input.state ?? 'kept';
  if (state !== 'kept' && state !== 'ignored') bad('state', 'invalid');
  const label = cleanLabel(input.label);
  await ready(c);
  if (await urlValueRow(c.tx, name)) bad('name', 'taken');
  const total = await c.tx.db
    .selectFrom('inquiry.url_value')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  if (Number(total.n) >= URL_VALUES_MAX) bad('name', 'limit');
  const now = c.clock.now();
  const r = await guarded('name', () =>
    c.tx.db
      .insertInto('inquiry.url_value')
      .values({ name, label, state, standard: false, created_at: now, updated_at: now })
      .returning(['name', 'label', 'state', 'standard', 'version'])
      .executeTakeFirstOrThrow(),
  );
  await forgetNameSeen(c.tx, name);
  await audit(c.tx, { ...c.actor, action: 'tracking.url_value_added', data: { name, state } });
  return saved(r, state === 'kept' && isPersonalUrlName(name) ? ['personal_name'] : []);
}

/**
 * A name the business has chosen now is no longer a name seen. Takes the lock a lead only TRIES to take
 * (`noteUnknownUrlNames`), so a lead that comes in meanwhile leaves its names out instead of waiting for this change.
 */
async function forgetNameSeen(tx: TenantTx, name: string): Promise<void> {
  await sql`
    select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, ${SEEN_LOCK_SEED}))`.execute(
    tx.db,
  );
  await tx.db.deleteFrom('inquiry.url_name_seen').where('name', '=', name).execute();
}

/** Changes a name's label or state ("start saving" or "ignore"). A URL name is never deleted. */
export async function setUrlValue(
  c: TrackingCtx,
  name: string,
  input: { label?: string | null; state?: 'kept' | 'ignored'; expectedVersion?: number },
): Promise<Saved<UrlValueRecord>> {
  await ready(c);
  const cur = (await urlValueRow(c.tx, name, true)) ?? notFound();
  checkVersion(input.expectedVersion, cur.version);
  const state = input.state ?? cur.state;
  if (state !== 'kept' && state !== 'ignored') bad('state', 'invalid');
  const label = input.label === undefined ? cur.label : cleanLabel(input.label);
  const r = await c.tx.db
    .updateTable('inquiry.url_value')
    .set({ label, state, version: cur.version + 1, updated_at: c.clock.now() })
    .where('name', '=', cur.name)
    .returning(['name', 'label', 'state', 'standard', 'version'])
    .executeTakeFirstOrThrow();
  await forgetNameSeen(c.tx, cur.name);
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.url_value_changed',
    data: { name: cur.name, state, version: r.version },
  });
  return saved(r, state === 'kept' && isPersonalUrlName(cur.name) ? ['personal_name'] : []);
}

export interface UrlNameSeenRecord {
  name: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

/** Names leads brought that the business has not chosen, the latest first (names only). */
export async function listUnknownUrlNames(tx: TenantTx): Promise<UrlNameSeenRecord[]> {
  const rows = await tx.db
    .selectFrom('inquiry.url_name_seen as s')
    .select(['s.name', 's.first_seen_at', 's.last_seen_at'])
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('inquiry.url_value as v').select('v.name').whereRef('v.name', '=', 's.name'))),
    )
    .orderBy('s.last_seen_at', 'desc')
    .orderBy('s.name')
    .execute();
  const standard = new Set(STANDARD_TRACKING_NAMES);
  return rows
    .filter((r) => !standard.has(r.name))
    .map((r) => ({
      name: r.name,
      firstSeenAt: new Date(r.first_seen_at),
      lastSeenAt: new Date(r.last_seen_at),
    }));
}

// ---- Mappings of a value to an option ----

export interface UrlValueMapRecord {
  id: string;
  urlName: string;
  fieldId: string;
  optionId: string;
  match: UrlMatch;
  pattern: string;
  caseSensitive: boolean;
  position: number;
  version: number;
}

const MAP_COLUMNS = [
  'id',
  'url_name',
  'field_id',
  'option_id',
  'match',
  'pattern',
  'case_sensitive',
  'position',
  'version',
] as const;
type MapRow = {
  id: string;
  url_name: string;
  field_id: string;
  option_id: string;
  match: UrlMatch;
  pattern: string;
  case_sensitive: boolean;
  position: number;
  version: number;
};
const mapView = (r: MapRow): UrlValueMapRecord => ({
  id: r.id,
  urlName: r.url_name,
  fieldId: r.field_id,
  optionId: r.option_id,
  match: r.match,
  pattern: r.pattern,
  caseSensitive: r.case_sensitive,
  position: r.position,
  version: r.version,
});

export async function listUrlValueMaps(tx: TenantTx): Promise<UrlValueMapRecord[]> {
  const rows = await tx.db
    .selectFrom('inquiry.url_value_map')
    .select([...MAP_COLUMNS])
    .orderBy('position')
    .orderBy('id')
    .execute();
  return rows.map(mapView);
}

/** The field a mapping writes: an active, filterable choice field of the Lead with no special right, not unique, ours. */
async function mappableField(tx: TenantTx, fieldId: unknown): Promise<FieldDefinition> {
  const def =
    typeof fieldId === 'string' && isUuid(fieldId) ? await getFieldDefinition(tx, fieldId) : undefined;
  if (def?.entityType !== 'inquiry') return notFound();
  if (def.status !== 'active') bad('field_id', 'not_active');
  if (def.type !== 'choice') bad('field_id', 'not_choice');
  if (!def.filterable) bad('field_id', 'not_filterable');
  if (def.permission !== null) bad('field_id', 'restricted');
  if (def.unique) bad('field_id', 'unique');
  if (def.externalOwner !== null) bad('field_id', 'external_owner');
  return def;
}

function checkOption(def: FieldDefinition, optionId: unknown): string {
  const opt = typeof optionId === 'string' ? def.options.find((o) => o.id === optionId) : undefined;
  if (!opt) return bad('option_id', 'unknown');
  if (opt.retired) bad('option_id', 'retired');
  return opt.id;
}

/** The URL value a mapping or rule reads: a row of this business (404 otherwise). */
async function valueForRule(tx: TenantTx, urlName: unknown) {
  const row = typeof urlName === 'string' ? await urlValueRow(tx, urlName) : undefined;
  return row ?? notFound();
}

/** The warnings of a mapping or rule: its URL name is ignored, or its pattern looks personal (never a refusal). */
export function warningsOf(state: 'kept' | 'ignored', pattern: string | null): TrackingWarning[] {
  const w: TrackingWarning[] = [];
  if (state === 'ignored') w.push('value_ignored');
  if (pattern !== null && looksLikePersonalText(pattern)) w.push('looks_personal');
  return w;
}

async function nextPosition(tx: TenantTx, table: 'inquiry.url_value_map' | 'inquiry.source_rule') {
  const r = await tx.db
    .selectFrom(table)
    .select((eb) => [eb.fn.countAll<string>().as('n'), eb.fn.max('position').as('max')])
    .executeTakeFirstOrThrow();
  return { count: Number(r.n), position: r.max === null ? 0 : Number(r.max) + 1 };
}

export interface UrlValueMapInput {
  urlName: string;
  fieldId: string;
  optionId: string;
  match: UrlMatch;
  pattern: string;
  caseSensitive?: boolean;
}

/** Maps a kept URL value to an option of a choice field: many values may give one option; first match by position. */
export async function addUrlValueMap(
  c: TrackingCtx,
  input: UrlValueMapInput,
): Promise<Saved<UrlValueMapRecord>> {
  return createMap(c, input);
}

/** A new mapping; with `replaces`, the one it takes the place of (same position) is deleted first. */
async function createMap(
  c: TrackingCtx,
  input: UrlValueMapInput,
  replaces?: MapRow,
): Promise<Saved<UrlValueMapRecord>> {
  if (typeof input.urlName === 'string' && isClickName(input.urlName))
    bad('url_name', 'click_id_not_mappable');
  await ready(c);
  const value = await valueForRule(c.tx, input.urlName);
  const def = await mappableField(c.tx, input.fieldId);
  const optionId = checkOption(def, input.optionId);
  if (input.match !== 'exact' && input.match !== 'starts_with') bad('match', 'invalid');
  const pattern = cleanPattern(input.pattern);
  if (input.caseSensitive !== undefined && typeof input.caseSensitive !== 'boolean')
    bad('case_sensitive', 'invalid');
  const next = await nextPosition(c.tx, 'inquiry.url_value_map');
  if (!replaces && next.count >= URL_VALUE_MAPS_MAX) bad('url_name', 'limit');
  const position = replaces?.position ?? next.position;
  if (replaces) await c.tx.db.deleteFrom('inquiry.url_value_map').where('id', '=', replaces.id).execute();
  const now = c.clock.now();
  const r = await guarded('url_name', () =>
    c.tx.db
      .insertInto('inquiry.url_value_map')
      .values({
        id: uuidv7(),
        url_name: value.name,
        field_id: def.id,
        option_id: optionId,
        match: input.match,
        pattern,
        case_sensitive: input.caseSensitive ?? false,
        position,
        created_at: now,
        updated_at: now,
      })
      .returning([...MAP_COLUMNS])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: replaces ? 'tracking.url_value_map_replaced' : 'tracking.url_value_map_added',
    entityType: 'url_value_map',
    entityId: r.id,
    data: { url_name: r.url_name, field_id: r.field_id, ...(replaces ? { replaced_id: replaces.id } : {}) },
  });
  return saved(mapView(r), warningsOf(value.state, pattern));
}

async function mapRow(tx: TenantTx, id: string): Promise<MapRow> {
  const r = isUuid(id)
    ? await tx.db
        .selectFrom('inquiry.url_value_map')
        .select([...MAP_COLUMNS])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  return r ?? notFound();
}

/**
 * Changes a mapping. A mapping's URL name never changes in place (the application has no right to): a new URL name makes a
 * new mapping at the same position, with a new id, and the old one is deleted.
 */
export async function updateUrlValueMap(
  c: TrackingCtx,
  id: string,
  input: Partial<UrlValueMapInput> & { expectedVersion?: number },
): Promise<Saved<UrlValueMapRecord>> {
  const cur = await mapRow(c.tx, id);
  checkVersion(input.expectedVersion, cur.version);
  if (input.urlName !== undefined && input.urlName !== cur.url_name)
    return createMap(
      c,
      {
        urlName: input.urlName,
        fieldId: input.fieldId ?? cur.field_id,
        optionId: input.optionId ?? cur.option_id,
        match: input.match ?? cur.match,
        pattern: input.pattern ?? cur.pattern,
        caseSensitive: input.caseSensitive ?? cur.case_sensitive,
      },
      cur,
    );
  const def = await mappableField(c.tx, input.fieldId ?? cur.field_id);
  const optionId = checkOption(def, input.optionId ?? cur.option_id);
  const match = input.match ?? cur.match;
  if (match !== 'exact' && match !== 'starts_with') bad('match', 'invalid');
  const pattern = input.pattern === undefined ? cur.pattern : cleanPattern(input.pattern);
  if (input.caseSensitive !== undefined && typeof input.caseSensitive !== 'boolean')
    bad('case_sensitive', 'invalid');
  const value = await valueForRule(c.tx, cur.url_name);
  const r = await guarded('field_id', () =>
    c.tx.db
      .updateTable('inquiry.url_value_map')
      .set({
        field_id: def.id,
        option_id: optionId,
        match,
        pattern,
        case_sensitive: input.caseSensitive ?? cur.case_sensitive,
        version: cur.version + 1,
        updated_at: c.clock.now(),
      })
      .where('id', '=', cur.id)
      .returning([...MAP_COLUMNS])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.url_value_map_changed',
    entityType: 'url_value_map',
    entityId: r.id,
    data: { url_name: r.url_name, field_id: r.field_id, version: r.version },
  });
  return saved(mapView(r), warningsOf(value.state, pattern));
}

export async function removeUrlValueMap(c: TrackingCtx, id: string): Promise<void> {
  const cur = await mapRow(c.tx, id);
  await c.tx.db.deleteFrom('inquiry.url_value_map').where('id', '=', cur.id).execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.url_value_map_removed',
    entityType: 'url_value_map',
    entityId: cur.id,
    data: { url_name: cur.url_name },
  });
}

/** Puts every mapping in the given order: the ids must be exactly the business's mappings. */
export async function orderUrlValueMaps(
  c: TrackingCtx,
  ids: readonly string[],
): Promise<UrlValueMapRecord[]> {
  await reorder(c, 'inquiry.url_value_map', ids);
  await audit(c.tx, { ...c.actor, action: 'tracking.url_value_maps_ordered', data: { count: ids.length } });
  return listUrlValueMaps(c.tx);
}

async function reorder(
  c: TrackingCtx,
  table: 'inquiry.url_value_map' | 'inquiry.source_rule',
  ids: readonly string[],
): Promise<void> {
  const rows = await c.tx.db.selectFrom(table).select(['id', 'position', 'version']).forUpdate().execute();
  const have = new Map(rows.map((r) => [r.id, r]));
  if (!Array.isArray(ids)) bad('ids', 'invalid');
  for (const id of ids) if (typeof id !== 'string' || !have.has(id)) notFound();
  if (new Set(ids).size !== ids.length || ids.length !== rows.length) bad('ids', 'invalid');
  const now = c.clock.now();
  for (const [position, id] of ids.entries()) {
    const cur = have.get(id);
    if (!cur || cur.position === position) continue;
    await c.tx.db
      .updateTable(table)
      .set({ position, version: cur.version + 1, updated_at: now })
      .where('id', '=', id)
      .execute();
  }
}

// ---- Source rules ----

export interface SourceRuleRecord {
  id: string;
  urlName: string;
  match: RuleMatch;
  pattern: string | null;
  caseSensitive: boolean;
  category: SourceRuleCategory;
  position: number;
  standard: boolean;
  version: number;
}

const RULE_COLUMNS = [
  'id',
  'url_name',
  'match',
  'pattern',
  'case_sensitive',
  'category',
  'position',
  'standard',
  'version',
] as const;
type RuleRow = {
  id: string;
  url_name: string;
  match: RuleMatch;
  pattern: string | null;
  case_sensitive: boolean;
  category: SourceRuleCategory;
  position: number;
  standard: boolean;
  version: number;
};
const ruleView = (r: RuleRow): SourceRuleRecord => ({
  id: r.id,
  urlName: r.url_name,
  match: r.match,
  pattern: r.pattern,
  caseSensitive: r.case_sensitive,
  category: r.category,
  position: r.position,
  standard: r.standard,
  version: r.version,
});

/**
 * The business's rules by position. A starting rule whose name has no row yet (the set-up has not run) shows as it will be
 * written, with the id the write gives it, as `loadTracking` applies it at intake.
 */
export async function listSourceRules(tx: TenantTx): Promise<SourceRuleRecord[]> {
  const rows = await tx.db
    .selectFrom('inquiry.source_rule')
    .select([...RULE_COLUMNS])
    .orderBy('position')
    .orderBy('id')
    .execute();
  const out = rows.map(ruleView);
  const names = STANDARD_SOURCE_RULES.map((r) => r.urlName);
  const have = new Set(
    (await tx.db.selectFrom('inquiry.url_value').select('name').where('name', 'in', names).execute()).map(
      (r) => r.name,
    ),
  );
  const missing = STANDARD_SOURCE_RULES.filter((r) => !have.has(r.urlName));
  if (missing.length === 0) return out;
  for (const r of missing)
    out.push({
      id: standardRuleId(tx.tenantId, r.urlName),
      urlName: r.urlName,
      match: r.match,
      pattern: null,
      caseSensitive: false,
      category: r.category,
      position: r.position,
      standard: true,
      version: 1,
    });
  return out.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface SourceRuleInput {
  urlName: string;
  match: RuleMatch;
  /** null exactly when `match` is `present` */
  pattern?: string | null;
  caseSensitive?: boolean;
  category: SourceRuleCategory;
}

/** The checked match and pattern of a rule (a rule on a click id may only ask whether it is there). */
function ruleShape(
  urlName: string,
  match: unknown,
  pattern: unknown,
): { match: RuleMatch; pattern: string | null } {
  if (match !== 'present' && match !== 'exact' && match !== 'starts_with') return bad('match', 'invalid');
  if (isClickName(urlName) && match !== 'present') bad('url_name', 'present_only');
  if (match === 'present') {
    if (pattern !== undefined && pattern !== null) bad('pattern', 'invalid');
    return { match, pattern: null };
  }
  return { match, pattern: cleanPattern(pattern) };
}

const checkCategory = (category: unknown): SourceRuleCategory =>
  SOURCE_RULE_CATEGORIES.includes(category as SourceRuleCategory)
    ? (category as SourceRuleCategory)
    : bad('category', 'invalid');

/** A rule that sets a website lead's source category when it is created (never a Meta form lead's). */
export async function addSourceRule(
  c: TrackingCtx,
  input: SourceRuleInput,
): Promise<Saved<SourceRuleRecord>> {
  return createRule(c, input);
}

/** A new rule (never a standard one); with `replaces`, the one it takes the place of (same position) is deleted first. */
async function createRule(
  c: TrackingCtx,
  input: SourceRuleInput,
  replaces?: RuleRow,
): Promise<Saved<SourceRuleRecord>> {
  await ready(c);
  const value = await valueForRule(c.tx, input.urlName);
  const shape = ruleShape(value.name, input.match, input.pattern);
  const category = checkCategory(input.category);
  if (input.caseSensitive !== undefined && typeof input.caseSensitive !== 'boolean')
    bad('case_sensitive', 'invalid');
  const next = await nextPosition(c.tx, 'inquiry.source_rule');
  if (!replaces && next.count >= SOURCE_RULES_MAX) bad('url_name', 'limit');
  const position = replaces?.position ?? next.position;
  if (replaces) await c.tx.db.deleteFrom('inquiry.source_rule').where('id', '=', replaces.id).execute();
  const now = c.clock.now();
  const r = await guarded('url_name', () =>
    c.tx.db
      .insertInto('inquiry.source_rule')
      .values({
        id: uuidv7(),
        url_name: value.name,
        match: shape.match,
        pattern: shape.pattern,
        case_sensitive: input.caseSensitive ?? false,
        category,
        position,
        standard: false,
        created_at: now,
        updated_at: now,
      })
      .returning([...RULE_COLUMNS])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: replaces ? 'tracking.source_rule_replaced' : 'tracking.source_rule_added',
    entityType: 'source_rule',
    entityId: r.id,
    data: {
      url_name: r.url_name,
      match: r.match,
      category: r.category,
      ...(replaces ? { replaced_id: replaces.id } : {}),
    },
  });
  return saved(ruleView(r), warningsOf(value.state, shape.pattern));
}

async function ruleRow(tx: TenantTx, id: string): Promise<RuleRow> {
  const r = isUuid(id)
    ? await tx.db
        .selectFrom('inquiry.source_rule')
        .select([...RULE_COLUMNS])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  return r ?? notFound();
}

/**
 * Changes a rule. Its URL name and its standard mark never change in place (the application has no right to): a new URL name
 * makes a new rule of the business at the same position, with a new id, and the old one is deleted.
 */
export async function updateSourceRule(
  c: TrackingCtx,
  id: string,
  input: Partial<SourceRuleInput> & { expectedVersion?: number },
): Promise<Saved<SourceRuleRecord>> {
  await ready(c); // a starting rule shown before the set-up ran is written first, with the id it was shown with
  const cur = await ruleRow(c.tx, id);
  checkVersion(input.expectedVersion, cur.version);
  const match = input.match ?? cur.match;
  if (input.urlName !== undefined && input.urlName !== cur.url_name)
    return createRule(
      c,
      {
        urlName: input.urlName,
        match,
        pattern: input.pattern !== undefined ? input.pattern : match === 'present' ? null : cur.pattern,
        caseSensitive: input.caseSensitive ?? cur.case_sensitive,
        category: input.category ?? cur.category,
      },
      cur,
    );
  // a rule changed to "present" drops its pattern; one changed away from it needs a new one
  const pattern =
    input.pattern !== undefined ? input.pattern : match === 'present' ? null : (cur.pattern ?? undefined);
  const shape = ruleShape(cur.url_name, match, pattern);
  const category = checkCategory(input.category ?? cur.category);
  if (input.caseSensitive !== undefined && typeof input.caseSensitive !== 'boolean')
    bad('case_sensitive', 'invalid');
  const value = await valueForRule(c.tx, cur.url_name);
  const r = await guarded('url_name', () =>
    c.tx.db
      .updateTable('inquiry.source_rule')
      .set({
        match: shape.match,
        pattern: shape.pattern,
        case_sensitive: input.caseSensitive ?? cur.case_sensitive,
        category,
        version: cur.version + 1,
        updated_at: c.clock.now(),
      })
      .where('id', '=', cur.id)
      .returning([...RULE_COLUMNS])
      .executeTakeFirstOrThrow(),
  );
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.source_rule_changed',
    entityType: 'source_rule',
    entityId: r.id,
    data: { url_name: r.url_name, match: r.match, category: r.category, version: r.version },
  });
  return saved(ruleView(r), warningsOf(value.state, shape.pattern));
}

/** Deletes a rule, a starting one too: the set-up never brings it back. */
export async function removeSourceRule(c: TrackingCtx, id: string): Promise<void> {
  await ready(c);
  const cur = await ruleRow(c.tx, id);
  await c.tx.db.deleteFrom('inquiry.source_rule').where('id', '=', cur.id).execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'tracking.source_rule_removed',
    entityType: 'source_rule',
    entityId: cur.id,
    data: { url_name: cur.url_name, standard: cur.standard },
  });
}

/** Puts every rule in the given order: the ids must be exactly the business's rules. */
export async function orderSourceRules(c: TrackingCtx, ids: readonly string[]): Promise<SourceRuleRecord[]> {
  await ready(c);
  await reorder(c, 'inquiry.source_rule', ids);
  await audit(c.tx, { ...c.actor, action: 'tracking.source_rules_ordered', data: { count: ids.length } });
  return listSourceRules(c.tx);
}
