// Conditions of a workflow (PADR-051 `05d` 90, M6-04): a step that lets the run go on only while something is true,
// and otherwise ends it. Two kinds, both built from platform parts only (no formulas, no scripts, no free text):
//
// - `field`: a custom field of the trigger's own record, with an operator that fits the field's TYPE. The value is read
//   from the platform's typed field index (`platform.field_value_index`), which holds a value for every field that is
//   filterable or unique; so only such a field can be named. A condition on a field that is archived, purged or
//   missing is never evaluated as empty: the run stops and says why (`blocked_*`, below).
// - `business_hours`: whether "now" is inside the Location's business hours, in the Location's own time zone, with its
//   holidays (the locale component). Only for a booking, which is the one record with a Location here.
// - `contact_tag`: whether the person the run is about carries one of the tenant's own tags (PADR-086 point 7). The tag
//   is named by its id, never by its label, so no tenant text enters the definition. It is read through an injected
//   port, because the platform engine may not import the Contact module; without that port, or when the tag is missing
//   or retired, or when no contact can be resolved from the run's record, the run is `blocked`, never "false".
// - `visit` (M6-04b; PADR-051 `05d` 97-100): what the person's VISITS say, read through an injected port from the
//   published view `platform.rv_contact_visit`. Two tests, both platform parts only:
//   * `upcoming_booking` `present` | `absent`: the person has another visit still to come (it starts after "now", the
//     visit is not cancelled, their seat is booked or confirmed). The run's own booking never counts, so a reminder
//     run does not see its own visit. `absent` placed after a wait is the exit "a new booking for this Contact".
//   * `days_since_attended` `gte` | `lt` `days`: whole 24-hour periods from the START of their latest attended visit
//     to "now" (instants, so no zone or daylight-saving question). Someone who never attended answers FALSE for both
//     operators: a recall never goes to a person who never came.
//   "Now" is the platform clock. No port, no Contact, an erased Contact, or a group whose people disagree BLOCKS the run.
//
// - `fact` (M16-08b): a fact about the run's own record that a module declares through an injected port
//   (`RecordFactsPort`, one per record type): for a lead its stage, lost reason, Location, assigned person, source, new
//   or existing customer, a repeated lead. Only what a port declares exists, so name, phone, e-mail, note and message
//   can never be asked. No port, a fact that is not declared, or a record (or its Contact) that is gone BLOCKS the run.
//
// Typed values (M16-08b; PADR-101 section 36, amendment 3 in section 40): ordinary (normal class) text can be compared
// with a word the author typed, held to `typed-value.ts` (200 characters, never an e-mail or phone look-alike). A
// sensitive or health field keeps exactly the operators it had before M16-08b and never takes a typed value.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { type FieldDefinition, getFieldDefinition } from '../fields/index.ts';
import { getLocationLocale, isOpenAt } from '../locale/index.ts';
import type { Classification, FieldDef } from '../policy/index.ts';
import { erasedAmong } from '../retention/index.ts';
import { allStepsOf } from './setups.ts';
import { normalizeText, typedValueError, valuesListError } from './typed-value.ts';

export type FieldOperator =
  | 'eq'
  | 'neq'
  | 'gte'
  | 'lte'
  | 'gt'
  | 'lt'
  | 'contains'
  | 'not_contains'
  | 'in'
  | 'not_in'
  | 'is_set'
  | 'is_empty';
export type FieldType = FieldDef['type'];

export type ConditionStep =
  | {
      id: string;
      type: 'condition';
      kind: 'field';
      /** the field catalogue id, `<entity>.cf_<32 hex>` (`catalogueId` in the fields module) */
      field: string;
      op: FieldOperator;
      value?: string | number | boolean;
      /** `in` / `not_in` only: 1 to 50 option ids or typed values */
      values?: string[];
    }
  | {
      id: string;
      type: 'condition';
      kind: 'fact';
      /** a fact a module declared for the record type, `<entity>.<name>` (`RecordFactsPort`) */
      fact: string;
      op: FieldOperator;
      value?: string | number | boolean;
      values?: string[];
    }
  | { id: string; type: 'condition'; kind: 'business_hours'; when: 'open' | 'closed' }
  | {
      id: string;
      type: 'condition';
      kind: 'contact_tag';
      /** the tag definition's uuid (`contact.tag_definition.id`) */
      tag: string;
      /** true: the run goes on while the person CARRIES the tag; false: while they do not */
      has: boolean;
    }
  | { id: string; type: 'condition'; kind: 'visit'; test: 'upcoming_booking'; is: 'present' | 'absent' }
  | {
      id: string;
      type: 'condition';
      kind: 'visit';
      test: 'days_since_attended';
      op: 'gte' | 'lt';
      /** whole days, 0..3650 */
      days: number;
    };

/** The longest "days since the last visit" a condition may name: ten years. */
export const MAX_VISIT_DAYS = 3650;

/** What one person's visits say, as of the "now" the engine passed in. */
export interface VisitFacts {
  /** another visit still to come: starts after now, visit not cancelled, seat booked or confirmed, not the run's own */
  upcoming: boolean;
  /** the start of the latest visit their seat ATTENDED, or null when they never attended one */
  lastAttendedStartsAt: Date | null;
}

/**
 * How the engine asks about a person's visits, without importing a module. The composition root wires it
 * (src/app/workflow-visits.ts); left out, every `visit` condition blocks instead of guessing.
 */
export interface VisitPort {
  /** the record types a Contact can be resolved from, for the publish check (`contact`, `inquiry`, `booking`) */
  entityTypes: readonly string[];
  /**
   * The facts for each person the run is about, or a blocked code: `blocked_no_contact` when no Contact can be found
   * (record type without one, record gone, a merged Contact), `blocked_record_gone` when one of them is erased.
   * `seatStates`: for a booking run, the seats whose people the run is about (the trigger's own `seatStates`).
   */
  factsOf: (
    tx: TenantTx,
    run: { entityType: string; entityId: string },
    q: { now: Date; seatStates: readonly string[] },
  ) => Promise<VisitFacts[] | { blocked: 'blocked_no_contact' | 'blocked_record_gone' }>;
}

/**
 * How the engine asks the Contact module about tags, without importing it (`.dependency-cruiser.cjs`
 * platform-does-not-import-modules). The composition root wires it; a worker or test that leaves it out makes every
 * `contact_tag` condition block instead of guessing.
 */
export interface ContactTagPort {
  /** the record types a contact can be resolved from, for the publish check (`contact`, `inquiry`, `booking`) */
  entityTypes: readonly string[];
  /** the tag definition in this tenant, or undefined when it is not there (deleted, or another tenant's id) */
  definition: (tx: TenantTx, tagId: string) => Promise<{ retired: boolean } | undefined>;
  /**
   * Whether the person this run is about carries the tag. `undefined` when no answer can be trusted: the record type
   * has no contact, the contact is gone or erased, or more than one candidate disagrees.
   */
  carriedBy: (
    tx: TenantTx,
    run: { entityType: string; entityId: string },
    tagId: string,
  ) => Promise<boolean | undefined>;
}

/** A fact's value as a port reads it: text (an id or a code for a choice), a number, a yes/no, or an instant. */
export type FactValue = string | number | boolean | Date;

/** One fact a module declares for conditions on its record type (M16-08b). */
export interface RecordFact {
  /**
   * id `<entity>.<name>`, type, label, the permission that makes it readable (tenant-wide, as for any field a condition
   * names) and classification `normal`. Checked with the same field catalogue as custom fields (`catalogueFor`).
   */
  field: FieldDef;
  /** only "is there one" may be asked (`is_set`, `is_empty`); the value is never compared or shown (click ids) */
  presenceOnly?: boolean;
  /** a typed value may be a plain run of digits (a URL value: campaign ids; amendment 3 to PADR-101) */
  plainNumbers?: boolean;
  /** a choice fact: a code naming where the editor finds its choices (`inquiry_stages`, `memberships`, `customer_kinds`) */
  optionsFrom?: string;
  /** a choice fact with a fixed set of codes (`new`, `existing`): checked here instead of `liveOptions` */
  options?: readonly string[];
}

/** One choice of a choice fact (M16-08d): its id, the tenant's word for it, and whether it is retired. */
export interface FactChoice {
  id: string;
  label: string | null;
  retired: boolean;
}

/** M16-08d B6: the kinds of record an automation can name, for the "used by" warning before one is retired. */
export const USE_KINDS = ['stage', 'field', 'option', 'tag', 'template', 'url_name'] as const;
export type UseKind = (typeof USE_KINDS)[number];
/** A record a definition names: a uuid (stage, field definition, option, tag) or a code (template, URL name). */
export interface RecordUse {
  kind: UseKind;
  id: string;
}

/**
 * How the engine asks a module about the facts of its record type, without importing it (M16-08b). The composition
 * root registers it in the API AND the worker (src/app/workflow-facts.ts); left out, every `fact` condition blocks.
 * Its shape takes URL values and click ids (part 2) without a change: they are more facts.
 */
export interface RecordFactsPort {
  /** the record type the facts are about (`inquiry`) */
  entityType: string;
  /** the facts this tenant may name now (inside the tenant transaction: kept URL names are per tenant) */
  facts: (tx: TenantTx) => Promise<readonly RecordFact[]>;
  /**
   * One fact by id, or undefined (M16-08b part 2): the same answer as `facts(tx).find(...)`, without building the facts a
   * condition does not name. Optional: a port without it is asked for the whole list.
   */
  factOf?: (tx: TenantTx, factId: string) => Promise<RecordFact | undefined>;
  /** the fact that names the record's Location, so office hours can be asked for this record type */
  locationFact?: string;
  /** which of these choice ids may be chosen now: in this tenant, not retired, not removed */
  liveOptions: (tx: TenantTx, factId: string, ids: readonly string[]) => Promise<ReadonlySet<string>>;
  /**
   * M16-08d: the choices of a choice fact that has a list (`optionsFrom`), for the builder's pickers: this tenant's own
   * list, retired ones marked. A person is named by id only (`label` null: staff have no name of their own; the route adds the sign-in e-mail for a
   * caller who may manage members).
   * Without it, the list is not offered.
   */
  choices?: (tx: TenantTx, factId: string) => Promise<readonly FactChoice[]>;
  /**
   * M16-08d B6: the records a condition on this fact names (a stage by id, a URL name by code), for the "used by" warning
   * before one is retired. `values` are the condition's value(s) as text. Optional: a fact without it names nothing.
   */
  usesOf?: (factId: string, values: readonly string[]) => readonly RecordUse[];
  /**
   * the fact's value now: a value, null (empty), or why it cannot be read (never "empty" when in doubt). `at.now` is the
   * platform clock's time (M16-08b part 2: whether a click id may have been deleted yet); a reader that needs no time ignores it.
   */
  read: (
    tx: TenantTx,
    run: { entityType: string; entityId: string },
    factId: string,
    at?: { now: Date },
  ) => Promise<FactValue | null | { blocked: string }>;
}

/**
 * Which Contacts a run is about (M16-08b, point B), for the ONE check made before every condition of every kind: a run
 * whose record or whose person is erased is `blocked_record_gone`, never judged on what erasure left ("empty" would make
 * `is_empty`, `neq` and `not_contains` true). Registered by the composition root in the API and the worker
 * (src/app/workflow-people.ts), the same list the `visit` condition uses.
 */
export interface RecordPeoplePort {
  /** the record types it answers for (`contact`, `inquiry`, `booking`, `task`); any other goes on as before */
  entityTypes: readonly string[];
  /**
   * The Contacts the run is about: `[]` when the record has none by design (a task without a Contact, a booking with no
   * seat in the trigger's states), `undefined` when the record itself is not there.
   */
  contactsOf: (
    tx: TenantTx,
    run: { entityType: string; entityId: string },
    q: { seatStates: readonly string[] },
  ) => Promise<string[] | undefined>;
}

/** The operators each field type offers (PADR-036's "type-aware operators"). `text` and `reference` only test presence. */
export const OPERATORS_BY_TYPE: Record<FieldType, readonly FieldOperator[]> = {
  text: ['is_set', 'is_empty'],
  reference: ['is_set', 'is_empty'],
  choice: ['eq', 'neq', 'is_set', 'is_empty'],
  number: ['eq', 'neq', 'gte', 'lte', 'is_set', 'is_empty'],
  boolean: ['eq', 'is_set', 'is_empty'],
  date: ['eq', 'gte', 'lte', 'is_set', 'is_empty'],
  datetime: ['gte', 'lte', 'is_set', 'is_empty'],
};

/**
 * The operators M16-08b adds for an ORDINARY (normal class) field or fact. A sensitive or health field keeps exactly
 * `OPERATORS_BY_TYPE` (amendment 3 to PADR-101), so the conditions possible on it before stay possible, and nothing more.
 */
const ADDED_BY_TYPE: Record<FieldType, readonly FieldOperator[]> = {
  text: ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in'],
  reference: [],
  choice: ['in', 'not_in'],
  number: ['gt', 'lt'],
  boolean: [],
  date: ['gt', 'lt'],
  datetime: ['gt', 'lt'],
};

const PRESENCE: readonly FieldOperator[] = ['is_set', 'is_empty'];

/**
 * The one answer to "which operators may this field or fact be asked with", for the publish check, the run and the
 * list of condition fields alike. `presenceOnly`: only whether there is a value (click ids).
 */
export function operatorsFor(
  type: FieldType,
  classification: Classification,
  presenceOnly = false,
): readonly FieldOperator[] {
  if (presenceOnly) return PRESENCE;
  if (classification !== 'normal') return OPERATORS_BY_TYPE[type];
  const added = ADDED_BY_TYPE[type];
  const base = OPERATORS_BY_TYPE[type];
  return [...base.filter((o) => !PRESENCE.includes(o)), ...added, ...PRESENCE];
}

/** Operators that take a list (`values`) instead of one `value`. */
export const takesList = (op: string): boolean => op === 'in' || op === 'not_in';

const ALL_OPERATORS: readonly string[] = [
  'eq',
  'neq',
  'gte',
  'lte',
  'gt',
  'lt',
  'contains',
  'not_contains',
  'in',
  'not_in',
  'is_set',
  'is_empty',
];
const ORDER_OPERATORS: readonly string[] = ['gte', 'lte', 'gt', 'lt'];
const FACT_REF = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/;
const FACT_REF_MAX = 160;
const FIELD_REF = /^([a-z][a-z0-9_]*)\.cf_([0-9a-f]{32})$/;

/** `<entity>.cf_<32 hex>` to the entity type and the definition's uuid, or null if it is not that shape. */
export function parseFieldRef(ref: string): { entityType: string; definitionId: string } | null {
  const m = FIELD_REF.exec(ref);
  if (!m) return null;
  const h = m[2] as string;
  return {
    entityType: m[1] as string,
    definitionId: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
  };
}

/** Every field a definition's conditions name (for the publish check). */
export function referencedFields(definition: unknown): string[] {
  const out = new Set<string>();
  for (const s of allStepsOf(definition)) {
    const c = s as Partial<ConditionStep>;
    if (c.type === 'condition' && c.kind === 'field' && typeof c.field === 'string') out.add(c.field);
  }
  return [...out].sort();
}

/** Every fact a definition's conditions name. */
export function referencedFacts(definition: unknown): string[] {
  const out = new Set<string>();
  for (const s of allStepsOf(definition)) {
    const c = s as Partial<ConditionStep> & { fact?: unknown };
    if (c.type === 'condition' && c.kind === 'fact' && typeof c.fact === 'string') out.add(c.fact);
  }
  return [...out].sort();
}

/** Every tag a definition's conditions name (for the publish check). */
export function referencedTags(definition: unknown): string[] {
  const out = new Set<string>();
  for (const s of allStepsOf(definition)) {
    const c = s as Partial<ConditionStep> & { tag?: unknown };
    if (c.type === 'condition' && c.kind === 'contact_tag' && typeof c.tag === 'string') out.add(c.tag);
  }
  return [...out].sort();
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A real calendar date `YYYY-MM-DD` (not `2026-13-45`). */
export const isCalendarDate = (v: string): boolean => {
  if (!DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  // `toISOString` throws on an invalid date (2026-13-45), so test first; then round-trip to catch 2026-02-31
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
/** A full ISO 8601 instant WITH a zone (`Z` or an offset), never the loose forms `Date` also accepts, which would let a
 *  typed-in word through ("Jane Doe 2020" parses) and read a zone-less value in the server's own zone. */
export const isIsoDateTime = (v: string): boolean =>
  DATETIME_RE.test(v) && !Number.isNaN(new Date(v).getTime());

/** Whether an operator takes an operand (`is_set` and `is_empty` take none). */
export const needsOperand = (op: string) => op !== 'is_set' && op !== 'is_empty';

/**
 * What is wrong with a condition's SHAPE, without looking at any field definition (that is the publish check's job,
 * it needs the database): a code, or null when the shape is fine.
 */
export function conditionShapeError(s: Record<string, unknown>): string | null {
  const allowed =
    s.kind === 'field'
      ? ['id', 'type', 'kind', 'field', 'op', 'value', 'values']
      : s.kind === 'fact'
        ? ['id', 'type', 'kind', 'fact', 'op', 'value', 'values']
        : s.kind === 'business_hours'
          ? ['id', 'type', 'kind', 'when']
          : s.kind === 'contact_tag'
            ? ['id', 'type', 'kind', 'tag', 'has']
            : s.kind === 'visit'
              ? s.test === 'upcoming_booking'
                ? ['id', 'type', 'kind', 'test', 'is']
                : ['id', 'type', 'kind', 'test', 'op', 'days']
              : null;
  if (!allowed) return 'unknown_kind';
  if (Object.keys(s).some((k) => !allowed.includes(k))) return 'unknown_key';
  if (s.kind === 'visit') {
    if (s.test === 'upcoming_booking') return s.is === 'present' || s.is === 'absent' ? null : 'invalid';
    if (s.test !== 'days_since_attended') return 'unknown_test';
    if (s.op !== 'gte' && s.op !== 'lt') return 'unknown_operator';
    return typeof s.days === 'number' && Number.isInteger(s.days) && s.days >= 0 && s.days <= MAX_VISIT_DAYS
      ? null
      : 'value_invalid';
  }
  if (s.kind === 'business_hours') return s.when === 'open' || s.when === 'closed' ? null : 'invalid';
  if (s.kind === 'contact_tag') {
    // the id only: a label would put tenant text, and a tag can be named after a person's state, into the definition
    if (typeof s.tag !== 'string' || !UUID_RE.test(s.tag)) return 'invalid_tag';
    return typeof s.has === 'boolean' ? null : 'invalid';
  }
  if (s.kind === 'fact') {
    if (typeof s.fact !== 'string' || s.fact.length > FACT_REF_MAX || !FACT_REF.test(s.fact))
      return 'invalid_fact';
  } else if (typeof s.field !== 'string' || !parseFieldRef(s.field)) return 'invalid_field';
  if (typeof s.op !== 'string' || !ALL_OPERATORS.includes(s.op)) return 'unknown_operator';
  if (takesList(s.op)) {
    if (s.value !== undefined) return 'value_unexpected';
    const listError = valuesListError(s.values);
    if (listError) return listError;
    for (const v of s.values as string[]) {
      const why = stringOperandError(v);
      if (why) return why;
    }
    return null;
  }
  if (s.values !== undefined) return 'value_unexpected';
  if (needsOperand(s.op)) {
    if (!['string', 'number', 'boolean'].includes(typeof s.value)) return 'value_missing';
    if (typeof s.value === 'number' && !Number.isFinite(s.value)) return 'value_invalid';
    if (typeof s.value === 'string') {
      // an order (greater, less) is asked of a date or an instant, never of typed text: only `eq`, `neq` and
      // `contains` / `not_contains` can carry a typed value
      if (ORDER_OPERATORS.includes(s.op) && !isPlainOperand(s.value)) return 'value_invalid';
      return stringOperandError(s.value);
    }
  } else if (s.value !== undefined) return 'value_unexpected';
  return null;
}

/** A string that is a date, an ISO instant or an id (a choice option): not a typed value. */
export const isPlainOperand = (v: string): boolean =>
  isCalendarDate(v) || isIsoDateTime(v) || UUID_RE.test(v);

/**
 * A string operand without knowing its field: a date, an instant or an id; anything else is a TYPED value and held to
 * `typed-value.ts`. The plain-digit rule needs the target (a URL value may hold a campaign id), so the draft and publish
 * checks apply it; here only what is refused everywhere is refused.
 */
function stringOperandError(v: string): string | null {
  if (isPlainOperand(v)) return null;
  return typedValueError(v, { plainNumbers: true });
}

/** Whether `value` is a legal operand for this field type (the publish check; options are checked against the definition). */
export function operandError(
  type: FieldType,
  value: unknown,
  options: { id: string; retired: boolean }[],
): string | null {
  switch (type) {
    case 'number':
      return typeof value === 'number' ? null : 'value_invalid';
    case 'boolean':
      return typeof value === 'boolean' ? null : 'value_invalid';
    case 'date':
      return typeof value === 'string' && isCalendarDate(value) ? null : 'value_invalid';
    case 'datetime':
      return typeof value === 'string' && isIsoDateTime(value) ? null : 'value_invalid';
    case 'choice':
      return typeof value === 'string' &&
        UUID_RE.test(value) &&
        options.some((o) => o.id === value && !o.retired)
        ? null
        : 'value_invalid';
    case 'text':
      // a typed value (M16-08b), with the strict digit rule of a custom field; the class is checked by the caller
      return typeof value === 'string' ? typedValueError(value) : 'value_invalid';
    default:
      return 'value_invalid'; // a reference takes no operand
  }
}

/** What a run does with a condition. `blocked` is a fail-closed stop with a reason code; it is never "false". */
export type ConditionResult = 'true' | 'false' | { blocked: string };

interface IndexRow {
  value_text: string | null;
  value_number: string | null;
  value_bool: boolean | null;
  value_date: string | Date | null;
  value_ts: Date | string | null;
}

/**
 * A `date` value as `YYYY-MM-DD`, the form the field index and a condition's operand use. A calendar date carries no
 * zone: a Date object stands for that day at UTC midnight (as `typed()` and the index store it), so it is read in UTC.
 */
const dateText = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

/** The index row as one value (null: no value), so a custom field and a fact are compared by the same rules. */
function valueOfRow(type: FieldType, row: IndexRow | undefined): FactValue | null {
  if (!row) return null;
  switch (type) {
    case 'number':
      return row.value_number === null ? null : Number(row.value_number);
    case 'boolean':
      return row.value_bool;
    case 'date':
      return row.value_date === null ? null : dateText(row.value_date);
    case 'datetime':
      return row.value_ts === null ? null : new Date(row.value_ts as Date | string);
    default:
      return row.value_text; // text, choice (the option id), reference
  }
}

/**
 * One comparison, for custom fields and facts alike. Old operators keep their old meaning: a value that is not there
 * equals nothing and is "not equal" to everything; it is below and above nothing. The new ones follow the same rule:
 * an empty value does not contain the word and is in no list, so `not_contains` and `not_in` are true for it.
 * Text is compared without capital letters and outer spaces, on both sides; a choice (an id or a code) exactly.
 */
function compareValue(
  type: FieldType,
  actual: FactValue | null,
  op: FieldOperator,
  operand: unknown,
  values: readonly string[] | undefined,
): boolean {
  const empty = actual === null; // as before M16-08b: a stored empty text is a value
  if (op === 'is_set') return !empty;
  if (op === 'is_empty') return empty;
  if (empty) return op === 'neq' || op === 'not_contains' || op === 'not_in';
  const text = (v: unknown) =>
    type === 'text' ? normalizeText(String(v)) : type === 'date' ? dateText(v) : String(v);
  if (op === 'in' || op === 'not_in') {
    const hit = (values ?? []).some((v) => text(v) === text(actual));
    return op === 'in' ? hit : !hit;
  }
  if (op === 'contains' || op === 'not_contains') {
    const hit = text(actual).includes(text(operand));
    return op === 'contains' ? hit : !hit;
  }
  let cmp: number;
  switch (type) {
    case 'number':
      cmp = Number(actual) - Number(operand);
      break;
    case 'boolean':
      cmp = actual === operand ? 0 : 1;
      break;
    case 'date': {
      // a fact may hand over a Date: compared as its calendar day, never as the Date's long text
      const v = dateText(actual);
      cmp = v < String(operand) ? -1 : v > String(operand) ? 1 : 0;
      break;
    }
    case 'datetime':
      cmp = new Date(actual as Date | string).getTime() - new Date(String(operand)).getTime();
      break;
    default:
      cmp = text(actual) === text(operand) ? 0 : 1; // choice (exact id or code) and text (normalised)
  }
  switch (op) {
    case 'eq':
      return cmp === 0;
    case 'neq':
      return cmp !== 0;
    case 'gte':
      return cmp >= 0;
    case 'gt':
      return cmp > 0;
    case 'lt':
      return cmp < 0;
    default:
      return cmp <= 0; // lte
  }
}

/** Whether the run's own record is in the erasure ledger (ids only): its values and its tags are gone. */
async function isErased(tx: TenantTx, run: { entityType: string; entityId: string }): Promise<boolean> {
  const gone = await tx.db
    .selectFrom('platform.erasure_ledger')
    .select('record_id')
    .where('entity_type', '=', run.entityType)
    .where('record_id', '=', run.entityId)
    .executeTakeFirst();
  return gone !== undefined;
}

/**
 * Runs a condition for one run, inside the run's tenant transaction (so only this tenant's definitions and values are
 * visible). Fails closed: a field that is missing, archived, purged, of another record type, not indexed, or asked
 * with an operator its type does not offer is `blocked`, never evaluated as empty (PADR-009 Stage 04).
 */
export async function evaluateCondition(
  tx: TenantTx,
  step: ConditionStep,
  run: { entityType: string; entityId: string },
  ctx: {
    clock: Clock;
    locationId: () => Promise<string | null>;
    contactTags?: ContactTagPort;
    visits?: VisitPort;
    /** the facts port of the run's own record type (M16-08b), when one is registered */
    facts?: RecordFactsPort;
    /** which Contacts the run is about (M16-08b): checked for erasure before every condition */
    people?: RecordPeoplePort;
    /** for a booking run: the seat states the run's trigger is about (default: booked, confirmed) */
    seatStates?: readonly string[];
  },
): Promise<ConditionResult> {
  // M16-08b (point B): before ANY condition, the record and the people it is about must still be there and not erased.
  // Erasure takes a lead's visit and a person's values, which would otherwise read as "empty" and could send a message.
  const gone = await recordGone(tx, run, ctx);
  if (gone) return gone;
  if (step.kind === 'visit') return evaluateVisit(tx, step, run, ctx);
  if (step.kind === 'fact') return evaluateFact(tx, step, run, ctx.facts, ctx.clock);
  if (step.kind === 'business_hours') {
    const locationId = await ctx.locationId();
    if (!locationId) return { blocked: 'blocked_no_location' };
    const locale = await getLocationLocale(tx.db, locationId);
    if (!locale) return { blocked: 'blocked_no_location' };
    const open = isOpenAt(
      ctx.clock.now(),
      locale.settings.businessHours,
      locale.settings.holidays,
      locale.settings.timeZone,
    );
    return open === (step.when === 'open') ? 'true' : 'false';
  }
  if (step.kind === 'contact_tag') {
    // No port wired (a worker without the Contact module, a test): block. Guessing "the person has no such tag" would
    // let a workflow written to spare a held or opted-out person run for exactly that person.
    if (!ctx.contactTags) return { blocked: 'blocked_unknown_tag' };
    const def = await ctx.contactTags.definition(tx, step.tag);
    // retired counts as missing here: the tenant took the label out of use, so no run decides on it any more
    if (!def || def.retired) return { blocked: 'blocked_unknown_tag' };
    if (await isErased(tx, run)) return { blocked: 'blocked_record_gone' };
    const carried = await ctx.contactTags.carriedBy(tx, run, step.tag);
    if (carried === undefined) return { blocked: 'blocked_no_contact' };
    return carried === step.has ? 'true' : 'false';
  }
  const def = await indexedFieldOf(tx, step.field, run);
  if ('blocked' in def) return def;
  if (!operatorsFor(def.type, def.classification).includes(step.op))
    return { blocked: 'blocked_unknown_operator' };
  const found = await indexRowOf(tx, def, run);
  if (found && 'blocked' in found) return found;
  return compareValue(def.type, valueOfRow(def.type, found), step.op, step.value, step.values)
    ? 'true'
    : 'false';
}

/**
 * The one erasure check before every condition (M16-08b, point B): `blocked_record_gone` when the record is not there,
 * is itself erased, or when EVERY person the run is about is erased. A record type the people port does not answer for
 * (or no port: a test, a process without it) goes on as before, where each kind keeps its own check.
 */
async function recordGone(
  tx: TenantTx,
  run: { entityType: string; entityId: string },
  ctx: { people?: RecordPeoplePort; seatStates?: readonly string[] },
): Promise<{ blocked: 'blocked_record_gone' } | null> {
  const port = ctx.people;
  if (!port?.entityTypes.includes(run.entityType)) return null;
  const people = await port.contactsOf(tx, run, { seatStates: ctx.seatStates ?? SEATS_COMING });
  // the record itself not there: nothing to judge (never "empty")
  if (people === undefined) return { blocked: 'blocked_record_gone' };
  const erased = await erasedAmong(tx, [run.entityId, ...people]);
  if (erased.has(run.entityId)) return { blocked: 'blocked_record_gone' };
  // every person of the run erased: nobody is left to act for. One erased person among several does NOT stop the
  // others: the `visit` and `contact_tag` conditions check each person, and every action that acts per person skips
  // the erased one (message, tag)
  if (people.length > 0 && people.every((p) => erased.has(p))) return { blocked: 'blocked_record_gone' };
  return null;
}

/** One fact of a port by id: through `factOf` when the port has it, else from its whole list. */
export async function factById(
  tx: TenantTx,
  port: RecordFactsPort,
  factId: string,
): Promise<RecordFact | undefined> {
  return port.factOf ? port.factOf(tx, factId) : (await port.facts(tx)).find((f) => f.field.id === factId);
}

/**
 * A `fact` condition (M16-08b). Fails closed: no port, a fact the port does not declare (any more), one of another
 * record type, an operator it does not offer, or a value the port cannot read is `blocked`, never "empty".
 */
async function evaluateFact(
  tx: TenantTx,
  step: Extract<ConditionStep, { kind: 'fact' }>,
  run: { entityType: string; entityId: string },
  port: RecordFactsPort | undefined,
  clock: Clock,
): Promise<ConditionResult> {
  if (!step.fact.startsWith(`${run.entityType}.`)) return { blocked: 'blocked_wrong_entity' };
  if (!port || port.entityType !== run.entityType) return { blocked: 'blocked_unknown_field' };
  const fact = await factById(tx, port, step.fact);
  if (!fact || fact.field.archived) return { blocked: 'blocked_unknown_field' };
  const ops = operatorsFor(fact.field.type, fact.field.classification, fact.presenceOnly === true);
  if (!ops.includes(step.op)) return { blocked: 'blocked_unknown_operator' };
  const value = await port.read(tx, run, step.fact, { now: clock.now() });
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) return value;
  return compareValue(fact.field.type, value, step.op, step.value, step.values) ? 'true' : 'false';
}

/**
 * The field a run's condition or anchored wait names, when it can be read for this run (inside the run's tenant
 * transaction, so another tenant's definition is simply not there). Fails closed: a field of another record type, one
 * that is missing, archived or purged, or one with no index row to read is `blocked`, never read as empty.
 */
async function indexedFieldOf(
  tx: TenantTx,
  fieldRef: string,
  run: { entityType: string },
): Promise<FieldDefinition | { blocked: string }> {
  const ref = parseFieldRef(fieldRef);
  if (!ref || ref.entityType !== run.entityType) return { blocked: 'blocked_wrong_entity' };
  const def = await getFieldDefinition(tx, ref.definitionId);
  if (!def || def.entityType !== ref.entityType || def.status !== 'active') {
    return { blocked: 'blocked_unknown_field' };
  }
  if (!def.filterable && !def.unique) return { blocked: 'blocked_unknown_field' }; // no index row ever exists
  // switched on, rows still being rebuilt (M7-12b): a missing row may be a value not yet copied, never "empty"
  if (!def.indexReady) return { blocked: 'blocked_index_building' };
  return def;
}

/** The record's index row for the field (undefined: no value), or blocked when the record was erased. */
async function indexRowOf(
  tx: TenantTx,
  def: FieldDefinition,
  run: { entityType: string; entityId: string },
): Promise<IndexRow | undefined | { blocked: string }> {
  // An erased record has no index rows left (erasure clears them), which would read as "empty": `is_empty` and `neq` would
  // come out true for the erased person. The erasure ledger (ids only) says so; stop instead of deciding on nothing.
  if (await isErased(tx, run)) return { blocked: 'blocked_record_gone' };
  const found = await tx.db
    .selectFrom('platform.field_value_index')
    .select([
      'value_text',
      'value_number',
      'value_bool',
      // as TEXT: node-postgres turns a `date` into a Date at local midnight, which is the previous day in any zone east
      // of UTC when read back with toISOString (a day shifted for a server in Dubai or Mumbai)
      sql<string | null>`value_date::text`.as('value_date'),
      'value_ts',
    ])
    .where('entity_type', '=', def.entityType)
    .where('record_id', '=', run.entityId)
    .where('field_id', '=', def.id)
    .executeTakeFirst();
  return found as IndexRow | undefined;
}

/**
 * The instant a `wait_anchor` on a date field counts from (M9-01): the `datetime` field's value on the run's own record,
 * read from the same typed index and with the same fail-closed rules as a `field` condition. A field that cannot be
 * read is `blocked_unknown_field` (the code a condition gives), and a record with no value is `blocked_anchor_empty`:
 * a wait never counts from nothing, so it never fires early or at a stale time.
 */
export async function fieldAnchorValue(
  tx: TenantTx,
  fieldRef: string,
  run: { entityType: string; entityId: string },
): Promise<Date | { blocked: string }> {
  const def = await indexedFieldOf(tx, fieldRef, run);
  if ('blocked' in def) return def;
  if (def.type !== 'datetime') return { blocked: 'blocked_unknown_field' };
  const row = await indexRowOf(tx, def, run);
  if (row && 'blocked' in row) return row;
  if (!row || row.value_ts === null) return { blocked: 'blocked_anchor_empty' };
  return new Date(row.value_ts);
}

const DAY_MS = 86_400_000;
const SEATS_COMING: readonly string[] = ['booked', 'confirmed'];

/**
 * The `visit` condition. Fails closed: no port, no Contact, an erased one, or people who disagree is `blocked`, never
 * "no visit". Each person's answer is worked out alone; a group whose people answer differently has no single answer,
 * and the engine must not pick one for them (the same rule as `contact_tag`).
 */
async function evaluateVisit(
  tx: TenantTx,
  step: Extract<ConditionStep, { kind: 'visit' }>,
  run: { entityType: string; entityId: string },
  ctx: { clock: Clock; visits?: VisitPort; seatStates?: readonly string[] },
): Promise<ConditionResult> {
  // No port wired: block. Guessing "no upcoming visit" would send the recall to someone who has already booked.
  if (!ctx.visits) return { blocked: 'blocked_no_contact' };
  if (await isErased(tx, run)) return { blocked: 'blocked_record_gone' };
  const now = ctx.clock.now();
  const facts = await ctx.visits.factsOf(tx, run, { now, seatStates: ctx.seatStates ?? SEATS_COMING });
  if (!Array.isArray(facts)) return { blocked: facts.blocked };
  if (facts.length === 0) return { blocked: 'blocked_no_contact' };
  const answers = new Set<boolean>();
  for (const f of facts) {
    if (step.test === 'upcoming_booking') {
      answers.add(f.upcoming === (step.is === 'present'));
      continue;
    }
    // never attended: false for both operators (a recall never goes to someone who never came)
    if (f.lastAttendedStartsAt === null) {
      answers.add(false);
      continue;
    }
    // whole 24-hour periods; a seat checked in before its start counts as today, not as -1
    const days = Math.max(0, Math.floor((now.getTime() - f.lastAttendedStartsAt.getTime()) / DAY_MS));
    answers.add(step.op === 'gte' ? days >= step.days : days < step.days);
  }
  if (answers.size !== 1) return { blocked: 'blocked_no_contact' };
  return [...answers][0] ? 'true' : 'false';
}
