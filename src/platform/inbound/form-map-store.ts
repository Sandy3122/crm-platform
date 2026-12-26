// The tenant's form maps and the answers no map covers yet (PADR-037 `05c` 65-67, 79-83; M5-05). The tables are in
// migration block 13; `applyFormMap` (form-mapping.ts) is the pure rule this store feeds.
//
// Rules:
//   * A map row is keyed by its source (a Meta route OR a hosted form), the vendor form id and the field key, never by
//     the question's label. A stored target is checked again when it is read: a row that does not fit its kind is
//     treated as no mapping (the answer is listed, never mis-filed).
//   * Maps are built on null-prototype objects: a field key may be `__proto__` or `constructor`.
//   * Unmapped answers are personal data: they are kept raw only for re-mapping, never logged, listed with counts,
//     shown as samples only for choice answers (an unknown option or clinic), deleted with an erased Contact and moved
//     to the survivor of a merge.
//   * Every call runs in the caller's tenant transaction (RLS); the source ids come from the route or the hosted form
//     the caller already resolved in that tenant, never from a request body.
import { sql, type TenantTx } from '../db/index.ts';
import { listFieldDefinitions } from '../fields/index.ts';
import type { FormQuestion } from '../leadads/types.ts';
import { CLICK_ID_NAMES } from './click-ids.ts';
import type {
  AdSharingTarget,
  ConsentTarget,
  ContactField,
  FieldTarget,
  FormMap,
  UnmappedAnswer,
  UnmappedReason,
  VisitPart,
} from './form-mapping.ts';
import { STANDARD_FIELDS } from './form-mapping.ts';

/** M16-05: a lead source (incoming webhook) is the third owner of a map; its form id is its own id. */
export type FormSource =
  | { readonly routeId: string }
  | { readonly hostedFormId: string }
  | { readonly leadSourceId: string };

/** A hosted form has one form: its map and its unmapped answers use this form id. */
export const HOSTED_FORM_ID = 'hosted';

const CONTACT_FIELDS: readonly ContactField[] = ['full_name', 'first_name', 'last_name', 'phone', 'email'];
const CHANNELS: readonly ConsentTarget['channel'][] = ['whatsapp', 'sms', 'email'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TABLE = 500;
const MAX_SAMPLES = 5;
/** a sample is a hint for mapping a choice, never the answer in full */
const MAX_SAMPLE_CHARS = 100;
const FORM_ID = /^[0-9A-Za-z_-]{1,64}$/;
/** PostgreSQL text cannot hold NUL; a value with one would fail the whole lead */
const clean = (v: string): string => v.split(String.fromCharCode(0)).join('').slice(0, 2_000);
const SAMPLE_REASONS: readonly UnmappedReason[] = ['unknown_option', 'unknown_location'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

/** A string table (answer value -> option key or Location id) on a null prototype, or undefined when malformed. */
function table(v: unknown, value: (x: unknown) => boolean): Readonly<Record<string, string>> | undefined {
  if (!isObj(v)) return undefined;
  const entries = Object.entries(v);
  if (entries.length === 0 || entries.length > MAX_TABLE) return undefined;
  const out: Record<string, string> = Object.create(null);
  for (const [k, x] of entries) {
    if (!text(k, 500) || !value(x)) return undefined;
    out[k] = x as string;
  }
  return out;
}

export type MapTarget = FieldTarget | ConsentTarget | AdSharingTarget;

/** Checks a target against its kind; anything that does not fit is `undefined` (treated as no mapping). */
export function parseTarget(kind: string, target: unknown): MapTarget | undefined {
  const t = isObj(target) ? target : undefined;
  if (!t) return undefined;
  switch (kind) {
    case 'ignore':
      return { kind: 'ignore' };
    case 'contact':
      return CONTACT_FIELDS.includes(t.field as ContactField)
        ? { kind: 'contact', field: t.field as ContactField }
        : undefined;
    case 'inquiry_field': {
      if (!text(t.fieldKey, 100) || !/^[a-z][a-z0-9_]*$/.test(t.fieldKey)) return undefined;
      if (t.options === undefined) return { kind: 'inquiry_field', fieldKey: t.fieldKey };
      const options = table(t.options, (x) => text(x, 100));
      return options ? { kind: 'inquiry_field', fieldKey: t.fieldKey, options } : undefined;
    }
    case 'location': {
      const values = table(t.values, (x) => typeof x === 'string' && UUID.test(x));
      return values ? { kind: 'location', values } : undefined;
    }
    case 'consent':
      return CHANNELS.includes(t.channel as ConsentTarget['channel']) && t.purpose === 'marketing'
        ? { kind: 'consent', channel: t.channel as ConsentTarget['channel'], purpose: 'marketing' }
        : undefined;
    case 'visit':
      return visitTarget(t);
    case 'ad_sharing':
      return t.choice === 'yes' || t.choice === 'no' ? { kind: 'ad_sharing', choice: t.choice } : undefined;
    default:
      return undefined;
  }
}

const VISIT_PARTS: readonly VisitPart[] = [
  'value',
  'click_id',
  'page',
  'referrer',
  'visitor_id',
  'clicked_at',
  'submitted_at',
];
const VALUE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** M16-05: a part of the lead's visit; a URL value or a click id names itself, a touch is the first or the latest. */
function visitTarget(t: Obj): MapTarget | undefined {
  const part = t.part as VisitPart;
  if (!VISIT_PARTS.includes(part)) return undefined;
  if (t.touch !== undefined && t.touch !== 'first' && t.touch !== 'latest') return undefined;
  const touch = t.touch as 'first' | 'latest' | undefined;
  const touched = part === 'value' || part === 'page' || part === 'referrer';
  if (touch !== undefined && !touched) return undefined;
  if (part === 'value') {
    if (typeof t.name !== 'string' || !VALUE_NAME.test(t.name) || CLICK_ID_NAMES.has(t.name))
      return undefined;
    return { kind: 'visit', part, name: t.name, ...(touch ? { touch } : {}) };
  }
  if (part === 'click_id') {
    if (typeof t.name !== 'string' || !CLICK_ID_NAMES.has(t.name)) return undefined;
    return { kind: 'visit', part, name: t.name };
  }
  if (t.name !== undefined) return undefined;
  return { kind: 'visit', part, ...(touch ? { touch } : {}) };
}

const sourceCols = (s: FormSource) =>
  'routeId' in s
    ? { route_id: s.routeId, hosted_form_id: null, lead_source_id: null }
    : 'hostedFormId' in s
      ? { route_id: null, hosted_form_id: s.hostedFormId, lead_source_id: null }
      : { route_id: null, hosted_form_id: null, lead_source_id: s.leadSourceId };

/**
 * Whether the source is this tenant's: a Meta lead route (any status: the maps of a disconnected Page stay) or a
 * hosted form. Another tenant's id and an unknown one answer false alike (RLS).
 */
export async function formSourceExists(tx: TenantTx, source: FormSource): Promise<boolean> {
  if ('routeId' in source) {
    if (!UUID.test(source.routeId)) return false;
    const r = await tx.db
      .selectFrom('inbound.route')
      .select('id')
      .where('id', '=', source.routeId)
      .where('system', '=', 'meta_leadgen')
      .executeTakeFirst();
    return r !== undefined;
  }
  if ('leadSourceId' in source) {
    if (!UUID.test(source.leadSourceId)) return false;
    const r = await tx.db
      .selectFrom('inbound.lead_source')
      .select('id')
      .where('id', '=', source.leadSourceId)
      .where('status', '<>', 'removed')
      .executeTakeFirst();
    return r !== undefined;
  }
  if (!UUID.test(source.hostedFormId)) return false;
  const r = await tx.db
    .selectFrom('inbound.hosted_form')
    .select('id')
    .where('id', '=', source.hostedFormId)
    .executeTakeFirst();
  return r !== undefined;
}

/** Whether a form id has the shape the map accepts (a vendor form id, or `hosted`). */
export const isFormId = (formId: string): boolean => FORM_ID.test(formId);

/** The map of one form, ready for `applyFormMap`. A malformed stored target is left out (its answers are listed). */
export async function loadFormMap(
  tx: TenantTx,
  source: FormSource,
  formId: string,
  defaultLocationId: string | null,
): Promise<FormMap> {
  const cols = sourceCols(source);
  let q = tx.db
    .selectFrom('inbound.form_field_map')
    .select(['field_key', 'kind', 'target'])
    .where('form_id', '=', formId);
  q = cols.route_id === null ? q.where('route_id', 'is', null) : q.where('route_id', '=', cols.route_id);
  q =
    cols.hosted_form_id === null
      ? q.where('hosted_form_id', 'is', null)
      : q.where('hosted_form_id', '=', cols.hosted_form_id);
  if (cols.lead_source_id !== null) q = q.where('lead_source_id', '=', cols.lead_source_id);
  const rows = await q.execute();
  const fields: Record<string, FieldTarget> = Object.create(null);
  const consents: Record<string, ConsentTarget | AdSharingTarget | { kind: 'ignore' }> = Object.create(null);
  for (const r of rows) {
    const t = parseTarget(r.kind, r.target);
    if (t === undefined) continue;
    if (t.kind === 'consent' || t.kind === 'ad_sharing') consents[r.field_key] = t;
    else if (t.kind === 'ignore') {
      // an ignored key is ignored as a question and as a checkbox (the two key spaces never mean different things)
      fields[r.field_key] = t;
      consents[r.field_key] = t;
    } else fields[r.field_key] = t;
  }
  return { fields, consents, defaultLocationId };
}

export class FormMapError extends Error {
  readonly code: 'invalid_target' | 'invalid_key';
  constructor(code: 'invalid_target' | 'invalid_key') {
    super(`form map: ${code}`);
    this.name = 'FormMapError';
    this.code = code;
  }
}

/** Maps one field (or changes its mapping). The target is checked before it is stored. */
export async function setFieldMapping(
  tx: TenantTx,
  source: FormSource,
  formId: string,
  fieldKey: string,
  target: MapTarget,
  now: Date,
): Promise<void> {
  if (!FORM_ID.test(formId) || !text(fieldKey, 200)) throw new FormMapError('invalid_key');
  const { kind, ...details } = target;
  const checked = parseTarget(kind, details);
  if (checked === undefined) throw new FormMapError('invalid_target');
  // what is stored is the checked target, never the caller's object (extra keys would be stored as configuration)
  const { kind: _k, ...clean } = checked;
  const stored = JSON.stringify(clean);
  const cols = sourceCols(source);
  await tx.db
    .insertInto('inbound.form_field_map')
    .values({
      ...cols,
      form_id: formId,
      field_key: fieldKey,
      kind,
      target: stored,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'route_id', 'hosted_form_id', 'form_id', 'field_key'])
        .doUpdateSet({ kind, target: stored, updated_at: now }),
    )
    .execute();
}

/** Removes a field's mapping; its next answers are listed as unmapped. Answers true when a row was removed. */
export async function removeFieldMapping(
  tx: TenantTx,
  source: FormSource,
  formId: string,
  fieldKey: string,
): Promise<boolean> {
  const cols = sourceCols(source);
  let q = tx.db
    .deleteFrom('inbound.form_field_map')
    .where('form_id', '=', formId)
    .where('field_key', '=', fieldKey);
  q = cols.route_id === null ? q.where('route_id', 'is', null) : q.where('route_id', '=', cols.route_id);
  q =
    cols.hosted_form_id === null
      ? q.where('hosted_form_id', 'is', null)
      : q.where('hosted_form_id', '=', cols.hosted_form_id);
  if (cols.lead_source_id !== null) q = q.where('lead_source_id', '=', cols.lead_source_id);
  const r = await q.executeTakeFirst();
  return r.numDeletedRows > 0n;
}

export interface FieldMapping {
  readonly fieldKey: string;
  readonly target: MapTarget;
  readonly updatedAt: Date;
}

/** The mappings of one form, for the admin (a malformed stored target is left out, as `loadFormMap` does). */
export async function listFieldMappings(
  tx: TenantTx,
  source: FormSource,
  formId: string,
): Promise<FieldMapping[]> {
  const cols = sourceCols(source);
  let q = tx.db
    .selectFrom('inbound.form_field_map')
    .select(['field_key', 'kind', 'target', 'updated_at'])
    .where('form_id', '=', formId);
  q = cols.route_id === null ? q.where('route_id', 'is', null) : q.where('route_id', '=', cols.route_id);
  q =
    cols.hosted_form_id === null
      ? q.where('hosted_form_id', 'is', null)
      : q.where('hosted_form_id', '=', cols.hosted_form_id);
  if (cols.lead_source_id !== null) q = q.where('lead_source_id', '=', cols.lead_source_id);
  const rows = await q.orderBy('field_key').execute();
  const out: FieldMapping[] = [];
  for (const r of rows) {
    const target = parseTarget(r.kind, r.target);
    if (target !== undefined)
      out.push({
        fieldKey: r.field_key,
        target,
        updatedAt: new Date(r.updated_at as unknown as string | Date),
      });
  }
  return out;
}

/**
 * A Page connected again after a remove gets a NEW route (a route row never changes, M5-05 review): the form maps of
 * this tenant's newest earlier route of the same Page that has maps are COPIED to the new route (rows of their own;
 * the old route keeps its maps). Runs in the connect's tenant transaction (RLS: another tenant's routes are never
 * seen). Answers the number of rows copied; a Page with no earlier route copies nothing.
 */
export async function copyFieldMappingsFromEarlierRoute(
  tx: TenantTx,
  route: { readonly routeId: string; readonly pageId: string },
  now: Date,
): Promise<number> {
  const earlier = await tx.db
    .selectFrom('inbound.route as r')
    .select('r.id')
    .where('r.system', '=', 'meta_leadgen')
    .where('r.external_id', '=', route.pageId)
    .where('r.id', '<>', route.routeId)
    .where((eb) =>
      eb.exists(
        eb.selectFrom('inbound.form_field_map as m').select('m.id').whereRef('m.route_id', '=', 'r.id'),
      ),
    )
    .orderBy('r.id', 'desc') // uuidv7: the newest route first
    .limit(1)
    .executeTakeFirst();
  if (!earlier) return 0;
  const rows = await tx.db
    .selectFrom('inbound.form_field_map')
    .select(['form_id', 'field_key', 'kind', 'target'])
    .where('route_id', '=', earlier.id)
    .where('hosted_form_id', 'is', null)
    .execute();
  if (rows.length === 0) return 0;
  await tx.db
    .insertInto('inbound.form_field_map')
    .values(
      rows.map((r) => ({
        route_id: route.routeId,
        hosted_form_id: null,
        form_id: r.form_id,
        field_key: r.field_key,
        kind: r.kind,
        target: JSON.stringify(r.target),
        created_at: now,
        updated_at: now,
      })),
    )
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'route_id', 'hosted_form_id', 'form_id', 'field_key']).doNothing(),
    )
    .execute();
  return rows.length;
}

/**
 * A field was mapped: its unmapped rows of that form go (all reasons). Their raw values are not applied to earlier
 * leads; the next answers follow the new mapping. Answers the number of rows deleted.
 */
export async function clearUnmappedOfField(
  tx: TenantTx,
  source: FormSource,
  formId: string,
  fieldKey: string,
): Promise<number> {
  const cols = sourceCols(source);
  let q = tx.db
    .deleteFrom('inbound.unmapped_answer')
    .where('form_id', '=', formId)
    .where('field_key', '=', fieldKey);
  q = cols.route_id === null ? q.where('route_id', 'is', null) : q.where('route_id', '=', cols.route_id);
  q =
    cols.hosted_form_id === null
      ? q.where('hosted_form_id', 'is', null)
      : q.where('hosted_form_id', '=', cols.hosted_form_id);
  if (cols.lead_source_id !== null) q = q.where('lead_source_id', '=', cols.lead_source_id);
  const r = await q.executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** Keeps a lead's unmapped answers (idempotent per lead, field and reason: a retried run adds nothing). */
export async function recordUnmapped(
  tx: TenantTx,
  input: {
    source: FormSource;
    formId: string;
    inboxId: string;
    contactId: string | null;
    unmapped: readonly UnmappedAnswer[];
  },
): Promise<number> {
  if (input.unmapped.length === 0) return 0;
  if (!FORM_ID.test(input.formId)) throw new FormMapError('invalid_key');
  const cols = sourceCols(input.source);
  // the source must be the inbox entry's own route or hosted form (never another form of the tenant)
  const entry = await tx.db
    .selectFrom('inbound.inbox')
    .select(['route_id', 'hosted_form_id', 'lead_source_id'])
    .where('id', '=', input.inboxId)
    .executeTakeFirst();
  if (
    !entry ||
    entry.route_id !== cols.route_id ||
    entry.hosted_form_id !== cols.hosted_form_id ||
    entry.lead_source_id !== cols.lead_source_id
  )
    throw new FormMapError('invalid_key');
  const r = await tx.db
    .insertInto('inbound.unmapped_answer')
    .values(
      input.unmapped.map((u) => ({
        ...cols,
        form_id: input.formId,
        field_key: clean(u.fieldKey).slice(0, 200) || '_',
        reason: u.reason,
        // raw values only with a Contact, so an erasure can find them (the database refuses otherwise)
        raw_values: input.contactId === null ? [] : u.values.slice(0, 50).map(clean),
        inbox_id: input.inboxId,
        contact_id: input.contactId,
      })),
    )
    .onConflict((oc) => oc.columns(['tenant_id', 'inbox_id', 'field_key', 'reason']).doNothing())
    .returning('id')
    .execute();
  return r.length;
}

export interface UnmappedSummary {
  readonly formId: string;
  /** the question's label as Meta last listed it (a Meta form only; shown, never a key); null when not read yet */
  readonly label: string | null;
  readonly fieldKey: string;
  readonly reason: UnmappedReason;
  readonly count: number;
  readonly lastSeen: Date;
  /** distinct answers, only for choice answers (an unknown option or clinic) and at most five; free text never */
  readonly samples: readonly string[];
}

/** The unmapped list of one source: counts by form, field and reason (the exit criterion "unmapped answers listed"). */
export async function listUnmapped(tx: TenantTx, source: FormSource): Promise<UnmappedSummary[]> {
  const cols = sourceCols(source);
  let counts = tx.db
    .selectFrom('inbound.unmapped_answer')
    .select((eb) => [
      'form_id',
      'field_key',
      'reason',
      eb.fn.countAll<string>().as('n'),
      eb.fn.max('created_at').as('last'),
    ])
    .groupBy(['form_id', 'field_key', 'reason']);
  counts =
    cols.route_id === null
      ? counts.where('route_id', 'is', null)
      : counts.where('route_id', '=', cols.route_id);
  counts =
    cols.hosted_form_id === null
      ? counts.where('hosted_form_id', 'is', null)
      : counts.where('hosted_form_id', '=', cols.hosted_form_id);
  if (cols.lead_source_id !== null) counts = counts.where('lead_source_id', '=', cols.lead_source_id);
  const groups = await counts.execute();
  // samples: only for choice answers (an unknown option or clinic), the newest few, cut short; never free text
  let sq = tx.db
    .selectFrom('inbound.unmapped_answer')
    .select(['form_id', 'field_key', 'reason', 'raw_values'])
    .where('reason', 'in', [...SAMPLE_REASONS])
    .where('contact_id', 'is not', null);
  sq = cols.route_id === null ? sq.where('route_id', 'is', null) : sq.where('route_id', '=', cols.route_id);
  sq =
    cols.hosted_form_id === null
      ? sq.where('hosted_form_id', 'is', null)
      : sq.where('hosted_form_id', '=', cols.hosted_form_id);
  if (cols.lead_source_id !== null) sq = sq.where('lead_source_id', '=', cols.lead_source_id);
  const sampleRows = await sq.orderBy('created_at', 'desc').limit(500).execute();
  const samples = new Map<string, Set<string>>();
  for (const r of sampleRows) {
    const key = JSON.stringify([r.form_id, r.field_key, r.reason]);
    const set = samples.get(key) ?? new Set<string>();
    for (const v of r.raw_values) if (set.size < MAX_SAMPLES) set.add(v.slice(0, MAX_SAMPLE_CHARS));
    samples.set(key, set);
  }
  // a Meta form's labels as Meta last listed them (block 13g); shown only, never a key
  const labels = new Map<string, string>();
  if (cols.route_id !== null)
    for (const q of await tx.db
      .selectFrom('inbound.form_question')
      .select(['form_id', 'field_key', 'label'])
      .where('route_id', '=', cols.route_id)
      .limit(MAX_QUESTIONS_LISTED)
      .execute())
      labels.set(JSON.stringify([q.form_id, q.field_key]), q.label);
  return groups
    .map(
      (g): UnmappedSummary => ({
        formId: g.form_id,
        label: labels.get(JSON.stringify([g.form_id, g.field_key])) ?? null,
        fieldKey: g.field_key,
        reason: g.reason,
        count: Number(g.n),
        lastSeen: new Date(g.last as unknown as string | Date),
        samples: [...(samples.get(JSON.stringify([g.form_id, g.field_key, g.reason])) ?? [])],
      }),
    )
    .sort((a, b) => b.count - a.count || a.fieldKey.localeCompare(b.fieldKey));
}

export interface FormQuestionView {
  readonly formId: string;
  readonly fieldKey: string;
  readonly label: string;
  readonly type: string;
  /** a tenant map row covers it */
  readonly mapped: boolean;
  /** a platform standard field (name, phone, e-mail): identity resolution takes it, no map is needed */
  readonly standard: boolean;
  readonly firstSeen: Date;
  readonly lastSeen: Date;
}

/** A connected Page's form questions as Meta last listed them, with whether each is mapped (the admin's to-do list). */
export async function listFormQuestions(tx: TenantTx, routeId: string): Promise<FormQuestionView[]> {
  const rows = await tx.db
    .selectFrom('inbound.form_question as q')
    .leftJoin('inbound.form_field_map as m', (j) =>
      j
        .onRef('m.tenant_id', '=', 'q.tenant_id')
        .onRef('m.route_id', '=', 'q.route_id')
        .onRef('m.form_id', '=', 'q.form_id')
        .onRef('m.field_key', '=', 'q.field_key'),
    )
    .select([
      'q.form_id',
      'q.field_key',
      'q.label',
      'q.question_type',
      'q.first_seen_at',
      'q.last_seen_at',
      'm.id as map_id',
    ])
    .where('q.route_id', '=', routeId)
    .orderBy('q.form_id')
    .orderBy('q.first_seen_at')
    .orderBy('q.field_key')
    .limit(MAX_QUESTIONS_LISTED)
    .execute();
  return rows.map((r) => ({
    formId: r.form_id,
    fieldKey: r.field_key,
    label: r.label,
    type: r.question_type,
    mapped: r.map_id !== null,
    standard: isStandardKey(r.field_key),
    firstSeen: new Date(r.first_seen_at as unknown as string | Date),
    lastSeen: new Date(r.last_seen_at as unknown as string | Date),
  }));
}

/** At most this many questions of one Page are listed (a Page has a handful of forms of a few questions each). */
const MAX_QUESTIONS_LISTED = 2_000;
const MAX_LABEL = 500;
const MAX_FIELD_KEY = 200;
const MAX_TYPE = 50;
const isStandardKey = (key: string): boolean => Object.hasOwn(STANDARD_FIELDS, key);

/**
 * Records the questions Meta lists for one form of a connected Page (block 13g): a new question is added, a known one
 * gets its current label and type (the mapping is keyed by the field key, so a renamed label keeps its mapping). Answers
 * the keys seen for the first time that are neither a standard field nor mapped: the admin is told about them. A
 * question with a key the table would refuse is skipped, never a failure of the whole form.
 */
export async function recordFormQuestions(
  tx: TenantTx,
  routeId: string,
  formId: string,
  questions: readonly FormQuestion[],
  now: Date,
): Promise<string[]> {
  if (!FORM_ID.test(formId)) throw new FormMapError('invalid_key');
  const byKey = new Map<string, { label: string; type: string }>();
  for (const q of questions) {
    if (typeof q?.key !== 'string' || q.key.length < 1 || q.key.length > MAX_FIELD_KEY) continue;
    if (byKey.has(q.key)) continue;
    const label =
      clean(typeof q.label === 'string' ? q.label : '')
        .trim()
        .slice(0, MAX_LABEL) || clean(q.key);
    const type =
      clean(typeof q.type === 'string' ? q.type : '')
        .trim()
        .slice(0, MAX_TYPE) || 'CUSTOM';
    byKey.set(clean(q.key), { label, type });
  }
  const fresh: string[] = [];
  for (const [key, q] of byKey) {
    if (key.length < 1) continue;
    // PostgreSQL 18's RETURNING OLD: no old row means this statement inserted it (migration review L1)
    const r = await sql<{ inserted: boolean }>`
      insert into inbound.form_question (route_id, form_id, field_key, label, question_type, first_seen_at, last_seen_at)
      values (${routeId}, ${formId}, ${key}, ${q.label}, ${q.type}, ${now}, ${now})
      on conflict (tenant_id, route_id, form_id, field_key)
      do update set label = excluded.label, question_type = excluded.question_type,
                    -- two overlapping reads: the older one finishing last never moves the time back (review L2)
                    last_seen_at = greatest(form_question.last_seen_at, excluded.last_seen_at)
      returning (old.id is null) as inserted`.execute(tx.db);
    if (r.rows[0]?.inserted) fresh.push(key);
  }
  if (fresh.length === 0) return [];
  const mapped = new Set(
    (
      await tx.db
        .selectFrom('inbound.form_field_map')
        .select('field_key')
        .where('route_id', '=', routeId)
        .where('form_id', '=', formId)
        .where('field_key', 'in', fresh)
        .execute()
    ).map((m) => m.field_key),
  );
  return fresh.filter((k) => !mapped.has(k) && !isStandardKey(k));
}

/** Erasure: an erased Contact's unmapped answers go with it. Answers the number of rows deleted. */
export async function deleteUnmappedOfContacts(tx: TenantTx, contactIds: readonly string[]): Promise<number> {
  if (contactIds.length === 0) return 0;
  const r = await tx.db
    .deleteFrom('inbound.unmapped_answer')
    .where('contact_id', 'in', [...contactIds])
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** Merge: the loser's unmapped answers now belong to the survivor. */
export async function moveUnmappedToSurvivor(
  tx: TenantTx,
  loserId: string,
  survivorId: string,
): Promise<number> {
  const r = await tx.db
    .updateTable('inbound.unmapped_answer')
    .set({ contact_id: survivorId })
    .where('contact_id', '=', loserId)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/**
 * Inquiry fields an integration may fill: active, with no visibility permission of their own, not unique and not owned
 * by an external system. The same rule as the intake's writes and the field-map route's check (isolation review M2).
 */
export async function writableInquiryFieldKeys(tx: TenantTx): Promise<Set<string>> {
  const defs = await listFieldDefinitions(tx, 'inquiry');
  return new Set(
    defs
      .filter((d) => d.status === 'active' && d.permission === null && !d.unique && d.externalOwner === null)
      .map((d) => d.key),
  );
}

/**
 * An unknown option of an Inquiry field keeps its answer only when that field may be filled by an integration: an
 * answer aimed at a restricted (health) field is listed without its value, so it never reaches the samples of the
 * unmapped list past the field's own visibility (isolation review M2; the field may have become restricted since it
 * was mapped).
 */
export async function withoutRestrictedValues(
  tx: TenantTx,
  map: FormMap,
  unmapped: readonly UnmappedAnswer[],
): Promise<UnmappedAnswer[]> {
  if (!unmapped.some((u) => u.reason === 'unknown_option')) return [...unmapped];
  const writable = await writableInquiryFieldKeys(tx);
  return unmapped.map((u) => {
    if (u.reason !== 'unknown_option') return u;
    const target = Object.hasOwn(map.fields, u.fieldKey) ? map.fields[u.fieldKey] : undefined;
    const allowed = target?.kind === 'inquiry_field' && writable.has(target.fieldKey);
    return allowed ? u : { ...u, values: [] };
  });
}
