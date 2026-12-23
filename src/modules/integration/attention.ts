// The clinic's attention queue for the Unite sync (PADR-046, 047; M3-08). One open item per (connection, appointment,
// kind): a poll that sees the same thing again adds nothing. Items carry ids and codes only (no name, no PIN).
// Every change writes a change-feed entry and an audit row; a resolution names who resolved it.
import { audit } from '../../platform/audit/index.ts';
import { ATTENTION_HOLD_KINDS } from '../../platform/automation/engine.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { type Selectable, sql, type TenantTx } from '../../platform/db/index.ts';
import type { FeedOrigin, SyncAttentionItemTable } from '../../platform/db/schema.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';

export type AttentionKind = SyncAttentionItemTable['kind'];
export type AttentionResolution = NonNullable<SyncAttentionItemTable['resolution']>;

export interface AttentionInput {
  connectionId: string;
  locationId: string;
  kind: AttentionKind;
  appointmentId: string;
  bookingId?: string | undefined;
  relatedBookingId?: string | undefined;
  /** when a person must have looked at it */
  dueAt?: Date | undefined;
}

export interface AttentionRecord {
  id: string;
  connectionId: string;
  locationId: string;
  kind: AttentionKind;
  appointmentId: string;
  bookingId: string | null;
  relatedBookingId: string | null;
  state: 'open' | 'resolved';
  resolution: AttentionResolution | null;
  dueAt: Date | null;
  createdAt: Date;
  resolvedAt: Date | null;
  version: number;
}

/** `origin`: the change-feed origin of what the system opens or resolves (default `sync`; the restore's read: `restore`) */
type Deps = { clock: Clock; registry: WorkRegistry; origin?: FeedOrigin };

const COLUMNS = [
  'id',
  'unite_connection_id',
  'location_id',
  'kind',
  'appointment_id',
  'booking_id',
  'related_booking_id',
  'state',
  'resolution',
  'due_at',
  'created_at',
  'resolved_at',
  'version',
] as const;

const toRecord = (
  r: Pick<Selectable<SyncAttentionItemTable>, (typeof COLUMNS)[number]>,
): AttentionRecord => ({
  id: r.id,
  connectionId: r.unite_connection_id,
  locationId: r.location_id,
  kind: r.kind,
  appointmentId: r.appointment_id,
  bookingId: r.booking_id,
  relatedBookingId: r.related_booking_id,
  state: r.state,
  resolution: r.resolution,
  dueAt: r.due_at,
  createdAt: r.created_at,
  resolvedAt: r.resolved_at,
  version: r.version,
});

const FACT_ADDED = 'unite.sync.attention.fact_added';

/** Open an item unless the same one is already open. Returns the new item's id, or null when one was open already. */
export async function openAttention(
  tx: TenantTx,
  deps: Deps,
  a: AttentionInput,
  correlationId = uuidv7(),
  /** found by a quiet poll after a restore (M12-02b): no message went out, and a `new` visit has no reminder */
  afterRestore?: 'new' | 'changed',
): Promise<string | null> {
  const now = deps.clock.now();
  const row = await tx.db
    .insertInto('platform.sync_attention_item')
    .values({
      unite_connection_id: a.connectionId,
      location_id: a.locationId,
      kind: a.kind,
      appointment_id: a.appointmentId,
      booking_id: a.bookingId ?? null,
      related_booking_id: a.relatedBookingId ?? null,
      due_at: a.dueAt ?? null,
      created_at: now,
      updated_at: now,
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'unite_connection_id', 'appointment_id', 'kind'])
        .where('state', '=', 'open')
        .doNothing(),
    )
    .returning('id')
    .executeTakeFirst();
  if (!row) {
    await addFact(tx, deps, a, correlationId, afterRestore);
    return null;
  }
  await recordChange(tx, deps.registry, deps.clock, {
    entityType: 'sync_attention_item',
    entityId: row.id,
    entityVersion: 1,
    op: 'created',
    origin: deps.origin ?? 'sync',
    correlationId,
  });
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: 'unite.sync.attention.opened',
    entityType: 'sync_attention_item',
    entityId: row.id,
    correlationId,
    data: { kind: a.kind, ...(afterRestore ? { after_restore: afterRestore } : {}) },
  });
  return row.id;
}

/** What an item says about a restore. `conflict_…`: a clash of two changes as well, so staff must see both facts. */
export type AfterRestore = 'new' | 'changed' | 'conflict_new' | 'conflict_changed';

/**
 * One open item stands for two different facts (M12-02b): a clash between a change here and one in Unite, and a change found by a
 * quiet poll after a restore, of which nobody was told. When the second fact comes while the item is open, it is added to
 * it; it would be lost otherwise. Nothing is written when the item says it already.
 */
async function addFact(
  tx: TenantTx,
  deps: Deps,
  a: AttentionInput,
  correlationId: string,
  afterRestore?: 'new' | 'changed',
): Promise<void> {
  if (a.kind !== 'operation_conflict') return;
  const open = await tx.db
    .selectFrom('platform.sync_attention_item')
    .select('id')
    .where('unite_connection_id', '=', a.connectionId)
    .where('appointment_id', '=', a.appointmentId)
    .where('kind', '=', a.kind)
    .where('state', '=', 'open')
    .forUpdate()
    .executeTakeFirst();
  if (!open) return;
  const says = (await afterRestoreOf(tx, [open.id])).get(open.id);
  if (afterRestore ? says !== undefined : says === undefined || says.startsWith('conflict_')) return;
  const item = await tx.db
    .updateTable('platform.sync_attention_item')
    .set({ updated_at: deps.clock.now() })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', open.id)
    .returning('version')
    .executeTakeFirstOrThrow();
  await recordChange(tx, deps.registry, deps.clock, {
    entityType: 'sync_attention_item',
    entityId: open.id,
    entityVersion: item.version,
    op: 'updated',
    origin: deps.origin ?? 'sync',
    correlationId,
  });
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: FACT_ADDED,
    entityType: 'sync_attention_item',
    entityId: open.id,
    correlationId,
    data: { kind: a.kind, ...(afterRestore ? { after_restore: afterRestore } : {}) },
  });
}

/** Resolve the open items of an appointment (the system, when the situation ended by itself: it came back). */
export async function resolveAttentionFor(
  tx: TenantTx,
  deps: Deps,
  f: { connectionId: string; appointmentIds: string[]; kinds: AttentionKind[] },
  resolution: AttentionResolution,
  correlationId = uuidv7(),
): Promise<number> {
  if (f.appointmentIds.length === 0) return 0;
  const now = deps.clock.now();
  const rows = await tx.db
    .updateTable('platform.sync_attention_item')
    .set({ state: 'resolved', resolution, resolved_at: now, updated_at: now })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('unite_connection_id', '=', f.connectionId)
    .where('appointment_id', 'in', f.appointmentIds)
    .where('kind', 'in', f.kinds)
    .where('state', '=', 'open')
    .returning(['id', 'version', 'kind'])
    .execute();
  for (const r of rows) {
    await recordChange(tx, deps.registry, deps.clock, {
      entityType: 'sync_attention_item',
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated',
      origin: deps.origin ?? 'sync',
      correlationId,
    });
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: 'unite.sync.attention.resolved',
      entityType: 'sync_attention_item',
      entityId: r.id,
      correlationId,
      data: { kind: r.kind, resolution },
    });
  }
  return rows.length;
}

/** A person resolves one item. Unknown, another tenant's and already-resolved ids answer null (the route says 404). */
export async function resolveAttentionItem(
  tx: TenantTx,
  deps: Deps,
  id: string,
  by: { membershipId: string; correlationId: string; actorType?: 'membership' | 'service_client' },
  resolution: AttentionResolution,
): Promise<AttentionRecord | null> {
  if (!isUuid(id)) return null;
  const now = deps.clock.now();
  const row = await tx.db
    .updateTable('platform.sync_attention_item')
    .set({ state: 'resolved', resolution, resolved_at: now, resolved_by: by.membershipId, updated_at: now })
    .set((eb) => ({ version: eb('version', '+', 1) }))
    .where('id', '=', id)
    .where('state', '=', 'open')
    .returning(COLUMNS)
    .executeTakeFirst();
  if (!row) return null;
  await recordChange(tx, deps.registry, deps.clock, {
    entityType: 'sync_attention_item',
    entityId: row.id,
    entityVersion: row.version,
    op: 'updated',
    origin: 'user',
    correlationId: by.correlationId,
  });
  await audit(tx, {
    actorType: by.actorType ?? 'membership',
    actorId: by.membershipId,
    action: 'unite.sync.attention.resolved',
    entityType: 'sync_attention_item',
    entityId: row.id,
    correlationId: by.correlationId,
    data: { kind: row.kind, resolution },
  });
  return toRecord(row);
}

/**
 * The queue, newest first (created_at, then id). `after` is the last item of the previous page (keyset paging: the
 * order is by the business clock's time, which need not follow the database's id order). The caller asks for one
 * more than it shows to know whether a next page exists.
 */
export async function listAttention(
  tx: TenantTx,
  q: {
    state?: 'open' | 'resolved';
    kind?: AttentionKind;
    locationIds?: string[];
    limit: number;
    after?: { createdAt: Date; id: string };
  },
): Promise<AttentionRecord[]> {
  let b = tx.db
    .selectFrom('platform.sync_attention_item')
    .select(COLUMNS)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc');
  if (q.state) b = b.where('state', '=', q.state);
  if (q.kind) b = b.where('kind', '=', q.kind);
  if (q.locationIds) b = b.where('location_id', 'in', q.locationIds);
  const after = q.after;
  if (after)
    b = b.where((eb) =>
      eb.or([
        eb('created_at', '<', after.createdAt),
        eb.and([eb('created_at', '=', after.createdAt), eb('id', '<', after.id)]),
      ]),
    );
  return (await b.limit(q.limit).execute()).map(toRecord);
}

/** Which of these items a quiet poll after a restore opened or added to (it is in their audit rows), and if they are a clash too. */
export async function afterRestoreOf(
  tx: TenantTx,
  ids: readonly string[],
): Promise<Map<string, AfterRestore>> {
  if (ids.length === 0) return new Map();
  const r = await sql<{ id: string; what: AfterRestore }>`
    select entity_id as id,
           case when bool_or(data ->> 'after_restore' is null) then 'conflict_' else '' end
             || max(data ->> 'after_restore') as what
      from platform.audit_log
     where entity_type = 'sync_attention_item' and entity_id = any(${[...ids]}::uuid[])
       and action in ('unite.sync.attention.opened', ${FACT_ADDED})
     group by entity_id
    having max(data ->> 'after_restore') in ('new', 'changed')`.execute(tx.db);
  return new Map(r.rows.map((x) => [x.id, x.what]));
}

/** One item of the queue (any state), or null when unknown, malformed or another tenant's. */
export async function getAttention(tx: TenantTx, id: string): Promise<AttentionRecord | null> {
  if (!isUuid(id)) return null;
  const r = await tx.db
    .selectFrom('platform.sync_attention_item')
    .select(COLUMNS)
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toRecord(r) : null;
}

/** True while an open item holds the booking's reminders back (a missing appointment, PADR-046). */
export async function isHeldByAttention(tx: TenantTx, bookingId: string): Promise<boolean> {
  const r = await tx.db
    .selectFrom('platform.sync_attention_item')
    .select('id')
    .where('booking_id', '=', bookingId)
    .where('kind', 'in', [...ATTENTION_HOLD_KINDS])
    .where('state', '=', 'open')
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}
