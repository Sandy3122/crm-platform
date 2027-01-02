// The Unite poll work kind (PADR-046, 022, 049, 079; M3-06). One work item per (connection, Location, window), pool (b),
// self-rescheduling: each run reads ONE window of ONE clinic, and only a COMPLETE snapshot is ever diffed.
//
//   1. read the window state, the binding, the connection and the Location's zone (one short transaction);
//   2. hold while the connection is not healthy, or while a write for it is pending (writes outrank polls);
//   3. take the connection's pacer lease (one call at a time, at most 2 a second), call Unite with NO transaction open,
//      release the lease; an oversized answer is split in halves and read half by half;
//   4. diff by fingerprint against the stored links; the mass-absence guard (>20% and >=5 vanishing) turns the
//      snapshot into "suspect": not diffed, an alert, retried;
//   5. hand the diff to the SyncApplier (M3-07, through Scheduling) in the same transaction that records the window
//      state, fenced by the work item's claim; the next run is scheduled with the window's interval plus jitter.
// A timeout, a partial or malformed answer, a failed refresh: the window is unknown, nothing is diffed, the run is
// retried later with a backoff. Nothing here logs a URL, a name or a PIN: alerts carry ids and codes only.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { ErasureKeyMissing } from '../retention/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { enqueue, FencedOut, type Outcome, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { massAbsenceGuard, parseZonedTime } from './adapter.ts';
import { quietAfterRestore, recordQuietPoll } from './after-restore.ts';
import { readBothLists, type UniteApi, type UniteReader } from './api.ts';
import { UniteRequestError } from './http.ts';
import { nextDueUnder, type SyncSchedule } from './schedule.ts';
import {
  fingerprint,
  UniteAuthError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteShapeError,
  UniteTimeoutError,
} from './simulator.ts';
import type { UniteAppointment } from './types.ts';
import { splitWindow, WINDOWS, type WindowKind, windowRange } from './windows.ts';

export const UNITE_POLL_KIND = 'unite.poll';

const PACER_GAP_MS = 500; // 2 calls a second per connection (PADR-022)
const LEASE_MS = 35_000; // one call at a time; a crashed worker's lease ends after the 30 s call timeout
const HOLD_RETRY_MS = 5 * 60_000; // a connection that is not healthy: look again later
const KEY_WAIT_MS = 60 * 60_000; // no erasure key: each try reads the whole window from Unite (M12-02f)
const BUSY_RETRY_MS = 1_000;
const WRITE_YIELD_MS = 2_000;
const BACKOFF_CAP_MS = 60 * 60_000;
const MAX_SPLIT_DEPTH = 8;

export interface UniteConnectionRef {
  id: string;
  environment: 'sandbox' | 'production';
  credentialRef: string;
}

export interface StoredLink {
  linkId: string;
  bookingId: string;
  appointmentId: string;
  clinicId: string;
  fingerprint: string;
  rawStatus: string;
  syncState: 'in_sync' | 'missing_in_external' | 'needs_attention';
}

/** What a complete snapshot changed, by fingerprint. `missing` are links of the window that the snapshot lacks. */
export interface SnapshotChange {
  added: UniteAppointment[];
  changed: { link: StoredLink; current: UniteAppointment }[];
  unchanged: { link: StoredLink; current: UniteAppointment }[];
  missing: StoredLink[];
}

export interface ApplyInput {
  connection: UniteConnectionRef;
  locationId: string;
  timeZone: string;
  clinicId: string;
  window: WindowKind;
  /** the window's first complete snapshot: origin `import`, no business events (PADR-079) */
  firstLoad: boolean;
  /**
   * M12-02b: the read before a restored clinic reopens, or the quiet poll after it (`after-restore.ts`). Origin `restore`: no
   * business event at all. The audit rows carry this correlation id, so the restore tool can list what was changed.
   */
  restore?: {
    correlationId: string /** the quiet poll: an attention item for each booking */;
    tellStaff?: boolean;
  };
  now: Date;
  change: SnapshotChange;
}

/** M3-07: turns a snapshot change into Scheduling commands, in the poll's own transaction. */
export interface SyncApplier {
  apply(tx: TenantTx, input: ApplyInput): Promise<void>;
}

export interface UniteAlerts {
  /** the guard fired: a snapshot that lost too many appointments at once was not diffed */
  massAbsence(i: {
    tenantId: string;
    connectionId: string;
    locationId: string;
    window: WindowKind;
    previous: number;
    missing: number;
  }): void;
  /** a window could not be read (timeout, partial, shape, auth ...) */
  windowFailed(i: {
    tenantId: string;
    connectionId: string;
    locationId: string;
    window: WindowKind;
    code: string;
    failures: number;
  }): void;
  /** new appointments left out: no erasure key, in a clinic that erased somebody (M12-02f) */
  erasureUnchecked?(i: { tenantId: string; connectionId: string; count: number }): void;
}

export interface UniteDeps {
  clock: Clock;
  /** production: the HTTP client for the connection; tests: the simulator */
  apiFor(conn: UniteConnectionRef, tenantId?: string): UniteApi | Promise<UniteApi>;
  applier: SyncApplier;
  alerts?: UniteAlerts;
  /** M3-09: true while the connection has a write pending or submitting (writes outrank polls) */
  hasPendingWrite?: (tx: TenantTx, connectionId: string, locationId: string) => Promise<boolean>;
  /** the gap between two calls of one connection (default 500 ms: two a second, PADR-022); tests may set 0 */
  pacerGapMs?: number;
}

export const pollOrderingKey = (connectionId: string, locationId: string, kind: WindowKind): string =>
  `unite:poll:${connectionId}:${locationId}:${kind}`;

/** One ready item per window: the dedupe key keeps a second enqueue from doubling the polls. */
export function enqueueWindowPoll(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  w: { id: string; connectionId: string; locationId: string; kind: WindowKind },
  notBefore: Date,
): Promise<string | null> {
  return enqueue(tx, registry, clock, {
    kind: UNITE_POLL_KIND,
    orderingKey: pollOrderingKey(w.connectionId, w.locationId, w.kind),
    dedupeKey: `${UNITE_POLL_KIND}:${w.id}`,
    refType: 'unite_window_state',
    refId: w.id,
    notBefore,
    correlationId: uuidv7(),
  });
}

export class PacerBusy extends Error {}

/** `apiFor` found no host or no secret store: the poll holds and looks again later; nothing is counted as a failure. */
export class UniteNotConfigured extends Error {
  constructor() {
    super('unite is not configured for this connection');
    this.name = 'UniteNotConfigured';
  }
}

interface PollContext {
  window: {
    id: string;
    kind: WindowKind;
    locationId: string;
    nextDueAt: Date;
    firstLoadDone: boolean;
    failures: number;
  };
  conn: {
    id: string;
    environment: 'sandbox' | 'production';
    credentialRef: string;
    state: string;
    health: string;
    schedule: SyncSchedule;
  };
  binding: { clinicId: string } | null;
  timeZone: string;
  nightlyFirstLoadDone: boolean;
}

async function loadContext(tx: TenantTx, windowId: string): Promise<PollContext | null> {
  const r = await sql<{
    id: string;
    window_kind: WindowKind;
    location_id: string;
    next_due_at: Date;
    first_load_completed_at: Date | null;
    consecutive_failures: number;
    conn_id: string;
    environment: 'sandbox' | 'production';
    credential_ref: string;
    state: string;
    health: string;
    sync_mode: SyncSchedule['mode'];
    sync_times: string[];
    sync_days: number[];
    time_zone: string;
    clinic_id: string | null;
    nightly_done: boolean;
  }>`
    select w.id, w.window_kind, w.location_id, w.next_due_at, w.first_load_completed_at, w.consecutive_failures,
           c.id as conn_id, c.environment, c.credential_ref, c.state, c.health,
           c.sync_mode, c.sync_times, c.sync_days, l.time_zone,
           (select b.external_clinic_id from platform.location_booking_connection b
             where b.location_id = w.location_id and b.unite_connection_id = c.id and b.state = 'active') as clinic_id,
           coalesce((select n.first_load_completed_at is not null from platform.unite_window_state n
                      where n.unite_connection_id = w.unite_connection_id and n.location_id = w.location_id
                        and n.window_kind = 'nightly'), false) as nightly_done
      from platform.unite_window_state w
      join platform.unite_connection c on c.id = w.unite_connection_id
      join platform.location l on l.tenant_id = w.tenant_id and l.id = w.location_id
     where w.id = ${windowId}`.execute(tx.db);
  const row = r.rows[0];
  if (!row) return null;
  return {
    window: {
      id: row.id,
      kind: row.window_kind,
      locationId: row.location_id,
      nextDueAt: new Date(row.next_due_at),
      firstLoadDone: row.first_load_completed_at !== null,
      failures: row.consecutive_failures,
    },
    conn: {
      id: row.conn_id,
      environment: row.environment,
      credentialRef: row.credential_ref,
      state: row.state,
      health: row.health,
      schedule: { mode: row.sync_mode, times: row.sync_times, days: row.sync_days },
    },
    binding: row.clinic_id ? { clinicId: row.clinic_id } : null,
    timeZone: row.time_zone,
    nightlyFirstLoadDone: row.nightly_done,
  };
}

/** Take the connection's pacer lease: one call at a time, `gap` apart. False when it is not free at `at`. */
async function acquirePacer(tx: TenantTx, connectionId: string, at: Date, gap: number): Promise<boolean> {
  const r = await sql`
    update platform.unite_connection
       set pacer_lease_until = ${new Date(at.getTime() + LEASE_MS)}, pacer_next_call_at = ${new Date(at.getTime() + gap)}
     where id = ${connectionId}
       and (pacer_lease_until is null or pacer_lease_until <= ${at})
       and (pacer_next_call_at is null or pacer_next_call_at <= ${at})
    returning id`.execute(tx.db);
  return r.rows.length > 0;
}

async function releasePacer(tx: TenantTx, connectionId: string, at: Date, gap: number): Promise<void> {
  await sql`update platform.unite_connection
               set pacer_lease_until = null, pacer_next_call_at = ${new Date(at.getTime() + gap)}
             where id = ${connectionId}`.execute(tx.db);
}

/** What a read needs of its caller: a work item's context, or the restore tool's. */
export type ReadCtx = Pick<Parameters<WorkKind['handler']>[0], 'inTenant' | 'signal'>;

/** What one run knows about its own pacing: the earliest instant its next call may start. */
export interface Pace {
  nextAt: number;
}

/** A read after the first one of a run tries this many times (one gap apart) before the run is sent back. */
const LATER_CALL_TRIES = 12;

/**
 * One paced call: lease, call with no transaction open, release (also when the call fails). The FIRST call of a run
 * that finds the pacer busy sends the run back (PacerBusy). A LATER call of the same run (the cancelled list after the
 * live list, or a split window) waits out its own gap and, when another worker has taken the turn meanwhile, tries
 * again a few times before giving up: the run has already spent a call, and a window is two reads (PADR-079, 11).
 */
export async function paced<T>(
  ctx: Pick<ReadCtx, 'inTenant'>,
  deps: Pick<UniteDeps, 'clock' | 'pacerGapMs'>,
  connectionId: string,
  pace: Pace,
  call: () => Promise<T>,
): Promise<T> {
  const gap = deps.pacerGapMs ?? PACER_GAP_MS;
  const tries = pace.nextAt > 0 ? LATER_CALL_TRIES : 1;
  let at = new Date(0);
  for (let i = 0; ; i++) {
    const wait = pace.nextAt - deps.clock.now().getTime();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    at = new Date(Math.max(deps.clock.now().getTime(), pace.nextAt));
    if (await ctx.inTenant((tx) => acquirePacer(tx, connectionId, at, gap))) break;
    if (i + 1 >= tries) throw new PacerBusy();
    await new Promise((resolve) => setTimeout(resolve, Math.max(gap, 1)));
  }
  pace.nextAt = at.getTime() + gap;
  try {
    return await call();
  } finally {
    await ctx.inTenant((tx) => releasePacer(tx, connectionId, at, gap));
  }
}

/** The complete snapshot of a window: an oversized answer is read in halves, never as a partial result. */
export async function readComplete(
  ctx: ReadCtx,
  deps: Pick<UniteDeps, 'clock' | 'pacerGapMs'>,
  api: UniteReader,
  connectionId: string,
  clinicId: string,
  from: string,
  to: string,
  pace: Pace,
  depth = 0,
): Promise<UniteAppointment[]> {
  if (ctx.signal.aborted) throw new UniteTimeoutError();
  try {
    // two reads per window, each one paced: the live list and the cancelled list (a cancellation is a move from the
    // first to the second, never an absence). If either fails the window is unknown; nothing is diffed.
    return await readBothLists(api, clinicId, from, to, (read) => paced(ctx, deps, connectionId, pace, read));
  } catch (e) {
    if (!(e instanceof UniteOversizedError)) throw e;
    const halves = depth < MAX_SPLIT_DEPTH ? splitWindow(from, to) : null;
    if (!halves) throw e; // cannot be split further: the window stays unknown
    const out: UniteAppointment[] = [];
    for (const h of halves)
      out.push(
        ...(await readComplete(ctx, deps, api, connectionId, clinicId, h.from, h.to, pace, depth + 1)),
      );
    return out;
  }
}

/** Fingerprint diff of a complete snapshot against the stored links (no side effects). */
export function diffAgainstLinks(
  snapshot: UniteAppointment[],
  linksByAppointment: Map<string, StoredLink>,
  linksInWindow: StoredLink[],
): SnapshotChange {
  const change: SnapshotChange = { added: [], changed: [], unchanged: [], missing: [] };
  const seen = new Set<string>();
  for (const appt of snapshot) {
    if (seen.has(appt.AppointmentId)) continue; // a split read can see a boundary appointment twice
    seen.add(appt.AppointmentId);
    const link = linksByAppointment.get(appt.AppointmentId);
    if (!link) change.added.push(appt);
    else if (link.fingerprint !== fingerprint(appt)) change.changed.push({ link, current: appt });
    else change.unchanged.push({ link, current: appt });
  }
  for (const l of linksInWindow) if (!seen.has(l.appointmentId)) change.missing.push(l);
  return change;
}

export interface BoundConnection {
  clinic_id: string;
  c_state: string;
  health: string;
  c_version: number;
  sync_mode: SyncSchedule['mode'];
  sync_times: string[];
  sync_days: number[];
}

/**
 * The binding of a Location read again under row locks, in the transaction that applies: an unbind or a change of
 * schedule waits for this apply (or this apply waits for it), and an apply never writes bookings into a Location that
 * Scheduling owns again (A8). The CONNECTION row is locked first and the binding second, the order the admin routes take,
 * so the two never wait for each other in a circle.
 */
export async function lockBinding(
  tx: TenantTx,
  connectionId: string,
  locationId: string,
): Promise<BoundConnection | undefined> {
  await sql`select 1 from platform.unite_connection where id = ${connectionId} for no key update`.execute(
    tx.db,
  );
  return (
    await sql<BoundConnection>`
      select b.external_clinic_id as clinic_id, c.state as c_state, c.health, c.version as c_version,
             c.sync_mode, c.sync_times, c.sync_days
        from platform.location_booking_connection b
        join platform.unite_connection c on c.id = b.unite_connection_id
       where b.location_id = ${locationId} and b.unite_connection_id = ${connectionId} and b.state = 'active'
       for update of b`.execute(tx.db)
  ).rows[0];
}

/**
 * A write at this Location that is open, or finished after the read began: the snapshot may predate it, and applying it
 * would put the old values back over the write's result.
 */
export async function writeRaced(
  tx: TenantTx,
  connectionId: string,
  locationId: string,
  readStartedAt: Date,
): Promise<boolean> {
  const raced = await sql`
    select 1 from platform.external_operation o
      join platform.booking b on b.id = o.booking_id
     where o.unite_connection_id = ${connectionId} and b.location_id = ${locationId}
       and (o.state in ('pending', 'submitting', 'outcome_unknown') or o.updated_at >= ${readStartedAt})
     limit 1`.execute(tx.db);
  return raced.rows.length > 0;
}

/** A complete snapshot compared with the stored links; `suspect`: too many vanished at once (PADR-046), never applied. */
export async function diffSnapshotOf(
  tx: TenantTx,
  w: { connectionId: string; clinicId: string; fromUtc: Date; toUtc: Date; snapshot: UniteAppointment[] },
): Promise<{ change: SnapshotChange; previous: number; missing: number; suspect: boolean }> {
  const links = await loadLinks(
    tx,
    w.connectionId,
    w.clinicId,
    w.fromUtc,
    w.toUtc,
    w.snapshot.map((a) => a.AppointmentId),
  );
  const change = diffAgainstLinks(w.snapshot, links.byAppointment, links.inWindow);
  const previous = links.inWindow.filter(uniteStatusLinkIsLive).length;
  const missing = change.missing.filter(uniteStatusLinkIsLive).length;
  return { change, previous, missing, suspect: massAbsenceGuard(previous, missing) };
}

async function loadLinks(
  tx: TenantTx,
  connectionId: string,
  clinicId: string,
  fromUtc: Date,
  toUtc: Date,
  snapshotIds: string[],
): Promise<{ byAppointment: Map<string, StoredLink>; inWindow: StoredLink[] }> {
  type Row = {
    id: string;
    booking_id: string;
    appointment_id: string;
    clinic_id: string;
    fingerprint: string;
    raw_status: string;
    sync_state: StoredLink['syncState'];
  };
  const toLink = (r: Row): StoredLink => ({
    linkId: r.id,
    bookingId: r.booking_id,
    appointmentId: r.appointment_id,
    clinicId: r.clinic_id,
    fingerprint: r.fingerprint,
    rawStatus: r.raw_status,
    syncState: r.sync_state,
  });
  const cols = sql`l.id, l.booking_id, l.appointment_id, l.clinic_id, l.fingerprint, l.raw_status, l.sync_state`;
  const inWin = await sql<Row>`
    select ${cols} from platform.booking_external_link l
      join platform.booking b on b.id = l.booking_id
     where l.unite_connection_id = ${connectionId} and l.clinic_id = ${clinicId}
       and b.starts_at >= ${fromUtc} and b.starts_at <= ${toUtc}`.execute(tx.db);
  const byAppointment = new Map<string, StoredLink>();
  const inWindow = inWin.rows.map(toLink);
  for (const l of inWindow) byAppointment.set(l.appointmentId, l);
  const extra = snapshotIds.filter((id) => !byAppointment.has(id));
  if (extra.length > 0) {
    const r = await sql<Row>`
      select ${cols} from platform.booking_external_link l
       where l.unite_connection_id = ${connectionId} and l.clinic_id = ${clinicId}
         and l.appointment_id = any(${extra}::text[])`.execute(tx.db);
    for (const row of r.rows) byAppointment.set(row.appointment_id, toLink(row));
  }
  return { byAppointment, inWindow };
}

/** The code of a read that failed; null for an error that is not Unite's. */
export function errorCode(e: unknown): string | null {
  if (e instanceof UniteTimeoutError) return 'timeout';
  if (e instanceof UnitePartialResponseError) return 'partial';
  if (e instanceof UniteShapeError) return 'shape';
  if (e instanceof UniteOversizedError) return 'oversized_unsplittable';
  if (e instanceof UniteAuthError) return 'auth';
  if (e instanceof UniteRequestError) return 'request_failed';
  return null;
}

export function uniteStatusLinkIsLive(l: StoredLink): boolean {
  return l.rawStatus !== 'CVI';
}

export function unitePollKind(deps: UniteDeps): WorkKind {
  return {
    name: UNITE_POLL_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'required',
    // a late poll is still a correct poll; the next one reads the window afresh
    expiry: {
      kind: 'never',
      reason: 'a poll that runs late is still correct: it reads the window as it is now',
    },
    // a paused tenant is not polled; a suspended one is (PADR-098): the read poll keeps reminders true to Unite
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 2_000, maxDelayMs: 5 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 90_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'unite_window_state' || !d.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const windowId = d.refId;
      const clock = deps.clock;
      const now = clock.now();

      const c = await ctx.inTenant((tx) => loadContext(tx, windowId));
      // "record not found" is an error, not "nothing to do" (PADR-019): window rows are never deleted
      if (!c) return { status: 'dead', errorCode: 'window_not_found' };
      if (!c.binding || c.conn.state !== 'active')
        return { status: 'dropped', reason: 'unbound_or_disabled' };
      if (c.conn.health !== 'healthy')
        return { status: 'reschedule', notBefore: new Date(now.getTime() + HOLD_RETRY_MS) };
      if (c.window.kind === 'sweep' && !c.nightlyFirstLoadDone)
        return { status: 'reschedule', notBefore: new Date(now.getTime() + 60 * 60_000) };
      if (c.window.nextDueAt > now) return { status: 'reschedule', notBefore: c.window.nextDueAt };
      const pending = deps.hasPendingWrite;
      if (pending && (await ctx.inTenant((tx) => pending(tx, c.conn.id, c.window.locationId))))
        return { status: 'reschedule', notBefore: new Date(now.getTime() + WRITE_YIELD_MS) };

      const conn: UniteConnectionRef = {
        id: c.conn.id,
        environment: c.conn.environment,
        credentialRef: c.conn.credentialRef,
      };
      // A write that finishes while this snapshot is being read may not be in it: the apply checks for that.
      const readStartedAt = clock.now();
      const range = windowRange(c.window.kind, now, c.timeZone);
      let snapshot: UniteAppointment[];
      try {
        const got = deps.apiFor(conn, ctx.item.tenantId);
        snapshot = await readComplete(
          ctx,
          deps,
          // never `await` a client itself: a proxied one would be taken for a promise
          got instanceof Promise ? await got : got,
          conn.id,
          c.binding.clinicId,
          range.from,
          range.to,
          { nextAt: 0 },
        );
      } catch (e) {
        if (e instanceof UniteNotConfigured)
          return { status: 'reschedule', notBefore: new Date(clock.now().getTime() + HOLD_RETRY_MS) };
        if (e instanceof PacerBusy)
          return { status: 'reschedule', notBefore: new Date(clock.now().getTime() + BUSY_RETRY_MS) };
        const code = errorCode(e);
        if (code === null) throw e; // unexpected: the queue retries it and dead-letters at the limit
        // the window is unknown: nothing is diffed; remember the failure and look again after a backoff
        const when = clock.now();
        const failures = c.window.failures + 1;
        await ctx.inTenant(async (tx) => {
          await sql`update platform.unite_window_state
                       set last_attempt_at = ${when}, consecutive_failures = consecutive_failures + 1
                     where id = ${windowId}`.execute(tx.db);
          await sql`update platform.unite_connection
                       set consecutive_failures = consecutive_failures + 1, last_failure_at = ${when},
                           health = case when ${code === 'auth'} then 'unhealthy' else health end,
                           version = version + 1, updated_at = ${when}
                     where id = ${conn.id}`.execute(tx.db);
        });
        deps.alerts?.windowFailed({
          tenantId: ctx.item.tenantId,
          connectionId: conn.id,
          locationId: c.window.locationId,
          window: c.window.kind,
          code,
          failures,
        });
        const base = Math.min(WINDOWS[c.window.kind].everyMs, 5 * 60_000);
        return {
          status: 'reschedule',
          notBefore: new Date(when.getTime() + Math.min(base * 2 ** Math.min(failures, 10), BACKOFF_CAP_MS)),
        };
      }

      const fromUtc = parseZonedTime(range.from, c.timeZone);
      const toUtc = parseZonedTime(range.to, c.timeZone);
      if (!fromUtc || !toUtc) return { status: 'dead', errorCode: 'bad_zone_or_window' };
      const clinicId = c.binding.clinicId;

      const applied = ctx.inTenant(async (tx): Promise<Outcome> => {
        const at = clock.now();
        // Maintenance began while Unite was being asked (M12-02b): a restore may have put old bookings back since, and
        // this apply would tell workflows about each difference. The lifecycle lock comes first, as everywhere, so
        // maintenance cannot begin while an apply writes.
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        const tenant = await tx.db.selectFrom('platform.tenant').select('mode').executeTakeFirst();
        if (tenant?.mode !== 'normal')
          return { status: 'reschedule', notBefore: new Date(at.getTime() + HOLD_RETRY_MS) };
        // the claim is held until this transaction commits: a lost claim rolls the whole apply back
        if (!(await ctx.stillClaimedIn(tx))) throw new FencedOut(ctx.item.id, ctx.item.attempt);
        // The binding may have changed while Unite was being asked (no transaction was open): an unbind, a rebind to
        // another clinic or connection, a pause, a new schedule.
        const bound = await lockBinding(tx, conn.id, c.window.locationId);
        if (!bound || bound.clinic_id !== clinicId || bound.c_state !== 'active')
          return { status: 'dropped', reason: 'unbound_or_changed' };
        if (bound.health !== 'healthy')
          return { status: 'reschedule', notBefore: new Date(at.getTime() + HOLD_RETRY_MS) };
        // the snapshot may predate a write: read again shortly instead
        if (await writeRaced(tx, conn.id, c.window.locationId, readStartedAt))
          return { status: 'reschedule', notBefore: new Date(at.getTime() + WRITE_YIELD_MS) };
        const { change, previous, missing, suspect } = await diffSnapshotOf(tx, {
          connectionId: conn.id,
          clinicId,
          fromUtc,
          toUtc,
          snapshot,
        });
        if (suspect) {
          // a snapshot that lost too many at once is suspect: not diffed, an alert, retried (PADR-046)
          const failures = c.window.failures + 1;
          await sql`update platform.unite_window_state
                       set last_attempt_at = ${at}, consecutive_failures = consecutive_failures + 1
                     where id = ${windowId}`.execute(tx.db);
          deps.alerts?.massAbsence({
            tenantId: ctx.item.tenantId,
            connectionId: conn.id,
            locationId: c.window.locationId,
            window: c.window.kind,
            previous,
            missing,
          });
          const base = Math.min(WINDOWS[c.window.kind].everyMs, 5 * 60_000);
          return {
            status: 'reschedule',
            notBefore: new Date(at.getTime() + Math.min(base * 2 ** Math.min(failures, 10), BACKOFF_CAP_MS)),
          };
        }

        // a Location that was never compared with Unite since a restore: no message about what the export did not know
        const polled = { locationId: c.window.locationId, window: c.window.kind, range };
        const restores = await quietAfterRestore(tx, polled);
        const correlationId = uuidv7();
        await deps.applier.apply(tx, {
          connection: conn,
          locationId: c.window.locationId,
          timeZone: c.timeZone,
          clinicId,
          window: c.window.kind,
          // A first load is the FIRST SIGHT of a Location's appointments, not the first run of each window
          // (independent review, 2026-12-04). Every window has its own `first_load_completed_at`, so the sweep -
          // which runs half a day after the bind, and only once the nightly window's first load is done - used to
          // treat its own first snapshot as a first load too: origin `import`, no business events. Every
          // appointment made in Unite in those twelve hours was then taken in silently, and the patient got no
          // confirmation and no reminder. The nightly window covers the widest range (-30 to +365 days), so once
          // its first load is done, nothing else is a first load.
          firstLoad: restores === null && !c.window.firstLoadDone && !c.nightlyFirstLoadDone,
          ...(restores !== null ? { restore: { correlationId, tellStaff: true } } : {}),
          now: at,
          change,
        });
        if (restores !== null)
          await recordQuietPoll(tx, {
            ...polled,
            restores,
            correlationId,
            askedAt: readStartedAt,
            appointments: snapshot.length,
          });
        // when this window is next due depends on the connection's schedule: every few minutes, at the set times, or only on request
        // (the schedule is the one read under the lock above: a change made while Unite was being asked still counts)
        const next = nextDueUnder(
          { mode: bound.sync_mode, times: bound.sync_times, days: bound.sync_days },
          c.window.kind,
          at,
          c.window.locationId,
          c.timeZone,
        );
        await sql`update platform.unite_window_state
                     set last_attempt_at = ${at}, last_complete_at = ${at}, last_row_count = ${snapshot.length},
                         consecutive_failures = 0, next_due_at = ${next},
                         first_load_completed_at = coalesce(first_load_completed_at, ${at})
                   where id = ${windowId}`.execute(tx.db);
        await sql`update platform.unite_connection
                     set last_success_at = ${at}, consecutive_failures = 0, version = version + 1, updated_at = ${at}
                   where id = ${conn.id}`.execute(tx.db);
        return { status: 'reschedule', notBefore: next };
      });
      return applied.catch(async (e: unknown) => {
        // no key for a first load or a quiet poll (M12-02f): nothing was written; it waits, never a dead letter
        if (!(e instanceof ErasureKeyMissing)) throw e;
        const when = clock.now();
        await ctx.inTenant(async (tx) => {
          if (!(await ctx.stillClaimedIn(tx))) throw new FencedOut(ctx.item.id, ctx.item.attempt);
          await sql`update platform.unite_window_state
                       set last_attempt_at = ${when}, consecutive_failures = consecutive_failures + 1
                     where id = ${windowId}`.execute(tx.db);
        });
        deps.alerts?.windowFailed({
          tenantId: ctx.item.tenantId,
          connectionId: conn.id,
          locationId: c.window.locationId,
          window: c.window.kind,
          code: e.code,
          failures: c.window.failures + 1,
        });
        return { status: 'reschedule', notBefore: new Date(when.getTime() + KEY_WAIT_MS) };
      });
    },
  };
}
