// Deleting a custom field or one of its options (M15-DEL2; PADR-107 point 7, inside the PADR-004 lifecycle). A field is never
// erased: its row keeps the key reserved (keys are never reused).
//  * A field with no stored values: Delete gives it the `purged` status at once and it is hidden everywhere.
//  * A field with stored values offers two things only (owner, 2026-12-31: "Move values or archive"): move the values into a
//    live field of the same record type and field type, each option mapped, then purge it; or archive it (PATCH, values kept).
//    There is no delete with values.
//  * An option in use moves its values to another live option of the same field; the deleted option is hidden from every
//    picker and keeps its label for history and reports.
// One tenant transaction, the definition row locked first and the uses counted inside the lock; the 15 s statement timeout
// and the 10,000-record cap of the one deletion helper (src/platform/deletion), whose counting and re-pointing of drafts and
// saved views this reuses. Moved records get a version and an `updated` feed entry with origin `settings_move`, no business
// event. Audit rows hold ids and counts, never a label or a value. Which table holds the values of each record type is the
// composition root's (`FieldOwners`): the platform does not name a module's table.
import { audit } from '../audit/index.ts';
import { sql } from '../db/index.ts';
import {
  beginDeletion,
  countUses,
  type DeletionCtx,
  type DeletionRef,
  MOVE_CAP,
  repointUses,
} from '../deletion/index.ts';
import { type FeedEntityType, recordChanges } from '../feed/index.ts';
import { ProblemError, type UsageCount } from '../http/problems.ts';
import { type FieldDefinition, getFieldDefinition, typed } from './index.ts';

export interface FieldOwner {
  /** `schema.table` with the `custom_values` jsonb, `version` and `updated_at` */
  readonly table: string;
  readonly feed: FeedEntityType;
}
export type FieldOwners = Readonly<Record<string, FieldOwner>>;

export interface FieldDeletionDeps {
  owners: FieldOwners;
  /** drafts, saved views and published automations that name an item inside their text (src/app/deletion-settings.ts) */
  namedIn: readonly DeletionRef[];
}

const BATCH = 1_000;
const TABLE = /^[a-z_]+\.[a-z_]+$/;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

function ownerOf(deps: FieldDeletionDeps, def: FieldDefinition): FieldOwner {
  const o = deps.owners[def.entityType];
  if (!o || !TABLE.test(o.table)) throw new Error(`no owner table for custom fields of ${def.entityType}`);
  return o;
}

/** The definition, its row locked (`update` for the item, `share` for a replacement); undefined: none here, or purged. */
async function lockDefinition(
  c: DeletionCtx,
  id: string,
  mode: 'update' | 'share',
): Promise<FieldDefinition | undefined> {
  const r = await sql<{ id: string }>`
    select id from platform.field_definition where id = ${id} and status <> 'purged'
    ${mode === 'update' ? sql`for update` : sql`for share`}`.execute(c.tx.db);
  return r.rows[0] ? getFieldDefinition(c.tx, id) : undefined;
}

async function storedValues(c: DeletionCtx, deps: FieldDeletionDeps, def: FieldDefinition): Promise<number> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from ${sql.table(ownerOf(deps, def).table)}
     where custom_values -> ${def.id}::text is not null`.execute(c.tx.db);
  return r.rows[0]?.n ?? 0;
}

async function optionValues(
  c: DeletionCtx,
  deps: FieldDeletionDeps,
  def: FieldDefinition,
  optionId: string,
): Promise<number> {
  const r = await sql<{ n: number }>`
    select count(*)::int as n from ${sql.table(ownerOf(deps, def).table)}
     where custom_values ->> ${def.id}::text = ${optionId}`.execute(c.tx.db);
  return r.rows[0]?.n ?? 0;
}

const blocks = (u: readonly UsageCount[]) => u.filter((x) => x.action === 'block');

async function purge(c: DeletionCtx, def: FieldDefinition): Promise<void> {
  await sql`
    update platform.field_definition set status = 'purged', version = version + 1, updated_at = ${c.clock.now()}
     where id = ${def.id}`.execute(c.tx.db);
  await sql`delete from platform.field_value_index where field_id = ${def.id}`.execute(c.tx.db);
}

async function auditField(
  c: DeletionCtx,
  action: string,
  fieldId: string,
  data: Record<string, string | number>,
): Promise<void> {
  await audit(c.tx, {
    actorType: c.actor.actorType,
    actorId: c.actor.actorId,
    action,
    entityType: 'field_definition',
    entityId: fieldId,
    correlationId: c.correlationId,
    data,
  });
}

/** Writes new values (record id -> value) into the owner table in batches: version, updated_at, a feed entry each. */
async function writeValues(
  c: DeletionCtx,
  owner: FieldOwner,
  dropKey: string | null,
  setKey: string,
  rows: readonly { id: string; value: unknown }[],
): Promise<void> {
  const now = c.clock.now();
  for (let i = 0; i < rows.length; i += BATCH) {
    const batch = rows.slice(i, i + BATCH).map((r) => ({ id: r.id, val: r.value }));
    const u = await sql<{ id: string; version: number }>`
      update ${sql.table(owner.table)} as x
         set custom_values = (x.custom_values ${dropKey === null ? sql`` : sql`- ${dropKey}::text`})
                             || jsonb_build_object(${setKey}::text, v.val),
             version = x.version + 1, updated_at = ${now}
        from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb) as v(id uuid, val jsonb)
       where x.id = v.id
      returning x.id, x.version`.execute(c.tx.db);
    await recordChanges(
      c.tx,
      c.registry,
      c.clock,
      u.rows.map((r) => ({
        entityType: owner.feed,
        entityId: r.id,
        entityVersion: r.version,
        op: 'updated' as const,
        origin: 'settings_move' as const,
      })),
      c.correlationId,
    );
  }
}

/** The typed index rows of a field for these records (a filterable replacement), as `applyFieldValues` writes them. */
async function indexValues(
  c: DeletionCtx,
  def: FieldDefinition,
  rows: readonly { id: string; value: unknown }[],
): Promise<void> {
  if (!def.filterable) return;
  const now = c.clock.now();
  for (const r of rows) {
    const t = typed(def, r.value);
    const values = {
      value_text: t.text ?? null,
      value_number: t.number ?? null,
      value_bool: t.bool ?? null,
      value_date: t.date ?? null,
      value_ts: t.ts ?? null,
      unique_key: null,
      updated_at: now,
    };
    await c.tx.db
      .insertInto('platform.field_value_index')
      .values({ entity_type: def.entityType, record_id: r.id, field_id: def.id, ...values })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'entity_type', 'record_id', 'field_id']).doUpdateSet(values),
      )
      .execute();
  }
}

// ---- a field -----------------------------------------------------------------------------------------------------------------

/** What uses a field: its stored values (move them, or archive), drafts and saved views, published automations (block). */
export async function fieldUsage(
  c: DeletionCtx,
  deps: FieldDeletionDeps,
  def: FieldDefinition,
): Promise<UsageCount[]> {
  const n = await storedValues(c, deps, def);
  return [
    ...(n > 0 ? [{ kind: 'stored_values', count: n, action: 'move' as const }] : []),
    ...(await countUses(c, deps.namedIn, def.id)),
  ];
}

/**
 * DELETE: a field with no stored values gets the `purged` status at once (its key stays reserved). Stored values: 409
 * `in_use` (move them, or archive the field). A published automation that names it blocks; a draft or a saved view that
 * names it fails closed, as with an archived field. A field another system owns is `built_in`.
 */
export async function deleteField(c: DeletionCtx, deps: FieldDeletionDeps, id: string): Promise<void> {
  await beginDeletion(c.tx);
  const def = await lockDefinition(c, id, 'update');
  if (!def) throw new ProblemError('not_found');
  if (def.externalOwner !== null) throw new ProblemError('built_in');
  const usage = await fieldUsage(c, deps, def);
  const refused = usage.filter((u) => u.kind === 'stored_values' || u.action === 'block');
  if (refused.length > 0) throw new ProblemError('in_use', { usage: refused });
  await purge(c, def);
  await auditField(c, 'field_definition.deleted', def.id, { version: def.version + 1 });
}

/**
 * "Move values and delete": every stored value moves into the replacement (live, the same record type and field type, not
 * unique, not this field), each used option mapped (`optionMap`: this field's option id -> a live option of the
 * replacement), then the field is purged. Refused, with nothing changed: a record that holds both fields (409 `in_use`,
 * `records_with_both_fields`), a value the replacement would not accept (`values_not_valid_there`), a published automation
 * that names it, more than MOVE_CAP records (`too_many_to_move`). Drafts and saved views are re-pointed.
 */
export async function moveFieldValuesAndDelete(
  c: DeletionCtx,
  deps: FieldDeletionDeps,
  id: string,
  replacementId: string,
  optionMap: Readonly<Record<string, string>>,
): Promise<{ moved: UsageCount[] }> {
  await beginDeletion(c.tx);
  const def = await lockDefinition(c, id, 'update');
  if (!def) throw new ProblemError('not_found');
  if (replacementId === id) throw new ProblemError('target_invalid');
  const to = await lockDefinition(c, replacementId, 'share');
  if (!to) throw new ProblemError('not_found');
  if (def.externalOwner !== null || to.externalOwner !== null) throw new ProblemError('built_in');
  if (to.status !== 'active' || to.entityType !== def.entityType || to.type !== def.type || to.unique)
    throw new ProblemError('target_invalid');
  const blocked = blocks(await countUses(c, deps.namedIn, def.id));
  if (blocked.length > 0) throw new ProblemError('in_use', { usage: blocked });

  const owner = ownerOf(deps, def);
  const found = await sql<{ id: string; value: unknown; both: boolean }>`
    select id, custom_values -> ${def.id}::text as value, (custom_values -> ${to.id}::text) is not null as both
      from ${sql.table(owner.table)} where custom_values -> ${def.id}::text is not null order by id`.execute(
    c.tx.db,
  );
  const rows = found.rows;
  if (rows.length > MOVE_CAP)
    throw new ProblemError('too_many_to_move', {
      usage: [{ kind: 'stored_values', count: rows.length, action: 'move' }],
    });
  const both = rows.filter((r) => r.both).length;
  if (both > 0)
    throw new ProblemError('in_use', {
      usage: [{ kind: 'records_with_both_fields', count: both, action: 'block' }],
    });
  // a choice: every option in use maps to a live option of the replacement
  const live = new Set(to.options.filter((o) => !o.retired).map((o) => o.id));
  const mapped = rows.map((r) => {
    if (def.type !== 'choice') return { id: r.id, value: r.value };
    const target = optionMap[String(r.value)];
    if (target === undefined) return bad('option_map', 'option_unmapped');
    if (!live.has(target)) return bad('option_map', 'option_invalid');
    return { id: r.id, value: target };
  });
  let invalid = 0;
  for (const r of mapped) {
    try {
      typed(to, r.value);
    } catch {
      invalid++;
    }
  }
  if (invalid > 0)
    throw new ProblemError('in_use', {
      usage: [{ kind: 'values_not_valid_there', count: invalid, action: 'block' }],
    });

  await writeValues(c, owner, def.id, to.id, mapped);
  await indexValues(c, to, mapped);
  // drafts and saved views: the field, and each mapped option
  const repointed = await repointUses(c, deps.namedIn, def.id, to.id);
  for (const [from, target] of Object.entries(optionMap)) await repointUses(c, deps.namedIn, from, target);
  await purge(c, def);
  const moved = [
    ...(mapped.length > 0 ? [{ kind: 'stored_values', count: mapped.length, action: 'move' as const }] : []),
    ...repointed,
  ];
  await auditField(c, 'field_definition.moved_and_deleted', def.id, {
    version: def.version + 1,
    replacement_id: to.id,
    ...Object.fromEntries(moved.map((m) => [`moved_${m.kind}`, m.count])),
  });
  return { moved };
}

// ---- an option ---------------------------------------------------------------------------------------------------------------

function liveOption(def: FieldDefinition, optionId: string) {
  return def.options.find((o) => o.id === optionId && !o.deleted);
}

/** What uses one option: the records holding it (move), drafts and saved views (re-pointed), published automations (block). */
export async function optionUsage(
  c: DeletionCtx,
  deps: FieldDeletionDeps,
  def: FieldDefinition,
  optionId: string,
): Promise<UsageCount[]> {
  const n = await optionValues(c, deps, def, optionId);
  return [
    ...(n > 0 ? [{ kind: 'stored_values', count: n, action: 'move' as const }] : []),
    ...(await countUses(c, deps.namedIn, optionId)),
  ];
}

/** The option leaves every picker and the settings list; it keeps its label for history (retired and deleted). */
async function hideOption(c: DeletionCtx, def: FieldDefinition, optionId: string): Promise<void> {
  const options = def.options.map((o) => (o.id === optionId ? { ...o, retired: true, deleted: true } : o));
  // a required choice field keeps one live option: with none, no new record could be saved
  if (def.required && !options.some((o) => !o.retired)) bad('option_id', 'last_live_option');
  await sql`
    update platform.field_definition
       set options = ${JSON.stringify(options)}::jsonb, version = version + 1, updated_at = ${c.clock.now()}
     where id = ${def.id}`.execute(c.tx.db);
}

async function lockChoice(c: DeletionCtx, fieldId: string, optionId: string): Promise<FieldDefinition> {
  await beginDeletion(c.tx);
  const def = await lockDefinition(c, fieldId, 'update');
  if (!def || def.type !== 'choice' || !liveOption(def, optionId)) throw new ProblemError('not_found');
  if (def.externalOwner !== null) throw new ProblemError('built_in');
  return def;
}

/** DELETE an option nothing uses (no record holds it, no automation or saved view names it); otherwise 409 `in_use`. */
export async function deleteOption(
  c: DeletionCtx,
  deps: FieldDeletionDeps,
  fieldId: string,
  optionId: string,
): Promise<void> {
  const def = await lockChoice(c, fieldId, optionId);
  const usage = await optionUsage(c, deps, def, optionId);
  if (usage.length > 0) throw new ProblemError('in_use', { usage });
  await hideOption(c, def, optionId);
  await auditField(c, 'field_option.deleted', def.id, { option_id: optionId, version: def.version + 1 });
}

/**
 * "Move and delete" an option: every record holding it gets the replacement (a live option of the same field, not itself),
 * drafts and saved views are re-pointed, then the option is hidden. A published automation naming it blocks.
 */
export async function moveOptionAndDelete(
  c: DeletionCtx,
  deps: FieldDeletionDeps,
  fieldId: string,
  optionId: string,
  replacementId: string,
): Promise<{ moved: UsageCount[] }> {
  const def = await lockChoice(c, fieldId, optionId);
  const target = liveOption(def, replacementId);
  if (replacementId === optionId || !target || target.retired || def.unique)
    throw new ProblemError('target_invalid');
  const usage = await optionUsage(c, deps, def, optionId);
  const blocked = blocks(usage);
  if (blocked.length > 0) throw new ProblemError('in_use', { usage: blocked });
  const owner = ownerOf(deps, def);
  const found = await sql<{ id: string }>`
    select id from ${sql.table(owner.table)} where custom_values ->> ${def.id}::text = ${optionId} order by id`.execute(
    c.tx.db,
  );
  if (found.rows.length > MOVE_CAP)
    throw new ProblemError('too_many_to_move', {
      usage: [{ kind: 'stored_values', count: found.rows.length, action: 'move' }],
    });
  const rows = found.rows.map((r) => ({ id: r.id, value: replacementId }));
  await writeValues(c, owner, null, def.id, rows);
  await sql`
    update platform.field_value_index set value_text = ${replacementId}, updated_at = ${c.clock.now()}
     where field_id = ${def.id} and value_text = ${optionId}`.execute(c.tx.db);
  const repointed = await repointUses(c, deps.namedIn, optionId, replacementId);
  await hideOption(c, (await getFieldDefinition(c.tx, def.id)) as FieldDefinition, optionId);
  const moved = [
    ...(rows.length > 0 ? [{ kind: 'stored_values', count: rows.length, action: 'move' as const }] : []),
    ...repointed,
  ];
  await auditField(c, 'field_option.moved_and_deleted', def.id, {
    option_id: optionId,
    replacement_id: replacementId,
    ...Object.fromEntries(moved.map((m) => [`moved_${m.kind}`, m.count])),
  });
  return { moved };
}
