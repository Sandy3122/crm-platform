// Deleting a setting (M15-DEL1; PADR-107, an amendment of PADR-029; owner 2026-12-31). The ONE path for "delete" and "move and
// delete" of every kind of setting: a Location and an automation now, stages, sources, lost reasons, products, fields, tags,
// booking services and resources and roles next. A kind declares, once, every table that points at it and what that table IS:
//  * `move`    a current record: "move and delete" points it at the replacement (batched; version, updated_at and a change-feed
//              entry with origin `settings_move` when the table has them). A plain delete refuses while there is one.
//  * `repoint` a draft that names the item inside its text (a draft automation): its text is re-pointed on a move.
//  * `block`   never moved (future bookings, a published automation that names it, a booking-system link, a WhatsApp channel):
//              the delete and the move both refuse while there is one, with its own kind in the counts.
//  * `remove`  belongs to the item and goes with it (its settings rows; `listed`: shown in the counts first, as access rights).
//  * `history` a past fact (a sent message, a run): never moved; it keeps the item's name in its label column and its reference
//              becomes NULL, so a report stays true.
// Every foreign key stays NO ACTION: a reference no kind declares makes the delete fail as 409 `in_use` (kind `other`).
// Everything runs in the caller's ONE tenant transaction: the item row is locked first, the uses are counted inside that lock,
// then moved, labelled and deleted. No business event is emitted and no automation starts (PADR-107 point 8). The audit row
// carries ids, codes and counts only.
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { type FeedEntityType, recordChanges } from '../feed/index.ts';
import { ProblemError, type UsageCount } from '../http/problems.ts';
import { createLogger } from '../log/index.ts';
import type { WorkRegistry } from '../work/index.ts';

export type { UsageCount };

/** A SQL condition a declaration adds to its table (a code constant, never input). */
type Condition = ReturnType<typeof sql<boolean>>;

export type RefRole = 'move' | 'repoint' | 'block' | 'remove' | 'history';

export interface DeletionRef {
  /** the count's kind, a snake_case code (`contacts`); several declarations may share one and are added up */
  readonly kind: string;
  /** `schema.table` */
  readonly table: string;
  /** the column holding the item's id (`repoint` and a text `block`: see `text`) */
  readonly column: string;
  readonly role: RefRole;
  /** only the rows this condition holds for (bookings that are still to come, automations that are published) */
  readonly where?: (now: Date) => Condition;
  /** `block`/`repoint`: the item is named inside these jsonb or text columns, not in `column` (an automation's definition) */
  readonly text?: readonly string[];
  /** `move`: the table has `version` (bumped) and `updated_at` (set to now, unless `noUpdatedAt`) */
  readonly versioned?: boolean;
  readonly noUpdatedAt?: boolean;
  /** `move`: write a change-feed entry per moved row (origin `settings_move`) */
  readonly feed?: FeedEntityType;
  /** `history`, or a `move` that keeps the old name (a past booking): the column that keeps the item's name */
  readonly label?: string;
  /**
   * `history`: more facts of the item the row keeps, written with the label in the update that empties the reference (a
   * deleted stage's "counts as qualified", so past campaign figures stay true). The value is a code constant's SQL of the id.
   */
  readonly keep?: readonly { readonly column: string; readonly value: (id: string) => Condition }[];
  /** `remove`: shown in the counts and refused by a plain delete (access rights at a Location) */
  readonly listed?: boolean;
  /** the table's own row key when it has no `id` column (`inquiry.first_touch`: `inquiry_id`); batches go by it */
  readonly key?: string;
  /**
   * `move`: the kind's own move instead of the plain update (a tag's union: each Contact keeps one row per tag, PADR-086
   * point 6); answers how many rows moved. Counted the plain way.
   */
  readonly moveWith?: (c: DeletionCtx, from: string, to: string) => Promise<number>;
}

export interface DeletionCtx {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  actor: { actorType: 'membership' | 'service_client'; actorId: string };
  correlationId: string;
}

export interface DeletableKind {
  /** the audit entity type and action prefix (`location` -> `location.deleted`) */
  readonly name: string;
  readonly table: string;
  /** the column with the item's name (the label history keeps) */
  readonly nameColumn: string;
  readonly refs: readonly DeletionRef[];
  /** refusals before anything is counted (the last Location, a built-in item); runs inside the lock */
  readonly beforeDelete?: (c: DeletionCtx, id: string) => Promise<void>;
  /** is the replacement acceptable beyond "same tenant, not the item" (live, same pipeline)? */
  readonly replacementOk?: (c: DeletionCtx, id: string, replacementId: string) => Promise<boolean>;
  /** after the current rows moved, before the history labels (search rows, report rebuild, access rights) */
  readonly afterMove?: (c: DeletionCtx, id: string, replacementId: string) => Promise<void>;
  /** just before the history labels and the delete, in both paths (end an automation's waiting runs) */
  readonly beforeErase?: (c: DeletionCtx, id: string) => Promise<Record<string, number>>;
  /**
   * The roles the item plays that pass to the replacement (the initial stage, the inactivity target): shown in the counts
   * as `move`, so a plain delete refuses them and "move and delete" hands them over in `afterMove`.
   */
  readonly roles?: (c: DeletionCtx, id: string) => Promise<UsageCount[]>;
  /** before the current rows move (a stage writes the moved leads' stage history with origin `settings_move`) */
  readonly beforeMove?: (c: DeletionCtx, id: string, replacementId: string) => Promise<void>;
  /**
   * The text history keeps instead of the name (a Referrer has none of its own: `contact:<id>` or `company:<id>`, so a
   * history read finds the name live and erasing that person still removes it).
   */
  readonly historyLabel?: (c: DeletionCtx, id: string) => Promise<string>;
  /** the change feed's type when the kind is in the feed: a `deleted` entry with the id only (PADR-107 point 12) */
  readonly feed?: FeedEntityType;
}

/** The most current records one "move and delete" moves (PADR-107 point 2); above it, 409 `too_many_to_move`. */
export const MOVE_CAP = 10_000;
const BATCH = 1_000;
const STATEMENT_TIMEOUT = '15s';

const TABLE = /^[a-z_]+\.[a-z_]+$/;
const COLUMN = /^[a-z_]+$/;

/** Checks a kind's declarations once (a typo fails at start-up, not at the first delete). */
export function defineDeletable(kind: DeletableKind): DeletableKind {
  const bad = (what: string) => {
    throw new Error(`deletable kind "${kind.name}": ${what}`);
  };
  if (!TABLE.test(kind.table) || !COLUMN.test(kind.nameColumn)) bad('table or name column');
  for (const r of kind.refs) {
    if (!/^[a-z][a-z0-9_]*$/.test(r.kind)) bad(`kind code "${r.kind}"`);
    if (!TABLE.test(r.table) || !COLUMN.test(r.column)) bad(`table ${r.table}`);
    for (const c of [
      ...(r.text ?? []),
      ...(r.label ? [r.label] : []),
      ...(r.keep ?? []).map((k) => k.column),
    ])
      if (!COLUMN.test(c)) bad(`column ${c}`);
    if (r.keep && r.role !== 'history') bad(`${r.table}: keep is history`);
    if ((r.role === 'repoint' || r.text) && !(r.text && r.text.length > 0)) bad(`${r.table}: text columns`);
    if (r.role === 'history' && !r.label) bad(`${r.table}: history needs a label column`);
    if (r.feed && !(r.role === 'move' && r.versioned)) bad(`${r.table}: a feed entry needs a versioned move`);
    if (r.key !== undefined && !COLUMN.test(r.key)) bad(`${r.table}: key ${r.key}`);
    if (r.moveWith && r.role !== 'move') bad(`${r.table}: moveWith is a move`);
  }
  return kind;
}

// ---- the schema gate -------------------------------------------------------------------------------------------------------

let ready = false;
/** Whether the database holds schema 110 (the label columns and grants). Asked once until it answers yes. */
export async function deletionReady(tx: TenantTx): Promise<boolean> {
  if (ready) return true;
  const r = await sql<{ v: number | null }>`select platform.schema_version() as v`.execute(tx.db);
  ready = (r.rows[0]?.v ?? 0) >= 110;
  return ready;
}

// ---- counting --------------------------------------------------------------------------------------------------------------

const t = (name: string) => sql.table(name);
const c = (name: string) => sql.ref(name);

function matches(r: DeletionRef, id: string, now: Date): Condition {
  const own = r.text
    ? sql<boolean>`(${sql.join(
        r.text.map((col) => sql`coalesce(${c(col)}::text, '') like ${`%${id}%`}`),
        sql` or `,
      )})`
    : sql<boolean>`${c(r.column)} = ${id}`;
  return r.where ? sql<boolean>`${own} and ${r.where(now)}` : own;
}

const actionOf = (r: DeletionRef): UsageCount['action'] =>
  r.role === 'block' ? 'block' : r.role === 'remove' ? 'remove' : 'move';

/** Which declarations a count shows: everything that is current (history and unlisted settings rows are not "uses"). */
const counted = (r: DeletionRef) =>
  r.role === 'move' || r.role === 'repoint' || r.role === 'block' || (r.role === 'remove' && r.listed);

async function countRefs(c0: DeletionCtx, kind: DeletableKind, id: string): Promise<UsageCount[]> {
  const now = c0.clock.now();
  const byKind = new Map<string, UsageCount>();
  for (const r of kind.refs.filter(counted)) {
    const q = await sql<{ n: number }>`
      select count(*)::int as n from ${t(r.table)} where ${matches(r, id, now)}`.execute(c0.tx.db);
    const n = q.rows[0]?.n ?? 0;
    if (n === 0) continue;
    const prev = byKind.get(r.kind);
    byKind.set(r.kind, { kind: r.kind, count: (prev?.count ?? 0) + n, action: actionOf(r) });
  }
  for (const role of (await kind.roles?.(c0, id)) ?? []) if (role.count > 0) byKind.set(role.kind, role);
  return [...byKind.values()];
}

/** The item's name, or undefined when this tenant has no such item (another tenant's id reads the same: row level security). */
async function nameOf(
  tx: TenantTx,
  kind: DeletableKind,
  id: string,
  lock: boolean,
): Promise<string | undefined> {
  const r = await sql<{ name: string }>`
    select ${c(kind.nameColumn)}::text as name from ${t(kind.table)} where id = ${id}
    ${lock ? sql`for update` : sql``}`.execute(tx.db);
  return r.rows[0]?.name;
}

/** What uses the item now, per kind (GET .../usage). Undefined: no such item here (the caller answers 404). */
export async function usageOf(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
): Promise<{ usage: UsageCount[] } | undefined> {
  if ((await nameOf(c0.tx, kind, id, false)) === undefined) return undefined;
  return { usage: await countRefs(c0, kind, id) };
}

// ---- the steps -------------------------------------------------------------------------------------------------------------

async function limitStatements(tx: TenantTx): Promise<void> {
  await sql`select pg_catalog.set_config('statement_timeout', ${STATEMENT_TIMEOUT}, true)`.execute(tx.db);
}

async function lockItem(c0: DeletionCtx, kind: DeletableKind, id: string): Promise<string> {
  if (!(await deletionReady(c0.tx))) throw new ProblemError('schema_out_of_range');
  await limitStatements(c0.tx);
  const name = await nameOf(c0.tx, kind, id, true);
  if (name === undefined) throw new ProblemError('not_found');
  return name;
}

/** Moves the rows of one declaration in batches; answers how many moved. */
async function moveRows(
  c0: DeletionCtx,
  r: DeletionRef,
  from: string,
  to: string,
  name: string,
): Promise<number> {
  const now = c0.clock.now();
  if (r.moveWith) return r.moveWith(c0, from, to);
  if (r.role === 'repoint') {
    const sets = [
      ...(r.text ?? []).map((col) => sql`${c(col)} = replace(${c(col)}::text, ${from}, ${to})::jsonb`),
      ...(r.versioned ? [sql`version = version + 1`] : []),
      ...(r.versioned && !r.noUpdatedAt ? [sql`updated_at = ${now}`] : []),
    ];
    const u = await sql`update ${t(r.table)} set ${sql.join(sets)} where ${matches(r, from, now)}`.execute(
      c0.tx.db,
    );
    return Number(u.numAffectedRows ?? 0n);
  }
  let moved = 0;
  const key = r.key ?? 'id';
  for (;;) {
    const sets = [
      sql`${c(r.column)} = ${to}`,
      ...(r.versioned ? [sql`version = ${sql.ref('x.version')} + 1`] : []),
      ...(r.versioned && !r.noUpdatedAt ? [sql`updated_at = ${now}`] : []),
      ...(r.label ? [sql`${c(r.label)} = coalesce(${sql.ref(`x.${r.label}`)}, ${name})`] : []),
    ];
    const u = await sql<{ id: string; version: number | null }>`
      with b as (select ${c(key)} as k from ${t(r.table)} where ${matches(r, from, now)} order by ${c(key)}
                 limit ${BATCH} for update)
      update ${t(r.table)} as x set ${sql.join(sets)}
        from b where ${sql.ref(`x.${key}`)} = b.k
      returning ${sql.ref(`x.${key}`)} as id, ${r.versioned ? sql`x.version` : sql`null::int`} as version`.execute(
      c0.tx.db,
    );
    if (u.rows.length === 0) return moved;
    moved += u.rows.length;
    if (r.feed) {
      const feed = r.feed;
      await recordChanges(
        c0.tx,
        c0.registry,
        c0.clock,
        u.rows.map((row) => ({
          entityType: feed,
          entityId: row.id,
          entityVersion: Number(row.version),
          op: 'updated' as const,
          origin: 'settings_move' as const,
        })),
        c0.correlationId,
      );
    }
    if (u.rows.length < BATCH) return moved;
  }
}

/** History rows: the item's name in the label, the reference NULL (batched). */
async function labelHistory(c0: DeletionCtx, kind: DeletableKind, id: string, name: string): Promise<void> {
  const label = kind.historyLabel ? await kind.historyLabel(c0, id) : name;
  const now = c0.clock.now();
  for (const r of kind.refs.filter((x) => x.role === 'history')) {
    const key = r.key ?? 'id';
    for (;;) {
      const u = await sql`
        with b as (select ${c(key)} as k from ${t(r.table)} where ${matches(r, id, now)} order by ${c(key)}
                   limit ${BATCH} for update)
        update ${t(r.table)} as x set ${c(r.label as string)} = coalesce(${sql.ref(`x.${r.label}`)}, ${label}),
                                      ${sql.join([
                                        ...(r.keep ?? []).map(
                                          (k) =>
                                            sql`${c(k.column)} = coalesce(${sql.ref(`x.${k.column}`)}, ${k.value(id)})`,
                                        ),
                                        sql`${c(r.column)} = null`,
                                      ])}
          from b where ${sql.ref(`x.${key}`)} = b.k`.execute(c0.tx.db);
      if (Number(u.numAffectedRows ?? 0n) < BATCH) break;
    }
  }
}

async function eraseItem(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
  name: string,
): Promise<Record<string, number>> {
  const ended = (await kind.beforeErase?.(c0, id)) ?? {};
  await labelHistory(c0, kind, id, name);
  for (const r of kind.refs.filter((x) => x.role === 'remove'))
    await sql`delete from ${t(r.table)} where ${c(r.column)} = ${id}`.execute(c0.tx.db);
  // the feed's `deleted` entry carries the version after the last one (the row is gone); a table without a version
  // column (a resource type) is at version 1 for ever, as its feed entries say
  const version = kind.feed
    ? Number(
        (
          await sql<{ v: number }>`
            select coalesce((to_jsonb(x) ->> 'version')::int, 1) + 1 as v from ${t(kind.table)} as x
             where x.id = ${id}`.execute(c0.tx.db)
        ).rows[0]?.v ?? 2,
      )
    : 0;
  try {
    await sql`delete from ${t(kind.table)} where id = ${id}`.execute(c0.tx.db);
  } catch (e) {
    // a reference no declaration knows (a foreign key added later): refused, never lost. The transaction is rolled back.
    if ((e as { code?: string }).code === '23503')
      throw new ProblemError('in_use', { usage: [{ kind: 'other', count: 1, action: 'block' }] });
    throw e;
  }
  if (kind.feed)
    await recordChanges(
      c0.tx,
      c0.registry,
      c0.clock,
      [{ entityType: kind.feed, entityId: id, entityVersion: version, op: 'deleted', origin: 'user' }],
      c0.correlationId,
    );
  return ended;
}

const flat = (prefix: string, usage: readonly UsageCount[]) =>
  Object.fromEntries(usage.map((u) => [`${prefix}_${u.kind}`, u.count]));

async function auditDelete(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
  action: 'deleted' | 'moved_and_deleted',
  data: Record<string, string | number>,
): Promise<void> {
  await audit(c0.tx, {
    actorType: c0.actor.actorType,
    actorId: c0.actor.actorId,
    action: `${kind.name}.${action}`,
    entityType: kind.name,
    entityId: id,
    correlationId: c0.correlationId,
    data,
  });
}

// ---- pieces for a kind that is not erased (a custom field is purged, an option hidden: PADR-004) ------------------------------

/** The schema gate and the statement timeout every delete starts with. */
export async function beginDeletion(tx: TenantTx): Promise<void> {
  if (!(await deletionReady(tx))) throw new ProblemError('schema_out_of_range');
  await limitStatements(tx);
}

/** The counts of these declarations for one id (the uses a draft, a saved view or a published automation make). */
export async function countUses(
  c0: DeletionCtx,
  refs: readonly DeletionRef[],
  id: string,
): Promise<UsageCount[]> {
  return countRefs(c0, defineDeletable({ name: 'uses', table: 'platform.none', nameColumn: 'id', refs }), id);
}

/** Re-points every `repoint` declaration from one id to another (drafts, saved views); answers the counts per kind. */
export async function repointUses(
  c0: DeletionCtx,
  refs: readonly DeletionRef[],
  from: string,
  to: string,
): Promise<UsageCount[]> {
  const moved = new Map<string, number>();
  for (const r of refs.filter((x) => x.role === 'repoint')) {
    const n = await moveRows(c0, r, from, to, '');
    if (n > 0) moved.set(r.kind, (moved.get(r.kind) ?? 0) + n);
  }
  return [...moved].map(([kind, count]) => ({ kind, count, action: 'move' as const }));
}

// ---- the two commands ------------------------------------------------------------------------------------------------------

export interface DeleteOutcome {
  /** what went with the item (listed settings rows such as access rights) */
  removed: UsageCount[];
  /** counts a kind's own step reports (the waiting runs an automation's delete ended) */
  ended: Record<string, number>;
}

/**
 * DELETE: erases the item when nothing current uses it; otherwise 409 `in_use` with the counts and nothing changes. History
 * keeps the name. The permission is the caller's (checked before this runs).
 */
export async function deleteIfUnused(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
  audited: Record<string, string | number> = {},
): Promise<DeleteOutcome> {
  return refusedNotLost(c0, kind, () => deleteNow(c0, kind, id, audited));
}

/**
 * A guard of the database that refuses a write the delete makes (a check or a trigger, 23514: a row the declarations treat
 * wrongly) is answered as `in_use` (kind `other`), like a reference nobody declared, never as a 500. The transaction is
 * rolled back by the caller. M15-DEL-F: the guard's name is logged (the constraint, or the trigger function that raised it),
 * so the declaration can be fixed; never the error message or a value, which can hold a name.
 */
async function refusedNotLost<T>(c0: DeletionCtx, kind: DeletableKind, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if ((e as { code?: string }).code === '23514') {
      createLogger({ clock: c0.clock })
        .with({ tenantId: c0.tx.tenantId, correlationId: c0.correlationId })
        .warn('deletion.refused_by_guard', {
          error_code: '23514',
          ref_type: kind.name,
          reason_code: guardName(e),
        });
      throw new ProblemError('in_use', { usage: [{ kind: 'other', count: 1, action: 'block' }] });
    }
    throw e;
  }
}

/** The database object that refused: a CHECK constraint's name, or `schema.function` of a trigger that raised; a code only. */
export function guardName(e: unknown): string {
  const err = e as { constraint?: unknown; where?: unknown };
  const ident = /^[a-z_][a-z0-9_.]{0,62}$/;
  if (typeof err.constraint === 'string' && ident.test(err.constraint)) return err.constraint;
  const fn =
    typeof err.where === 'string' ? /function ([a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*)\(/.exec(err.where) : null;
  return fn?.[1] ?? 'unknown';
}

async function deleteNow(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
  audited: Record<string, string | number>,
): Promise<DeleteOutcome> {
  const name = await lockItem(c0, kind, id);
  await kind.beforeDelete?.(c0, id);
  const usage = await countRefs(c0, kind, id);
  if (usage.length > 0) throw new ProblemError('in_use', { usage });
  const ended = await eraseItem(c0, kind, id, name);
  await auditDelete(c0, kind, id, 'deleted', { ...audited, ...ended });
  return { removed: [], ended };
}

export interface MoveOutcome extends DeleteOutcome {
  /** the current records moved to the replacement, per kind */
  moved: UsageCount[];
}

/**
 * "Move and delete": every current record moves to the replacement (same kind, same tenant, live, not the item itself), then
 * the item is erased as by `deleteIfUnused`. Refused, with nothing changed, while anything that never moves uses it (409
 * `in_use`, only those kinds), or when more than MOVE_CAP records would move (409 `too_many_to_move`). An unknown or another
 * tenant's replacement answers 404 like an unknown item; the item itself or a retired one 422 `target_invalid`.
 */
export async function moveAndDelete(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
  replacementId: string,
): Promise<MoveOutcome> {
  return refusedNotLost(c0, kind, () => moveNow(c0, kind, id, replacementId));
}

async function moveNow(
  c0: DeletionCtx,
  kind: DeletableKind,
  id: string,
  replacementId: string,
): Promise<MoveOutcome> {
  const name = await lockItem(c0, kind, id);
  if (replacementId === id) throw new ProblemError('target_invalid');
  // the replacement cannot be deleted while records move onto it
  const target = await sql<{ id: string }>`
    select id from ${t(kind.table)} where id = ${replacementId} for share`.execute(c0.tx.db);
  if (!target.rows[0]) throw new ProblemError('not_found');
  if (kind.replacementOk && !(await kind.replacementOk(c0, id, replacementId)))
    throw new ProblemError('target_invalid');
  await kind.beforeDelete?.(c0, id);
  const usage = await countRefs(c0, kind, id);
  const blocked = usage.filter((u) => u.action === 'block');
  if (blocked.length > 0) throw new ProblemError('in_use', { usage: blocked });
  const moving = usage.filter((u) => u.action === 'move');
  if (moving.reduce((n, u) => n + u.count, 0) > MOVE_CAP)
    throw new ProblemError('too_many_to_move', { usage: moving });

  await kind.beforeMove?.(c0, id, replacementId);
  const moved = new Map<string, number>();
  for (const r of kind.refs.filter((x) => x.role === 'move' || x.role === 'repoint')) {
    const n = await moveRows(c0, r, id, replacementId, name);
    if (n > 0) moved.set(r.kind, (moved.get(r.kind) ?? 0) + n);
  }
  await kind.afterMove?.(c0, id, replacementId);
  const removed = usage.filter((u) => u.action === 'remove');
  const ended = await eraseItem(c0, kind, id, name);
  const movedList = [...moved].map(([k, count]) => ({ kind: k, count, action: 'move' as const }));
  await auditDelete(c0, kind, id, 'moved_and_deleted', {
    replacement_id: replacementId,
    ...flat('moved', movedList),
    ...flat('removed', removed),
    ...ended,
  });
  return { moved: movedList, removed, ended };
}
