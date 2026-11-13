// Gathers what the pure availability function needs for one Location, service and date range (M2-05). Reads only,
// inside the caller's tenant transaction. Occupancy is read the way the booking commands read it: active rows that are
// not overbooked (the exclusion constraint ignores overbooked rows), and a reservation whose hold has lapsed does not
// count even if its expiry work item has not run (see dropLapsedHolds in src/platform/booking/occupancy.ts). The
// occupied ranges already include each booking's buffers, which is exactly what the constraint compares.
import type { TenantTx } from '../../../platform/db/index.ts';
import { sql } from '../../../platform/db/index.ts';
import { getLocationLocale } from '../../../platform/locale/index.ts';
import { getBookingRules } from '../config.ts';
import type { AvailabilityInput } from './types.ts';

const hhmm = (t: string) => t.slice(0, 5);
const DAY_MS = 86_400_000;

export interface LoadParams {
  locationId: string;
  serviceId: string;
  /** only this resource (it must be a candidate for the service at the Location) */
  resourceId?: string | undefined;
  firstDay: string;
  lastDay: string;
  now: Date;
  maxSlots: number;
  /**
   * Leave other bookings and holds out: used by the booking routes to check only what the booking constraint cannot
   * (hours, closures, breaks, time off, notice, horizon, grid). A clash is then decided by the constraint: 409.
   */
  ignoreOccupancy?: boolean;
}

export type Loaded =
  | { kind: 'ok'; input: AvailabilityInput }
  | { kind: 'no_service' }
  | { kind: 'no_resource' };

export async function loadAvailability(tx: TenantTx, p: LoadParams): Promise<Loaded> {
  const svc = await tx.db
    .selectFrom('platform.booking_service')
    .select(['duration_minutes', 'buffer_before_min', 'buffer_after_min', 'group_capacity'])
    .where('id', '=', p.serviceId)
    .executeTakeFirst();
  if (!svc) return { kind: 'no_service' };

  const loc = await tx.db
    .selectFrom('platform.location')
    .select('time_zone')
    .where('id', '=', p.locationId)
    .executeTakeFirstOrThrow();
  const locale = await getLocationLocale(tx.db, p.locationId);
  const rules = await getBookingRules(tx, p.locationId);

  const opening = await tx.db
    .selectFrom('platform.location_opening_hours')
    .select(['weekday', 'opens_at', 'closes_at'])
    .where('location_id', '=', p.locationId)
    .execute();
  // closures that touch the searched days (a day either side covers the zone edge)
  const closures = await tx.db
    .selectFrom('platform.location_closure')
    .select([sql<string>`first_day::text`.as('first_day'), sql<string>`last_day::text`.as('last_day')])
    .where(sql<boolean>`last_day >= (${p.firstDay}::date - 1) and first_day <= (${p.lastDay}::date + 1)`)
    .where('location_id', '=', p.locationId)
    .execute();

  // candidates: fixed to this Location, or a person with working hours here; limited by the service's eligibility rows
  const eligibility = await tx.db
    .selectFrom('platform.booking_service_eligibility')
    .select(['resource_type_id', 'resource_id'])
    .where('service_id', '=', p.serviceId)
    .execute();
  const typeIds = eligibility.flatMap((e) => (e.resource_type_id ? [e.resource_type_id] : []));
  const resIds = eligibility.flatMap((e) => (e.resource_id ? [e.resource_id] : []));
  let q = tx.db
    .selectFrom('platform.bookable_resource as r')
    .select(['r.id'])
    .where((eb) =>
      eb.or([
        eb('r.location_id', '=', p.locationId),
        eb.and([
          eb('r.location_id', 'is', null),
          eb.exists(
            eb
              .selectFrom('platform.resource_working_hours as w')
              .select('w.id')
              .whereRef('w.resource_id', '=', 'r.id')
              .where('w.location_id', '=', p.locationId),
          ),
        ]),
      ]),
    )
    .orderBy('r.id');
  if (eligibility.length > 0)
    q = q.where((eb) =>
      eb.or([
        ...(resIds.length > 0 ? [eb('r.id', 'in', resIds)] : []),
        ...(typeIds.length > 0 ? [eb('r.resource_type_id', 'in', typeIds)] : []),
      ]),
    );
  if (p.resourceId) q = q.where('r.id', '=', p.resourceId);
  const candidates = (await q.execute()).map((r) => r.id);
  if (p.resourceId && candidates.length === 0) return { kind: 'no_resource' };

  const empty = {
    workingHours: [] as { weekday: number; startsAt: string; endsAt: string }[],
    breaks: [] as { weekday: number; startsAt: string; endsAt: string }[],
    timeOff: [] as { firstDay: string; lastDay: string }[],
  };
  const byId = new Map(candidates.map((id) => [id, structuredClone(empty)]));
  if (candidates.length > 0) {
    for (const w of await tx.db
      .selectFrom('platform.resource_working_hours')
      .select(['resource_id', 'weekday', 'starts_at', 'ends_at'])
      .where('resource_id', 'in', candidates)
      .where('location_id', '=', p.locationId)
      .execute())
      byId.get(w.resource_id)?.workingHours.push({
        weekday: w.weekday,
        startsAt: hhmm(w.starts_at),
        endsAt: hhmm(w.ends_at),
      });
    for (const b of await tx.db
      .selectFrom('platform.resource_break')
      .select(['resource_id', 'weekday', 'starts_at', 'ends_at'])
      .where('resource_id', 'in', candidates)
      .execute())
      byId.get(b.resource_id)?.breaks.push({
        weekday: b.weekday,
        startsAt: hhmm(b.starts_at),
        endsAt: hhmm(b.ends_at),
      });
    for (const t of await tx.db
      .selectFrom('platform.resource_time_off')
      .select([
        'resource_id',
        sql<string>`first_day::text`.as('first_day'),
        sql<string>`last_day::text`.as('last_day'),
      ])
      .where('resource_id', 'in', candidates)
      .where(sql<boolean>`last_day >= (${p.firstDay}::date - 1) and first_day <= (${p.lastDay}::date + 1)`)
      .execute())
      byId.get(t.resource_id)?.timeOff.push({ firstDay: t.first_day, lastDay: t.last_day });
  }

  // occupancy around the searched days (two days either side cover every zone offset and every buffer)
  const from = new Date(Date.parse(`${p.firstDay}T00:00:00Z`) - 2 * DAY_MS);
  const to = new Date(Date.parse(`${p.lastDay}T00:00:00Z`) + 3 * DAY_MS);
  const occupied =
    candidates.length === 0 || p.ignoreOccupancy
      ? []
      : (
          await sql<{ resource_id: string; s: Date; e: Date }>`
            select o.resource_id, lower(o.occupied) as s, upper(o.occupied) as e
            from platform.resource_occupancy o
            left join platform.slot_reservation r on r.id = o.reservation_id
            where o.resource_id = any(${candidates}::uuid[])
              and o.active and not o.overbooked
              and (o.reservation_id is null or (r.state = 'active' and r.expires_at > ${p.now}))
              and o.occupied && tstzrange(${from}, ${to}, '[)')`.execute(tx.db)
        ).rows.map((o) => ({ resourceId: o.resource_id, start: o.s, end: o.e }));

  return {
    kind: 'ok',
    input: {
      zone: loc.time_zone,
      holidays: locale?.settings.holidays ?? [],
      range: { firstDay: p.firstDay, lastDay: p.lastDay },
      now: p.now,
      rules: {
        slotGranularityMin: rules.slotGranularityMin,
        minNoticeMin: rules.minNoticeMin,
        maxDaysAhead: rules.maxDaysAhead,
      },
      locationOpeningHours: opening.map((o) => ({
        weekday: o.weekday,
        opensAt: hhmm(o.opens_at),
        closesAt: hhmm(o.closes_at),
      })),
      locationClosures: closures.map((c) => ({ firstDay: c.first_day, lastDay: c.last_day })),
      resources: candidates.map((id) => ({ id, ...(byId.get(id) as typeof empty) })),
      occupied,
      service: {
        durationMin: svc.duration_minutes,
        bufferBeforeMin: svc.buffer_before_min,
        bufferAfterMin: svc.buffer_after_min,
        groupCapacity: svc.group_capacity,
      },
      maxSlots: p.maxSlots,
    },
  };
}
