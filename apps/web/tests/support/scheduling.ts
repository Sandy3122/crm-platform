// Synthetic scheduling data and the one API mock the Calendar needs (M2-10). Invented names only. Own id prefixes
// (hex, so the `:id` matcher of synthetic.ts accepts them); synthetic.ts is not edited.
import type { Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { type Answer, id as coreId, json, mockApi, page1 } from './synthetic';

type S = components['schemas'];

const PREFIX = { service: 'a1', resource: 'a2', booking: 'a3', hours: 'a4', closure: 'a5' } as const;

/** A valid UUID: `sid('service', 2)` is `01900000-0000-7000-8000-a10000000002`. */
export const sid = (kind: keyof typeof PREFIX, n = 1): string =>
  `01900000-0000-7000-8000-${PREFIX[kind]}${String(n).padStart(10, '0')}`;

export const LOCATION_ID = coreId('location', 1);

export function service(n = 1, over: Partial<S['BookingService']> = {}): S['BookingService'] {
  return {
    id: sid('service', n),
    name: `Test service ${n}`,
    duration_minutes: 30,
    buffer_before_min: 0,
    buffer_after_min: 0,
    group_capacity: 1,
    version: 1,
    created_at: '2029-01-01T00:00:00.000Z',
    updated_at: '2029-01-01T00:00:00.000Z',
    ...over,
  };
}

export function resource(n = 1, over: Partial<S['BookableResource']> = {}): S['BookableResource'] {
  return {
    id: sid('resource', n),
    name: `Test resource ${n}`,
    location_id: LOCATION_ID,
    resource_type_id: null,
    membership_id: null,
    no_crm_user: true,
    version: 1,
    created_at: '2029-01-01T00:00:00.000Z',
    updated_at: '2029-01-01T00:00:00.000Z',
    ...over,
  };
}

export function booking(n = 1, over: Partial<S['Booking']> = {}): S['Booking'] {
  return {
    id: sid('booking', n),
    location_id: LOCATION_ID,
    service_id: sid('service', 1),
    starts_at: '2030-03-11T05:00:00.000Z', // 09:00 in Dubai
    ends_at: '2030-03-11T05:30:00.000Z',
    status: 'booked',
    capacity: 1,
    version: 1,
    resource_ids: [sid('resource', 1)],
    attendee_count: 1,
    created_at: '2030-03-01T08:00:00.000Z',
    updated_at: '2030-03-01T08:00:00.000Z',
    ...over,
  };
}

export function bookingDetail(n = 1, over: Partial<S['BookingDetail']> = {}): S['BookingDetail'] {
  const base = booking(n, over as Partial<S['Booking']>);
  return {
    ...base,
    cancel_reason: null,
    attendees: [
      { id: sid('booking', 900 + n), contact_id: null, status: 'confirmed', overbooked: false, attended_at: null },
    ],
    ...over,
  };
}

export function openingHours(weekday: number, from = '09:00', to = '18:00', n = weekday): S['LocationOpeningHours'] {
  return { id: sid('hours', n), weekday, from, to };
}

/** Monday to Saturday, 09:00 to 18:00 (a Sunday is not open). */
export const WEEK_HOURS = [1, 2, 3, 4, 5, 6].map((d) => openingHours(d));

export function closure(
  first_day: string,
  last_day = first_day,
  category: S['LocationClosure']['category'] = 'holiday',
  n = 1,
): S['LocationClosure'] {
  return { id: sid('closure', n), first_day, last_day, category };
}

/** An answer that keeps the query string of every request it saw. */
export function seen(inner: Answer): Answer & { urls: URL[] } {
  const urls: URL[] = [];
  return Object.assign(
    (route: Route) => {
      urls.push(new URL(route.request().url()));
      return inner(route);
    },
    { urls },
  );
}

/** The bookings API as the server answers: `status` narrows the rows, `resource_id` too. */
export const bookingsAnswer =
  (rows: S['Booking'][]): Answer =>
  (route) => {
    const q = new URL(route.request().url()).searchParams;
    const status = q.get('status');
    const resourceId = q.get('resource_id');
    return page1(
      rows
        .filter((b) => !status || b.status === status)
        .filter((b) => !resourceId || b.resource_ids.includes(resourceId)),
    )(route);
  };

export interface CalendarData {
  services?: S['BookingService'][];
  resources?: S['BookableResource'][];
  hours?: S['LocationOpeningHours'][];
  closures?: S['LocationClosure'][];
  bookings?: S['Booking'][];
  detail?: S['BookingDetail'];
}

/** Every call the Calendar makes, answered. `over` replaces any of them (keys are API paths). */
export async function mockCalendar(
  page: Parameters<typeof mockApi>[0],
  data: CalendarData = {},
  over: Record<string, Answer> = {},
): Promise<void> {
  await mockApi(page, {
    '/v1/scheduling/services': page1(data.services ?? [service(1), service(2, { name: 'Test group class', group_capacity: 4 })]),
    '/v1/scheduling/resources': page1(data.resources ?? [resource(1, { name: 'Test Dr One' }), resource(2, { name: 'Test Chair Two' })]),
    '/v1/scheduling/locations/:id/opening-hours': page1(data.hours ?? WEEK_HOURS),
    '/v1/scheduling/locations/:id/closures': page1(data.closures ?? []),
    '/v1/bookings': bookingsAnswer(data.bookings ?? []),
    '/v1/bookings/:id': json(data.detail ?? bookingDetail(1)),
    ...over,
  });
}

/** One person on a booking. `contactId` null is a Contact the caller may not see. */
export function attendee(n: number, contactId: string | null, status: S['BookingAttendee']['status'] = 'confirmed'): S['BookingAttendee'] {
  return { id: sid('booking', 900 + n), contact_id: contactId, status, overbooked: false, attended_at: null };
}
