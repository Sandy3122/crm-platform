// Unite is read once before a restored or moved clinic reopens (M12-02b; PADR-058 D 2, PADR-046). The ordinary poll is held in
// maintenance, so a visit cancelled or moved in Unite after the export would still look as it was: a reminder for a visit that
// is off, or a second message about a cancellation the patient was told of before.
//
// One wide read (the nightly window: 30 days back to 365 ahead, the live and the cancelled list) per Location bound to Unite,
// with the poll's own read, comparison and applier. It is given nothing but the list call, so it cannot write to Unite.
//  * The network is used with no transaction open. Then ONE transaction per Location, under the exclusive lifecycle lock:
//    either everything of that read is applied, with its result, or nothing. A stopped run is simply run again.
//  * Origin `restore`: change-feed entries only, never a business event, so no workflow starts and nothing is sent, now or
//    after the reopening (the next poll finds nothing changed; a Location not done: see unite/after-restore.ts). What it changed is listed for staff instead.
//  * A read that is incomplete, fails, or cannot be trusted changes nothing and is `not_done` with a code for that Location.
//  * The result is an audit row per Location (`unite.restore_read`) and one for the run (`tenant.unite_read`). It holds only
//    for the same stay in maintenance, the same number of loads begun and the same binding (values compared for equality,
//    never two clocks). Refused while a load is running or was stopped before its end. `uniteReadState` answers that for the reminders step (M12-02c).
//  * The target of a move: the erasure ledger stays in the source. The mobiles of the appointments this read sees are looked
//    up there first, and a match is recorded here too. Other ways back (a later poll, a message, a lead) are M12-02f.
// Lock order: lifecycle, Unite connection, binding, then what the applier takes, then waiting runs and their timers.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  carryErasure,
  erasureOfValue,
  type FingerprintKeys,
  fingerprintKeysFit,
  type LedgerEntry,
} from '../retention/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { requireOutside } from '../tenancy/outside.ts';
import {
  abandonRestoreRun,
  lastRestoreStay,
  restoresBegun,
  restoreUnfinished,
  unfinishedRuns,
} from '../tenancy/restore-marker.ts';
import { parseZonedTime } from '../unite/adapter.ts';
import { UNITE_RESTORE_POLL, UNITE_RESTORE_READ } from '../unite/after-restore.ts';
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
  /** visits here came from Unite, or the old clinic of a move had this Location on Unite, and it is not connected now */
  | 'not_connected'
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
  /** `apply_failed` only: the SQLSTATE; never the error's text, which may quote a row */
  detail?: string;
}

/** One thing the reads, or the quiet polls after a reopening, changed: for staff (ids, codes and times only). */
export interface UniteReadChange {
  locationId: string;
  /** null: an appointment that could not become a booking (see the attention queue) */
  bookingId: string | null;
  /** `new`, `changed`, or the kind of the attention item it opened (`missing`, `erased_patient`, ...) */
  what: string;
  /** the booking as it is now */
  status: 'booked' | 'cancelled' | null;
  startsAt: Date | null;
  /** when Unite was asked for the answer this came from */
  askedAt: Date;
  /** found by the first, quiet poll after a reopening, not by this command */
  afterReopening: boolean;
  /** applied before a later load into the clinic began */
  beforeLaterLoad: boolean;
  /** false only when a message about this very cancellation left us before; everything else: the patient may not know */
  mayNotKnow: boolean;
}

export interface UniteReadReport {
  dryRun: boolean;
  /** the clinic has nothing to do with Unite: no connection, no coming visit from it, no Location of a moved clinic on it */
  skipped: boolean;
  locations: UniteLocationResult[];
  /** what every read since the last load changed, an earlier or a stopped run included */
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

/** What a result is valid for: the tenant itself (a move copies audit rows), this stay in maintenance, the loads begun so far. */
interface Epoch {
  tenant: string;
  mode_changes: number;
  restores: number;
}
interface Stay extends Epoch {
  moveSource: string | null;
}
const epochOf = ({ tenant, mode_changes, restores }: Stay): Epoch => ({ tenant, mode_changes, restores });
/** An audit row's data, judged against the tenant as it is now: the one rule for the state and for the staff list. */
const sameLoads = (now: Epoch, data = sql.ref('data')) =>
  sql<boolean>`(${data} ->> 'tenant' = ${now.tenant} and ${data} ->> 'restores' = ${String(now.restores)})`;

async function readStay(tx: TenantTx) {
  const t = await tx.db
    .selectFrom('platform.tenant')
    .select([
      'state',
      'mode',
      'mode_changes',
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
    restores: await restoresBegun(tx),
    moveSource: t.move_source,
  };
  return { t, stay };
}

/** The lifecycle lock, then the tenant as it is now: active, in maintenance, not moved out, and a move's load finished. */
async function holdStay(
  tx: TenantTx,
  mode: 'exclusive' | 'shared',
  expected?: Stay,
  unfinishedToo = false,
): Promise<Stay> {
  await lifecycleLock(tx, tx.tenantId, mode);
  const now = await readStay(tx);
  if (!now) throw new RestoreRefused('unknown_tenant');
  const { t, stay } = now;
  if (t.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  if (t.state !== 'active' || t.mode !== 'maintenance') throw new RestoreRefused('not_in_maintenance');
  if (t.moved_to) throw new RestoreRefused('moved_out');
  if (t.offboarding_step !== null) throw new RestoreRefused('offboarding_started');
  if (t.move_source && !t.move_loaded_at) throw new RestoreRefused('move_unfinished');
  if (!unfinishedToo && (await restoreUnfinished(tx))) throw new RestoreRefused('restore_unfinished');
  if (expected && (stay.mode_changes !== expected.mode_changes || stay.restores !== expected.restores))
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
    const found = await bindingsOf(tx);
    // M12-19: this read builds a Unite client outside the work queue. The database lets no sandbox have a connection; ask all the same
    if (found.length > 0) await requireOutside(tx);
    return { stay: s, bindings: found };
  });
  const atSource = stay.moveSource ? await boundInSource(db, stay.moveSource, tenantId) : [];
  const loose = await db.withTenant(tenantId, (tx) => notConnected(tx, clock.now(), atSource));
  const skipped = bindings.length + loose.length === 0;
  if (bindings.some((b) => b.state === 'active')) {
    if (!deps.keys) throw new RestoreRefused('erasure_key_missing');
    // M12-04: a key that does not fit finds nobody and says nothing. Asked here and in the source of a move, as the load does
    await db.withTenant(tenantId, (tx) => refuseUnfitKeys(tx, deps.keys));
    const source = stay.moveSource;
    if (source)
      await db.withTenant(source, async (tx) => {
        await refuseOtherSource(tx, tenantId);
        await refuseUnfitKeys(tx, deps.keys);
      });
  }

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

  for (const locationId of loose) {
    locations.push({ locationId, outcome: 'not_done', reason: 'not_connected', appointments: null });
    if (input.confirm)
      await db.withTenant(tenantId, async (tx) => {
        await holdStay(tx, 'shared', stay);
        await recordResult(
          tx,
          { location_id: locationId },
          { stay, who, correlationId: uuidv7() },
          'not_done',
          {
            reason: 'not_connected',
          },
        );
      });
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
  b: Pick<Binding, 'location_id'> & Partial<Pick<Binding, 'binding_id'>>,
  run: Pick<LocationRun, 'stay' | 'who' | 'correlationId'>,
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
    data: { ...run.who, ...epochOf(run.stay), binding_id: b.binding_id ?? null, result, ...data },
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

  const erased = await erasedInSource(db, keys, run.stay.moveSource, tenantId, b.phone_country, snapshot);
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
      // as after the poll's own complete read; `next_due_at` stays, so the first poll after the reopening is not delayed.
      // The first load is done: what Unite gets from here on is news again
      // (a target connected by the operator may not have the row yet: without it the first poll would be a first load, and a
      // change made after the reopening would be taken in without a word)
      await sql`insert into platform.unite_window_state as w
                       (unite_connection_id, location_id, window_kind, next_due_at, last_attempt_at, last_complete_at,
                        last_row_count, first_load_completed_at)
                values (${conn.id}, ${b.location_id}, ${WINDOW}, ${now}, ${now}, ${now}, ${snapshot.length}, ${now})
                on conflict (tenant_id, unite_connection_id, location_id, window_kind) do update
                   set last_attempt_at = excluded.last_attempt_at, last_complete_at = excluded.last_complete_at,
                       last_row_count = excluded.last_row_count, consecutive_failures = 0,
                       first_load_completed_at = coalesce(w.first_load_completed_at, excluded.first_load_completed_at)`.execute(
        tx.db,
      );
      await sql`update platform.unite_connection
                   set last_success_at = ${now}, consecutive_failures = 0, version = version + 1, updated_at = ${now}
                 where id = ${conn.id}`.execute(tx.db);
      await recordResult(tx, b, run, 'complete', {
        n_appointments: snapshot.length,
        asked_at: startedAt.toISOString(),
      });
      return { appointments: snapshot.length };
    });
  } catch (e) {
    if (e instanceof RestoreRefused) throw e;
    // rolled back; if the database is gone, recording this fails too and stops the run
    const code = (e as { code?: unknown } | null)?.code;
    return {
      reason: 'apply_failed',
      ...(typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? { detail: code } : {}),
    };
  }
}

async function refuseUnfitKeys(tx: TenantTx, keys: FingerprintKeys | undefined): Promise<void> {
  const fit = await fingerprintKeysFit(tx, keys);
  if (fit === 'missing') throw new RestoreRefused('fingerprint_key_missing');
  if (fit === 'wrong') throw new RestoreRefused('fingerprint_key_wrong');
}

/** The source is read only while its own mark names this tenant as the target (the target's claim alone is not enough). */
async function refuseOtherSource(tx: TenantTx, target: string): Promise<void> {
  const t = await tx.db.selectFrom('platform.tenant').select('moved_to').executeTakeFirst();
  if (t?.moved_to !== target) throw new RestoreRefused('not_the_source');
}

/** The Locations the source of the move had on Unite (a move keeps their ids). */
const boundInSource = (db: Database, source: string, target: string): Promise<string[]> =>
  db.withTenant(source, async (tx) => {
    await refuseOtherSource(tx, target);
    const r = await sql<{ id: string }>`
      select location_id as id from platform.location_booking_connection
       where state = 'active' and unite_connection_id is not null`.execute(tx.db);
    return r.rows.map((x) => x.id);
  });

/**
 * Locations that are not on Unite now although their visits come from there: one of `known`, or one with a visit still to come
 * that is linked to a Unite appointment. Nothing can compare them.
 */
async function notConnected(tx: TenantTx, now: Date, known: readonly string[]): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select l.id from platform.location l
     where not exists (select 1 from platform.location_booking_connection b
                        where b.location_id = l.id and b.state = 'active' and b.unite_connection_id is not null)
       and (l.id = any(${[...known]}::uuid[])
            or exists (select 1 from platform.booking k join platform.booking_external_link x on x.booking_id = k.id
                        where k.location_id = l.id and k.status = 'booked' and k.ends_at > ${now}))
     order by l.id`.execute(tx.db);
  return r.rows.map((x) => x.id);
}

/** The erasures in the source of a move that match a mobile of the answer (the source's own transaction, read only). */
async function erasedInSource(
  db: Database,
  keys: FingerprintKeys,
  source: string | null,
  target: string,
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
    await refuseOtherSource(tx, target);
    for (const m of mobiles) {
      const entry = await erasureOfValue(tx, keys, 'phone', m);
      if (entry) found.set(m, entry);
    }
  });
  return found;
}

/**
 * Everything the reads and the quiet polls changed since the stay in maintenance in which something was last loaded (the audit
 * rows of one apply share a correlation id and a time). An entry applied before a later load is kept and marked: the visit
 * was changed then, and a later read does not find it again. Nothing was ever loaded: every read counts.
 */
async function changesOf(tx: TenantTx, now: Epoch): Promise<UniteReadChange[]> {
  const since = (await lastRestoreStay(tx)) ?? 0;
  const r = await sql<{
    location_id: string;
    booking_id: string | null;
    what: string;
    status: 'booked' | 'cancelled' | null;
    starts_at: Date | null;
    asked_at: string;
    after_reopening: boolean;
    earlier: boolean;
    told: boolean;
  }>`
    with reads as (
      select correlation_id, at, entity_id as location_id, data ->> 'asked_at' as asked_at,
             action = ${UNITE_RESTORE_POLL} as after_reopening, not ${sameLoads(now)} as earlier
        from platform.audit_log
       where entity_type = 'location' and action in (${UNITE_RESTORE_READ}, ${UNITE_RESTORE_POLL})
         and data ->> 'result' = 'complete' and data ->> 'tenant' = ${now.tenant}
         and (data ->> 'mode_changes')::int >= ${since}
    ), seen as (
      select r.*, a.entity_id as booking_id,
             case a.action when 'unite.sync.booking.created' then 'new' else 'changed' end as what
        from reads r join platform.audit_log a
          on a.entity_type = 'booking' and a.at = r.at and a.correlation_id = r.correlation_id
       where a.action in ('unite.sync.booking.created', 'unite.sync.booking.updated')
      union
      select r.*, i.booking_id, i.kind
        from reads r join platform.audit_log a
          on a.entity_type = 'sync_attention_item' and a.at = r.at and a.correlation_id = r.correlation_id
        join platform.sync_attention_item i on i.id = a.entity_id
       where a.action = 'unite.sync.attention.opened' and i.state = 'open'
         and a.data ->> 'after_restore' is null -- the same booking is already in the list
    )
    select s.location_id, s.booking_id, s.what, b.status, b.starts_at, s.asked_at, s.after_reopening, s.earlier,
           coalesce(b.status = 'cancelled' and exists (
             select 1 from platform.business_event e
               join platform.workflow_run w on w.trigger_event_id = e.id
               join inbound.message_attempt m
                 on m.booking_id = b.id and split_part(m.idempotency_key, '|', 1) = w.id::text
              where e.entity_type = 'booking' and e.entity_id = b.id and e.type = 'booking.cancelled'
                and m.status in ('sent', 'delivered', 'read', 'accepted')
                and not exists (select 1 from platform.business_event later
                                 where later.entity_type = 'booking' and later.entity_id = b.id and later.id > e.id)
           ), false) as told
      from seen s left join platform.booking b on b.id = s.booking_id
     order by b.starts_at nulls last, s.booking_id, s.asked_at, s.what`.execute(tx.db);
  return r.rows.map((x) => ({
    locationId: x.location_id,
    bookingId: x.booking_id,
    what: x.what,
    status: x.status,
    startsAt: x.starts_at ? new Date(x.starts_at) : null,
    askedAt: new Date(x.asked_at),
    afterReopening: x.after_reopening,
    beforeLaterLoad: x.earlier,
    mayNotKnow: x.booking_id !== null && !x.told,
  }));
}

/** The staff list alone, at any time: after a reopening it also holds what the first, quiet polls changed. */
export async function uniteChangesSinceRestore(db: Database, tenantId: string): Promise<UniteReadChange[]> {
  if (!isUuid(tenantId)) throw new RestoreRefused('unknown_tenant');
  return db.withTenant(tenantId, async (tx) => {
    const now = await readStay(tx);
    if (!now) throw new RestoreRefused('unknown_tenant');
    return changesOf(tx, now.stay);
  });
}

/**
 * For the reminders step (M12-02c): whether the read ran to its end for the tenant as it is now, and its latest result per
 * Location on Unite, with the time Unite was asked. A Location that is not `complete` has not been compared with Unite.
 * Null: run the read first (never run, stopped half way, a load running or unfinished, or a load or a reopening since).
 */
export async function uniteReadState(
  tx: TenantTx,
  now: Date,
): Promise<Map<string, { outcome: 'complete' | 'not_done'; askedAt: Date | null }> | null> {
  const at = await readStay(tx);
  if (!at || (await restoreUnfinished(tx))) return null;
  const valid = sql`${sameLoads(at.stay)} and data ->> 'mode_changes' = ${String(at.stay.mode_changes)}`;
  const ran = await sql`
    select 1 from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${TENANT_UNITE_READ} and ${valid}
     limit 1`.execute(tx.db);
  if (ran.rows.length === 0) return null;
  const last = await sql<{
    location_id: string;
    binding_id: string | null;
    result: string;
    asked_at: string | null;
  }>`
    select distinct on (entity_id) entity_id as location_id, data ->> 'binding_id' as binding_id,
           data ->> 'result' as result, data ->> 'asked_at' as asked_at
      from platform.audit_log
     where entity_type = 'location' and action = ${UNITE_RESTORE_READ} and ${valid}
     order by entity_id, at desc, id desc`.execute(tx.db);
  const bound = await sql<{ location_id: string; id: string }>`
    select location_id, id from platform.location_booking_connection
     where state = 'active' and unite_connection_id is not null`.execute(tx.db);
  const bindingOf = new Map(bound.rows.map((b) => [b.location_id, b.id]));
  const lastOf = new Map(last.rows.map((r) => [r.location_id, r]));
  const all = new Set([...bindingOf.keys(), ...lastOf.keys(), ...(await notConnected(tx, now, []))]);
  return new Map(
    [...all].sort().map((id) => {
      const r = lastOf.get(id);
      const complete = r?.result === 'complete' && r.binding_id === bindingOf.get(id);
      return [
        id,
        {
          outcome: complete ? ('complete' as const) : ('not_done' as const),
          askedAt: complete && r.asked_at ? new Date(r.asked_at) : null,
        },
      ];
    }),
  );
}

/**
 * Give up a restore that stopped and cannot be finished (its export is gone or damaged, or another one is loaded instead). What it
 * loaded stays. Never for the first load of a move: a half loaded target stays closed (M12-02a), the way out is its cancel.
 */
export async function abandonRestore(
  db: Database,
  input: { tenantId: string; runId: string; confirm: boolean; operator: string; ticket: string },
): Promise<{ dryRun: boolean; exportId: string }> {
  if (!isUuid(input.tenantId)) throw new RestoreRefused('unknown_tenant');
  if (!CODE.test(input.operator) || !CODE.test(input.ticket))
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
  return db.withTenant(input.tenantId, async (tx) => {
    await holdStay(tx, 'exclusive', undefined, true);
    const run = (await unfinishedRuns(tx)).find((r) => r.runId === input.runId);
    if (!run) throw new RestoreRefused('run_not_found');
    if (input.confirm)
      await abandonRestoreRun(tx, { ...run, operator: input.operator, ticket: input.ticket });
    return { dryRun: !input.confirm, exportId: run.exportId };
  });
}

/** The unfinished loads of the tenant, for the operator (ids only). */
export const unfinishedRestores = (db: Database, tenantId: string) => db.withTenant(tenantId, unfinishedRuns);
