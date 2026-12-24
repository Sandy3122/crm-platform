// Booking routes (M2-06; PADR-013 as amended in 05e §7, PADR-061, 007, 040): list and read bookings, create, reschedule,
// cancel with a reason, add an attendee, confirm / attended / no-show per attendee, and short slot holds. They call the
// commands in src/platform/booking (A8), which own the occupancy rows and the row locks; this file adds what the
// commands do not check:
//  - the SLOT is offered: the start is a slot of the one availability computation (opening and working hours, closures,
//    holidays, breaks, time off, notice, horizon, the grid). Other bookings are left to the booking constraint, so two
//    concurrent bookings of one slot give one 201 and one 409 `slot_conflict`, never two rows. A start that is not
//    offered answers 400 `bad_request` with errors[] code `slot_not_available`. Overbooking (`scheduling.overbook`, a
//    reason) goes past a taken slot, never outside the hours.
//  - the caller's rights: `bookings.view` / `bookings.manage` per Location (decision of M2-06). A caller with no right
//    for a Location and no view of it gets the same 404 as for an unknown one; a viewer without the right gets 403.
//  - a Location whose bookings are external (Unite) refuses every write here: 422 `field_owned_by_external_system`;
//    the one exception is the staff reason on a cancelled seat (M9-05), which is the clinic's note, not Unite's field.
//  - attendees are Contacts the caller may see (404 otherwise), not merged (409) and not erased (410).
//  - the change feed (entity `booking`) and one audit row per write, with ids, versions and codes only (never the
//    cancel reason, the overbook reason, a name or a time).
// Free text that is stored: the cancel reason (on the booking) and the overbook reason (on the occupancy row). Both are
// staff-entered, 1 to 300 characters, shown only in the detail read, never logged, audited or put in the feed.
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from '../../platform/audit/index.ts';
import {
  addAttendee,
  assertSchedulingOwns,
  type BookingEvents,
  bookingSourceOfLocation,
  cancelBooking,
  createBooking,
  createReservation,
  linkAttendeeRebooking,
  recordAttendance,
  releaseReservation,
  rescheduleBooking,
  STAFF_CANCEL_REASON_CODES,
  type StaffCancelReasonCode,
  setAttendeeCancelReason,
} from '../../platform/booking/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import type { Pipeline, PipelineContext } from '../../platform/http/auth.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { WorkRegistry } from '../../platform/work/index.ts';
import { erasedProblem, getContact, heldVisibleTo, lockContactShared } from '../contact/index.ts';
import { computeAvailability } from './availability/compute.ts';
import { loadAvailability } from './availability/load.ts';
import { getLocation, refuse } from './config.ts';
import { BOOKINGS_MANAGE as MANAGE, BOOKINGS_VIEW as VIEW } from './permissions.ts';

const DEFAULT_LIMIT = 50;
const MAX_RANGE_DAYS = 62;
const NOTHING = { not: {} } as const;
const ID = { type: 'string', minLength: 1, maxLength: 64 } as const;
const WHEN = { type: 'string', minLength: 10, maxLength: 40 } as const;
const REASON = { type: 'string', minLength: 1, maxLength: 300 } as const;
const OVERBOOK = {
  type: 'object',
  required: ['reason'],
  additionalProperties: NOTHING,
  properties: { reason: REASON },
} as const;
const STATUSES = ['booked', 'cancelled'] as const;
// who cancelled a seat (M6-04a, 05b:266): a caller records `patient` or `clinic`; `rebooked` is the platform's own
const REASON_CODE = { type: 'string', enum: [...STAFF_CANCEL_REASON_CODES] } as const;

/** the attendee cancel's optional body; `null` lets a call with no body at all through (it records no reason) */
const ATTENDEE_CANCEL = {
  type: ['object', 'null'],
  additionalProperties: NOTHING,
  properties: { reason_code: REASON_CODE },
} as const;

const obj = (required: string[], properties: Record<string, object>) =>
  ({ type: 'object', required, properties }) as const;
const attendeeSchema = obj(
  ['id', 'contact_id', 'status', 'overbooked', 'attended_at', 'cancel_reason_code'],
  {
    id: { type: 'string' },
    contact_id: { type: ['string', 'null'] },
    status: { type: 'string' },
    overbooked: { type: 'boolean' },
    attended_at: { type: ['string', 'null'] },
    cancel_reason_code: { type: ['string', 'null'] },
  },
);
const summaryProps = {
  id: { type: 'string' },
  location_id: { type: 'string' },
  service_id: { type: 'string' },
  starts_at: { type: 'string' },
  ends_at: { type: 'string' },
  status: { type: 'string' },
  capacity: { type: 'integer' },
  version: { type: 'integer' },
  resource_ids: { type: 'array', items: { type: 'string' } },
  attendee_count: { type: 'integer' },
  created_at: { type: 'string' },
  updated_at: { type: 'string' },
  // the view platform.booking_sync_state (M3-09); null for a booking with no external link
  sync_state: { type: ['string', 'null'] },
} as const;
const summaryRequired = Object.keys(summaryProps);
const summarySchema = obj(summaryRequired, summaryProps);
const detailSchema = obj([...summaryRequired, 'cancel_reason', 'attendees'], {
  ...summaryProps,
  cancel_reason: { type: ['string', 'null'] },
  attendees: { type: 'array', items: attendeeSchema },
});
const reservationSchema = obj(['id', 'resource_id', 'starts_at', 'ends_at', 'expires_at'], {
  id: { type: 'string' },
  resource_id: { type: 'string' },
  starts_at: { type: 'string' },
  ends_at: { type: 'string' },
  expires_at: { type: 'string' },
});
const attendanceSchema = obj(['id', 'status', 'version'], {
  id: { type: 'string' },
  status: { type: 'string' },
  version: { type: 'integer' },
});

const iso = (d: Date) => new Date(d).toISOString();
const notFound = (): never => {
  throw new ProblemError('not_found');
};
const idOr404 = (id: string): string => (isUuid(id) ? id : notFound());
const encodeCursor = (startsAt: string, id: string) => Buffer.from(`${startsAt}|${id}`).toString('base64url');
function decodeCursor(c: string | undefined): { at: string; id: string } | undefined {
  if (c === undefined) return undefined;
  const [at, id] = Buffer.from(c, 'base64url').toString('utf8').split('|');
  if (!at || !id || !isUuid(id) || Number.isNaN(Date.parse(at))) throw refuse('cursor', 'invalid');
  return { at, id };
}
function when(field: string, v: string): Date {
  const ms = Date.parse(v);
  // an offset is required: a time without one is ambiguous (the Location's zone is not the caller's)
  if (Number.isNaN(ms) || !/(Z|[+-]\d{2}:\d{2})$/.test(v)) throw refuse(field, 'invalid_time');
  return new Date(ms);
}
/** The local calendar day (YYYY-MM-DD) of an instant in a zone. */
const localDay = (zone: string, at: Date): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);

function invalid(err: Error & { validation?: { instancePath: string; keyword: string }[] }): ProblemError {
  return new ProblemError('bad_request', {
    errors: (err.validation ?? []).map((v) => ({
      field: v.instancePath.replace(/^\//, '') || 'request',
      code: v.keyword,
    })),
  });
}

interface BookingRow {
  id: string;
  location_id: string;
  service_id: string;
  starts_at: Date;
  ends_at: Date;
  status: 'booked' | 'cancelled';
  capacity: number;
  cancel_reason: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}
const BOOKING_COLUMNS = [
  'id',
  'location_id',
  'service_id',
  'starts_at',
  'ends_at',
  'status',
  'capacity',
  'cancel_reason',
  'version',
  'created_at',
  'updated_at',
] as const;

async function summaries(tx: TenantTx, rows: BookingRow[]) {
  const ids = rows.map((r) => r.id);
  const links = ids.length
    ? await tx.db
        .selectFrom('platform.booking_resource')
        .select(['booking_id', 'resource_id'])
        .where('booking_id', 'in', ids)
        .orderBy('id')
        .execute()
    : [];
  const counts = ids.length
    ? await tx.db
        .selectFrom('platform.booking_attendee')
        .select(['booking_id', sql<number>`count(*)::int`.as('n')])
        .where('booking_id', 'in', ids)
        .where('status', '<>', 'cancelled')
        .groupBy('booking_id')
        .execute()
    : [];
  // one read of the sync-state view for the whole page; only bookings linked to an external system appear in it
  const sync = ids.length
    ? await tx.db
        .selectFrom('platform.booking_sync_state')
        .select(['booking_id', 'sync_state'])
        .where('booking_id', 'in', ids)
        .execute()
    : [];
  return rows.map((r) => ({
    id: r.id,
    location_id: r.location_id,
    service_id: r.service_id,
    starts_at: iso(r.starts_at),
    ends_at: iso(r.ends_at),
    status: r.status,
    capacity: r.capacity,
    version: r.version,
    resource_ids: links.filter((l) => l.booking_id === r.id).map((l) => l.resource_id),
    attendee_count: counts.find((c) => c.booking_id === r.id)?.n ?? 0,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
    sync_state: sync.find((x) => x.booking_id === r.id)?.sync_state ?? null,
  }));
}

/**
 * The change feed entry and the audit row of one booking write (ids, versions and codes only; never the cancel reason,
 * a name or a time). The routes call it after every booking command; so does the dev seed (one path for both).
 */
export async function recordBookingWrite(
  tx: TenantTx,
  deps: { registry: WorkRegistry; clock: Clock },
  w: {
    actor: { actorType: 'membership' | 'service_client'; actorId: string; correlationId: string };
    origin: 'user' | 'integration';
    bookingId: string;
    action: string;
    op: 'created' | 'updated';
    data?: Record<string, string | number | boolean>;
  },
): Promise<void> {
  const b = await tx.db
    .selectFrom('platform.booking')
    .select('version')
    .where('id', '=', w.bookingId)
    .executeTakeFirstOrThrow();
  await recordChange(tx, deps.registry, deps.clock, {
    entityType: 'booking',
    entityId: w.bookingId,
    entityVersion: b.version,
    op: w.op,
    origin: w.origin,
    correlationId: w.actor.correlationId,
  });
  await audit(tx, {
    ...w.actor,
    action: w.action,
    entityType: 'booking',
    entityId: w.bookingId,
    data: { version: b.version, ...(w.data ?? {}) },
  });
}

export function registerBookingRoutes(
  app: FastifyInstance,
  pipeline: Pipeline,
  deps: {
    clock: Clock;
    registry: WorkRegistry;
    bus: EventBus;
    /** do new bookings from an outside system wait in this tenant? Absent: never */
    newBookingsHeld?: ((tx: TenantTx) => Promise<boolean>) | undefined;
  },
): void {
  const { clock, registry, bus, newBookingsHeld } = deps;

  const eventsOf = (req: FastifyRequest, p: PipelineContext): BookingEvents => ({
    bus,
    origin: p.principal.kind === 'membership' ? 'user' : 'integration',
    correlationId: String(req.id),
  });
  const actorOf = (req: FastifyRequest, p: PipelineContext) => ({
    actorType: p.principal.kind === 'membership' ? ('membership' as const) : ('service_client' as const),
    actorId: p.principal.id,
    correlationId: String(req.id),
  });
  /** The change feed entry and the audit row of one booking write (ids, versions and codes only). */
  async function wrote(
    req: FastifyRequest,
    p: PipelineContext,
    bookingId: string,
    action: string,
    op: 'created' | 'updated',
    data: Record<string, string | number | boolean> = {},
  ) {
    await recordBookingWrite(
      p.tx,
      { registry, clock },
      {
        actor: actorOf(req, p),
        origin: p.principal.kind === 'membership' ? 'user' : 'integration',
        bookingId,
        action,
        op,
        data,
      },
    );
  }

  const anyManage = async (p: PipelineContext) => {
    if (!(await p.access.grants()).hasAny(MANAGE)) throw new ProblemError('forbidden');
  };
  /**
   * A Location the caller may change bookings at: 404 when unknown or not even visible, 403 for a viewer; 422 when
   * its bookings are external, unless `externalOk` (a write that is the clinic's own note, never a field the external
   * system owns: only the M9-05 staff reason on a cancelled seat).
   */
  async function manageLocation(
    p: PipelineContext,
    locationId: string,
    o: { externalOk?: boolean } = {},
  ): Promise<string> {
    const loc = idOr404(locationId);
    if (!(await getLocation(p.tx, loc))) return notFound();
    if (!(await p.access.can(MANAGE, loc))) {
      if (await p.access.can(VIEW, loc)) throw new ProblemError('forbidden');
      return notFound();
    }
    if (!o.externalOk) await assertSchedulingOwns(p.tx, loc);
    return loc;
  }
  async function bookingOf(p: PipelineContext, id: string): Promise<BookingRow> {
    const b = await p.tx.db
      .selectFrom('platform.booking')
      .select(BOOKING_COLUMNS)
      .where('id', '=', idOr404(id))
      .executeTakeFirst();
    return b ?? notFound();
  }
  /** A booking the caller may see. */
  async function visibleBooking(p: PipelineContext, id: string): Promise<BookingRow> {
    if ((await p.access.grants()).locations(VIEW) === 'none') throw new ProblemError('forbidden');
    const b = await bookingOf(p, id);
    if (!(await p.access.can(VIEW, b.location_id))) return notFound();
    return b;
  }
  /** A booking the caller may change; its Location must be Scheduling-owned (unless `externalOk`, see manageLocation). */
  async function manageableBooking(
    p: PipelineContext,
    id: string,
    o: { externalOk?: boolean } = {},
  ): Promise<BookingRow> {
    await anyManage(p);
    const b = await bookingOf(p, id);
    await manageLocation(p, b.location_id, o);
    return b;
  }

  /**
   * What a write answers and the idempotency store keeps for 24 hours: the summary only, never an attendee's Contact
   * id or the free-text cancel reason (data shaped by a viewer's rights does not belong in a stored answer). Clients
   * read the detail with GET.
   */
  async function written(p: PipelineContext, id: string) {
    const [summary] = await summaries(p.tx, [await bookingOf(p, id)]);
    return summary;
  }

  async function detail(p: PipelineContext, id: string) {
    const b = await bookingOf(p, id);
    const [summary] = await summaries(p.tx, [b]);
    const attendees = await p.tx.db
      .selectFrom('platform.booking_attendee')
      .select(['id', 'contact_id', 'status', 'overbooked', 'attended_at', 'cancel_reason_code'])
      .where('booking_id', '=', b.id)
      .orderBy('id')
      .execute();
    const grants = await p.access.grants();
    const out = [];
    for (const a of attendees) {
      // the Contact's id is shown only to a caller who may see that Contact (never a held, hidden or erased one)
      const c = await getContact(p.tx, a.contact_id);
      const shown =
        c !== undefined &&
        c.status === 'active' &&
        grants.has('contacts.view', c.locationId ?? undefined) &&
        (await heldVisibleTo(p.tx, grants, c));
      out.push({
        id: a.id,
        contact_id: shown ? a.contact_id : null,
        status: a.status,
        overbooked: a.overbooked,
        attended_at: a.attended_at ? iso(a.attended_at) : null,
        // why the seat was given up says something about that person: shown with the Contact, or not at all; and
        // only on a cancelled seat (an older release putting a seat back may have left a stale code: no status check
        // until the contract migration)
        cancel_reason_code: shown && a.status === 'cancelled' ? a.cancel_reason_code : null,
      });
    }
    return { ...summary, cancel_reason: b.cancel_reason, attendees: out };
  }

  /** An attendee must be a Contact the caller may see; merged is 409, erased is 410. */
  async function usableContact(p: PipelineContext, id: string): Promise<void> {
    const c = await getContact(p.tx, id);
    const grants = await p.access.grants();
    if (
      !c ||
      !grants.has('contacts.view', c.locationId ?? undefined) ||
      !(await heldVisibleTo(p.tx, grants, c))
    )
      return notFound();
    if (c.status === 'merged')
      throw new ProblemError('record_merged', c.mergedInto ? { merged_into: c.mergedInto } : undefined);
    if (c.status === 'erased') throw await erasedProblem(p.tx, clock, c.id);
  }

  /**
   * The structural check: the start is a slot the availability computation offers for EACH resource, with other
   * bookings left out (the constraint decides those). A resource that cannot perform the service here, is unknown or
   * belongs to another tenant is the same 404 as the commands give; a start that is not offered is 400.
   */
  async function assertOffered(
    p: PipelineContext,
    input: {
      locationId: string;
      serviceId: string;
      resourceIds: string[];
      startsAt: Date;
      existing?: boolean;
    },
  ): Promise<void> {
    const zone = (
      await p.tx.db
        .selectFrom('platform.location')
        .select('time_zone')
        .where('id', '=', input.locationId)
        .executeTakeFirstOrThrow()
    ).time_zone;
    const day = localDay(zone, input.startsAt);
    for (const resourceId of input.resourceIds) {
      const loaded = await loadAvailability(p.tx, {
        locationId: input.locationId,
        serviceId: input.serviceId,
        resourceId,
        firstDay: day,
        lastDay: day,
        now: clock.now(),
        maxSlots: 5000,
        ignoreOccupancy: true,
      });
      // an existing booking whose resource or service no longer fits the Location is a start that is not offered
      if (loaded.kind !== 'ok') {
        if (input.existing) throw refuse('starts_at', 'slot_not_available');
        return notFound();
      }
      const start = input.startsAt.toISOString();
      const offered = computeAvailability(loaded.input).slots.some(
        (s) => s.resourceId === resourceId && s.start === start,
      );
      if (!offered) throw refuse('starts_at', 'slot_not_available');
    }
  }

  const reply = (rep: FastifyReply, r: { status: number; body: unknown; replayed?: boolean }) => {
    if (r.replayed) rep.header('idempotent-replayed', 'true');
    return rep.code(r.status).header('cache-control', 'no-store').send(r.body);
  };

  // ---- reads --------------------------------------------------------------------------------------------------------

  app.get<{
    Querystring: {
      location_id?: string;
      resource_id?: string;
      status?: (typeof STATUSES)[number];
      from: string;
      to: string;
      limit?: number;
      cursor?: string;
    };
  }>(
    '/v1/bookings',
    {
      schema: {
        querystring: {
          type: 'object',
          required: ['from', 'to'],
          additionalProperties: false,
          properties: {
            location_id: ID,
            resource_id: ID,
            status: { type: 'string', enum: [...STATUSES] },
            from: WHEN,
            to: WHEN,
            limit: { type: 'integer', minimum: 1, maximum: 200, default: DEFAULT_LIMIT },
            cursor: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
        response: {
          200: obj(['data', 'next_cursor'], {
            data: { type: 'array', items: summarySchema },
            next_cursor: { type: ['string', 'null'] },
            new_bookings_held: { type: 'boolean' },
          }),
        },
      },
    },
    async (req, rep) => {
      const q = req.query;
      const body = await pipeline.run(req, async (p) => {
        const scope = (await p.access.grants()).locations(VIEW);
        if (scope === 'none') throw new ProblemError('forbidden');
        const from = when('from', q.from);
        const to = when('to', q.to);
        if (to <= from) throw refuse('to', 'range_not_increasing');
        if ((to.getTime() - from.getTime()) / 86_400_000 > MAX_RANGE_DAYS)
          throw refuse('to', 'range_too_long');
        const limit = q.limit ?? DEFAULT_LIMIT;
        const cursor = decodeCursor(q.cursor);
        let qb = p.tx.db
          .selectFrom('platform.booking')
          .select(BOOKING_COLUMNS)
          .where('starts_at', '<', to)
          .where('ends_at', '>', from)
          .orderBy('starts_at')
          .orderBy('id')
          .limit(limit + 1);
        if (scope !== 'all') qb = qb.where('location_id', 'in', scope.locationIds);
        let held = false;
        if (q.location_id !== undefined) {
          const loc = idOr404(q.location_id);
          if (!(await getLocation(p.tx, loc)) || !(await p.access.can(VIEW, loc))) return notFound();
          qb = qb.where('location_id', '=', loc);
          held =
            (await newBookingsHeld?.(p.tx)) === true &&
            (await bookingSourceOfLocation(p.tx, loc)).kind === 'external';
        }
        if (q.status) qb = qb.where('status', '=', q.status);
        if (q.resource_id !== undefined)
          qb = qb.where(
            'id',
            'in',
            p.tx.db
              .selectFrom('platform.booking_resource')
              .select('booking_id')
              .where('resource_id', '=', idOr404(q.resource_id)),
          );
        if (cursor)
          qb = qb.where((eb) =>
            eb.or([
              eb('starts_at', '>', new Date(cursor.at)),
              eb.and([eb('starts_at', '=', new Date(cursor.at)), eb('id', '>', cursor.id)]),
            ]),
          );
        const rows = (await qb.execute()) as BookingRow[];
        const more = rows.length > limit;
        const kept = more ? rows.slice(0, limit) : rows;
        const last = kept[kept.length - 1];
        return {
          data: await summaries(p.tx, kept),
          next_cursor: more && last ? encodeCursor(iso(last.starts_at), last.id) : null,
          ...(held ? { new_bookings_held: true } : {}),
        };
      });
      return rep.header('cache-control', 'no-store').send(body);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/bookings/:id',
    { schema: { response: { 200: detailSchema } } },
    async (req, rep) => {
      const body = await pipeline.run(req, async (p) => {
        const b = await visibleBooking(p, req.params.id);
        return detail(p, b.id);
      });
      return rep.header('cache-control', 'no-store').header('etag', `"${body.version}"`).send(body);
    },
  );

  // ---- create -------------------------------------------------------------------------------------------------------

  app.post<{
    Body: {
      location_id: string;
      service_id: string;
      starts_at: string;
      resource_ids: string[];
      contact_ids?: string[];
      overbook?: { reason: string };
    };
  }>(
    '/v1/bookings',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['location_id', 'service_id', 'starts_at', 'resource_ids'],
          additionalProperties: NOTHING,
          properties: {
            location_id: ID,
            service_id: ID,
            starts_at: WHEN,
            resource_ids: { type: 'array', minItems: 1, maxItems: 10, items: ID },
            contact_ids: { type: 'array', maxItems: 50, items: ID },
            overbook: OVERBOOK,
          },
        },
        response: { 201: summarySchema },
      },
    },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        const locationId = await manageLocation(p, b.location_id);
        const startsAt = when('starts_at', b.starts_at);
        const resourceIds = b.resource_ids.map(idOr404);
        const serviceId = idOr404(b.service_id);
        const contactIds = (b.contact_ids ?? []).map((c) => (isUuid(c) ? c : notFound()));
        for (const c of contactIds) await usableContact(p, c);
        // keep merge and erasure from running between the check and the link (FOR SHARE, in id order: no deadlock)
        for (const c of [...contactIds].sort()) await lockContactShared({ tx: p.tx, clock }, c);
        await assertOffered(p, { locationId, serviceId, resourceIds, startsAt });
        const made = await createBooking(
          p.tx,
          { clock, access: p.access, events: eventsOf(req, p) },
          {
            locationId,
            serviceId,
            startsAt,
            resourceIds,
            contactIds,
            ...(b.overbook ? { overbook: { reason: b.overbook.reason } } : {}),
          },
        );
        await wrote(req, p, made.id, 'booking.created', 'created', { overbooked: b.overbook !== undefined });
        return { status: 201, body: await written(p, made.id) };
      });
      rep.header('etag', `"${(r.body as { version: number }).version}"`);
      return reply(rep, r);
    },
  );

  // ---- reschedule, cancel -------------------------------------------------------------------------------------------

  app.post<{ Params: { id: string }; Body: { starts_at: string } }>(
    '/v1/bookings/:id/reschedule',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['starts_at'],
          additionalProperties: NOTHING,
          properties: { starts_at: WHEN },
        },
        response: { 200: summarySchema },
      },
    },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const cur = await manageableBooking(p, req.params.id);
        if (cur.status === 'cancelled') throw new ProblemError('booking_cancelled');
        const startsAt = when('starts_at', req.body.starts_at);
        const links = await p.tx.db
          .selectFrom('platform.booking_resource')
          .select('resource_id')
          .where('booking_id', '=', cur.id)
          .execute();
        // a move to the same time changes nothing (the command is a no-op); any other time must be an offered slot
        if (startsAt.getTime() !== new Date(cur.starts_at).getTime())
          await assertOffered(p, {
            locationId: cur.location_id,
            serviceId: cur.service_id,
            resourceIds: links.map((l) => l.resource_id),
            startsAt,
            existing: true,
          });
        const before = cur.version;
        await rescheduleBooking(p.tx, { clock, events: eventsOf(req, p) }, { bookingId: cur.id, startsAt });
        const after = (await bookingOf(p, cur.id)).version;
        if (after !== before) await wrote(req, p, cur.id, 'booking.rescheduled', 'updated');
        return { status: 200, body: await written(p, cur.id) };
      });
      rep.header('etag', `"${(r.body as { version: number }).version}"`);
      return reply(rep, r);
    },
  );

  app.post<{ Params: { id: string }; Body: { reason: string; reason_code?: StaffCancelReasonCode } }>(
    '/v1/bookings/:id/cancel',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['reason'],
          additionalProperties: NOTHING,
          properties: { reason: REASON, reason_code: REASON_CODE },
        },
        response: { 200: summarySchema },
      },
    },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const cur = await manageableBooking(p, req.params.id);
        const was = cur.status;
        await cancelBooking(
          p.tx,
          { clock, events: eventsOf(req, p) },
          {
            bookingId: cur.id,
            reason: req.body.reason,
            ...(req.body.reason_code === undefined ? {} : { reasonCode: req.body.reason_code }),
          },
        );
        // cancelling twice is allowed and changes nothing: no second feed entry or audit row
        if (was !== 'cancelled') await wrote(req, p, cur.id, 'booking.cancelled', 'updated');
        return { status: 200, body: await written(p, cur.id) };
      });
      rep.header('etag', `"${(r.body as { version: number }).version}"`);
      return reply(rep, r);
    },
  );

  // ---- attendees ----------------------------------------------------------------------------------------------------

  app.post<{ Params: { id: string }; Body: { contact_id: string; overbook?: { reason: string } } }>(
    '/v1/bookings/:id/attendees',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['contact_id'],
          additionalProperties: NOTHING,
          properties: { contact_id: ID, overbook: OVERBOOK },
        },
        response: { 201: summarySchema },
      },
    },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const cur = await manageableBooking(p, req.params.id);
        const contactId = idOr404(req.body.contact_id);
        await usableContact(p, contactId);
        await lockContactShared({ tx: p.tx, clock }, contactId);
        const added = await addAttendee(
          p.tx,
          { clock, access: p.access },
          {
            bookingId: cur.id,
            contactId,
            ...(req.body.overbook ? { overbook: { reason: req.body.overbook.reason } } : {}),
          },
        );
        // the flag the command really set: a join with room left is ordinary even when overbooking was asked for
        const seat = await p.tx.db
          .selectFrom('platform.booking_attendee')
          .select('overbooked')
          .where('id', '=', added.id)
          .executeTakeFirstOrThrow();
        await wrote(req, p, cur.id, 'booking.attendee_added', 'updated', {
          overbooked: seat.overbooked,
          attendee_id: added.id,
        });
        return { status: 201, body: await written(p, cur.id) };
      });
      return reply(rep, r);
    },
  );

  for (const [segment, action] of [
    ['confirm', 'confirm'],
    ['attended', 'attended'],
    ['no-show', 'no_show'],
    ['cancel', 'cancel'],
  ] as const) {
    app.post<{
      Params: { id: string; attendeeId: string };
      Body: { reason_code?: StaffCancelReasonCode } | null;
    }>(
      `/v1/bookings/:id/attendees/:attendeeId/${segment}`,
      {
        // only `cancel` takes a body, and it is optional: who cancelled the seat (M6-04a). No body is "not recorded".
        ...(action === 'cancel' ? { attachValidation: true } : {}),
        schema: {
          ...(action === 'cancel' ? { body: ATTENDEE_CANCEL } : {}),
          response: { 200: attendanceSchema },
        },
      },
      async (req, rep) => {
        const r = await pipeline.runWrite(req, async (p) => {
          await anyManage(p);
          if (req.validationError) throw invalid(req.validationError);
          const cur = await manageableBooking(p, req.params.id);
          const attendeeId = idOr404(req.params.attendeeId);
          // the system of record is the booking's own Location (already known Scheduling-owned by manageableBooking)
          const source = await bookingSourceOfLocation(p.tx, cur.location_id);
          await recordAttendance(
            p.tx,
            { clock, sourceOf: () => source, events: eventsOf(req, p) },
            {
              bookingId: cur.id,
              attendeeId,
              action,
              ...(action === 'cancel' && req.body?.reason_code !== undefined
                ? { reasonCode: req.body.reason_code }
                : {}),
            },
          );
          await wrote(req, p, cur.id, `booking.attendance_${action}`, 'updated', { attendee_id: attendeeId });
          const a = await p.tx.db
            .selectFrom('platform.booking_attendee')
            .select(['id', 'status'])
            .where('id', '=', attendeeId)
            .executeTakeFirstOrThrow();
          const now = await bookingOf(p, cur.id);
          return { status: 200, body: { id: a.id, status: a.status, version: now.version } };
        });
        return reply(rep, r);
      },
    );
  }

  // One field per call:
  //  - M9-04 `rebooked_attendee_id`: link a seat given up in a group session that goes on to the seat the same person
  //    took instead; `rebooked` on the seat follows from it and is never set by hand. Scheduling-owned Locations only.
  //  - M9-05 `cancel_reason_code` (`patient` or `clinic`): who cancelled a seat whose code is still null, typically one
  //    Unite cancelled (Unite sends no reason). The clinic's own note, not a field Unite owns, so this one write is
  //    also taken on a Location bound to Unite.
  app.patch<{
    Params: { id: string; attendeeId: string };
    Body: { rebooked_attendee_id?: string; cancel_reason_code?: StaffCancelReasonCode };
  }>(
    '/v1/bookings/:id/attendees/:attendeeId',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          minProperties: 1,
          maxProperties: 1,
          additionalProperties: NOTHING,
          properties: { rebooked_attendee_id: ID, cancel_reason_code: REASON_CODE },
        },
        response: { 200: attendanceSchema },
      },
    },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const code = req.body.cancel_reason_code;
        const cur = await manageableBooking(p, req.params.id, { externalOk: code !== undefined });
        const attendeeId = idOr404(req.params.attendeeId);
        if (code !== undefined) {
          await setAttendeeCancelReason(p.tx, { clock }, { bookingId: cur.id, attendeeId, code });
          // the seat id only: never the person, the reason or a time
          await wrote(req, p, cur.id, 'booking.attendee_cancel_reason', 'updated', {
            attendee_id: attendeeId,
          });
        } else {
          const changed = await linkAttendeeRebooking(
            p.tx,
            { clock, canSee: (locationId) => p.access.can(VIEW, locationId) },
            {
              bookingId: cur.id,
              attendeeId,
              newAttendeeId: idOr404(req.body.rebooked_attendee_id as string),
            },
          );
          // the seat id only: never the person, the new seat's booking or a time
          if (changed)
            await wrote(req, p, cur.id, 'booking.attendee_rebooked', 'updated', { attendee_id: attendeeId });
        }
        const a = await p.tx.db
          .selectFrom('platform.booking_attendee')
          .select(['id', 'status'])
          .where('id', '=', attendeeId)
          .executeTakeFirstOrThrow();
        const now = await bookingOf(p, cur.id);
        return { status: 200, body: { id: a.id, status: a.status, version: now.version } };
      });
      return reply(rep, r);
    },
  );

  // ---- short holds on a slot (05e:181): not a Booking, no status; 10 minutes unless the service says otherwise --------

  app.post<{
    Body: { location_id: string; service_id: string; resource_id: string; starts_at: string };
  }>(
    '/v1/slot-reservations',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['location_id', 'service_id', 'resource_id', 'starts_at'],
          additionalProperties: NOTHING,
          properties: { location_id: ID, service_id: ID, resource_id: ID, starts_at: WHEN },
        },
        response: { 201: reservationSchema },
      },
    },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        if (req.validationError) throw invalid(req.validationError);
        const b = req.body;
        const locationId = await manageLocation(p, b.location_id);
        const startsAt = when('starts_at', b.starts_at);
        const serviceId = idOr404(b.service_id);
        const resourceId = idOr404(b.resource_id);
        await assertOffered(p, { locationId, serviceId, resourceIds: [resourceId], startsAt });
        const svc = await p.tx.db
          .selectFrom('platform.booking_service')
          .select('duration_minutes')
          .where('id', '=', serviceId)
          .executeTakeFirstOrThrow();
        const endsAt = new Date(startsAt.getTime() + svc.duration_minutes * 60_000);
        const held = await createReservation(
          p.tx,
          { clock, registry, correlationId: String(req.id) },
          { resourceId, startsAt, endsAt, serviceId },
        );
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'slot_reservation.created',
          entityType: 'slot_reservation',
          entityId: held.id,
        });
        return {
          status: 201,
          body: {
            id: held.id,
            resource_id: resourceId,
            starts_at: iso(startsAt),
            ends_at: iso(endsAt),
            expires_at: iso(held.expiresAt),
          },
        };
      });
      return reply(rep, r);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/slot-reservations/:id/release',
    { schema: { response: { 200: obj(['id'], { id: { type: 'string' } }) } } },
    async (req, rep) => {
      const r = await pipeline.runWrite(req, async (p) => {
        await anyManage(p);
        const id = idOr404(req.params.id);
        const row = await p.tx.db
          .selectFrom('platform.slot_reservation as r')
          .innerJoin('platform.bookable_resource as res', 'res.id', 'r.resource_id')
          .select(['r.id', 'res.location_id'])
          .where('r.id', '=', id)
          .executeTakeFirst();
        if (!row) return notFound();
        // a hold on a resource fixed to a Location is released with the right for it; a person's hold with any right
        if (row.location_id) {
          if (!(await p.access.can(MANAGE, row.location_id))) {
            if (await p.access.can(VIEW, row.location_id)) throw new ProblemError('forbidden');
            return notFound();
          }
          await assertSchedulingOwns(p.tx, row.location_id);
        }
        // no fixed Location (a person): deliberately no Location check; the hold is short-lived and the right is held
        await releaseReservation(p.tx, row.id);
        await audit(p.tx, {
          ...actorOf(req, p),
          action: 'slot_reservation.released',
          entityType: 'slot_reservation',
          entityId: row.id,
        });
        return { status: 200, body: { id: row.id } };
      });
      return reply(rep, r);
    },
  );
}
