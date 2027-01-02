// Custom fields (PADR-004, 036, 029): the platform owns the definitions, the validation and the typed index.
// The values themselves are JSONB on the owning module's table, keyed by the immutable definition id; the
// owning module stores what `applyFieldValues` returns in the SAME transaction (the index rows are written
// here, in that transaction). The index is derived data: rebuilt after a restore, cleared by erasure.
// Visibility goes through the one field catalogue (`catalogueFor`): a field the viewer cannot read is never
// written, filtered, sorted or named in an error. Errors carry field ids and codes, never values.
import { createHash } from 'node:crypto';
import { type ActorType, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  type Classification,
  FieldCatalogue,
  type FieldDef,
  type Grants,
  type PermissionCatalogue,
} from '../policy/index.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';

export type FieldType = FieldDef['type'];
export type FieldStatus = 'active' | 'archived' | 'purged';

export interface FieldOption {
  id: string;
  label: string;
  retired: boolean;
  /**
   * M15-DEL2 (PADR-107 point 7): deleted. Hidden from every picker and from the settings list (it is retired too), kept here
   * so history and reports still show its label (as a retired option's, `05f` §19). No record holds it any more.
   */
  deleted?: boolean;
}

export interface FieldValidation {
  /** text length limit (default and ceiling 2000) */
  maxLength?: number;
  min?: number;
  max?: number;
}

export interface FieldDefinition {
  id: string;
  entityType: string;
  key: string;
  label: string;
  type: FieldType;
  required: boolean;
  options: FieldOption[];
  validation: FieldValidation;
  filterable: boolean;
  unique: boolean;
  searchable: boolean;
  classification: Classification;
  erasureClass: 'delete' | 'keep_for_counts';
  /** the one visibility permission; `null`: a normal field read and written by whoever may access the record */
  permission: string | null;
  externalOwner: string | null;
  status: FieldStatus;
  version: number;
  /**
   * false while the typed index of this field is being rebuilt after `filterable` was switched on (M7-12b): until then
   * a reader that depends on the index (a workflow condition, a list filter, a breakdown) answers "not ready", never
   * "empty". Always true for a field that is not indexed.
   */
  indexReady: boolean;
}

/**
 * The work kind that rebuilds one field's index rows from the stored values (M7-12b; declared in ./backfill.ts). The
 * name lives here so switching `filterable` on can enqueue it in the same transaction without a circular import.
 */
export const FIELD_INDEX_BACKFILL_KIND = 'platform.field_index_backfill';
/** ordering key of the backfill: one item at a time per field (work items are tenant rows, so per tenant too) */
export const backfillKey = (fieldId: string) => `field_index_backfill:${fieldId}`;
/**
 * Where "the index of this field is being rebuilt" is recorded without a new column: a reserved key in the
 * definition's own `validation` jsonb (crm_app may update that column; the API never shows it). Present = building,
 * with the id of the last record done (`after`); absent = ready. Read and written only in this module.
 */
export const INDEX_BUILD_KEY = '_index_build';
export interface IndexBuild {
  after: string | null;
}

/**
 * What the NOT NULL `permission` column holds for a field with no permission of its own (`permission: null`). It has
 * no dot, so it can never be a catalogue permission (`area.action`) and no grant ever matches it. Mapped only here.
 */
const NO_FIELD_PERMISSION = 'record_access';

/** A stable rejection with a code the API layer maps to a response. `fieldId` is only ever a definition id. */
export class FieldRejected extends Error {
  readonly code:
    | 'invalid_value'
    | 'required'
    | 'duplicate_value'
    | 'field_archived'
    | 'unknown_field'
    | 'invalid_definition'
    | 'too_many_fields';
  readonly fieldId: string | undefined;
  constructor(code: FieldRejected['code'], fieldId?: string) {
    super(code);
    this.code = code;
    this.fieldId = fieldId;
  }
}

export const MAX_TEXT_LENGTH = 2000;
export const MAX_OPTIONS = 100;
/** custom fields per record type and tenant, archived ones included (keys are never reused); owner, UI1-12 */
export const MAX_FIELDS_PER_ENTITY = 100;

export interface Actor {
  actorType: ActorType;
  actorId: string | null;
  correlationId: string;
}

const TIER_PERMISSION: Record<Classification, string | null> = {
  normal: null,
  sensitive: 'sensitive_data.view',
  health: 'health_data.view',
};

/** The id the field catalogue and the API use for a definition: `<entity>.cf_<uuid without dashes>`. */
export const catalogueId = (d: Pick<FieldDefinition, 'entityType' | 'id'>) =>
  `${d.entityType}.cf_${d.id.replaceAll('-', '')}`;

interface Row {
  id: string;
  entity_type: string;
  key: string;
  label: string;
  field_type: FieldType;
  required: boolean;
  options: unknown;
  validation: unknown;
  filterable: boolean;
  is_unique: boolean;
  searchable: boolean;
  classification: Classification;
  erasure_class: 'delete' | 'keep_for_counts';
  permission: string;
  external_owner: string | null;
  status: FieldStatus;
  version: number;
}

/** the stored validation without the reserved build marker, and the marker itself */
function splitValidation(raw: unknown): { validation: FieldValidation; build: IndexBuild | undefined } {
  const { [INDEX_BUILD_KEY]: build, ...validation } = (raw ?? {}) as Record<string, unknown>;
  return { validation: validation as FieldValidation, build: build as IndexBuild | undefined };
}

const toDef = (r: Row): FieldDefinition => ({
  id: r.id,
  entityType: r.entity_type,
  key: r.key,
  label: r.label,
  type: r.field_type,
  required: r.required,
  options: r.options as FieldOption[],
  validation: splitValidation(r.validation).validation,
  filterable: r.filterable,
  unique: r.is_unique,
  searchable: r.searchable,
  classification: r.classification,
  erasureClass: r.erasure_class,
  permission: r.permission === NO_FIELD_PERMISSION ? null : r.permission,
  externalOwner: r.external_owner,
  status: r.status,
  version: r.version,
  indexReady: splitValidation(r.validation).build === undefined,
});

export interface NewFieldDefinition {
  entityType: string;
  key: string;
  label: string;
  type: FieldType;
  /**
   * the one visibility permission; sensitive and health fields must use their tier permission. `null` (normal fields
   * only): no permission of its own, the record's access decides
   */
  permission: string | null;
  classification?: Classification;
  required?: boolean;
  options?: { id?: string; label: string }[];
  validation?: FieldValidation;
  filterable?: boolean;
  unique?: boolean;
  /** default: on for normal text, off for sensitive and health (05a 186) */
  searchable?: boolean;
  erasureClass?: 'delete' | 'keep_for_counts';
  externalOwner?: string;
}

const bad = (fieldId?: string): never => {
  throw new FieldRejected('invalid_definition', fieldId);
};

/**
 * The classification a NEW custom field gets (PADR-093): an explicit one always wins; a field that is not free text is
 * normal; a free-text field takes the tenant's `platform.field_settings.free_text_default`, and a tenant without a row
 * is normal (the behaviour before M10-06). Read in the caller's transaction, so it is the tenant's own row (RLS).
 */
export async function resolveNewFieldClassification(
  tx: TenantTx,
  fieldType: FieldType,
  explicit: Classification | undefined,
): Promise<Classification> {
  if (explicit !== undefined) return explicit;
  if (fieldType !== 'text') return 'normal';
  const row = await tx.db
    .selectFrom('platform.field_settings')
    .select('free_text_default')
    .executeTakeFirst();
  return row?.free_text_default ?? 'normal';
}

/**
 * One writer of a record type's definitions per tenant at a time (released at commit): a key check and a count after it see
 * every committed definition, so racing creates cannot pass the limit or both take one key. Taken again by the same
 * transaction, it does not wait.
 */
export async function lockFieldDefinitions(tx: TenantTx, entityType: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${'field-definitions:'} || platform.current_tenant_id()::text || ${`:${entityType}`}, 0))`.execute(
    tx.db,
  );
}

export async function createFieldDefinition(
  tx: TenantTx,
  clock: Clock,
  permissions: PermissionCatalogue,
  actor: Actor,
  input: NewFieldDefinition,
): Promise<FieldDefinition> {
  // the pairing check below runs on the RESOLVED value: a health default needs the health tier permission
  const classification = await resolveNewFieldClassification(tx, input.type, input.classification);
  const tierPermission = TIER_PERMISSION[classification];
  if (input.permission === null) {
    if (classification !== 'normal') bad();
  } else if (!permissions.has(input.permission)) bad();
  if (
    tierPermission !== null &&
    input.permission !== tierPermission &&
    !(classification === 'health' && input.permission === 'clinical_record.view')
  ) {
    bad();
  }
  const options = (input.options ?? []).map((o) => ({
    id: o.id ?? uuidv7(),
    label: o.label,
    retired: false,
  }));
  if (input.type === 'choice') {
    if (options.length === 0 || options.length > MAX_OPTIONS) bad();
    if (new Set(options.map((o) => o.id)).size !== options.length) bad();
  } else if (options.length > 0) bad();
  if (input.type === 'text' && (input.erasureClass ?? 'delete') === 'keep_for_counts') bad();
  if ((input.validation?.maxLength ?? 0) > MAX_TEXT_LENGTH) bad();
  await lockFieldDefinitions(tx, input.entityType);
  const existing = await tx.db
    .selectFrom('platform.field_definition')
    .select(['key'])
    .where('entity_type', '=', input.entityType)
    .execute();
  if (existing.some((r) => r.key === input.key)) bad();
  if (existing.length >= MAX_FIELDS_PER_ENTITY) throw new FieldRejected('too_many_fields');
  const now = clock.now();
  const id = uuidv7();
  try {
    await tx.db
      .insertInto('platform.field_definition')
      .values({
        id,
        entity_type: input.entityType,
        key: input.key,
        label: input.label,
        field_type: input.type,
        required: input.required ?? false,
        options: JSON.stringify(options) as never,
        validation: JSON.stringify(input.validation ?? {}) as never,
        filterable: input.filterable ?? false,
        is_unique: input.unique ?? false,
        searchable: input.searchable ?? (input.type === 'text' && classification === 'normal'),
        classification,
        erasure_class: input.erasureClass ?? 'delete',
        permission: input.permission ?? NO_FIELD_PERMISSION,
        external_owner: input.externalOwner ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
  } catch (e) {
    const err = e as { code?: string };
    if (err.code === '23505' || err.code === '23514') bad();
    throw e;
  }
  await audit(tx, {
    ...actor,
    action: 'field_definition.created',
    entityType: 'field_definition',
    entityId: id,
  });
  return (await getFieldDefinition(tx, id)) as FieldDefinition;
}

/** Another tenant's id and an unknown id are the same: not found (RLS hides the other tenant's row). */
export async function getFieldDefinition(tx: TenantTx, id: string): Promise<FieldDefinition | undefined> {
  if (!isUuid(id)) return undefined;
  const row = await tx.db
    .selectFrom('platform.field_definition')
    .selectAll()
    .where('id', '=', id)
    .where('status', '!=', 'purged')
    .executeTakeFirst();
  return row ? toDef(row as Row) : undefined;
}

export async function listFieldDefinitions(tx: TenantTx, entityType: string): Promise<FieldDefinition[]> {
  const rows = await tx.db
    .selectFrom('platform.field_definition')
    .selectAll()
    .where('entity_type', '=', entityType)
    .where('status', '!=', 'purged')
    .orderBy('id')
    .execute();
  return rows.map((r) => toDef(r as Row));
}

export interface FieldDefinitionChange {
  label?: string;
  required?: boolean;
  filterable?: boolean;
  searchable?: boolean;
  validation?: FieldValidation;
  /** add options or retire existing ones; an option is never removed, so stored values stay readable */
  addOptions?: { id?: string; label: string }[];
  retireOptionIds?: string[];
}

/**
 * M11-13 (PADR-021 step 4, after a restore or a move): the records' custom values were written back as exported, past
 * the writer that keeps `platform.field_value_index`. Every active indexed field (filterable or unique) is marked "index
 * building" and its backfill queued, exactly as when `filterable` is switched on, except that the rows already there
 * stay (the backfill upserts every stored value, so the live rows are rewritten with what they already hold and the
 * restored records gain theirs). Until the backfill clears the mark, readers of the field answer "not ready". A field
 * already marked has its backfill queued or running and is left to it. Returns the field ids queued.
 */
export async function requestFieldIndexRebuild(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<string[]> {
  const marked = await sql<{ id: string }>`
    update platform.field_definition
       set validation = coalesce(validation, '{}'::jsonb) || jsonb_build_object(${INDEX_BUILD_KEY}::text, jsonb_build_object('after', null))
     where status = 'active' and (filterable or is_unique)
       and not (coalesce(validation, '{}'::jsonb) ? ${INDEX_BUILD_KEY}::text)
    returning id`.execute(tx.db);
  const ids = marked.rows.map((r) => r.id).sort();
  for (const id of ids)
    await enqueue(tx, registry, clock, {
      kind: FIELD_INDEX_BACKFILL_KIND,
      refType: 'field_definition',
      refId: id,
      orderingKey: backfillKey(id),
      correlationId,
    });
  return ids;
}

export async function updateFieldDefinition(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  id: string,
  change: FieldDefinitionChange,
  /** needed to switch `filterable` on: the backfill of the field's index rows is enqueued in this transaction */
  opts: { registry?: WorkRegistry } = {},
): Promise<FieldDefinition> {
  if (!isUuid(id)) throw new ProblemError('not_found');
  // the definition's row lock first: a flag change waits for writers holding the definition (applyFieldValues takes a
  // key-share lock) and for a running backfill batch (a share lock), so neither can straddle the switch
  const locked = await tx.db
    .selectFrom('platform.field_definition')
    .select(['validation'])
    .where('id', '=', id)
    .where('status', '!=', 'purged')
    .forUpdate()
    .executeTakeFirst();
  const cur = await getFieldDefinition(tx, id);
  if (!cur || !locked) throw new ProblemError('not_found');
  if (cur.status !== 'active') throw new FieldRejected('field_archived', id);
  let options = cur.options;
  if (change.addOptions || change.retireOptionIds) {
    if (cur.type !== 'choice') bad(id);
    const known = new Set(options.map((o) => o.id));
    const added = (change.addOptions ?? []).map((o) => ({
      id: o.id ?? uuidv7(),
      label: o.label,
      retired: false,
    }));
    if (added.some((o) => known.has(o.id))) bad(id);
    if ((change.retireOptionIds ?? []).some((o) => !known.has(o))) bad(id);
    options = [...options, ...added].map((o) => ({
      ...o,
      retired: o.retired || (change.retireOptionIds ?? []).includes(o.id),
    }));
    if (options.length > MAX_OPTIONS) bad(id);
  }
  // a required choice field keeps one active option: with none, no new record could be saved
  if (cur.type === 'choice' && (change.required ?? cur.required) && !options.some((o) => !o.retired)) bad(id);
  if ((change.validation?.maxLength ?? 0) > MAX_TEXT_LENGTH) bad(id);
  if (change.searchable && cur.type !== 'text') bad(id);
  // M7-12b: the typed index follows the flag. `is_unique` never changes after creation, so only `filterable` can turn
  // the index on or off; a unique field keeps its rows either way.
  const filterable = change.filterable ?? cur.filterable;
  const wasIndexed = cur.filterable || cur.unique;
  const nowIndexed = filterable || cur.unique;
  let build = splitValidation(locked.validation).build;
  if (wasIndexed !== nowIndexed) {
    // OFF: the rows go now, so a later ON can never find an outdated one. ON: nothing should be there, but a row left
    // by any earlier path is removed too, so the backfill is the only writer of what was stored before the switch.
    await tx.db.deleteFrom('platform.field_value_index').where('field_id', '=', id).execute();
    build = nowIndexed ? { after: null } : undefined;
    if (nowIndexed) {
      if (!opts.registry) throw new Error('switching filterable on needs the work registry (index backfill)');
      await enqueue(tx, opts.registry, clock, {
        kind: FIELD_INDEX_BACKFILL_KIND,
        refType: 'field_definition',
        refId: id,
        // no dedupe key: a batch reschedules its own item back to `ready`, which a waiting twin would collide with. A
        // second item for the same field is cheap instead: it waits behind the first (ordering key) and finds the
        // marker gone, or carries on from its cursor
        orderingKey: backfillKey(id),
        correlationId: actor.correlationId,
      });
    }
  }
  const validation = {
    ...(change.validation ?? cur.validation),
    ...(build === undefined ? {} : { [INDEX_BUILD_KEY]: build }),
  };
  await tx.db
    .updateTable('platform.field_definition')
    .set({
      label: change.label ?? cur.label,
      required: change.required ?? cur.required,
      filterable,
      searchable: change.searchable ?? cur.searchable,
      validation: JSON.stringify(validation) as never,
      options: JSON.stringify(options) as never,
      version: cur.version + 1,
      updated_at: clock.now(),
    })
    .where('id', '=', id)
    .execute();
  await audit(tx, {
    ...actor,
    action: 'field_definition.updated',
    entityType: 'field_definition',
    entityId: id,
    data: { version: cur.version + 1 },
  });
  return (await getFieldDefinition(tx, id)) as FieldDefinition;
}

/** Archive: the field stops accepting writes and fails closed in conditions; values stay until a purge. */
export async function archiveFieldDefinition(
  tx: TenantTx,
  clock: Clock,
  actor: Actor,
  id: string,
): Promise<void> {
  const cur = await getFieldDefinition(tx, id);
  if (!cur) throw new ProblemError('not_found');
  if (cur.status !== 'active') return;
  await tx.db
    .updateTable('platform.field_definition')
    .set({ status: 'archived', version: cur.version + 1, updated_at: clock.now() })
    .where('id', '=', id)
    .execute();
  await audit(tx, {
    ...actor,
    action: 'field_definition.archived',
    entityType: 'field_definition',
    entityId: id,
    data: { version: cur.version + 1 },
  });
}

/** The tenant's definitions for one entity as a field catalogue (PADR-036): the one visibility enforcement point. */
export async function catalogueFor(
  tx: TenantTx,
  permissions: PermissionCatalogue,
  entityType: string,
  base?: FieldDef[],
): Promise<FieldCatalogue> {
  const cat = new FieldCatalogue(permissions);
  for (const f of base ?? []) cat.register(f);
  for (const d of await listFieldDefinitions(tx, entityType)) cat.register(catalogueEntry(d));
  return cat;
}

/** A choice field with its options, as a picker lists it (M16-08d). Its own label and its options' labels only. */
export interface ReadableChoiceField {
  /** `<entity>.cf_<32 hex>` (`catalogueId`) */
  id: string;
  label: string;
  /** every option, the retired ones marked: a value saved before still has its words */
  options: FieldOption[];
}

/**
 * The active choice fields of one record type that THIS caller may read, with their options (M16-08d: the pickers of
 * the automation builder, `GET /v1/workflow-choices`; M16-07: `GET /v1/tracking/fields`). One rule for every picker,
 * through the one visibility point (`catalogueFor` / `canRead`, tenant-wide): a field with a right of its own
 * (sensitive, health or any other) is listed only for a caller who holds that right; an archived field is not listed;
 * another tenant's field is not there (row level security). `fieldId` (`catalogueId`) narrows the answer to that one.
 * Never a value of a record.
 */
export async function readableChoiceFields(
  tx: TenantTx,
  access: { catalogue: PermissionCatalogue; grants(): Promise<Grants> },
  entityType: string,
  fieldId?: string,
): Promise<ReadableChoiceField[]> {
  const defs = (await listFieldDefinitions(tx, entityType)).filter(
    (d) =>
      d.type === 'choice' && d.status === 'active' && (fieldId === undefined || catalogueId(d) === fieldId),
  );
  if (defs.length === 0) return [];
  const catalogue = await catalogueFor(tx, access.catalogue, entityType);
  const grants = await access.grants();
  return defs
    .filter((d) => catalogue.canRead(grants, catalogueId(d)))
    .map((d) => ({
      id: catalogueId(d),
      label: d.label,
      options: d.options.map((o) => ({ id: o.id, label: o.label, retired: o.retired })),
    }));
}

const catalogueEntry = (d: FieldDefinition): FieldDef => ({
  id: catalogueId(d),
  module: 'platform',
  entity: d.entityType,
  type: d.type,
  label: d.label,
  permission: d.permission,
  classification: d.classification,
  archived: d.status !== 'active',
});

/**
 * The catalogue with the purged definitions too (as archived, with the right they had), for settings that still point at a
 * field after it was purged (M16-03b mappings): `permits` then answers by that stored right. It decides about settings and which derived values to
 * hide; it never reads a field's value.
 */
export async function catalogueWithPurgedFor(
  tx: TenantTx,
  permissions: PermissionCatalogue,
  entityType: string,
): Promise<FieldCatalogue> {
  const purged = await tx.db
    .selectFrom('platform.field_definition')
    .selectAll()
    .where('entity_type', '=', entityType)
    .where('status', '=', 'purged')
    .execute();
  return catalogueFor(
    tx,
    permissions,
    entityType,
    purged.map((r) => catalogueEntry(toDef(r as Row))),
  );
}

// ---------------------------------------------------------------------------------------------------------
// Values

type Json = Record<string, unknown>;

interface Typed {
  text?: string;
  number?: string;
  bool?: boolean;
  date?: string;
  ts?: Date;
  /** canonical form for a per-tenant unique check */
  canonical: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

export function typed(def: FieldDefinition, value: unknown): Typed {
  const invalid = (): never => {
    throw new FieldRejected('invalid_value', def.id);
  };
  switch (def.type) {
    case 'text': {
      if (typeof value !== 'string') return invalid();
      const max = def.validation.maxLength ?? MAX_TEXT_LENGTH;
      if (value.length > max) return invalid();
      return { text: value, canonical: value.normalize('NFKC').toLowerCase().trim() };
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return invalid();
      if (def.validation.min !== undefined && value < def.validation.min) return invalid();
      if (def.validation.max !== undefined && value > def.validation.max) return invalid();
      return { number: String(value), canonical: String(value) };
    }
    case 'boolean':
      if (typeof value !== 'boolean') return invalid();
      return { bool: value, canonical: String(value) };
    case 'date': {
      if (typeof value !== 'string' || !DATE.test(value)) return invalid();
      if (new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) return invalid();
      return { date: value, canonical: value };
    }
    case 'datetime': {
      if (typeof value !== 'string' || !DATETIME.test(value)) return invalid();
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return invalid();
      return { ts: d, canonical: d.toISOString() };
    }
    case 'choice': {
      if (typeof value !== 'string') return invalid();
      const opt = def.options.find((o) => o.id === value);
      if (!opt || opt.retired) return invalid();
      return { text: value, canonical: value };
    }
    case 'reference':
      if (!isUuid(value)) return invalid();
      return { text: value, canonical: value };
  }
}

export interface ApplyFieldValues {
  entityType: string;
  recordId: string;
  /** the JSONB now stored on the record (by definition id); `{}` for a new record */
  current: Json;
  /** definition id -> new value; `null` clears the field */
  changes: Json;
  /** who is writing; every changed field must be readable by them */
  grants: Grants;
  catalogue: FieldCatalogue;
  /** a new record: required fields the writer can see must be present */
  isCreate?: boolean;
  /** true for the system writing on behalf of the external owner (import, sync) */
  asExternalOwner?: string;
}

/**
 * Validate the changes and write the typed index rows. Returns the JSONB the owning module stores on the record,
 * in the same transaction. Order of checks: unknown or other-tenant id, visibility, archived, external owner, value.
 */
export async function applyFieldValues(tx: TenantTx, clock: Clock, req: ApplyFieldValues): Promise<Json> {
  // M7-12b: hold the changed definitions (key share: writers never wait for each other) while reading them, so a
  // `filterable` switch waits for this write to commit and the backfill that follows sees its stored value, or this
  // write sees the switch and writes its own index row. Without it a write that read "not filterable" could commit
  // after the backfill passed its record: an index row missing for good.
  const changedIds = Object.keys(req.changes).filter(isUuid);
  if (changedIds.length > 0) {
    await tx.db
      .selectFrom('platform.field_definition')
      .select('id')
      .where('id', 'in', changedIds)
      .forKeyShare()
      .execute();
  }
  const defs = new Map((await listFieldDefinitions(tx, req.entityType)).map((d) => [d.id, d]));
  const unknown = Object.keys(req.changes).filter((id) => !defs.has(id));
  if (unknown.length > 0) throw new FieldRejected('unknown_field', unknown[0]);
  const ids = Object.keys(req.changes);
  const catalogueIds = ids.map((id) => catalogueId(defs.get(id) as FieldDefinition));
  // an archived field is 422 for a viewer who could read it, and 403 like any hidden field for everyone else
  for (const id of ids) {
    const d = defs.get(id) as FieldDefinition;
    if (d.status !== 'active' && (d.permission === null || req.grants.has(d.permission)))
      throw new FieldRejected('field_archived', id);
  }
  req.catalogue.assertWritable(req.grants, catalogueIds);
  const out: Json = { ...req.current };
  const now = clock.now();
  for (const id of ids) {
    const def = defs.get(id) as FieldDefinition;
    if (def.status !== 'active') throw new FieldRejected('field_archived', id);
    if (def.externalOwner !== null && def.externalOwner !== req.asExternalOwner) {
      throw new ProblemError('field_owned_by_external_system', {
        errors: [{ field: id, code: 'external_owner' }],
      });
    }
    const value = req.changes[id];
    if (value === null) {
      if (def.required) throw new FieldRejected('required', id);
      delete out[id];
      await tx.db
        .deleteFrom('platform.field_value_index')
        .where('entity_type', '=', req.entityType)
        .where('record_id', '=', req.recordId)
        .where('field_id', '=', id)
        .execute();
      continue;
    }
    const t = typed(def, value);
    out[id] = value;
    if (!def.filterable && !def.unique) continue;
    const uniqueKey = def.unique ? createHash('sha256').update(`${id}=${t.canonical}`).digest('hex') : null;
    if (uniqueKey !== null) {
      const clash = await tx.db
        .selectFrom('platform.field_value_index')
        .select('record_id')
        .where('unique_key', '=', uniqueKey)
        .where((eb) =>
          eb.not(eb.and([eb('entity_type', '=', req.entityType), eb('record_id', '=', req.recordId)])),
        )
        .executeTakeFirst();
      if (clash) throw new FieldRejected('duplicate_value', id);
    }
    const values = {
      value_text: t.text ?? null,
      value_number: t.number ?? null,
      value_bool: t.bool ?? null,
      value_date: t.date ?? null,
      value_ts: t.ts ?? null,
      unique_key: uniqueKey,
      updated_at: now,
    };
    try {
      await tx.db
        .insertInto('platform.field_value_index')
        .values({ entity_type: req.entityType, record_id: req.recordId, field_id: id, ...values })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'entity_type', 'record_id', 'field_id']).doUpdateSet(values),
        )
        .execute();
    } catch (e) {
      // two writers racing for one unique value: the second loses (the caller's transaction rolls back)
      if ((e as { code?: string }).code === '23505') throw new FieldRejected('duplicate_value', id);
      throw e;
    }
  }
  if (req.isCreate) {
    for (const d of defs.values()) {
      if (!d.required || d.status !== 'active' || out[d.id] !== undefined) continue;
      if (req.catalogue.canRead(req.grants, catalogueId(d))) throw new FieldRejected('required', d.id);
    }
  }
  return out;
}

/**
 * The definition ids whose value a write really changed, sorted (M9-02: the field-changed event carries them, as
 * catalogue ids, so a workflow can start only when ONE field changed). Ids only: values are compared, never returned.
 */
export function changedCustomFields(before: Json, after: Json): string[] {
  const ids = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...ids].filter((id) => !sameValue(before?.[id], after?.[id])).sort();
}

/**
 * Deep equality that ignores the order of object keys (a value read back from jsonb has its keys in jsonb's order, a
 * value just written has them in the writer's). Array order counts: it is part of the value.
 */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  const ka = Object.keys(a).filter((k) => (a as Json)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Json)[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => sameValue((a as Json)[k], (b as Json)[k]));
}

/** Erasure and rebuild: all index rows of one record (the JSONB is the owning module's to clear). */
export async function deleteFieldIndexRows(
  tx: TenantTx,
  entityType: string,
  recordId: string,
): Promise<void> {
  await tx.db
    .deleteFrom('platform.field_value_index')
    .where('entity_type', '=', entityType)
    .where('record_id', '=', recordId)
    .execute();
}

export interface FieldQuery {
  entityType: string;
  /** definition id */
  fieldId: string;
  grants: Grants;
  catalogue: FieldCatalogue;
  eq?: string | number | boolean;
  gte?: string | number;
  lte?: string | number;
  /** sort by the value, then by record id; the default is ascending */
  sort?: 'asc' | 'desc';
  limit?: number;
  /**
   * Restrict to these record ids, applied BEFORE `limit` (never after). A caller with its own record-access
   * check (Location scope, holds) and more candidates than `limit` MUST pass that candidate set here, not
   * intersect the plain result afterward: intersecting after the fact still runs `limit` over every record in
   * the index regardless of scope, so which of the caller's own, truly-visible records make it into a
   * truncated top-`limit` window depends on how many records outside its scope sort ahead of them -- a
   * cross-scope count side channel, not just an incomplete page.
   */
  recordIds?: string[];
}

const COLUMN: Record<FieldType, 'value_text' | 'value_number' | 'value_bool' | 'value_date' | 'value_ts'> = {
  text: 'value_text',
  choice: 'value_text',
  reference: 'value_text',
  number: 'value_number',
  boolean: 'value_bool',
  date: 'value_date',
  datetime: 'value_ts',
};

export type FieldBreakdown =
  /** a missing, other-tenant, wrong-entity or unreadable field: all four answer alike, so the answer never says which */
  | { kind: 'omitted' }
  | { kind: 'not_filterable' }
  /** filterable, but its index rows are still being rebuilt (M7-12b): counting now would read missing values as empty */
  | { kind: 'index_building' }
  | { kind: 'unsupported_type'; type: FieldType }
  | {
      kind: 'counts';
      def: FieldDefinition;
      /** how many of the given records hold each value (a choice's option id, or a boolean) */
      counts: { value: string | boolean; count: number }[];
      /** how many of the given records have any value */
      withValue: number;
    };

/**
 * How many of `recordIds` hold each value of one choice or boolean field (M7-12; PADR-052: custom-field breakdowns, one
 * field at a time, only fields marked filterable). A field the viewer cannot read is NOT an error: it comes back
 * `omitted`, the same as a field that does not exist, so the answer never confirms that a hidden field exists. The
 * caller passes only the records the viewer may open (this checks the FIELD, not the records). An archived field is
 * still reportable; a retired option keeps its own label (the definition carries it).
 */
export async function breakdownFieldIndex(
  tx: TenantTx,
  q: {
    entityType: string;
    fieldId: string;
    grants: Grants;
    recordIds: string[];
  },
): Promise<FieldBreakdown> {
  const def = isUuid(q.fieldId) ? await getFieldDefinition(tx, q.fieldId) : undefined;
  if (!def || def.entityType !== q.entityType) return { kind: 'omitted' };
  // readable by the field's own permission; the catalogue is not used because it treats an archived field as unreadable
  if (def.permission !== null && !q.grants.has(def.permission)) return { kind: 'omitted' };
  if (!def.filterable) return { kind: 'not_filterable' };
  if (def.type !== 'choice' && def.type !== 'boolean') return { kind: 'unsupported_type', type: def.type };
  if (!def.indexReady) return { kind: 'index_building' };
  const recordIds = q.recordIds.filter(isUuid);
  if (recordIds.length === 0) return { kind: 'counts', def, counts: [], withValue: 0 };
  // the published custom-field read view (PADR-034, PADR-085 point 6), never the index table or raw JSONB
  const col = def.type === 'choice' ? 'option_id' : 'value_bool';
  const rows = await sql<{ value: string | boolean | null; n: number }>`
    select ${sql.ref(col)} as value, count(*)::int as n from platform.rv_field_value
    where entity_type = ${q.entityType} and field_id = ${q.fieldId} and record_id = any(${recordIds}::uuid[])
    group by ${sql.ref(col)} order by ${sql.ref(col)}`.execute(tx.db);
  const counts = rows.rows
    .filter((r) => r.value !== null)
    .map((r) => ({ value: r.value as string | boolean, count: r.n }));
  return { kind: 'counts', def, counts, withValue: counts.reduce((n, c) => n + c.count, 0) };
}

/**
 * A filter on a field whose index rows are still being rebuilt (M7-12b) answers 400 with errors[] code
 * `index_building` (no new Problem code): never a list that silently leaves out the records not yet indexed.
 */
export function assertIndexReady(def: Pick<FieldDefinition, 'indexReady'>): void {
  if (!def.indexReady)
    throw new ProblemError('bad_request', { errors: [{ field: 'field_id', code: 'index_building' }] });
}

/**
 * Record ids filtered and sorted by one field's typed index. The field must be `filterable`. A field the viewer
 * cannot read is 403 filter_not_permitted (never silently dropped); an unknown or other-tenant id is 404.
 *
 * CONTRACT: this checks the FIELD only. It does not know which records the viewer may open (Location scope,
 * holds). A caller whose own candidate set could be larger than `limit` MUST pass it as `recordIds` so the
 * cap applies to ITS OWN scope, not to the whole tenant's -- never intersect the plain result with a record
 * access check after the fact when more than `limit` records in the tenant could match (see `recordIds`).
 */
export async function queryFieldIndex(
  tx: TenantTx,
  q: FieldQuery,
): Promise<{ recordId: string; value: string | number | boolean | Date | null }[]> {
  const def = await getFieldDefinition(tx, q.fieldId);
  if (!def || def.entityType !== q.entityType) throw new ProblemError('not_found');
  const cid = catalogueId(def);
  q.catalogue.assertFilterable(q.grants, [cid]);
  if (q.sort) q.catalogue.assertSortable(q.grants, [cid]);
  if (!def.filterable) throw new ProblemError('bad_request');
  assertIndexReady(def);
  const recordIds = q.recordIds?.filter(isUuid);
  if (recordIds && recordIds.length === 0) return [];
  const col = COLUMN[def.type];
  // clamped to 201, one past the published 200-row cap, so a caller can ask for 201 and tell "more than 200
  // exist" (matches.length > 200) apart from "exactly 200 exist" (matches.length === 200) without a second
  // round trip
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 201);
  let query = tx.db
    .selectFrom('platform.field_value_index')
    .select(['record_id', `${col} as value`])
    .where('entity_type', '=', q.entityType)
    .where('field_id', '=', q.fieldId);
  // one array parameter, not one bind parameter per id (PostgreSQL's 65535-parameter limit per statement; a
  // caller with a large candidate set, e.g. a tenant-wide viewer, could otherwise 500 instead of query)
  if (recordIds) query = query.where(sql<boolean>`record_id = any(${recordIds}::uuid[])`);
  const cast = (v: string | number | boolean) =>
    def.type === 'number'
      ? sql<string>`${String(v)}::numeric`
      : def.type === 'date'
        ? sql<string>`${String(v)}::date`
        : def.type === 'datetime'
          ? sql<string>`${String(v)}::timestamptz`
          : v;
  if (q.eq !== undefined) query = query.where(col, '=', cast(q.eq) as never);
  if (q.gte !== undefined) query = query.where(col, '>=', cast(q.gte) as never);
  if (q.lte !== undefined) query = query.where(col, '<=', cast(q.lte) as never);
  query = query
    .orderBy(col, q.sort ?? 'asc')
    .orderBy('record_id')
    .limit(limit);
  const rows = await query.execute();
  return rows.map((r) => ({ recordId: r.record_id, value: r.value as never }));
}
