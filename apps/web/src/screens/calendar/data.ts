// What the Calendar reads (M2-10), each one a TanStack Query under a key of ids and dates only (no names, no
// times of a person) and kept in memory; clearClientState() empties them with the rest of the query cache.
// Every call follows the cursor pages (limit 200) up to a safety cap; a list that hits the cap says so
// (`truncated`) so the screen can tell the person instead of silently showing part of a day.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { commonStarts, DEFAULT_STEP, type LocalDate } from './calendar-math';

type S = components['schemas'];
export type Service = S['BookingService'];
export type Resource = S['BookableResource'];
export type OpeningHoursRow = S['LocationOpeningHours'];
export type Closure = S['LocationClosure'];
export type Booking = S['Booking'];
export type BookingDetail = S['BookingDetail'];
export type AvailableSlot = S['AvailableSlot'];

export const PAGE = 200;
/** Safety cap on pages followed per list (a Location has a handful of resources; a week a few hundred bookings). */
const MAX_PAGES = 10;

interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export interface Rows<T> {
  rows: T[];
  /** the cap was reached with more pages left: the list is not complete */
  truncated: boolean;
}

export async function allPages<T>(read: (cursor: string | undefined) => Promise<Page<T>>): Promise<Rows<T>> {
  const rows: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await read(cursor);
    rows.push(...result.data);
    if (!result.next_cursor) return { rows, truncated: false };
    cursor = result.next_cursor;
  }
  return { rows, truncated: true };
}

/** GET /v1/scheduling/services (needs scheduling.view). Names and colours of the blocks. */
export function useServices() {
  return useQuery({
    queryKey: ['scheduling', 'services'],
    staleTime: 5 * 60_000,
    queryFn: () =>
      allPages<Service>(async (cursor) =>
        unwrap(
          await api().GET('/v1/scheduling/services', {
            params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
          }),
        ),
      ),
  });
}

/** GET /v1/scheduling/resources?location_id= (needs scheduling.view): the columns of the day view. */
export function useResources(locationId: string | null) {
  return useQuery({
    queryKey: ['scheduling', 'resources', locationId],
    enabled: !!locationId,
    staleTime: 60_000,
    queryFn: () =>
      allPages<Resource>(async (cursor) =>
        unwrap(
          await api().GET('/v1/scheduling/resources', {
            params: { query: { limit: PAGE, location_id: locationId ?? '', ...(cursor ? { cursor } : {}) } },
          }),
        ),
      ),
  });
}

/** GET /v1/scheduling/locations/{id}/opening-hours: local wall-clock times in the Location's own zone. */
export function useOpeningHours(locationId: string | null) {
  return useQuery({
    queryKey: ['scheduling', 'opening-hours', locationId],
    enabled: !!locationId,
    staleTime: 60_000,
    queryFn: () =>
      allPages<OpeningHoursRow>(async (cursor) =>
        unwrap(
          await api().GET('/v1/scheduling/locations/{id}/opening-hours', {
            params: { path: { id: locationId ?? '' }, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
          }),
        ),
      ),
  });
}

/** GET /v1/scheduling/locations/{id}/closures: inclusive local dates. */
export function useClosures(locationId: string | null) {
  return useQuery({
    queryKey: ['scheduling', 'closures', locationId],
    enabled: !!locationId,
    staleTime: 60_000,
    queryFn: () =>
      allPages<Closure>(async (cursor) =>
        unwrap(
          await api().GET('/v1/scheduling/locations/{id}/closures', {
            params: { path: { id: locationId ?? '' }, query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
          }),
        ),
      ),
  });
}

/**
 * GET /v1/bookings for the days on screen. `from` and `to` are the instants that bound the days on the
 * Location's clock (calendar-math.ts rangeInstants). Only `booked` ones unless `includeCancelled`. The week view
 * asks for one resource (`resourceId` only narrows the list).
 *
 * While the next range loads, the previous answer stays on screen (so the scroll position survives Previous and
 * Next) but ONLY for the same Location: another Location's bookings are never shown under this one. The grid places
 * each booking by its own date, so rows of another range do not land on the wrong day. The list is read again every
 * minute while the tab is visible (TanStack pauses it in a hidden tab), so a booking made at the front desk appears.
 *
 * `newHeld`: the API says that new bookings of this Location's outside system may be missing.
 */
export function useBookings(opts: {
  locationId: string | null;
  range: { from: string; to: string } | null;
  resourceId: string | null;
  includeCancelled: boolean;
}) {
  const { locationId, range, resourceId, includeCancelled } = opts;
  return useQuery({
    queryKey: [
      'bookings',
      'calendar',
      { locationId, from: range?.from, to: range?.to, resourceId, includeCancelled },
    ],
    enabled: !!locationId && !!range,
    staleTime: 15_000,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    placeholderData: (previous, previousQuery) => {
      const before = previousQuery?.queryKey[2] as { locationId?: string | null } | undefined;
      return before?.locationId === locationId ? keepPreviousData(previous) : undefined;
    },
    queryFn: async () => {
      let newHeld = false;
      const rows = await allPages<Booking>(async (cursor) => {
        const page = await unwrap(
          await api().GET('/v1/bookings', {
            params: {
              query: {
                from: range?.from ?? '',
                to: range?.to ?? '',
                location_id: locationId ?? '',
                limit: PAGE,
                ...(resourceId ? { resource_id: resourceId } : {}),
                ...(includeCancelled ? {} : { status: 'booked' as const }),
                ...(cursor ? { cursor } : {}),
              },
            },
          }),
        );
        if (page.new_bookings_held) newHeld = true;
        return page;
      });
      return { ...rows, newHeld };
    },
  });
}

/** GET /v1/bookings/{id}: read-only detail for the side sheet. Attendee names are not in this answer and are not asked for. */
export function useBookingDetail(id: string | null) {
  return useQuery({
    queryKey: ['bookings', id],
    enabled: !!id,
    staleTime: 15_000,
    queryFn: async () => unwrap(await api().GET('/v1/bookings/{id}', { params: { path: { id: id ?? '' } } })),
  });
}

/**
 * The slot step (minutes) of a Location: GET /v1/scheduling/locations/{id}/booking-rules. The moves (drag, Move
 * dialog) snap to it. Not needed to draw the grid, so a failure is not shown: the platform default (15) is used.
 */
export function useSlotStep(locationId: string | null): number {
  const rules = useQuery({
    queryKey: ['scheduling', 'booking-rules', locationId],
    enabled: !!locationId,
    staleTime: 5 * 60_000,
    queryFn: async () =>
      unwrap(
        await api().GET('/v1/scheduling/locations/{id}/booking-rules', {
          params: { path: { id: locationId ?? '' } },
        }),
      ),
  });
  const step = rules.data?.slot_granularity_min;
  return typeof step === 'number' && step >= 1 ? step : DEFAULT_STEP;
}

/**
 * The start times (local "HH:MM") at which a booking's service is free on one local day, for the Move dialog. The
 * availability call takes ONE resource, so a booking with several resources asks once per resource and keeps only the
 * starts free for all of them. The slots count the booking's own place as taken, so a move that overlaps itself is
 * not listed: the dialog also takes any time on the slot step, and the reschedule call decides.
 */
export function useFreeStarts(opts: {
  enabled: boolean;
  locationId: string | null;
  serviceId: string | null;
  resourceIds: readonly string[];
  date: LocalDate | null;
  zone: string;
}) {
  const { enabled, locationId, serviceId, resourceIds, date, zone } = opts;
  return useQuery({
    queryKey: ['scheduling', 'availability', locationId, serviceId, [...resourceIds].sort(), date, zone],
    enabled: enabled && !!locationId && !!serviceId && !!date,
    staleTime: 15_000,
    retry: false,
    queryFn: async () => {
      const ask = async (resourceId: string | null) =>
        unwrap(
          await api().GET('/v1/scheduling/availability', {
            params: {
              query: {
                location_id: locationId ?? '',
                service_id: serviceId ?? '',
                from: date ?? '',
                to: date ?? '',
                limit: 500,
                ...(resourceId ? { resource_id: resourceId } : {}),
              },
            },
          }),
        );
      const answers = await Promise.all(resourceIds.length > 0 ? resourceIds.map(ask) : [ask(null)]);
      return {
        starts: commonStarts(
          answers.flatMap((a) => a.data),
          resourceIds,
          date ?? '',
          zone,
        ),
        truncated: answers.some((a) => a.truncated),
      };
    },
  });
}
