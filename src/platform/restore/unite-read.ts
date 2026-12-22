// Unite is read once before a restored or moved clinic reopens (M12-02b; PADR-058 D 2, PADR-046). The ordinary poll is held in
// maintenance, so a visit cancelled or moved in Unite after the export would still look as it was: a reminder for a visit that
// is off, or a second message about a cancellation the patient was told of before.
//
// One wide read (the nightly window: 30 days back to 365 ahead, the live and the cancelled list) per Location bound to Unite,
// with the poll's own read, comparison and applier. It is given nothing but the list call, so it cannot write to Unite.
//  * The network is used with no transaction open. Then ONE transaction per Location, under the exclusive lifecycle lock:
//    either everything of that read is applied, with its result, or nothing. A stopped run is simply run again.
//  * Origin `restore`: change-feed entries only, never a business event, so no workflow starts and nothing is sent, now or
//    after the reopening (the next poll finds nothing changed). What it changed is listed for staff instead.
//  * A read that is incomplete, fails, or cannot be trusted changes nothing and is `not_done` with a code for that Location.
//  * The result is an audit row per Location (`unite.restore_read`) and one for the run (`tenant.unite_read`). It holds only
//    for the same stay in maintenance, the same last restore and the same binding (three values compared for equality,
//    never two clocks). `uniteReadState` answers that for the reminders step (M12-02c).
//  * The target of a move: the erasure ledger stays in the source, so a person erased there would come back as a new
//    patient. The mobiles of appointments are looked up in the source's ledger first, and a match is recorded here too.
// Lock order: lifecycle, Unite connection, binding, then what the applier takes, then waiting runs and their timers.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { enqueueRollupRebuild } from '../reporting/index.ts';
import { carryErasure, erasureOfValue, type FingerprintKeys, type LedgerEntry } from '../retention/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { parseZonedTime } from '../unite/adapter.ts';
import type { UniteReader } from '../unite/api.ts';
import { comparableMobile } from '../unite/erased-mobile.ts';
import {
  diffSnapshotOf,
  errorCode,
  lockBinding,
  PacerBusy,
  readComplete,
  type SyncApplier,
  type UniteConnectionRef,
  UniteNotConfigured,
  writeRaced,
} from '../unite/poll.ts';
import type { UniteAppointment } from '../unite/types.ts';
import { windowRange } from '../unite/windows.ts';
import { hasOpenWrite } from '../unite/write.ts';
import type { WorkRegistry } from '../work/index.ts';
import { RestoreRefused } from './core.ts';
import { refuseWorkInFlight } from './moved-source.ts';

const WINDOW = 'nightly';
/** one Location's whole read; a single call has its own 30 s limit */
const READ_TIMEOUT_MS = 5 * 60_000;
const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const UNITE_RESTORE_READ = 'unite.restore_read';
export const TENANT_UNITE_READ = 'tenant.unite_read';

/** Why a Location was not done. The first group is Unite's answer (`errorCode` of the poll). */
export type UniteNotDone =
  | 'timeout'
  | 'partial'
  | 'shape'
  | 'oversized_unsplittable'
  | 'auth'
  | 'request_failed'
  /** another failure while reading (the credential could not be read) */
  | 'read_failed'
  | 'connection_disabled'
  | 'connection_unhealthy'
  /** no host or no secret store on this machine */
  | 'not_configured'
  /** another read or write uses the connection */
  | 'connection_busy'
  /** a write to Unite for this Location is open: its result is not known yet */
  | 'write_open'
  /** the connection or the binding changed, or another read was applied, while Unite was being asked */
  | 'connection_changed'
  /** the Location has visits without their Unite link: each appointment would be loaded a second time */
  | 'bookings_without_link'
  /** too many visits vanished at once (PADR-046): the answer is not believed */
  | 'mass_absence'
  /** the database refused a change: nothing of this Location was applied */
  | 'apply_failed';

export interface UniteLocationResult {
  locationId: string;
  /** `ready`: a dry run, nothing stands in the way so far */
  outcome: 'complete' | 'not_done' | 'ready';
  reason: UniteNotDone | null;
  /** appointments in the answer; null when it was not complete or not asked for */
  appointments: number | null;
  /** `apply_failed` only: the SQLSTATE, or the error's own code; never its text, which may quote a row */
  detail?: string;
}

/** One thing the reads of this stay in maintenance changed, for staff (ids, codes and times only). */
export interface UniteReadChange {
  locationId: string;
  /** null: an appointment that could not become a booking (see the attention queue) */
  bookingId: string | null;
  /** `new`, `changed`, or the kind of the attention item it opened (`missing`, `erased_patient`, ...) */
  what: string;
  /** the booking as it is now */
  status: 'booked' | 'cancelled' | null;
  startsAt: Date | null;
}

export interface UniteReadReport {
  dryRun: boolean;
  /** the clinic has no active Unite connection: nothing was read */
  skipped: boolean;
  locations: UniteLocationResult[];
  /** what every read of this stay in maintenance changed, an earlier or a stopped run included */
  changes: UniteReadChange[];
}

export interface UniteReadDeps {
  db: Database;
  clock: Clock;
  registry: WorkRegistry;
  readerFor(conn: UniteConnectionRef): UniteReader;
  applier: SyncApplier;
  /** the erasure fingerprint keys; without them an erased person cannot be recognised, so nothing is read */
  keys: FingerprintKeys | undefined;
  /** the workflow engine's `followBooking`: runs that already wait about a visit follow its new time */
  followBooking(tx: TenantTx, bookingId: string, correlationId: string): Promise<void>;
  pacerGapMs?: number;
}

interface Binding {
  binding_id: string;
  location_id: string;
  clinic_id: string;
  time_zone: string;
  phone_country: string;
  connection_id: string;
  environment: 'sandbox' | 'production';
  credential_ref: string;
  state: string;
  health: string;
  version: number;
}

/** What a result is valid for: the tenant itself (a move copies audit rows), this stay in maintenance, the last restore. */
interface Epoch {
  tenant: string;
  mode_changes: number;
  restored_at: string;
}
interface Stay extends Epoch {
  moveSource: string | null;
}
const epochOf = ({ tenant, mode_changes, restored_at }: Stay): Epoch => ({
  tenant,
  mode_changes,
  restored_at,
});

async function readStay(tx: TenantTx) {
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select([
      'state',
      'mode',
      'mode_changes',
      'last_restore_at',
      'moved_to',
      'move_source',
      'move_loaded_at',
      'offboarding_step',
    ])
    .executeTakeFirst();
  if (!t) return undefined;
  const stay: Stay = {
    tenant: tx.tenantId,
    mode_changes: t.mode_changes,
    restored_at: t.last_restore_at ? new Date(t.last_restore_at).toISOString() : 'none',
    moveSource: t.move_source,
  };
  return { t, stay };
}

/** The lifecycle lock, then the tenant as it is now: active, in maintenance, not moved out, and a move's load finished. */
async function holdStay(tx: TenantTx, mode: 'exclusive' | 'shared', expected?: Stay): Promise<Stay> {
  await lifecycleLock(tx, tx.tenantId, mode);
  const now = await readStay(tx);
  if (!now) throw new RestoreRefused('unknown_tenant');
  const { t, stay } = now;
  if (t.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  if (t.state !== 'active' || t.mode !== 'maintenance') throw new RestoreRefused('not_in_maintenance');
  if (t.moved_to) throw new RestoreRefused('moved_out');
  if (t.offboarding_step !== null) throw new RestoreRefused('offboarding_started');
  if (t.move_source && !t.move_loaded_at) throw new RestoreRefused('move_unfinished');
  if (expected && (stay.mode_changes !== expected.mode_changes || stay.restored_at !== expected.restored_at))
    throw new RestoreRefused('changed_meanwhile');
  return stay;
}

const bindingsOf = async (tx: TenantTx, locationId?: string): Promise<Binding[]> =>
  (
    await sql<Binding>`
      select b.id as binding_id, b.location_id, b.external_clinic_id as clinic_id, l.time_zone, l.phone_country,
             c.id as connection_id, c.environment, c.credential_ref, c.state, c.health, c.version
        from platform.location_booking_connection b
        join platform.unite_connection c on c.tenant_id = b.tenant_id and c.id = b.unite_connection_id
        join platform.location l on l.tenant_id = b.tenant_id and l.id = b.location_id
       where b.state = 'active' ${locationId ? sql`and b.location_id = ${locationId}` : sql``}
       order by b.location_id`.execute(tx.db)
  ).rows;

/**
 * Visits of a Unite Location that have no link to this connection: a restore that stopped before the links, or a move whose
 * target was connected afterwards. Reading now would load every appointment a second time, with a second patient. Coming
 * visits only, except in a move's target, where the past ones came the same way. A visit asked for from here and not yet
 * made in Unite never had a link.
 */
async function hasUnlinkedBookings(tx: TenantTx, b: Binding, from: Date): Promise<boolean> {
  const r = await sql`
    select 1 from platform.booking k
     where k.location_id = ${b.location_id} and k.status = 'booked' and k.ends_at > ${from}
       and not exists (select 1 from platform.booking_external_link l
                        where l.booking_id = k.id and l.unite_connection_id = ${b.connection_id})
       and not exists (select 1 from platform.external_operation o where o.booking_id = k.id and o.kind = 'create')
     limit 1`.execute(tx.db);
  return r.rows.length > 0;
}

/** What stands in the way before Unite is asked, or null. */
async function obstacle(tx: TenantTx, b: Binding, unlinkedFrom: Date): Promise<UniteNotDone | null> {
  if (b.state !== 'active') return 'connection_disabled';
  if (b.health !== 'healthy') return 'connection_unhealthy';
  if (await hasOpenWrite(tx, b.connection_id, b.location_id)) return 'write_open';
  if (await hasUnlinkedBookings(tx, b, unlinkedFrom)) return 'bookings_without_link';
  return null;
}

export async function readUniteBeforeReopen(
  deps: UniteReadDeps,
  input: { tenantId: string; confirm: boolean; operator?: string; ticket?: string },
): Promise<UniteReadReport> {
  const { db, clock } = deps;
  const { tenantId } = input;
  if (!isUuid(tenantId)) throw new RestoreRefused('unknown_tenant');
  for (const v of [input.operator, input.ticket])
    if (v !== undefined && !CODE.test(v))
      throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
  const who: Record<string, AuditValue> = {
    ...(input.operator !== undefined ? { operator: input.operator } : {}),
    ...(input.ticket !== undefined ? { ticket: input.ticket } : {}),
  };

  const { stay, bindings } = await db.withTenant(tenantId, async (tx) => {
    const s = await holdStay(tx, 'shared');
    // a poll, an event or a timer claimed before maintenance may still write (as before a move)
    await refuseWorkInFlight(tx, clock);
    return { stay: s, bindings: await bindingsOf(tx) };
  });
  const skipped = !bindings.some((b) => b.state === 'active');
  if (!skipped && !deps.keys) throw new RestoreRefused('erasure_key_missing');

  const locations: UniteLocationResult[] = [];
  for (const b of bindings) {
    const at = clock.now();
    const range = windowRange(WINDOW, at, b.time_zone);
    const fromUtc = parseZonedTime(range.from, b.time_zone);
    const toUtc = parseZonedTime(range.to, b.time_zone);
    if (!fromUtc || !toUtc) throw new Error('bad zone or window');
    const run: LocationRun = { stay, who, range, fromUtc, toUtc, correlationId: uuidv7() };
    const done = (
      outcome: UniteLocationResult['outcome'],
      reason: UniteNotDone | null,
      appointments: number | null,
      detail?: string,
    ) =>
      locations.push({
        locationId: b.location_id,
        outcome,
        reason,
        appointments,
        ...(detail ? { detail } : {}),
      });
    if (!input.confirm) {
      const reason = await db.withTenant(tenantId, (tx) => obstacle(tx, b, unlinkedFrom(run, at)));
      done(reason ? 'not_done' : 'ready', reason, null);
      continue;
    }
    const r = await readLocation(deps, tenantId, b, run);
    if ('appointments' in r) {
      done('complete', null, r.appointments);
      continue;
    }
    await db.withTenant(tenantId, async (tx) => {
      await holdStay(tx, 'shared', stay);
      await recordResult(tx, b, run, 'not_done', { reason: r.reason });
    });
    done('not_done', r.reason, null, r.detail);
  }

  if (input.confirm)
    await db.withTenant(tenantId, async (tx) => {
      await holdStay(tx, 'shared', stay);
      await audit(tx, {
        actorType: 'operator',
        actorId: null,
        action: TENANT_UNITE_READ,
        entityType: 'tenant',
        entityId: tenantId,
        correlationId: uuidv7(),
        data: {
          ...who,
          ...epochOf(stay),
          skipped,
          n_locations: locations.length,
          n_complete: locations.filter((l) => l.outcome === 'complete').length,
        },
      });
    });
  const changes = await db.withTenant(tenantId, (tx) => changesOf(tx, stay));
  return { dryRun: !input.confirm, skipped, locations, changes };
}

interface LocationRun {
  stay: Stay;
  who: Record<string, AuditValue>;
  range: { from: string; to: string };
  fromUtc: Date;
  toUtc: Date;
  correlationId: string;
}
const unlinkedFrom = (run: LocationRun, now: Date): Date => (run.stay.moveSource ? run.fromUtc : now);

const recordResult = (
  tx: TenantTx,
  b: Binding,
  run: LocationRun,
  result: 'complete' | 'not_done',
  data: Record<string, AuditValue>,
) =>
  audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: UNITE_RESTORE_READ,
    entityType: 'location',
    entityId: b.location_id,
    correlationId: run.correlationId,
    data: { ...run.who, ...epochOf(run.stay), binding_id: b.binding_id, result, ...data },
  });

async function readLocation(
  deps: UniteReadDeps,
  tenantId: string,
  known: Binding,
  run: LocationRun,
): Promise<{ appointments: number } | { reason: UniteNotDone; detail?: string }> {
  const { db, clock } = deps;
  const keys = deps.keys as FingerprintKeys;
  // the row as it is now: an earlier Location's read has moved the version of a shared connection
  const before = await db.withTenant(tenantId, async (tx) => {
    const b = (await bindingsOf(tx, known.location_id))[0];
    if (!b || b.binding_id !== known.binding_id) return { reason: 'connection_changed' as const };
    const reason = await obstacle(tx, b, unlinkedFrom(run, clock.now()));
    return reason ? { reason } : { b, reason: null };
  });
  if (before.reason !== null) return { reason: before.reason };
  const { b } = before;
  const conn = { id: b.connection_id, environment: b.environment, credentialRef: b.credential_ref };

  const startedAt = clock.now();
  let snapshot: UniteAppointment[];
  try {
    snapshot = await readComplete(
      { inTenant: (fn) => db.withTenant(tenantId, fn), signal: AbortSignal.timeout(READ_TIMEOUT_MS) },
      deps,
      deps.readerFor(conn),
      conn.id,
      b.clinic_id,
      run.range.from,
      run.range.to,
      // above 0: a pacer in use is waited for a few seconds
      { nextAt: 1 },
    );
  } catch (e) {
    if (e instanceof UniteNotConfigured) return { reason: 'not_configured' };
    if (e instanceof PacerBusy) return { reason: 'connection_busy' };
    return { reason: (errorCode(e) as UniteNotDone | null) ?? 'read_failed' };
  }

  const erased = await erasedInSource(db, keys, run.stay.moveSource, b.phone_country, snapshot);
  try {
    return await db.withTenant(tenantId, async (tx) => {
      const now = clock.now();
      // exclusive: no batch of a restore, no other read and no end of maintenance while this one is applied
      await holdStay(tx, 'exclusive', run.stay);
      const bound = await lockBinding(tx, conn.id, b.location_id);
      // the version moves with every read applied and every change of the connection: this answer may be the older one
      if (
        !bound ||
        bound.clinic_id !== b.clinic_id ||
        bound.c_state !== 'active' ||
        bound.c_version !== b.version
      )
        return { reason: 'connection_changed' as const };
      if (bound.health !== 'healthy') return { reason: 'connection_unhealthy' as const };
      if (await writeRaced(tx, conn.id, b.location_id, startedAt)) return { reason: 'write_open' as const };
      if (await hasUnlinkedBookings(tx, b, unlinkedFrom(run, now)))
        return { reason: 'bookings_without_link' as const };
      const { change, suspect } = await diffSnapshotOf(tx, {
        connectionId: conn.id,
        clinicId: b.clinic_id,
        fromUtc: run.fromUtc,
        toUtc: run.toUtc,
        snapshot,
      });
      if (suspect) return { reason: 'mass_absence' as const };

      const actor = { actorType: 'operator' as const, actorId: null, correlationId: run.correlationId };
      for (const [mobile, entry] of erased)
        await carryErasure({ tx, clock, actor }, keys, entry, { kind: 'phone', value: mobile });
      await deps.applier.apply(tx, {
        connection: conn,
        locationId: b.location_id,
        timeZone: b.time_zone,
        clinicId: b.clinic_id,
        window: WINDOW,
        firstLoad: false,
        restore: { correlationId: run.correlationId },
        now,
        change,
      });
      const updated = await sql<{ id: string }>`
        select distinct entity_id as id from platform.audit_log
         where entity_type = 'booking' and entity_id = any(${change.changed.map((c) => c.link.bookingId)}::uuid[])
           and action = 'unite.sync.booking.updated' and correlation_id = ${run.correlationId}
         order by entity_id`.execute(tx.db);
      for (const { id } of updated.rows) await deps.followBooking(tx, id, run.correlationId);
      // reporting learns of bookings from events, and there are none: a full rebuild, run after the reopening
      if (change.added.length + change.changed.length > 0)
        await enqueueRollupRebuild(tx, deps.registry, clock, 'all', run.correlationId);
      // as after the poll's own complete read; `next_due_at` stays, so the first poll after the reopening is not delayed.
      // The first load is done: what Unite gets from here on is news again
      await sql`update platform.unite_window_state
                   set last_attempt_at = ${now}, last_complete_at = ${now}, last_row_count = ${snapshot.length},
                       consecutive_failures = 0, first_load_completed_at = coalesce(first_load_completed_at, ${now})
                 where unite_connection_id = ${conn.id} and location_id = ${b.location_id}
                   and window_kind = ${WINDOW}`.execute(tx.db);
      await sql`update platform.unite_connection
                   set last_success_at = ${now}, consecutive_failures = 0, version = version + 1, updated_at = ${now}
                 where id = ${conn.id}`.execute(tx.db);
      await recordResult(tx, b, run, 'complete', { n_appointments: snapshot.length });
      return { appointments: snapshot.length };
    });
  } catch (e) {
    if (e instanceof RestoreRefused) throw e;
    // rolled back; if the database is gone, recording this fails too and stops the run
    const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
    const detail = [code, message].find((x): x is string => typeof x === 'string' && CODE.test(x));
    return { reason: 'apply_failed', ...(detail ? { detail } : {}) };
  }
}

/** The erasures in the source of a move that match a mobile of the answer (the source's own transaction, read only). */
async function erasedInSource(
  db: Database,
  keys: FingerprintKeys,
  source: string | null,
  country: string,
  snapshot: readonly UniteAppointment[],
): Promise<Map<string, LedgerEntry>> {
  const found = new Map<string, LedgerEntry>();
  if (!source) return found;
  const mobiles = new Set<string>();
  for (const a of snapshot) {
    const m = comparableMobile(a.PatientMobile, country);
    if (m) mobiles.add(m);
  }
  await db.withTenant(source, async (tx) => {
    for (const m of mobiles) {
      const entry = await erasureOfValue(tx, keys, 'phone', m);
      if (entry) found.set(m, entry);
    }
  });
  return found;
}

/** Everything the complete reads of this stay in maintenance changed (their audit rows share a correlation id and a time). */
async function changesOf(tx: TenantTx, stay: Stay): Promise<UniteReadChange[]> {
  const r = await sql<{
    location_id: string;
    booking_id: string | null;
    what: string;
    status: 'booked' | 'cancelled' | null;
    starts_at: Date | null;
  }>`
    with reads as (
      select correlation_id, at, entity_id as location_id from platform.audit_log
       where entity_type = 'location' and action = ${UNITE_RESTORE_READ} and data ->> 'result' = 'complete'
         and data ->> 'tenant' = ${stay.tenant} and data ->> 'mode_changes' = ${String(stay.mode_changes)}
    ), seen as (
      select r.location_id, a.entity_id as booking_id,
             case a.action when 'unite.sync.booking.created' then 'new' else 'changed' end as what
        from reads r join platform.audit_log a
          on a.entity_type = 'booking' and a.at = r.at and a.correlation_id = r.correlation_id
       where a.action in ('unite.sync.booking.created', 'unite.sync.booking.updated')
      union
      select r.location_id, i.booking_id, i.kind
        from reads r join platform.audit_log a
          on a.entity_type = 'sync_attention_item' and a.at = r.at and a.correlation_id = r.correlation_id
        join platform.sync_attention_item i on i.id = a.entity_id
       where a.action = 'unite.sync.attention.opened' and i.state = 'open'
    )
    select s.location_id, s.booking_id, s.what, b.status, b.starts_at
      from seen s left join platform.booking b on b.id = s.booking_id
     order by b.starts_at nulls last, s.booking_id, s.what`.execute(tx.db);
  return r.rows.map((x) => ({
    locationId: x.location_id,
    bookingId: x.booking_id,
    what: x.what,
    status: x.status,
    startsAt: x.starts_at ? new Date(x.starts_at) : null,
  }));
}

/**
 * For the reminders step (M12-02c): whether the read ran to its end for the tenant as it is now, and its latest result per
 * Location bound to Unite. A Location that is not `complete` has not been compared with Unite. Null: run the read first (never
 * run, stopped half way, or a restore or a reopening since).
 */
export async function uniteReadState(tx: TenantTx): Promise<Map<string, 'complete' | 'not_done'> | null> {
  const now = await readStay(tx);
  if (!now) return null;
  const valid = sql`data ->> 'tenant' = ${now.stay.tenant} and data ->> 'mode_changes' = ${String(now.stay.mode_changes)}
                and data ->> 'restored_at' = ${now.stay.restored_at}`;
  const ran = await sql`
    select 1 from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${TENANT_UNITE_READ} and ${valid}
     limit 1`.execute(tx.db);
  if (ran.rows.length === 0) return null;
  const rows = await sql<{ location_id: string; complete: boolean }>`
    select b.location_id,
           coalesce((select a.data ->> 'result' = 'complete' and a.data ->> 'binding_id' = b.id::text
                       from platform.audit_log a
                      where a.entity_type = 'location' and a.entity_id = b.location_id
                        and a.action = ${UNITE_RESTORE_READ} and ${valid}
                      order by a.at desc limit 1), false) as complete
      from platform.location_booking_connection b
     where b.state = 'active' and b.unite_connection_id is not null`.execute(tx.db);
  return new Map(rows.rows.map((r) => [r.location_id, r.complete ? 'complete' : 'not_done']));
}
