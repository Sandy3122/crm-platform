// Synthetic items of the Unite "Needs attention" queue and a small stateful mock of its two routes (M3-13). Invented
// ids only: an item carries ids and codes, never a name or a PIN, and so does this mock. Own id prefix (`e1`, hex, so the
// `:id` matcher of synthetic.ts accepts it); synthetic.ts is not edited. The mock applies the API's own rules (which
// resolution fits which kind, 404 for an item that is unknown or already resolved) independently of the screen, so a
// screen that offered a wrong action would be refused here.
import type { Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { fieldProblem } from './forms';
import { bookingDetail, mockCalendar, sid } from './scheduling';
import { type Answer, id as coreId, json, notFound, page1 } from './synthetic';

type S = components['schemas'];
export type Item = S['UniteAttentionItem'];
type Kind = Item['kind'];

export const aid = (n: number): string => `01900000-0000-7000-8000-e1${String(n).padStart(10, '0')}`;

/** 19:00 UTC on the 10th: 23:00 on the 10th in Dubai, 00:30 on the 11th in Kolkata */
export const DUE = '2030-03-10T19:00:00.000Z';
export const RAISED = '2030-03-10T08:00:00.000Z';

export function item(n: number, kind: Kind, over: Partial<Item> = {}): Item {
  return {
    id: aid(n),
    kind,
    state: 'open',
    resolution: null,
    appointment_id: `APT-${1000 + n}`,
    booking_id: sid('booking', n),
    related_booking_id: null,
    location_id: coreId('location', 1),
    connection_id: '01900000-0000-7000-8000-d10000000001',
    due_at: null,
    created_at: new Date(Date.parse(RAISED) + n * 60_000).toISOString(),
    resolved_at: null,
    version: 1,
    ...over,
  };
}

/** Which resolutions the API accepts for a kind (05f contract text of resolveUniteAttention). */
const FITS: Record<string, Kind[] | 'all'> = {
  dismissed: 'all',
  confirmed_gone: ['missing', 'needs_attention'],
  linked: ['possible_rebooking'],
};

export interface World {
  items: Item[];
  /** every write the browser sent, in order */
  sent: Sent[];
  /** the query string of every list read, in order (the keys must be state, location_id, limit and cursor only) */
  reads: string[];
  /** an answer used for a resolve instead of the normal one */
  refuseResolve: Answer | null;
  /** a list answer used instead of the normal one (403, 500, slow) */
  listAnswer: Answer | null;
  /** items per page (0: all in one page) */
  pageSize: number;
  /** the booking detail answers, by booking id; a booking not here answers 404 */
  bookings: Record<string, S['BookingDetail']>;
  /** how long a resolve takes to answer, in ms (to look at the sending state) */
  delayMs: number;
  /** a hook run when a resolve arrives, before it is answered (to make another person get there first) */
  beforeResolve: ((w: World, id: string) => void) | null;
}

export const emptyWorld = (): World => ({
  items: [],
  sent: [],
  reads: [],
  refuseResolve: null,
  listAnswer: null,
  pageSize: 0,
  bookings: {},
  delayMs: 0,
  delayMs: 0,
  beforeResolve: null,
});

/** The booking behind an item, with a start the Calendar can open on (09:00 Dubai on the 11th unless told otherwise). */
export function bookingFor(it: Item, over: Partial<S['BookingDetail']> = {}): S['BookingDetail'] {
  return bookingDetail(Number(it.id.slice(-4)), { id: it.booking_id ?? sid('booking', 1), location_id: it.location_id, ...over });
}

function listAnswer(w: World): Answer {
  return (route: Route) => {
    if (w.listAnswer) return w.listAnswer(route);
    const url = new URL(route.request().url());
    w.reads.push(url.search);
    const state = url.searchParams.get('state');
    const loc = url.searchParams.get('location_id');
    const kind = url.searchParams.get('kind');
    const cursor = url.searchParams.get('cursor');
    const rows = w.items
      .filter((i) => (!state || i.state === state) && (!loc || i.location_id === loc) && (!kind || i.kind === kind))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const size = w.pageSize || rows.length || 1;
    const at = cursor ? Number(cursor.replace('cursor-', '')) : 0;
    const next = at + size < rows.length ? `cursor-${at + size}` : null;
    return route.fulfill({ json: { data: rows.slice(at, at + size), next_cursor: next } });
  };
}

function resolveAnswer(w: World): Answer {
  return async (route: Route) => {
    const req = route.request();
    let body: unknown;
    try {
      body = req.postDataJSON() ?? undefined;
    } catch {
      body = undefined;
    }
    w.sent.push({ method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body });
    const id = new URL(req.url()).pathname.split('/').at(-2) ?? '';
    if (w.delayMs) await new Promise((r) => setTimeout(r, w.delayMs));
    w.beforeResolve?.(w, id);
    if (w.refuseResolve) return w.refuseResolve(route);
    const found = w.items.find((i) => i.id === id);
    if (!found || found.state === 'resolved') return notFound(route);
    const resolution = (body as { resolution?: string } | undefined)?.resolution ?? '';
    const fits = FITS[resolution];
    if (!fits || (fits !== 'all' && !fits.includes(found.kind))) {
      return fieldProblem(400, [{ field: 'resolution', code: 'resolution_not_allowed' }])(route);
    }
    found.state = 'resolved';
    found.resolution = resolution as Item['resolution'];
    found.resolved_at = '2030-03-11T08:00:00.000Z';
    found.version += 1;
    return route.fulfill({ status: 200, json: found });
  };
}

/** The whole page's API: the queue's two routes, the Locations of the tenant and the Calendar's (for "Open in calendar"). */
export async function mockAttention(
  page: import('@playwright/test').Page,
  w: World,
  locations: S['Location'][],
  extra: Record<string, Answer> = {},
): Promise<void> {
  await mockCalendar(page, {}, {
    '/v1/locations': page1(locations),
    '/v1/integrations/unite/attention': listAnswer(w),
    '/v1/integrations/unite/attention/:id/resolve': resolveAnswer(w),
    '/v1/bookings/:id': (route) => {
      const id = new URL(route.request().url()).pathname.split('/').at(-1) ?? '';
      const found = w.bookings[id];
      return found ? route.fulfill({ json: found }) : notFound(route);
    },
    ...extra,
  });
}

export { json };
