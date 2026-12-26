// The Unite sync applier (PADR-046, 027, 037, 079; M3-07): turns what a complete snapshot changed into Scheduling
// writes, in the poll's own transaction. It is the ONLY importer of `src/platform/booking/external.ts` (the sync entry
// that skips the 422 rule and the occupancy rows; the scan in test/unite-sync.test.ts, "the sync entry has one door", fails on any other).
//
//   added      a new Unite appointment becomes a Booking with one attendee and one resource, linked to a Contact by
//              the PIN (never created from a phone match), with its External Reference and link row;
//   changed    time, doctor, VisitType or status moved in Unite: the booking follows (the external system wins on
//              what it owns); an unknown status code keeps the last status and goes to the attention sink;
//   unchanged  only `last_seen_at` moves, and a link that had gone missing is restored to `in_sync`;
//   missing    nothing here: an absence never cancels anything (PADR-046); M3-08 holds, confirms and queues it.
//
// First load (`input.firstLoad`): change entries with origin `import` and NO business events, so no confirmation or
// reminder trigger fires for appointments that already existed (PADR-079). Later polls use origin `sync` with events.
// The read before a restored clinic reopens (`input.restore`, M12-02b): origin `restore`, no events, no automatic link between a
// cancelled and a new visit (everything it finds is found at once, so "within 30 minutes" says nothing: staff decide).
// Nothing here logs: the audit rows and change entries carry ids, versions and codes only.
import { audit } from '../../platform/audit/index.ts';
import { linkRebooking } from '../../platform/booking/commands.ts';
import { erasedVisitTypeTexts, isErasedVisitType } from '../../platform/booking/erasure.ts';
import {
  createExternalBooking,
  type ExternalAttendeeStatus,
  type ExternalBookingState,
  type ExternalBookingStatus,
  updateExternalBooking,
} from '../../platform/booking/external.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { uuidv7 } from '../../platform/ids.ts';
import { enqueueRollupRebuild } from '../../platform/reporting/index.ts';
import { ErasureKeyMissing, type FingerprintKeys, isErasedValue } from '../../platform/retention/index.ts';
import {
  type ApplyInput,
  comparableMobile,
  fingerprint,
  mapUniteStatus,
  parseZonedTime,
  type StoredLink,
  type SyncApplier,
  UNASSIGNED_DOCTOR,
  type UniteAlerts,
  type UniteAppointment,
  type WriteDeps,
} from '../../platform/unite/index.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import {
  addContactPoint,
  addExternalRef,
  type ContactCtx,
  createContact,
  findContactByExternalRef,
} from '../contact/index.ts';
import { type InquiryCtx, linkAttendee } from '../inquiry/index.ts';
import { createResource, type SchedulingCtx } from '../scheduling/index.ts';
import { openAttention, resolveAttentionFor } from './attention.ts';
import { openInquiryOfAttendee } from './rebook.ts';

export const UNITE_PIN_KIND = 'unite_pin';
/** The status code of a cancelled appointment (PADR-027); the vendor's cancelled list holds only these. */
const CANCELLED_CODE = 'CVI';
/** A new appointment this soon after a cancellation we detected may be the same visit moved (PADR-046). */
export const REBOOK_WINDOW_MS = 30 * 60_000;

/** Something a person must look at (M3-08 makes these a queue). Ids and codes only. */
export interface AttentionItem {
  kind:
    | 'unknown_status'
    | 'bad_time'
    | 'no_pin'
    | 'erased_patient'
    | 'reopened'
    | 'attendance_reverted'
    | 'missing'
    | 'needs_attention'
    | 'possible_rebooking';
  connectionId: string;
  locationId: string;
  appointmentId: string;
  bookingId?: string;
  relatedBookingId?: string;
  dueAt?: Date;
}

export interface UniteSyncDeps {
  clock: Clock;
  registry: WorkRegistry;
  bus: EventBus;
  /** M3-08: where attention items go; the default drops them (nothing is lost: the link row keeps the raw state) */
  onAttention?: (tx: TenantTx, item: AttentionItem) => Promise<void>;
  /**
   * The erasure fingerprint keys (PADR-041/042): an unmatched appointment whose phone an erasure fingerprinted creates
   * nothing. Left out (no root key configured) in a clinic that erased somebody, such an appointment is left out and `unchecked`
   * says so: it has no link, so every poll meets it again. Known patients go on: a cancelled visit must not be reminded.
   */
  keys?: FingerprintKeys | undefined;
  unchecked?: UniteAlerts['erasureUnchecked'];
  /**
   * The workflow engine's `followBooking` (M12-02b): with origin `restore` there is no event, so the runs that already wait about a
   * changed visit are moved to its new time here. Left out, such an apply fails (nothing is written): a reminder left at
   * the old time of a visit moved earlier would come too late.
   */
  followBooking?: ((tx: TenantTx, bookingId: string, correlationId: string) => Promise<void>) | undefined;
  /**
   * Sets up the reminders of visits that a quiet poll after a reopening has just made (M12-02c; `remindNew` in
   * src/app/restore-reminders.ts), and answers for which of them every reminder now waits. Left out, staff are told of every one.
   */
  remindNew?:
    | ((tx: TenantTx, bookingIds: readonly string[], correlationId: string) => Promise<ReadonlySet<string>>)
    | undefined;
}

const mapStatus = (
  code: string,
): { attendee: ExternalAttendeeStatus; booking: ExternalBookingStatus; known: boolean } => {
  const m = mapUniteStatus(code);
  if (!m.known) return { attendee: 'booked', booking: 'booked', known: false };
  return { attendee: m.mapped.attendee, booking: m.mapped.booking, known: true };
};

/** The hook the Unite write kind calls inside the transaction that marks an operation applied (see `Applier.mirror`). */
export function mirrorAppliedWrite(deps: UniteSyncDeps): NonNullable<WriteDeps['mirror']> {
  return async (tx, i) => {
    await new Applier(tx, deps, {
      connection: i.connection,
      locationId: i.locationId,
      timeZone: i.timeZone,
      clinicId: i.clinicId,
      window: 'near',
      firstLoad: false,
      now: deps.clock.now(),
      change: { added: [], changed: [], unchanged: [], missing: [] },
    }).mirror(i.bookingId, i.record);
  };
}

export function createUniteSyncApplier(deps: UniteSyncDeps): SyncApplier {
  return {
    async apply(tx, input) {
      await new Applier(tx, deps, input).run();
    },
  };
}

class Applier {
  readonly #tx: TenantTx;
  readonly #deps: UniteSyncDeps;
  readonly #in: ApplyInput;
  readonly #correlationId: string;
  readonly #origin: 'import' | 'sync' | 'restore';
  readonly #doctors = new Map<string, string>();
  readonly #visitTypes = new Map<string, string | null>();
  #fallbackServiceId = '';
  /** the bookings this run made or changed */
  readonly #written: { id: string; appointmentId: string; what: 'new' | 'changed' }[] = [];
  /** new appointments left out: no key to tell whether the person was erased */
  #unchecked = 0;

  constructor(tx: TenantTx, deps: UniteSyncDeps, input: ApplyInput) {
    this.#tx = tx;
    this.#deps = deps;
    this.#in = input;
    this.#correlationId = input.restore?.correlationId ?? uuidv7();
    this.#origin = input.restore ? 'restore' : input.firstLoad ? 'import' : 'sync';
  }

  get #events() {
    return this.#origin === 'sync'
      ? { bus: this.#deps.bus, origin: 'sync' as const, correlationId: this.#correlationId }
      : undefined;
  }

  /** for the attention queue: its feed entries carry `restore` when the restore's read writes them */
  get #attentionDeps() {
    return {
      clock: this.#deps.clock,
      registry: this.#deps.registry,
      origin: this.#origin === 'restore' ? ('restore' as const) : ('sync' as const),
    };
  }

  async #loadMaps(): Promise<void> {
    const { connection } = this.#in;
    const conn = await this.#tx.db
      .selectFrom('platform.unite_connection')
      .select('fallback_service_id')
      .where('id', '=', connection.id)
      .executeTakeFirstOrThrow();
    // a connection without its fallback service is a setup error, not "nothing to do" (PADR-019)
    if (!conn.fallback_service_id) throw new Error('unite connection has no fallback service');
    this.#fallbackServiceId = conn.fallback_service_id;
    for (const d of await this.#tx.db
      .selectFrom('platform.unite_doctor_map')
      .select(['doctor_id', 'resource_id'])
      .where('unite_connection_id', '=', connection.id)
      .execute())
      this.#doctors.set(d.doctor_id, d.resource_id);
    // M12-06b-F1: a row an erasure emptied is never found by its plain text (a Unite text may look like it)
    for (const v of await this.#tx.db
      .selectFrom('platform.unite_visit_type_map')
      .select(['raw_value', 'service_id'])
      .where('unite_connection_id', '=', connection.id)
      .execute())
      if (!isErasedVisitType(v.raw_value)) this.#visitTypes.set(v.raw_value, v.service_id);
  }

  /**
   * A write from the CRM that Unite has CONFIRMED (the re-read shows it): the CRM booking follows the record Unite
   * now holds, through the same path a poll uses (one event, origin sync, no change when nothing differs). A write that
   * needs a person never reaches this: the booking is left as it was until the person decides.
   */
  async mirror(bookingId: string, record: UniteAppointment): Promise<void> {
    await this.#loadMaps();
    const l = await this.#tx.db
      .selectFrom('platform.booking_external_link')
      .select(['id', 'booking_id', 'appointment_id', 'clinic_id', 'fingerprint', 'raw_status', 'sync_state'])
      .where('booking_id', '=', bookingId)
      .executeTakeFirst();
    if (!l) return;
    await this.#change(
      {
        linkId: l.id,
        bookingId: l.booking_id,
        appointmentId: l.appointment_id,
        clinicId: l.clinic_id,
        fingerprint: l.fingerprint,
        rawStatus: l.raw_status,
        syncState: l.sync_state,
      },
      record,
    );
  }

  async run(): Promise<void> {
    const { change } = this.#in;
    const { connection } = this.#in;
    await this.#loadMaps();

    // changes first: a cancellation seen in this snapshot is what a new appointment of the same person may be linked to
    for (const c of change.changed) await this.#change(c.link, c.current);
    for (const appt of change.added) await this.#add(appt);
    if (this.#unchecked > 0)
      this.#deps.unchecked?.({
        tenantId: this.#tx.tenantId,
        connectionId: connection.id,
        count: this.#unchecked,
      });

    const touched = change.unchanged.map((u) => u.link.linkId);
    if (touched.length > 0)
      await sql`update platform.booking_external_link
                   set last_seen_at = ${this.#in.now}, sync_state = 'in_sync',
                       version = case when sync_state = 'in_sync' then version else version + 1 end
                 where id = any(${touched}::uuid[])`.execute(this.#tx.db);
    // an appointment that was missing and is here again: its open items end by themselves
    const back = [...change.unchanged.map((u) => u.link), ...change.changed.map((c) => c.link)].filter(
      (l) => l.syncState !== 'in_sync',
    );
    await resolveAttentionFor(
      this.#tx,
      this.#attentionDeps,
      {
        connectionId: connection.id,
        appointmentIds: back.map((l) => l.appointmentId),
        kinds: ['missing', 'needs_attention'],
      },
      'restored',
      this.#correlationId,
    );

    for (const l of change.missing) await this.#missing(l);
    if (this.#in.restore) await this.#followWithoutEvents();
  }

  /** What the events would have done besides messages: waiting runs follow a changed visit, and the reports are rebuilt. */
  async #followWithoutEvents(): Promise<void> {
    const { added, changed } = this.#in.change;
    if (added.length + changed.length === 0) return;
    const follow = this.#deps.followBooking;
    if (!follow) throw new Error('unite applier: followBooking is needed for an apply with origin restore');
    for (const w of this.#written.filter((x) => x.what === 'changed').sort((a, b) => (a.id < b.id ? -1 : 1)))
      await follow(this.#tx, w.id, this.#correlationId);
    if (this.#in.restore?.tellStaff) {
      const made = this.#written.filter((x) => x.what === 'new').map((x) => x.id);
      const reminded = made.length > 0 && (await this.#deps.remindNew?.(this.#tx, made, this.#correlationId));
      for (const w of this.#written)
        if (w.what === 'changed' || !reminded || !reminded.has(w.id)) await this.#tellStaff(w);
    }
    await enqueueRollupRebuild(this.#tx, this.#deps.registry, this.#deps.clock, 'all', this.#correlationId);
  }

  /**
   * A quiet poll after a reopening: nobody was told of this change, or a reminder of this new visit cannot be set up. The kind is the
   * existing one for "here and in Unite are not the same, look at it" (it holds no reminder back and cancels nothing);
   * `after_restore` in its audit row is what the queue shows staff.
   */
  async #tellStaff(w: { id: string; appointmentId: string; what: 'new' | 'changed' }): Promise<void> {
    await openAttention(
      this.#tx,
      this.#attentionDeps,
      {
        connectionId: this.#in.connection.id,
        locationId: this.#in.locationId,
        kind: 'operation_conflict',
        appointmentId: w.appointmentId,
        bookingId: w.id,
      },
      this.#correlationId,
      w.what,
    );
  }

  /**
   * An appointment the snapshot lacks (PADR-046): nothing is cancelled, ever. The first absence marks the link
   * `missing_in_external` and opens a "missing" item that holds its reminders (a person decides); a later absence in a
   * WIDE window (nightly or the sweep) confirms it as needs-attention. If it comes back, the items end by themselves.
   */
  async #missing(l: StoredLink): Promise<void> {
    const base = {
      connectionId: this.#in.connection.id,
      locationId: this.#in.locationId,
      appointmentId: l.appointmentId,
      bookingId: l.bookingId,
    };
    if (l.syncState === 'in_sync') {
      await this.#tx.db
        .updateTable('platform.booking_external_link')
        .set({ sync_state: 'missing_in_external', updated_at: this.#in.now })
        .set((eb) => ({ version: eb('version', '+', 1) }))
        .where('id', '=', l.linkId)
        .execute();
      // a person must look before the reminder would go out: due an hour before the visit, or at once if that has passed
      const b = await this.#tx.db
        .selectFrom('platform.booking')
        .select('starts_at')
        .where('id', '=', l.bookingId)
        .executeTakeFirstOrThrow();
      const due = new Date(Math.max(this.#in.now.getTime(), new Date(b.starts_at).getTime() - 60 * 60_000));
      await openAttention(
        this.#tx,
        this.#attentionDeps,
        { ...base, kind: 'missing', dueAt: due },
        this.#correlationId,
      );
      await audit(this.#tx, {
        actorType: 'system',
        actorId: null,
        action: 'unite.sync.appointment.missing',
        entityType: 'booking',
        entityId: l.bookingId,
        correlationId: this.#correlationId,
        data: {},
      });
    } else if (
      // the restore's read may run twice within minutes: that is no second absence
      !this.#in.restore &&
      l.syncState === 'missing_in_external' &&
      (this.#in.window === 'nightly' || this.#in.window === 'sweep')
    ) {
      await this.#tx.db
        .updateTable('platform.booking_external_link')
        .set({ sync_state: 'needs_attention', updated_at: this.#in.now })
        .set((eb) => ({ version: eb('version', '+', 1) }))
        .where('id', '=', l.linkId)
        .execute();
      await openAttention(
        this.#tx,
        this.#attentionDeps,
        { ...base, kind: 'needs_attention' },
        this.#correlationId,
      );
    }
  }

  // ---- mapping -----------------------------------------------------------------------------------------------

  #times(a: UniteAppointment): { startsAt: Date; endsAt: Date } | null {
    const startsAt = parseZonedTime(a.StartTime, this.#in.timeZone);
    const endsAt = parseZonedTime(a.EndTime, this.#in.timeZone);
    // an end that is not after the start cannot be a booking: it is looked at, never guessed
    return startsAt && endsAt && endsAt > startsAt ? { startsAt, endsAt } : null;
  }

  async #attention(
    kind: AttentionItem['kind'],
    a: UniteAppointment,
    bookingId?: string,
    extra: Pick<AttentionItem, 'relatedBookingId' | 'dueAt'> = {},
  ): Promise<void> {
    const item: AttentionItem = {
      kind,
      connectionId: this.#in.connection.id,
      locationId: this.#in.locationId,
      appointmentId: a.AppointmentId,
      ...(bookingId ? { bookingId } : {}),
      ...extra,
    };
    await openAttention(this.#tx, this.#attentionDeps, item, this.#correlationId);
    await this.#deps.onAttention?.(this.#tx, item);
  }

  /** The doctor's resource: created the first time the doctor is seen (key: connection + DoctorId). */
  async #resourceFor(doctorId: string): Promise<string> {
    const known = this.#doctors.get(doctorId);
    if (known) return known;
    const sctx: SchedulingCtx = {
      tx: this.#tx,
      clock: this.#deps.clock,
      registry: this.#deps.registry,
      actor: { actorType: 'system', actorId: null, correlationId: this.#correlationId },
      origin: this.#origin,
    };
    // booking_resource names are unique per tenant: check first, a unique violation would abort the transaction
    const base = (doctorId === UNASSIGNED_DOCTOR ? 'Doctor not assigned' : `Doctor ${doctorId}`).slice(
      0,
      190,
    );
    const taken = await this.#tx.db
      .selectFrom('platform.bookable_resource')
      .select('id')
      .where('name', '=', base)
      .where('location_id', 'is', null)
      .executeTakeFirst();
    const name = taken ? `${base} (${this.#in.connection.id.slice(-8)})` : base;
    const resource = await createResource(sctx, { name });
    await this.#tx.db
      .insertInto('platform.unite_doctor_map')
      .values({
        unite_connection_id: this.#in.connection.id,
        doctor_id: doctorId,
        external_name: doctorId.slice(0, 200),
        resource_id: resource.id,
      })
      .execute();
    this.#doctors.set(doctorId, resource.id);
    return resource.id;
  }

  /** The service for a VisitType value: the tenant's mapping, else the connection's fallback; never blocks. */
  async #serviceFor(visitType: string): Promise<string> {
    const raw = visitType.trim().length > 0 ? visitType.trim().slice(0, 200) : '(none)';
    if (!this.#visitTypes.has(raw)) {
      const back = await this.#visitTypeBack(raw);
      if (back !== undefined) this.#visitTypes.set(raw, back);
      else {
        const made = await this.#tx.db
          .insertInto('platform.unite_visit_type_map')
          .values({ unite_connection_id: this.#in.connection.id, raw_value: raw, service_id: null })
          .onConflict((oc) => oc.columns(['tenant_id', 'unite_connection_id', 'raw_value']).doNothing())
          .returning('id')
          .executeTakeFirst();
        // another sync made it (or gave an erased row its text back) at the same moment: its mapping is read again; a Unite
        // text that looks like an erased row is never given that row's service
        const row =
          made || isErasedVisitType(raw)
            ? undefined
            : await this.#tx.db
                .selectFrom('platform.unite_visit_type_map')
                .select('service_id')
                .where('unite_connection_id', '=', this.#in.connection.id)
                .where('raw_value', '=', raw)
                .executeTakeFirst();
        this.#visitTypes.set(raw, row?.service_id ?? null);
      }
    }
    return this.#visitTypes.get(raw) ?? this.#fallbackServiceId;
  }

  /**
   * M12-06b-F1: an erasure left `erased:<keyed hash>` where this text was. The row gets the text back and keeps its service, so a
   * mapping staff made is not lost to the next visit of another person. Two syncs at once: the second waits for the row, finds
   * it no longer erased and reads it again (#serviceFor). Without the key (development) nothing is found: the fallback applies.
   */
  async #visitTypeBack(raw: string): Promise<string | null | undefined> {
    const keys = this.#deps.keys;
    if (!keys || isErasedVisitType(raw)) return undefined;
    const marks = erasedVisitTypeTexts(keys, this.#tx.tenantId, raw);
    const c = this.#in.connection.id;
    const r = await sql<{ service_id: string | null }>`
      update platform.unite_visit_type_map set raw_value = ${raw}
       where id = (select id from platform.unite_visit_type_map
                    where unite_connection_id = ${c} and raw_value = any(${marks}::text[]) order by id limit 1)
         and raw_value = any(${marks}::text[])
         and not exists (select 1 from platform.unite_visit_type_map
                          where unite_connection_id = ${c} and raw_value = ${raw})
      returning service_id`.execute(this.#tx.db);
    return r.rows.length === 0 ? undefined : (r.rows[0]?.service_id ?? null);
  }

  /**
   * Was the appointment's mobile fingerprinted by an erasure in this tenant (PADR-042)? The same check lead intake makes
   * (`isErasedValue`), on the number as `addContactPoint` would keep it. No readable number: nothing to ask. `unknown`: no key.
   */
  async #isErasedMobile(a: UniteAppointment): Promise<boolean | 'unknown'> {
    const loc = await this.#tx.db
      .selectFrom('platform.location')
      .select('phone_country')
      .where('id', '=', this.#in.locationId)
      .executeTakeFirst();
    const phone = comparableMobile(a.PatientMobile, loc?.phone_country);
    if (phone === undefined) return false;
    try {
      return await isErasedValue(this.#tx, this.#deps.keys, 'phone', phone);
    } catch (e) {
      // A first load or a quiet poll after a restore is refused as a whole: left out there, these visits would come with a later
      // ordinary poll as news, and patients would get messages about old visits.
      if (!(e instanceof ErasureKeyMissing) || this.#origin !== 'sync') throw e;
      return 'unknown';
    }
  }

  /**
   * The Contact of a PIN at this clinic: by the External Reference only (a phone match never merges, PADR-079). Null
   * when there is no match and the mobile belongs to an erased person: nothing is created (PADR-042).
   * `unknown`: nobody can tell, for want of the key.
   */
  async #contactFor(a: UniteAppointment, cctx: ContactCtx): Promise<string | null | 'unknown'> {
    const key = {
      connectionId: this.#in.connection.id,
      kind: UNITE_PIN_KIND,
      scope: this.#in.clinicId,
      value: a.PatientPIN,
    };
    const ref = await findContactByExternalRef(this.#tx, key);
    let id = ref?.status === 'active' ? ref.contactId : undefined;
    if (ref?.status === 'merged' && ref.mergedInto) {
      // follow the merge to the survivor (a merge moves the references too; this covers a reference not yet moved)
      let next: string | null = ref.mergedInto;
      for (let hops = 0; next && hops < 5; hops++) {
        const s = await this.#tx.db
          .selectFrom('contact.contact')
          .select(['id', 'status', 'merged_into'])
          .where('id', '=', next)
          .executeTakeFirst();
        if (s?.status === 'active') {
          id = s.id;
          break;
        }
        next = s?.merged_into ?? null;
      }
    }
    if (id) return id;
    const erased = await this.#isErasedMobile(a);
    if (erased) return erased === 'unknown' ? erased : null;
    const name = a.PatientName.trim().slice(0, 200) || 'Unknown patient';
    const created = await createContact(cctx, { name, locationId: this.#in.locationId });
    await addExternalRef(cctx, created.id, key);
    const mobile = a.PatientMobile.trim();
    if (mobile.length > 0) {
      try {
        await addContactPoint(cctx, created.id, { kind: 'phone', value: mobile, primary: true });
      } catch (e) {
        // a mobile that is not a phone number is simply not kept (checked before any statement: no aborted transaction)
        if (!(e instanceof Error && 'code' in e && (e as { code?: string }).code === 'bad_request')) throw e;
      }
    }
    return created.id;
  }

  // ---- the three kinds of change -------------------------------------------------------------------------------

  async #add(a: UniteAppointment): Promise<void> {
    // An appointment we never knew that ARRIVES already cancelled is not tracked: no Contact, no booking, no link (the
    // sandbox window held 103 cancelled appointments against 40 live ones; each would have made a Contact and a booking
    // that nobody needs). A cancellation of an appointment we DO know is a change, handled in #change. The rule holds in
    // every poll, not only in a first load: the windows overlap, and a skipped appointment must not appear as "new" in
    // the next window's poll. The cost: a visit booked and cancelled between two polls leaves no trace here.
    if (a.StatusCode === CANCELLED_CODE) return;
    const t = this.#times(a);
    if (!t) return this.#attention('bad_time', a);
    if (a.PatientPIN.trim().length === 0) return this.#attention('no_pin', a);
    const status = mapStatus(a.StatusCode);
    const cctx: ContactCtx = {
      tx: this.#tx,
      clock: this.#deps.clock,
      registry: this.#deps.registry,
      actor: { actorType: 'system', actorId: null, correlationId: this.#correlationId },
      // The first load is kept apart by `events`: M6-22 publishes `contact.created` on a later sync only, so a welcome
      // workflow never fires for the whole back catalogue the first load brings in.
      origin: this.#origin === 'restore' ? 'restore' : 'sync',
      ...(this.#origin === 'sync' ? { events: { bus: this.#deps.bus } } : {}),
    };
    const contactId = await this.#contactFor(a, cctx);
    if (contactId === 'unknown') {
      this.#unchecked++;
      return;
    }
    // an erased person is never brought back by a sync: a person decides (no Contact, booking, link or event)
    if (contactId === null) return this.#attention('erased_patient', a);
    const state: ExternalBookingState = {
      locationId: this.#in.locationId,
      serviceId: await this.#serviceFor(a.VisitType),
      resourceId: await this.#resourceFor(a.DoctorId),
      startsAt: t.startsAt,
      endsAt: t.endsAt,
      bookingStatus: status.booking,
      attendeeStatus: status.attendee,
    };
    const made = await createExternalBooking(
      this.#tx,
      { clock: this.#deps.clock, events: this.#events },
      state,
      contactId,
    );
    await this.#tx.db
      .insertInto('platform.booking_external_link')
      .values({
        booking_id: made.bookingId,
        unite_connection_id: this.#in.connection.id,
        clinic_id: this.#in.clinicId,
        appointment_id: a.AppointmentId,
        doctor_id: a.DoctorId,
        visit_type_raw: a.VisitType.slice(0, 200),
        raw_start: a.RawStartTime ?? a.StartTime,
        raw_end: a.RawEndTime ?? a.EndTime,
        raw_status: a.StatusCode,
        fingerprint: fingerprint(a),
        first_seen_at: this.#in.now,
        last_seen_at: this.#in.now,
      })
      .execute();
    await this.#record(made.bookingId, made.version, 'created', 'unite.sync.booking.created');
    this.#written.push({ id: made.bookingId, appointmentId: a.AppointmentId, what: 'new' });
    if (!status.known) await this.#attention('unknown_status', a, made.bookingId);
    if (status.booking === 'booked' && !this.#in.firstLoad)
      await this.#tryRebook(a, made.bookingId, made.attendeeId, contactId);
  }

  async #change(link: StoredLink, a: UniteAppointment): Promise<void> {
    const { bookingId, linkId } = link;
    const t = this.#times(a);
    if (!t) return this.#attention('bad_time', a, bookingId);
    const status = mapStatus(a.StatusCode);
    // an attendee whose Contact has been erased stays as it is: the link keeps working, nothing about the person returns
    const erased = await this.#tx.db
      .selectFrom('platform.booking_attendee as at')
      .innerJoin('contact.contact as c', (j) =>
        j.onRef('c.id', '=', 'at.contact_id').onRef('c.tenant_id', '=', 'at.tenant_id'),
      )
      .select('c.status')
      .where('at.booking_id', '=', bookingId)
      .executeTakeFirst();
    if (erased?.status === 'erased') return;
    const current = await this.#tx.db
      .selectFrom('platform.booking as b')
      .innerJoin('platform.booking_attendee as at', 'at.booking_id', 'b.id')
      .select(['b.status as booking_status', 'at.status as attendee_status'])
      .where('b.id', '=', bookingId)
      .executeTakeFirstOrThrow();
    const result = await updateExternalBooking(
      this.#tx,
      { clock: this.#deps.clock, events: this.#events },
      bookingId,
      {
        locationId: this.#in.locationId,
        serviceId: await this.#serviceFor(a.VisitType),
        resourceId: await this.#resourceFor(a.DoctorId),
        startsAt: t.startsAt,
        endsAt: t.endsAt,
        // an unknown code keeps the last status (PADR-027)
        bookingStatus: status.known ? status.booking : current.booking_status,
        attendeeStatus: status.known ? status.attendee : current.attendee_status,
      },
    );
    await this.#tx.db
      .updateTable('platform.booking_external_link')
      .set({
        doctor_id: a.DoctorId,
        visit_type_raw: a.VisitType.slice(0, 200),
        raw_start: a.RawStartTime ?? a.StartTime,
        raw_end: a.RawEndTime ?? a.EndTime,
        raw_status: a.StatusCode,
        fingerprint: fingerprint(a),
        sync_state: 'in_sync',
        last_seen_at: this.#in.now,
        updated_at: this.#in.now,
      })
      .set((eb) => ({ version: eb('version', '+', 1) }))
      .where('id', '=', linkId)
      .execute();
    if (result.changed) {
      await this.#record(bookingId, result.version, 'updated', 'unite.sync.booking.updated');
      this.#written.push({ id: bookingId, appointmentId: a.AppointmentId, what: 'changed' });
    }
    if (!status.known) await this.#attention('unknown_status', a, bookingId);
    for (const f of result.flags) await this.#attention(f, a, bookingId);
  }

  /**
   * Cancel-and-recreate (PADR-046): Unite has no "move", so a front desk that moves a patient cancels one appointment and
   * creates another. A NEW appointment of the same person within 30 minutes of a cancellation we detected, at the same
   * Location, is linked to it when the person has exactly one open Inquiry linked to the cancelled booking (the cancel
   * is marked `rebooked`, the Inquiry follows, audited). Anything less certain (another clinic, several candidates, no
   * or several open Inquiries) goes to the staff queue as a possible rebooking; nothing is ever guessed.
   */
  async #tryRebook(
    a: UniteAppointment,
    newBookingId: string,
    newAttendeeId: string,
    contactId: string,
  ): Promise<void> {
    const since = new Date(this.#in.now.getTime() - REBOOK_WINDOW_MS);
    type Row = { booking_id: string; attendee_id: string; location_id: string; clinic_id: string };
    const recent = (samePerson: ReturnType<typeof sql>) =>
      sql<Row>`
      select l.booking_id, at.id as attendee_id, b.location_id, l.clinic_id
        from platform.booking_external_link l
        join platform.booking b on b.id = l.booking_id
        join platform.booking_attendee at on at.booking_id = b.id
       where l.unite_connection_id = ${this.#in.connection.id} and ${samePerson}
         and b.status = 'cancelled' and b.rebooked_booking_id is null and l.raw_status = 'CVI'
         and l.updated_at >= ${since} and l.booking_id <> ${newBookingId}
       order by l.updated_at desc`.execute(this.#tx.db);
    const same = (await recent(sql`at.contact_id = ${contactId}`)).rows;
    // the same PIN at ANOTHER clinic of the connection is another Contact: a possible rebooking at best
    const elsewhere = (
      await recent(sql`at.contact_id in (
        select r.contact_id from contact.external_ref r
         where r.connection_id = ${this.#in.connection.id} and r.kind = ${UNITE_PIN_KIND}
           and r.value = ${a.PatientPIN} and r.scope <> ${this.#in.clinicId} and r.contact_id <> ${contactId})`)
    ).rows;

    const strong = same.filter(
      (r) => r.location_id === this.#in.locationId && r.clinic_id === this.#in.clinicId,
    );
    if (!this.#in.restore && strong.length === 1 && same.length === 1) {
      const old = strong[0] as Row;
      const inquiryId = await openInquiryOfAttendee(this.#tx, old.attendee_id, contactId);
      if (inquiryId !== null) {
        await linkRebooking(
          this.#tx,
          {
            clock: this.#deps.clock,
            events: { bus: this.#deps.bus, origin: 'sync', correlationId: this.#correlationId },
          },
          { cancelledBookingId: old.booking_id, newBookingId },
        );
        const ictx: InquiryCtx = {
          tx: this.#tx,
          clock: this.#deps.clock,
          registry: this.#deps.registry,
          actor: { actorType: 'system', actorId: null, correlationId: this.#correlationId },
          origin: 'sync',
          bus: this.#deps.bus,
        };
        await linkAttendee(ictx, inquiryId, {
          bookingAttendeeId: newAttendeeId,
          method: 'auto_matched',
        });
        await audit(this.#tx, {
          actorType: 'system',
          actorId: null,
          action: 'unite.sync.rebooking.linked',
          entityType: 'booking',
          entityId: old.booking_id,
          correlationId: this.#correlationId,
          data: { new_booking_id: newBookingId },
        });
        return;
      }
    }
    const candidate = strong[0] ?? same[0] ?? elsewhere[0];
    if (candidate)
      await this.#attention('possible_rebooking', a, newBookingId, {
        relatedBookingId: candidate.booking_id,
      });
  }

  async #record(
    bookingId: string,
    version: number,
    op: 'created' | 'updated',
    action: string,
  ): Promise<void> {
    await recordChange(this.#tx, this.#deps.registry, this.#deps.clock, {
      entityType: 'booking',
      entityId: bookingId,
      entityVersion: version,
      op,
      origin: this.#origin,
      correlationId: this.#correlationId,
    });
    await audit(this.#tx, {
      actorType: 'system',
      actorId: null,
      action,
      entityType: 'booking',
      entityId: bookingId,
      correlationId: this.#correlationId,
      data: { version },
    });
  }
}
