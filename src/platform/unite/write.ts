// External writes to Unite (PADR-047, 005, 006; M3-09). Every write is an operation record, created in the SAME
// transaction as the CRM change that wants it and enqueued as one work item (pool a, one at a time per appointment).
//
//   create       `submitting` is committed BEFORE the call (PADR-005). A timeout means "outcome unknown": nothing is
//                resent until the near window has been searched for the appointment (clinic, doctor, start, patient);
//                not found after two searches: one retry; still unknown: needs attention. Never a blind second create.
//   reschedule   fresh read first; if the appointment changed since the CRM last saw it (a front-desk edit) nothing is
//                sent and a person decides; after the write (or a timeout) it is read again and judged by the
//                three-outcome rule: landed, not applied, or something else changed.
//   cancel       fresh read first; attended (APH) or gone: NOT sent, a person decides; after a timeout re-read.
//
// The patient is told only when the re-read has confirmed the change, once: the operation's one move to
// `applied_in_external` is that signal. While any write of a connection is open the poll yields (writes outrank polls).
// The operation row and the work item carry ids, times and codes only: the person behind the booking (name, mobile,
// PIN) is looked up at execution time by `deps.patientOf`.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { enqueue, FencedOut, type Outcome, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { readBothLists, type UniteApi } from './api.ts';
import { UniteRequestError } from './http.ts';
import { type Pace, PacerBusy, paced, type UniteConnectionRef, UniteNotConfigured } from './poll.ts';
import {
  fingerprint,
  UniteAuthError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteShapeError,
  UniteTimeoutError,
} from './simulator.ts';
import type { UniteAppointment } from './types.ts';
import { localParts } from './windows.ts';

export const UNITE_WRITE_KIND = 'unite.write';
export type ExternalWriteKind = 'create' | 'reschedule' | 'cancel' | 'status_update';

const HOLD_RETRY_MS = 5 * 60_000;
const RECONCILE_EVERY_MS = 5 * 60_000; // the near-window cadence (PADR-046)
const RECONCILE_MISSES_BEFORE_RETRY = 2;
const BUSY_RETRY_MS = 1_000;
/** The queue gives up on a write after this many attempts (its `retry.maxAttempts`): the operation then needs a person. */
const WRITE_MAX_ATTEMPTS = 8;

/** What the CRM wants, as ids, ISO times and codes only. */
export interface WriteChange {
  contact_id?: string;
  doctor_id?: string;
  visit_type?: string;
  start?: string;
  end?: string;
  status_code?: string;
  /** the id Unite returned for an ACKNOWLEDGED create: from then on the create is reconciled by this id and never resent */
  appointment_id?: string;
  reconcile_misses?: number;
  retried?: boolean;
  /** unexpected failures counted by the operation itself (the queue's attempt number also counts reclaimed leases) */
  errors?: number;
}

export class OperationInFlight extends Error {
  constructor() {
    super('an operation on this appointment is still open');
    this.name = 'OperationInFlight';
  }
}

/** The person behind a booking, looked up when the write runs (never stored on the operation). */
export interface PatientRef {
  pin: string;
  name: string;
  mobile: string;
}

export interface WriteAttention {
  connectionId: string;
  locationId: string;
  kind: 'operation_conflict' | 'operation_unknown';
  appointmentId: string;
  bookingId: string;
}

export interface WriteDeps {
  clock: Clock;
  apiFor(conn: UniteConnectionRef, tenantId?: string): UniteApi | Promise<UniteApi>;
  /** the PIN, name and mobile for a Contact at a clinic; null when the person cannot be found (the write then needs a person) */
  patientOf(
    tx: TenantTx,
    contactId: string,
    clinicId: string,
    connectionId: string,
  ): Promise<PatientRef | null>;
  openAttention?: (tx: TenantTx, item: WriteAttention) => Promise<void>;
  /**
   * Called inside the transaction that marks an operation applied: the CRM booking follows the record Unite now holds
   * (the re-read), so the two calendars agree and the poll sees "unchanged". Never called for a write that needs a person.
   */
  mirror?: (
    tx: TenantTx,
    i: {
      connection: UniteConnectionRef;
      locationId: string;
      clinicId: string;
      timeZone: string;
      bookingId: string;
      record: UniteAppointment;
    },
  ) => Promise<void>;
  pacerGapMs?: number;
  /**
   * The live-write switch. FALSE until the owner has agreed a live write test with Unite (a create can make a duplicate
   * patient in the EMR, and no write has ever been sent to the sandbox). While false, a write that reaches the worker is
   * never sent: the operation goes to a person at once (`writes_not_enabled`) and the poll is not held up by it.
   */
  writesEnabled: boolean;
}

export const writeOrderingKey = (connectionId: string, appointmentKey: string): string =>
  `unite:appt:${connectionId}:${appointmentKey}`;

/**
 * Record a wanted write and enqueue it, in the caller's business transaction. `appointmentKey` is the Unite
 * appointment id, or `new:<booking id>` for a create. One active operation per appointment: a second one is refused.
 */
export async function requestExternalWrite(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  input: {
    connectionId: string;
    bookingId: string;
    appointmentKey: string;
    kind: ExternalWriteKind;
    change: WriteChange;
    correlationId?: string;
  },
): Promise<{ operationId: string }> {
  const active = await tx.db
    .selectFrom('platform.external_operation')
    .select('id')
    .where('unite_connection_id', '=', input.connectionId)
    // one active operation per appointment key AND per booking (a create keeps its `new:` key after it succeeds)
    .where((eb) =>
      eb.or([eb('appointment_key', '=', input.appointmentKey), eb('booking_id', '=', input.bookingId)]),
    )
    .where('state', 'in', ['pending', 'submitting', 'outcome_unknown'])
    .executeTakeFirst();
  if (active) throw new OperationInFlight();
  const correlationId = input.correlationId ?? uuidv7();
  const now = clock.now();
  const op = await tx.db
    .insertInto('platform.external_operation')
    .values({
      unite_connection_id: input.connectionId,
      booking_id: input.bookingId,
      appointment_key: input.appointmentKey,
      kind: input.kind,
      change: JSON.stringify(input.change) as never,
      correlation_id: correlationId,
      created_at: now,
      updated_at: now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await enqueue(tx, registry, clock, {
    kind: UNITE_WRITE_KIND,
    orderingKey: writeOrderingKey(input.connectionId, input.appointmentKey),
    dedupeKey: `${UNITE_WRITE_KIND}:${op.id}`,
    refType: 'external_operation',
    refId: op.id,
    correlationId,
  });
  return { operationId: op.id };
}

/**
 * True while the connection has a write that has not finished: the poll yields to it (PADR-047). With a Location, only
 * the writes of bookings at THAT Location count, so one clinic's write never stalls the polling of the others.
 */
export async function hasOpenWrite(
  tx: TenantTx,
  connectionId: string,
  locationId?: string,
): Promise<boolean> {
  let q = tx.db
    .selectFrom('platform.external_operation as o')
    .innerJoin('platform.booking as b', 'b.id', 'o.booking_id')
    .select('o.id')
    .where('o.unite_connection_id', '=', connectionId)
    .where('o.state', 'in', ['pending', 'submitting', 'outcome_unknown']);
  if (locationId) q = q.where('b.location_id', '=', locationId);
  return (await q.limit(1).executeTakeFirst()) !== undefined;
}

// ---- the work kind ---------------------------------------------------------------------------------------------

interface OpContext {
  op: {
    id: string;
    kind: ExternalWriteKind;
    state: string;
    attempts: number;
    appointmentKey: string;
    bookingId: string;
    change: WriteChange;
    freshFingerprint: string | null;
  };
  conn: UniteConnectionRef & { state: string; health: string };
  binding: { locationId: string; clinicId: string } | null;
  timeZone: string;
  link: {
    id: string;
    appointmentId: string;
    fingerprint: string;
    rawStart: string;
    rawEnd: string;
    doctorId: string | null;
  } | null;
  booking: { startsAt: Date; endsAt: Date };
}

async function loadOp(tx: TenantTx, opId: string): Promise<OpContext | null> {
  const r = await sql<{
    id: string;
    kind: ExternalWriteKind;
    state: string;
    attempts: number;
    appointment_key: string;
    booking_id: string;
    change: WriteChange;
    fresh_fingerprint: string | null;
    conn_id: string;
    environment: 'sandbox' | 'production';
    credential_ref: string;
    c_state: string;
    health: string;
    location_id: string;
    time_zone: string;
    clinic_id: string | null;
    link_id: string | null;
    appointment_id: string | null;
    fingerprint: string | null;
    raw_start: string | null;
    raw_end: string | null;
    doctor_id: string | null;
    starts_at: Date;
    ends_at: Date;
  }>`
    select o.id, o.kind, o.state, o.attempts, o.appointment_key, o.booking_id, o.change, o.fresh_fingerprint,
           c.id as conn_id, c.environment, c.credential_ref, c.state as c_state, c.health,
           b.location_id, loc.time_zone, b.starts_at, b.ends_at,
           (select x.external_clinic_id from platform.location_booking_connection x
             where x.location_id = b.location_id and x.unite_connection_id = c.id and x.state = 'active') as clinic_id,
           l.id as link_id, l.appointment_id, l.fingerprint, l.raw_start, l.raw_end, l.doctor_id
      from platform.external_operation o
      join platform.unite_connection c on c.id = o.unite_connection_id
      join platform.booking b on b.id = o.booking_id
      join platform.location loc on loc.tenant_id = b.tenant_id and loc.id = b.location_id
      left join platform.booking_external_link l on l.booking_id = o.booking_id and l.unite_connection_id = c.id
     where o.id = ${opId}`.execute(tx.db);
  const row = r.rows[0];
  if (!row) return null;
  return {
    op: {
      id: row.id,
      kind: row.kind,
      state: row.state,
      attempts: row.attempts,
      appointmentKey: row.appointment_key,
      bookingId: row.booking_id,
      change: row.change,
      freshFingerprint: row.fresh_fingerprint,
    },
    conn: {
      id: row.conn_id,
      environment: row.environment,
      credentialRef: row.credential_ref,
      state: row.c_state,
      health: row.health,
    },
    binding: row.clinic_id ? { locationId: row.location_id, clinicId: row.clinic_id } : null,
    timeZone: row.time_zone,
    link: row.link_id
      ? {
          id: row.link_id,
          appointmentId: row.appointment_id as string,
          fingerprint: row.fingerprint as string,
          rawStart: row.raw_start as string,
          rawEnd: row.raw_end as string,
          doctorId: row.doctor_id,
        }
      : null,
    booking: { startsAt: new Date(row.starts_at), endsAt: new Date(row.ends_at) },
  };
}

const localOf = (iso: string | undefined, zone: string): string | null => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = localParts(d, zone);
  return `${p.date} ${p.time}`;
};
/** The vendor's `dd-MM-yyyy HH:mm` (or the platform's own form, when no raw string was kept) as `YYYY-MM-DD HH:mm`. */
const digitsOf = (v: string): string => v.replace(/\D/g, '');
/**
 * Did Unite create the appointment we asked for? Clinic, doctor and start must match, and the person: the same PIN (a
 * mobile is compared only when both sides have one) or, when Unite made a new patient, the same mobile number. The
 * name is not compared at all (it is typed by the front desk).
 */
export function matchesCreated(
  a: UniteAppointment,
  clinicId: string,
  doctorId: string,
  startLocal: string,
  patient: { pin: string; mobile: string },
): boolean {
  if (a.ClinicId !== clinicId || a.DoctorId !== doctorId || a.StartTime !== startLocal) return false;
  // A CANCELLED appointment is never "the one we just created" by attributes: the search reads the cancelled list too,
  // and a patient who cancelled this very slot earlier would otherwise be matched to the old, cancelled appointment.
  // (An appointment whose id Unite acknowledged is found by that id, not by this match.)
  if (a.StatusCode === 'CVI') return false;
  // A create carries no PIN (Unite finds the patient by name and mobile, or makes a new one), so the match is the
  // person's PIN OR the same mobile number: a duplicate patient made by that create must still be found, or the one
  // retry after a lost answer would make a second duplicate.
  if (a.PatientPIN === patient.pin) {
    const theirs = digitsOf(a.PatientMobile);
    const ours = digitsOf(patient.mobile);
    return theirs === '' || ours === '' || theirs === ours;
  }
  const theirs = digitsOf(a.PatientMobile);
  return theirs !== '' && theirs === digitsOf(patient.mobile);
}

const rawToLocal = (raw: string): string | null => {
  const m = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}:\d{2})$/.exec(raw);
  if (m) return `${m[3]}-${m[2]}-${m[1]} ${m[4]}`;
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(raw) ? raw : null;
};
const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

type HandlerCtx = Parameters<WorkKind['handler']>[0];
const typedFailure = (e: unknown): 'timeout' | 'auth' | 'rejected' | null => {
  if (
    e instanceof UniteTimeoutError ||
    e instanceof UnitePartialResponseError ||
    e instanceof UniteShapeError
  )
    return 'timeout';
  if (e instanceof UniteAuthError) return 'auth';
  if (e instanceof UniteRequestError || e instanceof UniteOversizedError) return 'rejected';
  return null;
};

export function uniteWriteKind(deps: WriteDeps): WorkKind {
  return {
    name: UNITE_WRITE_KIND,
    // pool (a): external writes outrank everything else of the connection (PADR-022); one at a time per appointment
    pool: 'a',
    priority: 0,
    orderingKey: 'required',
    expiry: {
      kind: 'never',
      reason: 'an accepted change must reach Unite or be seen by a person: it is never dropped silently',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    // a failure that is not one of the typed ones is retried by the queue, but never blindly: every attempt starts by
    // reading the operation's state and reconciling before a resend
    retry: { maxAttempts: WRITE_MAX_ATTEMPTS, baseDelayMs: 5_000, maxDelayMs: 5 * 60_000 },
    leaseMs: 150_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: async (ctx): Promise<Outcome> => {
      const d = await ctx.details();
      if (d.refType !== 'external_operation' || !d.refId)
        return { status: 'dead', errorCode: 'bad_work_item' };
      const opId = d.refId;
      const c = await ctx.inTenant((tx) => loadOp(tx, opId));
      if (!c) return { status: 'dead', errorCode: 'operation_not_found' };
      if (['applied_in_external', 'needs_attention', 'abandoned'].includes(c.op.state))
        return { status: 'done' };
      if (!c.binding || c.conn.state !== 'active') {
        await ctx.inTenant((tx) =>
          setOp(tx, deps.clock, opId, { state: 'abandoned', error_code: 'unbound' }),
        );
        return { status: 'dropped', reason: 'unbound_or_disabled' };
      }
      // The switch is checked before any client is built: nothing is called, whatever the connection is.
      if (!deps.writesEnabled)
        return new Runner(ctx, deps, c, undefined as never).refuse('writes_not_enabled');
      const now = deps.clock.now();
      // writes pause with the connection; the pending operation is held, not lost (PADR-046 auth bullet)
      if (c.conn.health !== 'healthy')
        return { status: 'reschedule', notBefore: new Date(now.getTime() + HOLD_RETRY_MS) };
      let api: UniteApi;
      try {
        const got = deps.apiFor(c.conn, ctx.item.tenantId);
        // never `await` a client itself: a proxied one would be taken for a promise
        api = got instanceof Promise ? await got : got;
      } catch (e) {
        if (e instanceof UniteNotConfigured)
          return { status: 'reschedule', notBefore: new Date(now.getTime() + HOLD_RETRY_MS) };
        // building the client failed unexpectedly: the same give-up rule as for a failed call
        const early = new Runner(ctx, deps, c, undefined as never);
        if (await early.countError()) return early.giveUp('unexpected_error');
        throw e;
      }
      const run = new Runner(ctx, deps, c, api);
      try {
        return await run.execute();
      } catch (e) {
        if (e instanceof PacerBusy)
          return { status: 'reschedule', notBefore: new Date(deps.clock.now().getTime() + BUSY_RETRY_MS) };
        if (e instanceof FencedOut) throw e;
        const kind = typedFailure(e);
        if (kind === null) {
          // The queue retries an unexpected failure, and would dead-letter the item at the limit while the operation
          // stayed open (blocking the poll for ever, unseen). On the LAST attempt the operation goes to a person instead.
          if (await run.countError()) return run.giveUp('unexpected_error');
          throw e;
        }
        return run.failed(kind);
      }
    },
  };
}

async function setOp(
  tx: TenantTx,
  clock: Clock,
  opId: string,
  patch: {
    state?:
      | 'pending'
      | 'submitting'
      | 'applied_in_external'
      | 'outcome_unknown'
      | 'needs_attention'
      | 'abandoned';
    error_code?: string | null;
    change?: WriteChange;
    fresh_fingerprint?: string | null;
    bumpAttempts?: boolean;
  },
): Promise<boolean> {
  const now = clock.now();
  // A finished operation (applied, handed to a person, abandoned) is never overwritten by a late runner.
  const r = await tx.db
    .updateTable('platform.external_operation')
    .set({
      ...(patch.state ? { state: patch.state } : {}),
      ...(patch.error_code !== undefined ? { error_code: patch.error_code } : {}),
      ...(patch.change ? { change: JSON.stringify(patch.change) as never } : {}),
      ...(patch.fresh_fingerprint !== undefined ? { fresh_fingerprint: patch.fresh_fingerprint } : {}),
      ...(patch.bumpAttempts ? { last_attempt_at: now } : {}),
      updated_at: now,
    })
    .set((eb) => ({
      version: eb('version', '+', 1),
      ...(patch.bumpAttempts ? { attempts: eb('attempts', '+', 1) } : {}),
    }))
    .where('id', '=', opId)
    .where('state', 'in', ['pending', 'submitting', 'outcome_unknown'])
    .executeTakeFirst();
  return Number(r.numUpdatedRows) > 0;
}

class Runner {
  readonly #ctx: HandlerCtx;
  readonly #deps: WriteDeps;
  readonly #c: OpContext;
  readonly #api: UniteApi;
  readonly #pace: Pace = { nextAt: 0 };
  /** a write call returned or timed out: from then on it may have landed */
  #writeDone = false;

  constructor(ctx: HandlerCtx, deps: WriteDeps, c: OpContext, api: UniteApi) {
    this.#ctx = ctx;
    this.#deps = deps;
    this.#c = c;
    this.#api = api;
  }

  get #clinic(): string {
    return (this.#c.binding as { clinicId: string }).clinicId;
  }
  get #clock(): Clock {
    return this.#deps.clock;
  }
  /** Every transaction of the runner is fenced by the claim: a runner that lost it (timeout, reclaimed lease) stops. */
  #in<T>(fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    if (this.#ctx.signal.aborted) throw new FencedOut(this.#ctx.item.id, this.#ctx.item.attempt);
    return this.#ctx.inTenant(async (tx) => {
      if (!(await this.#ctx.stillClaimedIn(tx)))
        throw new FencedOut(this.#ctx.item.id, this.#ctx.item.attempt);
      return fn(tx);
    });
  }

  /** A paced WRITE call: remembers that it may have landed (success or timeout), so a later auth failure is not "nothing sent". */
  async #send<T>(call: () => Promise<T>): Promise<T> {
    try {
      const r = await paced(this.#ctx, this.#deps, this.#c.conn.id, this.#pace, call);
      this.#writeDone = true;
      return r;
    } catch (e) {
      if (typedFailure(e) === 'timeout') this.#writeDone = true;
      throw e;
    }
  }

  /** A typed failure that reached the top: before any send the operation is retried; an unknown outcome reconciles. */
  async failed(kind: 'timeout' | 'auth' | 'rejected'): Promise<Outcome> {
    const now = this.#clock.now();
    if (kind === 'auth') {
      // The connection becomes unhealthy and the write waits. Only a refused FIRST attempt is "nothing was applied": if
      // a write was sent (or the operation was already past `pending`) the outcome is unknown and is reconciled, so an
      // acknowledged create is never sent a second time.
      const sent = this.#writeDone || this.#c.op.state !== 'pending';
      await this.#in(async (tx) => {
        await setOp(tx, this.#clock, this.#c.op.id, {
          state: sent ? 'outcome_unknown' : 'pending',
          error_code: 'auth',
        });
        await sql`update platform.unite_connection set health = 'unhealthy', consecutive_failures = consecutive_failures + 1,
                    last_failure_at = ${now}, version = version + 1, updated_at = ${now} where id = ${this.#c.conn.id}`.execute(
          tx.db,
        );
      });
      return { status: 'reschedule', notBefore: new Date(now.getTime() + HOLD_RETRY_MS) };
    }
    if (kind === 'rejected') return this.#needsAttention('rejected', 'operation_conflict');
    // timeout: the write may have landed
    await this.#in((tx) =>
      setOp(tx, this.#clock, this.#c.op.id, { state: 'outcome_unknown', error_code: 'timeout' }),
    );
    return { status: 'reschedule', notBefore: new Date(now.getTime() + RECONCILE_EVERY_MS) };
  }

  /**
   * Counts one unexpected failure on the operation itself (a reclaimed lease also raises the queue's attempt number, an
   * error count does not). True when the operation should now go to a person: the count or the queue's attempt is at its limit.
   */
  async countError(): Promise<boolean> {
    const n = await this.#in(async (tx) => {
      const r = await sql<{ n: number }>`update platform.external_operation
          set change = change || jsonb_build_object('errors', coalesce((change->>'errors')::int, 0) + 1),
              updated_at = ${this.#clock.now()}, version = version + 1
        where id = ${this.#c.op.id} and state in ('pending', 'submitting', 'outcome_unknown')
        returning (change->>'errors')::int as n`.execute(tx.db);
      return r.rows[0]?.n ?? WRITE_MAX_ATTEMPTS;
    });
    return n >= WRITE_MAX_ATTEMPTS - 1 || this.#ctx.item.attempt >= WRITE_MAX_ATTEMPTS;
  }

  /**
   * A write that must not be sent (the live-write switch is off): a person sees it, nothing reaches Unite. An operation
   * that is already past `pending` may have landed, so it is filed as an unknown outcome, not as a conflict.
   */
  refuse(code: string): Promise<Outcome> {
    return this.#needsAttention(
      code,
      this.#c.op.state === 'pending' ? 'operation_conflict' : 'operation_unknown',
    );
  }

  /** The queue's last attempt failed unexpectedly: the operation needs a person, and the poll is released. */
  giveUp(code: string): Promise<Outcome> {
    return this.#needsAttention(code, 'operation_unknown');
  }

  async #needsAttention(code: string, kind: 'operation_conflict' | 'operation_unknown'): Promise<Outcome> {
    await this.#in(async (tx) => {
      if (!(await setOp(tx, this.#clock, this.#c.op.id, { state: 'needs_attention', error_code: code })))
        return;
      await this.#deps.openAttention?.(tx, {
        connectionId: this.#c.conn.id,
        locationId: (this.#c.binding as { locationId: string }).locationId,
        kind,
        appointmentId: this.#c.link?.appointmentId ?? this.#c.op.appointmentKey,
        bookingId: this.#c.op.bookingId,
      });
    });
    return { status: 'done' };
  }

  async #read(aroundLocal: string): Promise<UniteAppointment[]> {
    const day = aroundLocal.slice(0, 10);
    // both lists: an appointment cancelled meanwhile is in the cancelled list only, and "gone" must mean gone from both
    return readBothLists(
      this.#api,
      this.#clinic,
      `${addDays(day, -1)} 00:00`,
      `${addDays(day, 1)} 23:59`,
      (read) => paced(this.#ctx, this.#deps, this.#c.conn.id, this.#pace, read),
    );
  }

  /** Fresh read of ONE appointment (there is no get-by-id: a window around its day). */
  async #fresh(appointmentId: string, around: string | string[]): Promise<UniteAppointment | undefined> {
    // a move of more than a day: the appointment may be on its old day or its new one, so both are read
    const days = [...new Set((Array.isArray(around) ? around : [around]).map((a) => a.slice(0, 10)))];
    for (const day of days) {
      const found = (await this.#read(`${day} 00:00`)).find((a) => a.AppointmentId === appointmentId);
      if (found) return found;
    }
    return undefined;
  }

  async execute(): Promise<Outcome> {
    switch (this.#c.op.kind) {
      case 'create':
        return this.#create();
      case 'reschedule':
        return this.#reschedule();
      case 'cancel':
        return this.#statusChange('CVI');
      case 'status_update':
        return this.#statusChange(this.#c.op.change.status_code ?? '');
    }
  }

  /** Mark applied and bring the link to the re-read record, so the next poll sees "unchanged". */
  async #applied(rec: UniteAppointment): Promise<Outcome> {
    const now = this.#clock.now();
    await this.#in(async (tx) => {
      if (this.#c.link) {
        await tx.db
          .updateTable('platform.booking_external_link')
          .set({
            doctor_id: rec.DoctorId,
            raw_start: rec.RawStartTime ?? rec.StartTime,
            raw_end: rec.RawEndTime ?? rec.EndTime,
            raw_status: rec.StatusCode,
            fingerprint: fingerprint(rec),
            sync_state: 'in_sync',
            last_seen_at: now,
            updated_at: now,
          })
          .set((eb) => ({ version: eb('version', '+', 1) }))
          .where('id', '=', this.#c.link.id)
          .execute();
      } else {
        await tx.db
          .insertInto('platform.booking_external_link')
          .values({
            booking_id: this.#c.op.bookingId,
            unite_connection_id: this.#c.conn.id,
            clinic_id: this.#clinic,
            appointment_id: rec.AppointmentId,
            doctor_id: rec.DoctorId,
            visit_type_raw: rec.VisitType.slice(0, 200),
            raw_start: rec.RawStartTime ?? rec.StartTime,
            raw_end: rec.RawEndTime ?? rec.EndTime,
            raw_status: rec.StatusCode,
            fingerprint: fingerprint(rec),
            first_seen_at: now,
            last_seen_at: now,
          })
          .execute();
      }
      await this.#deps.mirror?.(tx, {
        connection: {
          id: this.#c.conn.id,
          environment: this.#c.conn.environment,
          credentialRef: this.#c.conn.credentialRef,
        },
        locationId: (this.#c.binding as { locationId: string }).locationId,
        clinicId: this.#clinic,
        timeZone: this.#c.timeZone,
        bookingId: this.#c.op.bookingId,
        record: rec,
      });
      // fenced by the claim: a lost claim rolls this back and the operation is read again by whoever holds it now
      if (!(await this.#ctx.stillClaimedIn(tx)))
        throw new FencedOut(this.#ctx.item.id, this.#ctx.item.attempt);
      // a finished operation is not applied again (and the mirror above rolls back with it)
      if (!(await setOp(tx, this.#clock, this.#c.op.id, { state: 'applied_in_external', error_code: null })))
        throw new FencedOut(this.#ctx.item.id, this.#ctx.item.attempt);
    });
    return { status: 'done' };
  }

  // ---- create ------------------------------------------------------------------------------------------------

  async #create(): Promise<Outcome> {
    const { op } = this.#c;
    const ch = op.change;
    const zone = this.#c.timeZone;
    const startLocal = localOf(ch.start ?? this.#c.booking.startsAt.toISOString(), zone);
    const endLocal = localOf(ch.end ?? this.#c.booking.endsAt.toISOString(), zone);
    if (!startLocal || !endLocal || !ch.contact_id || !ch.doctor_id)
      return this.#needsAttention('bad_change', 'operation_conflict');
    const patient = await this.#in((tx) =>
      this.#deps.patientOf(tx, ch.contact_id as string, this.#clinic, this.#c.conn.id),
    );
    if (!patient) return this.#needsAttention('patient_not_found', 'operation_conflict');

    // a reclaimed `submitting` item, or an unknown outcome: reconcile BEFORE any resend (PADR-005, 047)
    if (op.state === 'submitting' || op.state === 'outcome_unknown') {
      const window = await this.#read(startLocal);
      // an ACKNOWLEDGED create (Unite returned an id) is looked for by that id, and is never resent: it exists
      const found = ch.appointment_id
        ? window.find((a) => a.AppointmentId === ch.appointment_id)
        : window.find((a) => matchesCreated(a, this.#clinic, ch.doctor_id as string, startLocal, patient));
      if (found) return this.#applied(found);
      const misses = (ch.reconcile_misses ?? 0) + 1;
      if (misses < RECONCILE_MISSES_BEFORE_RETRY) {
        await this.#in((tx) =>
          setOp(tx, this.#clock, op.id, {
            state: 'outcome_unknown',
            change: { ...ch, reconcile_misses: misses },
          }),
        );
        return {
          status: 'reschedule',
          notBefore: new Date(this.#clock.now().getTime() + RECONCILE_EVERY_MS),
        };
      }
      // acknowledged but never visible, or already retried once: a person decides; NOTHING is sent again
      if (ch.appointment_id || ch.retried)
        return this.#needsAttention('outcome_unknown', 'operation_unknown');
      // not acknowledged and not found after two searches: ONE retry, and only one
      await this.#in((tx) =>
        setOp(tx, this.#clock, op.id, {
          state: 'pending',
          change: { ...ch, reconcile_misses: misses, retried: true },
        }),
      );
      return { status: 'reschedule', notBefore: this.#clock.now() };
    }

    // `submitting` is committed before the call
    const marked = await this.#in(async (tx) => {
      const r = await tx.db
        .updateTable('platform.external_operation')
        .set({ state: 'submitting', last_attempt_at: this.#clock.now(), updated_at: this.#clock.now() })
        .set((eb) => ({ attempts: eb('attempts', '+', 1), version: eb('version', '+', 1) }))
        .where('id', '=', op.id)
        .where('state', '=', 'pending')
        .executeTakeFirst();
      return Number(r.numUpdatedRows) > 0;
    });
    if (!marked) return { status: 'done' };
    let id: string;
    try {
      id = await this.#send(() =>
        this.#api.createAppointment(this.#clinic, {
          ClinicId: this.#clinic,
          DoctorId: ch.doctor_id as string,
          PatientPIN: patient.pin,
          PatientName: patient.name,
          PatientMobile: patient.mobile,
          StartTime: startLocal,
          EndTime: endLocal,
          StatusCode: 'AAC',
          VisitType: ch.visit_type ?? '',
        }),
      );
    } catch (e) {
      // the pacer was busy: the call was never made, so this is not an unknown outcome; try again as a fresh attempt
      if (e instanceof PacerBusy) await this.#in((tx) => setOp(tx, this.#clock, op.id, { state: 'pending' }));
      throw e;
    }
    // Unite accepted it: keep the id AT ONCE. From here on a lost read-back can only mean "not visible yet", never
    // "not created", so the create is reconciled by this id and is never sent again.
    await this.#in((tx) => setOp(tx, this.#clock, op.id, { change: { ...ch, appointment_id: id } }));
    // the answer is not enough (it carries no PIN): the patient is told only when a re-read confirms it
    const rec = await this.#fresh(id, startLocal);
    if (!rec) {
      await this.#in((tx) =>
        setOp(tx, this.#clock, op.id, { state: 'outcome_unknown', error_code: 'not_visible_yet' }),
      );
      return { status: 'reschedule', notBefore: new Date(this.#clock.now().getTime() + RECONCILE_EVERY_MS) };
    }
    return this.#applied(rec);
  }

  // ---- reschedule and status ---------------------------------------------------------------------------------

  /** The three-outcome rule after a write (or a timeout): landed, not applied, or something else changed. */
  async #judge(
    id: string,
    aroundLocal: string | string[],
    before: UniteAppointment,
    landed: (a: UniteAppointment) => boolean,
    afterTimeout: boolean,
  ): Promise<Outcome> {
    const now = await this.#fresh(id, aroundLocal);
    if (!now) return this.#needsAttention('gone_after_write', 'operation_conflict');
    if (landed(now)) return this.#applied(now);
    if (fingerprint(now) === fingerprint(before)) {
      // the old values: the write was not applied. A retry is safe (the fresh read is repeated first); once only.
      if (afterTimeout && !this.#c.op.change.retried) {
        await this.#in((tx) =>
          setOp(tx, this.#clock, this.#c.op.id, {
            state: 'pending',
            change: { ...this.#c.op.change, retried: true },
          }),
        );
        return { status: 'reschedule', notBefore: this.#clock.now() };
      }
      return this.#needsAttention('not_applied', 'operation_unknown');
    }
    // something else: a front-desk edit landed between our read and our write
    return this.#needsAttention('concurrent_edit', 'operation_conflict');
  }

  async #reschedule(): Promise<Outcome> {
    const { op, link } = this.#c;
    const ch = op.change;
    if (!link) return this.#needsAttention('no_link', 'operation_conflict');
    const startLocal = localOf(ch.start, this.#c.timeZone);
    const endLocal = localOf(ch.end, this.#c.timeZone);
    if (!startLocal || !endLocal) return this.#needsAttention('bad_change', 'operation_conflict');
    // the old day (where the CRM last saw it) and the new one: a move of more than a day lands on the new day
    const aroundLocal = [rawToLocal(link.rawStart) ?? startLocal, startLocal];
    const before = await this.#fresh(link.appointmentId, aroundLocal);
    if (!before) return this.#needsAttention('gone', 'operation_conflict');
    const doctor = ch.doctor_id ?? before.DoctorId;
    const wanted = (a: UniteAppointment) =>
      a.StartTime === startLocal && a.EndTime === endLocal && a.DoctorId === doctor;
    if (op.state === 'outcome_unknown' || op.state === 'submitting')
      return this.#judge(link.appointmentId, aroundLocal, before, wanted, true);
    // a front-desk edit since the CRM last saw it: nothing is sent, a person decides (PADR-047)
    if (fingerprint(before) !== link.fingerprint)
      return this.#needsAttention('concurrent_edit', 'operation_conflict');
    if (wanted(before)) return this.#applied(before);
    // an operation that finished meanwhile (a person decided, another runner applied it) is never written
    const marked = await this.#in((tx) =>
      setOp(tx, this.#clock, op.id, {
        state: 'submitting',
        bumpAttempts: true,
        fresh_fingerprint: fingerprint(before),
      }),
    );
    if (!marked) return { status: 'done' };
    try {
      await this.#send(() =>
        // the full triple, so the vendor's partial and full update behaviours (they contradict each other) both work
        this.#api.rescheduleAppointment(
          link.appointmentId,
          {
            StartTime: startLocal,
            EndTime: endLocal,
            DoctorId: doctor,
          },
          before,
        ),
      );
    } catch (e) {
      if (typedFailure(e) !== 'timeout') throw e;
      return this.#judge(link.appointmentId, aroundLocal, before, wanted, true);
    }
    return this.#judge(link.appointmentId, aroundLocal, before, wanted, false);
  }

  async #statusChange(target: string): Promise<Outcome> {
    const { op, link } = this.#c;
    if (!link || target.length === 0)
      return this.#needsAttention(link ? 'bad_change' : 'no_link', 'operation_conflict');
    const aroundLocal =
      rawToLocal(link.rawStart) ??
      (localOf(this.#c.booking.startsAt.toISOString(), this.#c.timeZone) as string);
    const before = await this.#fresh(link.appointmentId, aroundLocal);
    // gone, or already attended: a cancel is NOT sent (PADR-047); a person decides
    if (!before) return this.#needsAttention('gone', 'operation_conflict');
    if (target === 'CVI' && before.StatusCode === 'APH')
      return this.#needsAttention('already_attended', 'operation_conflict');
    if (before.StatusCode === target) return this.#applied(before);
    const landed = (a: UniteAppointment) => a.StatusCode === target;
    if (op.state === 'outcome_unknown' || op.state === 'submitting')
      return this.#judge(link.appointmentId, aroundLocal, before, landed, true);
    // an operation that finished meanwhile (a person decided, another runner applied it) is never written
    const marked = await this.#in((tx) =>
      setOp(tx, this.#clock, op.id, {
        state: 'submitting',
        bumpAttempts: true,
        fresh_fingerprint: fingerprint(before),
      }),
    );
    if (!marked) return { status: 'done' };
    try {
      await this.#send(() => this.#api.updateAppointmentStatus(link.appointmentId, target));
    } catch (e) {
      if (typedFailure(e) !== 'timeout') throw e;
      return this.#judge(link.appointmentId, aroundLocal, before, landed, true);
    }
    return this.#judge(link.appointmentId, aroundLocal, before, landed, false);
  }
}
