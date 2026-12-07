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
//
// Free text never enters a definition (000008): a `text` field can only be asked whether it is set, because comparing
// it to a typed-in word would put tenant text, possibly a person's name, into the definition.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { getFieldDefinition } from '../fields/index.ts';
import { getLocationLocale, isOpenAt } from '../locale/index.ts';
import type { FieldDef } from '../policy/index.ts';

export type FieldOperator = 'eq' | 'neq' | 'gte' | 'lte' | 'is_set' | 'is_empty';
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
    };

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

const ALL_OPERATORS: readonly string[] = ['eq', 'neq', 'gte', 'lte', 'is_set', 'is_empty'];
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
export function referencedFields(definition: { steps: readonly { type: string }[] }): string[] {
  const out = new Set<string>();
  for (const s of definition.steps) {
    const c = s as Partial<ConditionStep>;
    if (c.type === 'condition' && c.kind === 'field' && typeof c.field === 'string') out.add(c.field);
  }
  return [...out].sort();
}

/** Every tag a definition's conditions name (for the publish check). */
export function referencedTags(definition: { steps: readonly { type: string }[] }): string[] {
  const out = new Set<string>();
  for (const s of definition.steps) {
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
      ? ['id', 'type', 'kind', 'field', 'op', 'value']
      : s.kind === 'business_hours'
        ? ['id', 'type', 'kind', 'when']
        : s.kind === 'contact_tag'
          ? ['id', 'type', 'kind', 'tag', 'has']
          : null;
  if (!allowed) return 'unknown_kind';
  if (Object.keys(s).some((k) => !allowed.includes(k))) return 'unknown_key';
  if (s.kind === 'business_hours') return s.when === 'open' || s.when === 'closed' ? null : 'invalid';
  if (s.kind === 'contact_tag') {
    // the id only: a label would put tenant text, and a tag can be named after a person's state, into the definition
    if (typeof s.tag !== 'string' || !UUID_RE.test(s.tag)) return 'invalid_tag';
    return typeof s.has === 'boolean' ? null : 'invalid';
  }
  if (typeof s.field !== 'string' || !parseFieldRef(s.field)) return 'invalid_field';
  if (typeof s.op !== 'string' || !ALL_OPERATORS.includes(s.op)) return 'unknown_operator';
  if (needsOperand(s.op)) {
    if (!['string', 'number', 'boolean'].includes(typeof s.value)) return 'value_missing';
    if (typeof s.value === 'number' && !Number.isFinite(s.value)) return 'value_invalid';
    // A string operand is a date, an ISO instant or a choice option id (a uuid) and NOTHING else: a definition never holds
    // free text, and a typed-in name must not get in through a field type the author did not mean.
    if (
      typeof s.value === 'string' &&
      !(isCalendarDate(s.value) || isIsoDateTime(s.value) || UUID_RE.test(s.value))
    )
      return 'value_invalid';
  } else if (s.value !== undefined) return 'value_unexpected';
  return null;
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
    default:
      return 'value_invalid'; // text and reference take no operand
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

function compare(type: FieldType, row: IndexRow | undefined, op: FieldOperator, operand: unknown): boolean {
  const empty =
    !row ||
    (row.value_text === null &&
      row.value_number === null &&
      row.value_bool === null &&
      row.value_date === null &&
      row.value_ts === null);
  if (op === 'is_set') return !empty;
  if (op === 'is_empty') return empty;
  // a value that is not there equals nothing and is "not equal" to everything; it is below and above nothing
  if (empty || !row) return op === 'neq';
  let cmp: number;
  switch (type) {
    case 'number':
      cmp = Number(row.value_number) - Number(operand);
      break;
    case 'boolean':
      cmp = row.value_bool === operand ? 0 : 1;
      break;
    case 'date': {
      const v =
        row.value_date instanceof Date ? row.value_date.toISOString().slice(0, 10) : String(row.value_date);
      cmp = v < String(operand) ? -1 : v > String(operand) ? 1 : 0;
      break;
    }
    case 'datetime':
      cmp = new Date(row.value_ts as Date | string).getTime() - new Date(String(operand)).getTime();
      break;
    default:
      cmp = row.value_text === operand ? 0 : 1; // choice
  }
  switch (op) {
    case 'eq':
      return cmp === 0;
    case 'neq':
      return cmp !== 0;
    case 'gte':
      return cmp >= 0;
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
  ctx: { clock: Clock; locationId: () => Promise<string | null>; contactTags?: ContactTagPort },
): Promise<ConditionResult> {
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
  const ref = parseFieldRef(step.field);
  if (!ref || ref.entityType !== run.entityType) return { blocked: 'blocked_wrong_entity' };
  const def = await getFieldDefinition(tx, ref.definitionId);
  if (!def || def.entityType !== ref.entityType || def.status !== 'active') {
    return { blocked: 'blocked_unknown_field' };
  }
  if (!def.filterable && !def.unique) return { blocked: 'blocked_unknown_field' }; // no index row ever exists
  // switched on, rows still being rebuilt (M7-12b): a missing row may be a value not yet copied, never "empty"
  if (!def.indexReady) return { blocked: 'blocked_index_building' };
  if (!OPERATORS_BY_TYPE[def.type].includes(step.op)) return { blocked: 'blocked_unknown_operator' };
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
    .where('entity_type', '=', ref.entityType)
    .where('record_id', '=', run.entityId)
    .where('field_id', '=', def.id)
    .executeTakeFirst();
  return compare(def.type, found as IndexRow | undefined, step.op, step.value) ? 'true' : 'false';
}
