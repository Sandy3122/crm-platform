// A stateful server for the people on ONE booking (M2-12): the Playwright mock the booking sheet's People section talks
// to. It keeps the booking's attendees, applies the five rules the API has (what each action needs, the last person,
// duplicates, a full session, the over-capacity request), records every POST as the browser sent it (path, body,
// Idempotency-Key, If-Match) and answers the booking detail and the bookings list from the same state, so a screen that
// reads again after a write sees the change. Kept in its own file so the other builders' appends to scheduling.ts do
// not meet it. Synthetic names only.
import type { Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { type CalendarData, bookingsAnswer, sid } from './scheduling';
import { type Answer, contact, id as coreId, json } from './synthetic';

type S = components['schemas'];

export interface Call {
  /** `confirm`, `attended`, `no-show`, `cancel` (a person), `add`, or `cancel-booking` */
  action: string;
  attendeeId: string | null;
  /** the parsed JSON body, undefined when none was sent */
  body: unknown;
  key: string | null;
  ifMatch: string | null;
}

export interface PeopleOptions {
  /** every write waits this long before it answers (to hold the pending state, to press twice) */
  delayMs?: number;
  /** false: the over-capacity request answers 403 */
  canOverbook?: boolean;
  /** a write that answers something else than the rules would (a 422, a 500...) */
  refuse?: (call: Call) => Answer | undefined;
}

const problem = (status: number, code: string, errors?: { field: string; code: string }[]): Answer => (route) =>
  route.fulfill({
    status,
    contentType: 'application/problem+json',
    headers: { 'x-correlation-id': 'corr-0001' },
    body: JSON.stringify({
      type: `https://example.test/problems/${code}`,
      title: 'Problem',
      status,
      code,
      ...(errors ? { errors } : {}),
    }),
  });

const active = (a: S['BookingAttendee']) => a.status !== 'cancelled';

export function peopleServer(initial: S['BookingDetail'], opts: PeopleOptions = {}) {
  const detail: S['BookingDetail'] = structuredClone(initial);
  const calls: Call[] = [];
  let next = 700;

  const summary = (): S['Booking'] => {
    const { cancel_reason: _r, attendees: _a, ...rest } = detail;
    return { ...rest, attendee_count: detail.attendees.filter(active).length };
  };
  const sync = () => {
    detail.attendee_count = detail.attendees.filter(active).length;
    detail.version += 1;
  };

  const handle =
    (action: string, apply: (call: Call, who: S['BookingAttendee'] | undefined, route: Route) => Answer): Answer =>
    async (route) => {
      const req = route.request();
      const parts = new URL(req.url()).pathname.split('/');
      const attendeeId = action === 'add' || action === 'cancel-booking' ? null : (parts.at(-2) ?? null);
      const headers = req.headers();
      const call: Call = {
        action,
        attendeeId,
        body: req.postData() ? req.postDataJSON() : undefined,
        key: headers['idempotency-key'] ?? null,
        ifMatch: headers['if-match'] ?? null,
      };
      calls.push(call);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const refused = opts.refuse?.(call);
      if (refused) return refused(route);
      return apply(call, detail.attendees.find((a) => a.id === attendeeId), route)(route);
    };

  const move =
    (to: S['BookingAttendee']['status'], from: S['BookingAttendee']['status'][]) =>
    (_c: Call, who: S['BookingAttendee'] | undefined): Answer => {
      if (!who) return problem(404, 'not_found');
      if (detail.status === 'cancelled') return problem(409, 'booking_cancelled');
      if (!from.includes(who.status)) return problem(400, 'bad_request', [{ field: 'status', code: 'not_allowed_now' }]);
      if (to === 'cancelled' && detail.attendees.filter(active).length === 1) {
        return problem(400, 'bad_request', [{ field: 'attendee', code: 'last_attendee' }]);
      }
      who.status = to;
      if (to === 'attended') who.attended_at = '2030-03-11T05:10:00.000Z';
      sync();
      return (route) => route.fulfill({ status: 200, json: { id: who.id, status: to, version: detail.version } });
    };

  const routes: Record<string, Answer> = {
    '/v1/bookings/:id': (route) => (route.request().method() === 'GET' ? route.fulfill({ json: detail }) : route.fallback()),
    '/v1/bookings': (route) => bookingsAnswer([summary()])(route),
    '/v1/bookings/:id/attendees/:id/confirm': handle('confirm', move('confirmed', ['booked'])),
    '/v1/bookings/:id/attendees/:id/attended': handle('attended', move('attended', ['booked', 'confirmed'])),
    '/v1/bookings/:id/attendees/:id/no-show': handle('no-show', move('no_show', ['booked', 'confirmed'])),
    '/v1/bookings/:id/attendees/:id/cancel': handle('cancel', move('cancelled', ['booked', 'confirmed'])),
    '/v1/bookings/:id/attendees': handle('add', (call) => {
      const body = call.body as { contact_id: string; overbook?: { reason: string } };
      if (detail.status === 'cancelled') return problem(409, 'booking_cancelled');
      if (detail.attendees.some((a) => active(a) && a.contact_id === body.contact_id)) {
        return problem(400, 'bad_request', [{ field: 'contact_id', code: 'duplicate' }]);
      }
      const full = detail.attendees.filter(active).length >= detail.capacity;
      if (full && !body.overbook) return problem(409, 'capacity_full');
      if (full && opts.canOverbook === false) return problem(403, 'forbidden');
      detail.attendees.push({
        id: sid('booking', next++),
        contact_id: body.contact_id,
        status: 'booked',
        overbooked: full,
        attended_at: null,
      });
      sync();
      return (route) => route.fulfill({ status: 201, json: summary() });
    }),
    '/v1/bookings/:id/cancel': handle('cancel-booking', (call) => {
      const body = call.body as { reason?: string };
      if (!body.reason || body.reason.length > 300) return problem(400, 'bad_request', [{ field: 'reason', code: 'required' }]);
      detail.status = 'cancelled';
      detail.cancel_reason = body.reason;
      for (const a of detail.attendees) if (active(a) && a.status !== 'attended' && a.status !== 'no_show') a.status = 'cancelled';
      sync();
      return (route) => route.fulfill({ status: 200, json: summary() });
    }),
  };

  const data = (over: CalendarData = {}): CalendarData => ({ ...over, detail, bookings: [summary()] });
  return { routes, calls, detail, data };
}

/** One POST /v1/search as the browser sent it. */
export interface Searched {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: { entity_type: string; name?: string; phone?: string; external_ref?: string; limit?: number; cursor?: string };
}

/** The Contacts of a tenant: a list read 25 at a time with a cursor, and one read per Contact. Every list request is kept. */
export function contactsServer(
  total: number,
  /** change one Contact (leave fields out, clear the name...) */
  tweak: (n: number, c: S['Contact']) => S['Contact'] = (_n, c) => c,
) {
  const urls: URL[] = [];
  const named = (n: number) => tweak(n, contact(n, { name: `Test Contact ${n}` }));
  const list: Answer = (route) => {
    const url = new URL(route.request().url());
    urls.push(url);
    const limit = Number(url.searchParams.get('limit') ?? 25);
    const from = Number((url.searchParams.get('cursor') ?? 'cursor-0').replace('cursor-', ''));
    const rows = Array.from({ length: Math.max(0, Math.min(limit, total - from)) }, (_, i) => named(from + i + 1));
    const end = from + rows.length;
    return route.fulfill({ json: { data: rows, next_cursor: end < total ? `cursor-${end}` : null } });
  };
  const one: Answer = (route) => {
    const n = Number(new URL(route.request().url()).pathname.slice(-10));
    return json(named(n))(route);
  };
  // POST /v1/search (M3-01): every request is kept (its address, headers and body). A name is matched as a prefix of each
  // word; a phone answers the Contact whose number is the last two digits (...07 is Test Contact 7). 50 a page, cursor-N.
  const searches: Searched[] = [];
  const search: Answer = (route) => {
    const request = route.request();
    const body = request.postDataJSON() as Searched['body'];
    searches.push({ url: new URL(request.url()), method: request.method(), headers: request.headers(), body });
    const all = Array.from({ length: total }, (_, i) => ({ n: i + 1, c: named(i + 1) })).filter(({ n, c }) => {
      if (body.name !== undefined) {
        const words = body.name.toLocaleLowerCase().split(/\s+/).filter(Boolean);
        const have = (c.name ?? '').toLocaleLowerCase().split(/\s+/);
        return words.every((w) => have.some((h) => h.startsWith(w)));
      }
      if (body.phone !== undefined) return Number(body.phone.replace(/\D/g, '').slice(-2)) === n;
      return false;
    }).map(({ c }) => c);
    const from = Number((body.cursor ?? 'cursor-0').replace('cursor-', ''));
    const size = body.limit ?? 50;
    const page = all.slice(from, from + size);
    const end = from + page.length;
    return route.fulfill({
      json: {
        data: page.map((c) => {
          // the hints the API adds under a name: the last four digits of the primary phone, and the date of birth
          const phones = (c.contact_points ?? []).filter((p) => p.kind === 'phone');
          const phone = phones.find((p) => p.primary) ?? phones[0];
          return {
            id: c.id,
            name: c.name ?? '',
            location_id: c.location_id ?? null,
            date_of_birth: c.date_of_birth ?? null,
            phone_last4: phone ? phone.display.replace(/\D/g, '').slice(-4) : null,
          };
        }),
        next_cursor: end < all.length ? `cursor-${end}` : null,
      },
    });
  };
  return {
    routes: { '/v1/contacts': list, '/v1/contacts/:id': one, '/v1/search': search } as Record<string, Answer>,
    urls,
    searches,
    idOf: (n: number) => coreId('contact', n),
  };
}
