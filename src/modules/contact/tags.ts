// Contact tags (PADR-086, accepted 2026-12-03; M6-10 slice 3). A tag is a label from a CLOSED list the tenant
// keeps: staff and workflows only ever attach or remove an existing tag ID, so no free text — and so no name,
// number or clinical note — can reach a Contact through a tag. A "list" is a saved view filtered by tag
// (PADR-064), so no list entity exists.
//
// RULES (tested in test/contact-tags.test.ts):
//  * A definition belongs to the tenant: `code` is the stable name automations and imports use (unique per
//    tenant), `label` is what staff read. A definition is retired, never deleted, while a Contact carries it.
//  * Attaching a tag raises the Contact's version, writes one `updated` feed entry (ids and versions) and, for an
//    origin that may emit (never import, restore, migration or parameter_change), the event `contact.tags_changed`.
//    The audit row holds ids only — never the label.
//  * Attaching a tag the Contact already has, or removing one it does not have, changes nothing and emits nothing
//    (`05d` 87). A retired tag cannot be attached. A merged, erased or held Contact gets no tag.
//  * Limits through the one plan-limit check (PADR-022): 200 definitions per tenant, 50 tags per Contact.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { FeedOrigin } from '../../platform/db/schema.ts';
import { isEventOrigin } from '../../platform/events/index.ts';
import { recordChange, recordChanges } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { checkCap, enforce, type PlanLimits } from '../../platform/limits/index.ts';
import { limitsIn } from '../../platform/limits/resolver.ts';
import { heldAmong } from '../../platform/retention/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import type { Actor } from './commands.ts';

/** The code other systems name a tag by: lower case, never a label and never a person's words. */
export const TAG_CODE = /^[a-z][a-z0-9_]{1,62}$/;
/** The business event a real tag change publishes (PADR-086 point 5). */
export const CONTACT_TAGS_CHANGED = 'contact.tags_changed';
export const MAX_TAG_LABEL = 60;

export interface TagDefinitionRecord {
  id: string;
  code: string;
  label: string;
  retired: boolean;
}

/** A tag on a Contact: ids, a time and the origin that attached it. No text of the person's own. */
export interface ContactTagRecord {
  tagId: string;
  code: string;
  label: string;
  retired: boolean;
  addedAt: Date;
  addedByOrigin: string;
}

/** How a tag change is published: the shape both `EventBus.emit` and the engine's `ActionRequest.emit` satisfy. */
export type TagEmit = (
  tx: TenantTx,
  e: { type: string; entityType: string; entityId: string; entityVersion: number },
) => Promise<unknown>;

export interface TagCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  actor: Actor;
  /** `import`, `restore`, `migration` and `parameter_change` write the feed entry but never a business event */
  origin: FeedOrigin;
  /**
   * When given, a real change publishes `contact.tags_changed` through it. A workflow action passes the engine's own
   * `emit`, so the event carries the run's chain depth and causation (loop protection, A4 (e)); a route passes a
   * wrapper over `EventBus.emit`. Left out (an import, a restore) only the feed entry is written.
   */
  emit?: TagEmit;
  /** the tenant's plan limits when the caller already has them; left out, they are read from the tenant's plan (M11-02) */
  plan?: PlanLimits;
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

/** The tenant's plan (PADR-097): the caller's when given, else read inside this transaction (no row = plan 1). */
const planOf = async (c: TagCtx): Promise<PlanLimits> => c.plan ?? (await limitsIn(c.tx));

/** The tenant's tag definitions, by code. Retired ones are included only when asked for (the admin screen). */
export async function listTagDefinitions(
  tx: TenantTx,
  opts: { includeRetired?: boolean } = {},
): Promise<TagDefinitionRecord[]> {
  let q = tx.db.selectFrom('contact.tag_definition').select(['id', 'code', 'label', 'retired']);
  if (!opts.includeRetired) q = q.where('retired', '=', false);
  const rows = await q.orderBy('code').execute();
  return rows.map((r) => ({ id: r.id, code: r.code, label: r.label, retired: r.retired }));
}

/** Another tenant's tag id and an unknown one answer the same (row-level security hides the other tenant's row). */
export async function getTagDefinition(tx: TenantTx, id: string): Promise<TagDefinitionRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('contact.tag_definition')
    .select(['id', 'code', 'label', 'retired'])
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? { id: r.id, code: r.code, label: r.label, retired: r.retired } : undefined;
}

/** Creates a definition. The cap is checked before the row is written (PADR-022). */
export async function createTagDefinition(
  c: TagCtx,
  input: { code: string; label: string },
): Promise<TagDefinitionRecord> {
  const code = input.code.trim();
  const label = input.label.trim();
  if (!TAG_CODE.test(code)) bad('code', 'invalid');
  if (label.length === 0 || label.length > MAX_TAG_LABEL) bad('label', 'invalid');
  const used = await sql<{ n: number }>`select count(*)::int as n from contact.tag_definition`.execute(
    c.tx.db,
  );
  enforce(checkCap(await planOf(c), 'contact_tag_definitions', used.rows[0]?.n ?? 0));
  const id = uuidv7();
  const now = c.clock.now();
  const made = await c.tx.db
    .insertInto('contact.tag_definition')
    .values({ id, code, label, retired: false, created_at: now, updated_at: now })
    .onConflict((oc) => oc.columns(['tenant_id', 'code']).doNothing())
    .returning(['id', 'code', 'label', 'retired'])
    .executeTakeFirst();
  if (!made) bad('code', 'duplicate');
  const r = made as TagDefinitionRecord;
  // tenant configuration, not a person's record: an audit row with ids and codes, no feed entry and no event
  await audit(c.tx, {
    ...c.actor,
    action: 'contact.tag_definition_created',
    entityType: 'contact_tag_definition',
    entityId: r.id,
    data: { code: r.code },
  });
  return r;
}

/** Changes a definition's label or retires it. The code never changes: other systems already name it. */
export async function updateTagDefinition(
  c: TagCtx,
  id: string,
  input: { label?: string; retired?: boolean },
): Promise<TagDefinitionRecord> {
  const def = await getTagDefinition(c.tx, id);
  if (!def) throw new ProblemError('not_found');
  const label = input.label === undefined ? undefined : input.label.trim();
  if (label !== undefined && (label.length === 0 || label.length > MAX_TAG_LABEL)) bad('label', 'invalid');
  if (label === undefined && input.retired === undefined) return def;
  const r = await c.tx.db
    .updateTable('contact.tag_definition')
    .set({
      ...(label === undefined ? {} : { label }),
      ...(input.retired === undefined ? {} : { retired: input.retired }),
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .returning(['id', 'code', 'label', 'retired'])
    .executeTakeFirstOrThrow();
  await audit(c.tx, {
    ...c.actor,
    action: input.retired === true ? 'contact.tag_definition_retired' : 'contact.tag_definition_updated',
    entityType: 'contact_tag_definition',
    entityId: r.id,
    data: { code: r.code, retired: r.retired },
  });
  return { id: r.id, code: r.code, label: r.label, retired: r.retired };
}

/** The tags a Contact carries, by code. Retired tags it already has are still shown (they are facts). */
export async function tagsOfContact(tx: TenantTx, contactId: string): Promise<ContactTagRecord[]> {
  if (!isUuid(contactId)) return [];
  const rows = await tx.db
    .selectFrom('contact.contact_tag as t')
    .innerJoin('contact.tag_definition as d', (j) =>
      j.onRef('d.tenant_id', '=', 't.tenant_id').onRef('d.id', '=', 't.tag_id'),
    )
    .select(['t.tag_id', 'd.code', 'd.label', 'd.retired', 't.added_at', 't.added_by_origin'])
    .where('t.contact_id', '=', contactId)
    .orderBy('d.code')
    .execute();
  return rows.map((r) => ({
    tagId: r.tag_id,
    code: r.code,
    label: r.label,
    retired: r.retired,
    addedAt: new Date(r.added_at),
    addedByOrigin: r.added_by_origin,
  }));
}

/** Whether the Contact carries this tag (the workflow condition's read; a retired tag still counts as carried). */
export async function contactHasTag(tx: TenantTx, contactId: string, tagId: string): Promise<boolean> {
  if (!isUuid(contactId) || !isUuid(tagId)) return false;
  const r = await tx.db
    .selectFrom('contact.contact_tag')
    .select('tag_id')
    .where('contact_id', '=', contactId)
    .where('tag_id', '=', tagId)
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * Whether this Contact is one a READER may decide about: an active record. A merged or erased Contact answers false,
 * so the `contact_tag` condition blocks instead of reading "carries no tags" for a person whose tags went with them.
 * No row lock and no marketing-hold check: a hold stops writing to a person, not knowing which labels they carry.
 */
export async function contactReadableForTags(tx: TenantTx, contactId: string): Promise<boolean> {
  if (!isUuid(contactId)) return false;
  const r = await tx.db
    .selectFrom('contact.contact')
    .select('status')
    .where('id', '=', contactId)
    .executeTakeFirst();
  return r?.status === 'active';
}

/** The Contact a tag may be written to: active, not held. `undefined` means "no", whatever the reason. */
async function writableContact(
  tx: TenantTx,
  contactId: string,
): Promise<{ id: string; version: number } | undefined> {
  if (!isUuid(contactId)) return undefined;
  const r = await tx.db
    .selectFrom('contact.contact')
    .select(['id', 'version', 'status'])
    .where('id', '=', contactId)
    .forUpdate()
    .executeTakeFirst();
  if (r?.status !== 'active') return undefined;
  if ((await heldAmong(tx, 'contact', [r.id])).size > 0) return undefined;
  return { id: r.id, version: r.version };
}

/** What a tag write did. `changed: false` is the idempotent no-op (`05d` 87): nothing written, nothing emitted. */
export interface TagChange {
  changed: boolean;
}

async function afterChange(c: TagCtx, contactId: string, version: number, tagId: string, action: string) {
  await c.tx.db
    .updateTable('contact.contact')
    .set({ version, updated_at: c.clock.now() })
    .where('id', '=', contactId)
    .execute();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'contact',
    entityId: contactId,
    entityVersion: version,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  // ids and codes only: the label is tenant text and never leaves the Contact's own screens
  await audit(c.tx, {
    ...c.actor,
    action,
    entityType: 'contact',
    entityId: contactId,
    data: { version, tag_id: tagId },
  });
  // `isEventOrigin` as well as the port: an import or a restore must not publish even if a caller passes an emitter
  if (c.emit && isEventOrigin(c.origin)) {
    await c.emit(c.tx, {
      type: CONTACT_TAGS_CHANGED,
      entityType: 'contact',
      entityId: contactId,
      entityVersion: version,
    });
  }
}

/**
 * Attaches an existing tag. Refuses an unknown or retired tag, and a Contact that is merged, erased or held; a tag
 * the Contact already carries is a no-op.
 */
export async function addContactTag(c: TagCtx, contactId: string, tagId: string): Promise<TagChange> {
  const def = await getTagDefinition(c.tx, tagId);
  // an unknown tag and another tenant's tag answer the same way
  if (!def) throw new ProblemError('not_found');
  if (def.retired) bad('tag_id', 'retired');
  const contact = await writableContact(c.tx, contactId);
  if (!contact) throw new ProblemError('not_found');
  const carried = await sql<{ n: number }>`
    select count(*)::int as n from contact.contact_tag where contact_id = ${contact.id}`.execute(c.tx.db);
  const already = await contactHasTag(c.tx, contact.id, def.id);
  if (already) return { changed: false };
  enforce(checkCap(await planOf(c), 'tags_per_contact', carried.rows[0]?.n ?? 0));
  const added = await c.tx.db
    .insertInto('contact.contact_tag')
    .values({
      contact_id: contact.id,
      tag_id: def.id,
      added_at: c.clock.now(),
      added_by_origin: c.origin,
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'contact_id', 'tag_id']).doNothing())
    .returning('tag_id')
    .executeTakeFirst();
  // another transaction attached it first: the end state is the same, so nothing more is written
  if (!added) return { changed: false };
  await afterChange(c, contact.id, contact.version + 1, def.id, 'contact.tag_added');
  return { changed: true };
}

/** Takes a tag off. A tag the Contact does not carry is a no-op. A retired tag CAN be removed. */
export async function removeContactTag(c: TagCtx, contactId: string, tagId: string): Promise<TagChange> {
  const def = await getTagDefinition(c.tx, tagId);
  if (!def) throw new ProblemError('not_found');
  const contact = await writableContact(c.tx, contactId);
  if (!contact) throw new ProblemError('not_found');
  const gone = await c.tx.db
    .deleteFrom('contact.contact_tag')
    .where('contact_id', '=', contact.id)
    .where('tag_id', '=', def.id)
    .returning('tag_id')
    .executeTakeFirst();
  if (!gone) return { changed: false };
  await afterChange(c, contact.id, contact.version + 1, def.id, 'contact.tag_removed');
  return { changed: true };
}

/**
 * Merge (PADR-086 point 6): the loser's tags become the survivor's, as a union, in the merge transaction. Returns
 * how many the survivor did not already have. A retired tag moves too: it is a fact about the person, and losing it
 * in a merge is exactly what alternative B was rejected for.
 */
export async function moveContactTags(c: TagCtx, loserId: string, survivorId: string): Promise<number> {
  const rows = await sql<{ tag_id: string; added_at: Date; added_by_origin: string }>`
    select tag_id, added_at, added_by_origin from contact.contact_tag
     where contact_id = ${loserId} order by tag_id`.execute(c.tx.db);
  let moved = 0;
  for (const r of rows.rows) {
    const put = await c.tx.db
      .insertInto('contact.contact_tag')
      .values({
        contact_id: survivorId,
        tag_id: r.tag_id,
        // the older of the two times is kept by `do nothing`: the survivor's own row stays as it was
        added_at: r.added_at,
        added_by_origin: r.added_by_origin,
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'contact_id', 'tag_id']).doNothing())
      .returning('tag_id')
      .executeTakeFirst();
    if (put) moved++;
  }
  await c.tx.db.deleteFrom('contact.contact_tag').where('contact_id', '=', loserId).execute();
  return moved;
}

/** Erasure (PADR-086 point 6): the person's tag rows go in the erasure transaction; the definitions stay. */
export async function deleteContactTags(tx: TenantTx, contactIds: string[]): Promise<void> {
  if (contactIds.length === 0) return;
  await tx.db.deleteFrom('contact.contact_tag').where('contact_id', 'in', contactIds).execute();
}

/** How many Contacts carry each tag (the tags screen, PADR-107 point 8): tag id -> count, counts only. */
export async function tagContactCounts(tx: TenantTx): Promise<Map<string, number>> {
  const r = await sql<{ tag_id: string; n: number }>`
    select tag_id, count(*)::int as n from contact.contact_tag group by tag_id`.execute(tx.db);
  return new Map(r.rows.map((x) => [x.tag_id, x.n]));
}

/**
 * "Move and delete" of a tag (PADR-107 point 8, as a merge does: PADR-086 point 6): every Contact carrying `fromTagId`
 * carries `toTagId` afterwards, once (the union; a Contact that had both keeps its own row of `toTagId`), and the rows of
 * `fromTagId` go. Each such Contact's version goes up with one `updated` feed entry, origin `settings_move`; no business
 * event (a settings delete starts no automation). Answers how many Contacts it touched.
 */
export async function mergeTagInto(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  fromTagId: string,
  toTagId: string,
  correlationId: string,
): Promise<number> {
  const now = clock.now();
  await sql`
    insert into contact.contact_tag (contact_id, tag_id, added_at, added_by_origin)
    select contact_id, ${toTagId}, added_at, added_by_origin from contact.contact_tag where tag_id = ${fromTagId}
    on conflict (tenant_id, contact_id, tag_id) do nothing`.execute(tx.db);
  const gone = await sql<{ contact_id: string }>`
    delete from contact.contact_tag where tag_id = ${fromTagId} returning contact_id`.execute(tx.db);
  const ids = gone.rows.map((r) => r.contact_id).sort();
  if (ids.length === 0) return 0;
  const bumped = await sql<{ id: string; version: number }>`
    update contact.contact set version = version + 1, updated_at = ${now}
     where id = any(${ids}::uuid[]) returning id, version`.execute(tx.db);
  await recordChanges(
    tx,
    registry,
    clock,
    bumped.rows.map((r) => ({
      entityType: 'contact' as const,
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated' as const,
      origin: 'settings_move' as const,
    })),
    correlationId,
  );
  return ids.length;
}
