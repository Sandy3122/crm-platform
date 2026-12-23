// Unite connections (M3-05; PADR-079 decisions 7 and 10, PADR-015, 037, 061): the commands behind the admin routes.
// Every function runs inside the caller's tenant transaction; the route has checked the permission.
//
//  * The credential lives in the secret store. This file only ever sees its reference, and no SELECT here returns the
//    reference except `credentialRefOf` (rotation needs it). The audit trail and the change feed carry the connection
//    id, its version and codes: never a name, a clinic id, the reference or the credential.
//  * Every write moves the connection's version and records one change entry (entity `unite_connection`) and one audit
//    row, so a binding, a pause or a map edit is visible on the feed as a change of its connection.
//  * Binding a Location is a planned cutover (PADR-061): refused while the Location has live Scheduling bookings, and
//    unbinding is refused while it has live bookings that came from Unite. The Location row is locked first, so two
//    binds of one Location queue; the partial unique indexes (one active binding per Location, one per clinic and
//    connection) are the last word.
import { audit } from '../../platform/audit/index.ts';
import { assertCanSwitch, bookingSourceOfLocation, countLiveBookings } from '../../platform/booking/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { ChangeOp } from '../../platform/db/schema.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import {
  enqueueWatch,
  enqueueWindowPoll,
  firstDueAt,
  MANUAL_SYNC_MIN_GAP_MS,
  nextDueUnder,
  type SyncSchedule,
  WINDOW_KINDS,
  type WindowKind,
} from '../../platform/unite/index.ts';
import { createService, type SchedulingCtx } from '../scheduling/index.ts';

export type IntegrationCtx = SchedulingCtx;

const refuse = (field: string, code: string): ProblemError =>
  new ProblemError('bad_request', { errors: [{ field, code }] });
const dbCode = (e: unknown) => (e as { code?: string })?.code;

// --- paging: id order (uuidv7 = creation order), cursor = the last id ---
export interface Page {
  limit: number;
  cursor?: string | undefined;
}
export interface Paged<T> {
  rows: T[];
  next: string | null;
}
function paged<T extends { id: string }>(rows: T[], limit: number): Paged<T> {
  const more = rows.length > limit;
  const kept = more ? rows.slice(0, limit) : rows;
  return { rows: kept, next: more ? (kept[kept.length - 1]?.id ?? null) : null };
}

// --- connections ---

/** Every column a response may show. `credential_ref` is deliberately not here. */
const CONNECTION_COLUMNS = [
  'id',
  'name',
  'environment',
  'state',
  'health',
  'consecutive_failures',
  'last_success_at',
  'last_failure_at',
  'last_contract_check_at',
  'last_contract_check_ok',
  'fallback_service_id',
  'sync_mode',
  'sync_times',
  'sync_days',
  'last_manual_sync_at',
  'version',
  'created_at',
  'updated_at',
] as const;

export interface ConnectionRecord {
  id: string;
  name: string;
  environment: 'sandbox' | 'production';
  state: 'active' | 'disabled';
  health: 'healthy' | 'unhealthy' | 'paused';
  consecutive_failures: number;
  last_success_at: Date | null;
  last_failure_at: Date | null;
  last_contract_check_at: Date | null;
  last_contract_check_ok: boolean | null;
  fallback_service_id: string | null;
  sync_mode: SyncSchedule['mode'];
  sync_times: string[];
  sync_days: number[];
  last_manual_sync_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export async function listConnections(tx: TenantTx, page: Page): Promise<Paged<ConnectionRecord>> {
  let q = tx.db
    .selectFrom('platform.unite_connection')
    .select(CONNECTION_COLUMNS)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  return paged(await q.execute(), page.limit);
}

/** Another tenant's connection has no visible row (row level security): undefined, like an unknown one. */
export async function getConnection(
  tx: TenantTx,
  id: string,
  lock = false,
): Promise<ConnectionRecord | undefined> {
  let q = tx.db.selectFrom('platform.unite_connection').select(CONNECTION_COLUMNS).where('id', '=', id);
  if (lock) q = q.forUpdate();
  return q.executeTakeFirst();
}

/** The secret store reference of a connection: only for rotation, never for a response. */
export async function credentialRefOf(tx: TenantTx, id: string): Promise<string> {
  const r = await tx.db
    .selectFrom('platform.unite_connection')
    .select('credential_ref')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  return r.credential_ref;
}

async function changed(
  c: IntegrationCtx,
  id: string,
  version: number,
  op: ChangeOp,
  action: string,
  data: Record<string, string | number | boolean> = {},
): Promise<void> {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'unite_connection',
    entityId: id,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action,
    entityType: 'unite_connection',
    entityId: id,
    data: { version, ...data },
  });
}

/** The name of a connection's one fallback service (PADR-079 decision 7). */
export const fallbackServiceName = (connectionName: string) => `Unmapped visit type (${connectionName})`;
export const FALLBACK_DURATION_MIN = 30;

/** Creates the connection and its fallback service. The caller has put the credential into the secret store. */
export async function createConnection(
  c: IntegrationCtx,
  input: { name: string; environment: 'sandbox' | 'production'; credentialRef: string },
): Promise<ConnectionRecord> {
  // the service first: the connection points at it. A name in use answers 400 already_exists from either insert.
  const service = await createService(c, {
    name: fallbackServiceName(input.name),
    durationMinutes: FALLBACK_DURATION_MIN,
  });
  const row = await c.tx.db
    .insertInto('platform.unite_connection')
    .values({
      name: input.name,
      environment: input.environment,
      credential_ref: input.credentialRef,
      fallback_service_id: service.id,
      updated_at: c.clock.now(),
    })
    .returning(CONNECTION_COLUMNS)
    .executeTakeFirstOrThrow()
    .catch((e: unknown) => {
      if (dbCode(e) === '23505') throw refuse('name', 'already_exists');
      throw e;
    });
  await changed(c, row.id, row.version, 'created', 'integration.unite.connection_created');
  return row;
}

/** Moves the version of a locked connection (and sets `set`), with its change entry and audit row. */
export async function touchConnection(
  c: IntegrationCtx,
  id: string,
  action: string,
  set: { health?: 'healthy' | 'paused'; consecutive_failures?: number } = {},
  data: Record<string, string | number | boolean> = {},
): Promise<ConnectionRecord> {
  const row = await c.tx.db
    .updateTable('platform.unite_connection')
    .set({ ...set, version: sql<number>`version + 1`, updated_at: c.clock.now() })
    .where('id', '=', id)
    .returning(CONNECTION_COLUMNS)
    .executeTakeFirstOrThrow();
  await changed(c, row.id, row.version, 'updated', action, data);
  return row;
}

// --- the sync schedule (M3-19) ---

/**
 * The windows of a connection's active bindings, with the Location's time zone. Their `next_due_at` and their one ready
 * work item each are what a schedule change and "Sync now" move.
 */
async function activeWindows(
  tx: TenantTx,
  connectionId: string,
): Promise<{ id: string; kind: WindowKind; locationId: string; timeZone: string }[]> {
  const r = await sql<{ id: string; window_kind: WindowKind; location_id: string; time_zone: string }>`
    select w.id, w.window_kind, w.location_id, l.time_zone
      from platform.unite_window_state w
      join platform.location_booking_connection b
        on b.location_id = w.location_id and b.unite_connection_id = w.unite_connection_id and b.state = 'active'
      join platform.location l on l.id = w.location_id
     where w.unite_connection_id = ${connectionId}
     order by w.id`.execute(tx.db);
  return r.rows.map((w) => ({
    id: w.id,
    kind: w.window_kind,
    locationId: w.location_id,
    timeZone: w.time_zone,
  }));
}

/** Moves one window's due time and its ready poll item with it; enqueues the item when none is waiting. */
async function reschedulePoll(
  c: IntegrationCtx,
  connectionId: string,
  w: { id: string; kind: WindowKind; locationId: string },
  due: Date,
): Promise<void> {
  await sql`update platform.unite_window_state set next_due_at = ${due} where id = ${w.id}`.execute(c.tx.db);
  const moved = await sql`
    update platform.work_item set not_before = ${due}
     where kind = 'unite.poll' and ref_type = 'unite_window_state' and ref_id = ${w.id} and state = 'ready'
    returning id`.execute(c.tx.db);
  if (moved.rows.length > 0) return;
  // No ready item. If the poll of this window is RUNNING (claimed) it puts itself back on the queue when it ends, at the
  // time the schedule gives then: a second ready item with the same key would break the one-ready-item rule when the
  // running one is requeued. An item is enqueued only when none exists at all.
  const running = await sql`
    select 1 from platform.work_item
     where kind = 'unite.poll' and ref_type = 'unite_window_state' and ref_id = ${w.id} and state = 'claimed'
     limit 1`.execute(c.tx.db);
  if (running.rows.length === 0)
    await enqueueWindowPoll(c.tx, c.registry, c.clock, { ...w, connectionId }, due);
}

/** The earliest time any window of the connection is due; null for a manual connection (nothing is planned). */
export async function nextSyncAt(tx: TenantTx, conn: ConnectionRecord): Promise<Date | null> {
  if (conn.sync_mode === 'manual') return null;
  const r = await sql<{ at: Date | null }>`
    select min(w.next_due_at) as at
      from platform.unite_window_state w
      join platform.location_booking_connection b
        on b.location_id = w.location_id and b.unite_connection_id = w.unite_connection_id and b.state = 'active'
     where w.unite_connection_id = ${conn.id}`.execute(tx.db);
  return r.rows[0]?.at ? new Date(r.rows[0].at) : null;
}

/**
 * An administrator chose when this connection is synced (locked by the caller). Every window of its bound Locations is
 * moved to its next time under the new choice at once, so the change is felt now, not after the old wait ends:
 * continuous = soon (as at a bind), scheduled = the next planned time in the Location's own zone, manual = parked.
 */
export async function setSyncSchedule(
  c: IntegrationCtx,
  id: string,
  schedule: SyncSchedule,
): Promise<ConnectionRecord> {
  const row = await c.tx.db
    .updateTable('platform.unite_connection')
    .set({
      sync_mode: schedule.mode,
      sync_times: schedule.times,
      sync_days: schedule.days,
      version: sql<number>`version + 1`,
      updated_at: c.clock.now(),
    })
    .where('id', '=', id)
    .returning(CONNECTION_COLUMNS)
    .executeTakeFirstOrThrow();
  const now = c.clock.now();
  for (const w of await activeWindows(c.tx, id))
    await reschedulePoll(
      c,
      id,
      w,
      schedule.mode === 'continuous'
        ? firstDueAt(w.kind, now, w.locationId)
        : nextDueUnder(schedule, w.kind, now, w.locationId, w.timeZone),
    );
  await changed(c, row.id, row.version, 'updated', 'integration.unite.sync_schedule_changed', {
    mode: schedule.mode,
    times: schedule.times.length,
    days: schedule.days.length,
  });
  return row;
}

/**
 * "Sync now": every window of the connection's bound Locations is due at once (each read is still paced). Once in five
 * minutes; the connection is locked by the caller; refused while it is not healthy (nothing would be read) or has no bound Location.
 */
export async function requestSyncNow(c: IntegrationCtx, conn: ConnectionRecord): Promise<ConnectionRecord> {
  const id = conn.id;
  const now = c.clock.now();
  if (conn.health !== 'healthy' || conn.state !== 'active') throw refuse('connection_id', 'not_healthy');
  if (
    conn.last_manual_sync_at &&
    now.getTime() - new Date(conn.last_manual_sync_at).getTime() < MANUAL_SYNC_MIN_GAP_MS
  )
    throw refuse('connection_id', 'sync_too_soon');
  const windows = await activeWindows(c.tx, id);
  if (windows.length === 0) throw refuse('connection_id', 'no_locations');
  for (const w of windows) await reschedulePoll(c, id, w, now);
  const row = await c.tx.db
    .updateTable('platform.unite_connection')
    .set({ last_manual_sync_at: now, version: sql<number>`version + 1`, updated_at: now })
    .where('id', '=', id)
    .returning(CONNECTION_COLUMNS)
    .executeTakeFirstOrThrow();
  await changed(c, row.id, row.version, 'updated', 'integration.unite.sync_requested', {
    windows: windows.length,
  });
  return row;
}

// --- bindings ---

export interface BindingRecord {
  id: string;
  unite_connection_id: string | null;
  location_id: string;
  external_clinic_id: string | null;
  finance_clinic_id: string | null;
  state: 'active' | 'disabled';
  created_at: Date;
}
const BINDING_COLUMNS = [
  'id',
  'unite_connection_id',
  'location_id',
  'external_clinic_id',
  'finance_clinic_id',
  'state',
  'created_at',
] as const;

export async function activeBindingsOf(tx: TenantTx, connectionId: string): Promise<BindingRecord[]> {
  return tx.db
    .selectFrom('platform.location_booking_connection')
    .select(BINDING_COLUMNS)
    .where('unite_connection_id', '=', connectionId)
    .where('state', '=', 'active')
    .orderBy('id')
    .execute();
}

/** The polling windows of PADR-046 a bound Location gets (the poller, M3-06, reads them). */

/**
 * Binds a Location (already locked by the caller, and the tenant's) to a clinic of a locked connection. Refused with
 * 400 `already_bound` when the Location has an active booking connection or the clinic is bound on this connection,
 * and with 400 `live_bookings_exist` while the Location has live bookings that are not linked to this connection: Scheduling
 * ones, or ones of another connection. This one would bring them a second time, with a second reminder.
 */
export async function bindLocation(
  c: IntegrationCtx,
  connectionId: string,
  input: { locationId: string; externalClinicId: string; financeClinicId?: string | undefined },
): Promise<BindingRecord> {
  const taken = await c.tx.db
    .selectFrom('platform.location_booking_connection')
    .select(['location_id', 'unite_connection_id', 'external_clinic_id'])
    .where('state', '=', 'active')
    .where((eb) =>
      eb.or([
        eb('location_id', '=', input.locationId),
        eb.and([
          eb('unite_connection_id', '=', connectionId),
          eb('external_clinic_id', '=', input.externalClinicId),
        ]),
      ]),
    )
    .execute();
  if (taken.some((r) => r.location_id === input.locationId)) throw refuse('location_id', 'already_bound');
  if (taken.length > 0) throw refuse('external_clinic_id', 'already_bound');

  const from = await bookingSourceOfLocation(c.tx, input.locationId);
  const live = await countLiveBookings(c.tx, input.locationId, c.clock.now(), {
    notLinkedTo: connectionId,
  });
  try {
    // the cutover is the bind itself (an admin's explicit action); what can stop it is a live booking
    assertCanSwitch(from, { kind: 'external', connectionId }, live, true);
  } catch {
    throw refuse('location_id', 'live_bookings_exist');
  }

  const row = await c.tx.db
    .insertInto('platform.location_booking_connection')
    .values({
      location_id: input.locationId,
      provider: 'unite',
      unite_connection_id: connectionId,
      external_clinic_id: input.externalClinicId,
      finance_clinic_id: input.financeClinicId ?? null,
    })
    .returning(BINDING_COLUMNS)
    .executeTakeFirstOrThrow()
    .catch((e: unknown) => {
      // a concurrent bind that won the race: the partial unique indexes decide
      if (dbCode(e) === '23505') throw refuse('location_id', 'already_bound');
      throw e;
    });

  // polling starts at once (the nightly window loads the longest range first: PADR-079); a Location bound before (and
  // unbound) keeps its window rows, which become due again. One poll item per window, enqueued in this transaction.
  const now = c.clock.now();
  const windows = await c.tx.db
    .insertInto('platform.unite_window_state')
    .values(
      WINDOW_KINDS.map((kind) => ({
        unite_connection_id: connectionId,
        location_id: input.locationId,
        window_kind: kind,
        next_due_at: firstDueAt(kind, now, input.locationId),
      })),
    )
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'unite_connection_id', 'location_id', 'window_kind'])
        .doUpdateSet((eb) => ({ next_due_at: eb.ref('excluded.next_due_at') })),
    )
    .returning(['id', 'window_kind', 'next_due_at'])
    .execute();
  // an earlier bind of this Location (unbound since) may have left a ready poll item parked far ahead (a manual or
  // scheduled connection): it is moved to the first-load time, never left behind it
  for (const w of windows)
    await reschedulePoll(
      c,
      connectionId,
      { id: w.id, kind: w.window_kind, locationId: input.locationId },
      new Date(w.next_due_at),
    );
  // the connection's operations watch (absence of success, the daily contract check); one per connection
  await enqueueWatch(c.tx, c.registry, c.clock, connectionId);

  await touchConnection(
    c,
    connectionId,
    'integration.unite.location_bound',
    {},
    {
      location_id: input.locationId,
      binding_id: row.id,
    },
  );
  return row;
}

/**
 * Unbinds a Location (locked by the caller) from a locked connection. Undefined when the Location is not bound on
 * this connection (the route answers 404). Refused with 400 `live_bookings_exist` while live bookings that came from
 * this connection remain at the Location.
 */
export async function unbindLocation(
  c: IntegrationCtx,
  connectionId: string,
  locationId: string,
): Promise<BindingRecord | undefined> {
  const binding = await c.tx.db
    .selectFrom('platform.location_booking_connection')
    .select('id')
    .where('location_id', '=', locationId)
    .where('unite_connection_id', '=', connectionId)
    .where('state', '=', 'active')
    .forUpdate()
    .executeTakeFirst();
  if (!binding) return undefined;
  if ((await countLiveBookings(c.tx, locationId, c.clock.now(), { linkedTo: connectionId })) > 0)
    throw refuse('location_id', 'live_bookings_exist');
  const row = await c.tx.db
    .updateTable('platform.location_booking_connection')
    .set({ state: 'disabled' })
    .where('id', '=', binding.id)
    .returning(BINDING_COLUMNS)
    .executeTakeFirstOrThrow();
  await touchConnection(
    c,
    connectionId,
    'integration.unite.location_unbound',
    {},
    {
      location_id: locationId,
      binding_id: row.id,
    },
  );
  return row;
}

// --- visit types and doctors ---

export interface VisitTypeRecord {
  id: string;
  raw_value: string;
  service_id: string | null;
  first_seen_at: Date;
  updated_at: Date;
}
const VISIT_TYPE_COLUMNS = ['id', 'raw_value', 'service_id', 'first_seen_at', 'updated_at'] as const;

export async function listVisitTypes(
  tx: TenantTx,
  connectionId: string,
  page: Page,
): Promise<Paged<VisitTypeRecord>> {
  let q = tx.db
    .selectFrom('platform.unite_visit_type_map')
    .select(VISIT_TYPE_COLUMNS)
    .where('unite_connection_id', '=', connectionId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  return paged(await q.execute(), page.limit);
}

/** Undefined when the visit type is not one of this connection's (the route answers 404). */
export async function mapVisitType(
  c: IntegrationCtx,
  connectionId: string,
  visitTypeId: string,
  serviceId: string | null,
): Promise<VisitTypeRecord | undefined> {
  const row = await c.tx.db
    .updateTable('platform.unite_visit_type_map')
    .set({ service_id: serviceId, updated_at: c.clock.now() })
    .where('id', '=', visitTypeId)
    .where('unite_connection_id', '=', connectionId)
    .returning(VISIT_TYPE_COLUMNS)
    .executeTakeFirst();
  if (!row) return undefined;
  await touchConnection(
    c,
    connectionId,
    'integration.unite.visit_type_mapped',
    {},
    {
      visit_type_id: row.id,
      mapped: serviceId !== null,
    },
  );
  return row;
}

export interface DoctorRecord {
  id: string;
  doctor_id: string;
  external_name: string;
  resource_id: string;
  created_at: Date;
}

export async function listDoctors(
  tx: TenantTx,
  connectionId: string,
  page: Page,
): Promise<Paged<DoctorRecord>> {
  let q = tx.db
    .selectFrom('platform.unite_doctor_map')
    .select(['id', 'doctor_id', 'external_name', 'resource_id', 'created_at'])
    .where('unite_connection_id', '=', connectionId)
    .orderBy('id')
    .limit(page.limit + 1);
  if (page.cursor) q = q.where('id', '>', page.cursor);
  return paged(await q.execute(), page.limit);
}
