// Synthetic Unite connections and a small stateful mock of the admin API (M3-12). Invented names and ids only; no
// credential ever has a real shape (the markers are plain strings a test can search for). Own id prefixes in hex so
// the `:id` matcher of synthetic.ts accepts them; synthetic.ts is not edited.
import type { Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { service, sid } from './scheduling';
import { type Answer, json, location, mockApi, page1 } from './synthetic';

type S = components['schemas'];

export const uid = (kind: 'd1' | 'd2' | 'd3' | 'd4' | 'd5', n: number): string =>
  `01900000-0000-7000-8000-${kind}${String(n).padStart(10, '0')}`;

/** 19:00 UTC on the 10th: 23:00 on the 10th in Dubai, 00:30 on the 11th in Kolkata (a different day) */
export const LAST_SUCCESS = '2030-03-10T19:00:00.000Z';
export const FALLBACK = service(9, { name: 'Unmapped visit type (Test connection A)' });

export function connection(n: number, over: Partial<S['UniteConnection']> = {}): S['UniteConnection'] {
  return {
    id: uid('d1', n),
    name: `Test connection ${String.fromCharCode(64 + n)}`,
    environment: 'sandbox',
    state: 'active',
    health: 'healthy',
    consecutive_failures: 0,
    last_success_at: LAST_SUCCESS,
    last_failure_at: null,
    fallback_service_id: FALLBACK.id,
    version: 1,
    created_at: '2030-03-01T08:00:00.000Z',
    updated_at: '2030-03-01T08:00:00.000Z',
    ...over,
  };
}

export function binding(n: number, connectionId: string, locationId: string, clinic: string): S['UniteBinding'] {
  return {
    id: uid('d2', n),
    connection_id: connectionId,
    location_id: locationId,
    external_clinic_id: clinic,
    finance_clinic_id: null,
    state: 'active',
    created_at: '2030-03-01T08:00:00.000Z',
  };
}

export function visitType(n: number, raw: string, serviceId: string | null): S['UniteVisitType'] {
  return {
    id: uid('d3', n),
    raw_value: raw,
    service_id: serviceId,
    first_seen_at: '2030-03-02T08:00:00.000Z',
    updated_at: '2030-03-02T08:00:00.000Z',
  };
}

export function doctor(n: number, name: string): S['UniteDoctor'] {
  return {
    id: uid('d4', n),
    doctor_id: `DR-${100 + n}`,
    external_name: name,
    resource_id: sid('resource', n),
    created_at: '2030-03-02T08:00:00.000Z',
  };
}

/** What the mock holds and records. Change `conns`, `bindings`... before the page loads; read `sent` after. */
export interface World {
  conns: S['UniteConnection'][];
  bindings: Record<string, S['UniteBinding'][]>;
  visits: Record<string, S['UniteVisitType'][]>;
  doctors: Record<string, S['UniteDoctor'][]>;
  /** every write the browser sent, in order */
  sent: Sent[];
  /** an answer used for a write instead of the normal one (a refusal): by action */
  refuse: Partial<Record<'create' | 'rotate' | 'bind' | 'unbind' | 'pause' | 'resume' | 'map' | 'schedule' | 'syncNow', Answer>>;
}

/** The next planned time the mock reports for a connection that is not manual (a fixed, synthetic instant). */
export const NEXT_SYNC = '2030-03-11T04:00:00.000Z';

export const emptyWorld = (): World => ({ conns: [], bindings: {}, visits: {}, doctors: {}, sent: [], refuse: {} });

const segments = (route: Route): string[] => new URL(route.request().url()).pathname.split('/');

function record(w: World, route: Route): void {
  const req = route.request();
  let body: unknown;
  try {
    body = req.postDataJSON() ?? undefined;
  } catch {
    body = undefined;
  }
  w.sent.push({ method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body });
}

/** The routes of the admin API over a World, for mockApi. */
export function uniteRoutes(w: World): Record<string, Answer> {
  const find = (route: Route) => {
    const found = w.conns.find((c) => c.id === segments(route)[5]);
    if (!found) throw new Error('unknown connection in a test');
    return found;
  };
  const detail = (c: S['UniteConnection']) => ({
    ...c,
    next_sync_at: c.sync_mode === 'manual' ? null : NEXT_SYNC,
    last_contract_check_at: null,
    last_contract_check_ok: null,
    locations: w.bindings[c.id] ?? [],
  });
  const action =
    (op: keyof World['refuse'], run: (route: Route) => unknown, status = 200): Answer =>
    (route) => {
      record(w, route);
      const refusal = w.refuse[op];
      if (refusal) return refusal(route);
      return route.fulfill({ status, json: run(route) });
    };
  const setHealth = (health: 'healthy' | 'paused') => (route: Route) => {
    const c = find(route);
    c.health = health;
    if (health === 'healthy') c.consecutive_failures = 0;
    return c;
  };
  return {
    '/v1/integrations/unite/connections': (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { data: w.conns, next_cursor: null } });
      return action('create', (r) => {
        const body = r.request().postDataJSON() as { name: string; environment: S['UniteConnection']['environment'] };
        const made = connection(w.conns.length + 1, {
          name: body.name,
          environment: body.environment,
          last_success_at: null,
        });
        w.conns.push(made);
        return made;
      }, 201)(route);
    },
    '/v1/integrations/unite/connections/:id': (route) => route.fulfill({ json: detail(find(route)) }),
    '/v1/integrations/unite/connections/:id/credentials': action('rotate', (r) => {
      const c = find(r);
      c.version += 1;
      return c;
    }),
    '/v1/integrations/unite/connections/:id/pause': action('pause', setHealth('paused')),
    '/v1/integrations/unite/connections/:id/resume': action('resume', setHealth('healthy')),
    '/v1/integrations/unite/connections/:id/sync-schedule': action('schedule', (r) => {
      const c = find(r);
      const body = r.request().postDataJSON() as { mode: 'continuous' | 'scheduled' | 'manual'; times?: string[]; days?: number[] };
      c.sync_mode = body.mode;
      c.sync_times = body.mode === 'scheduled' ? (body.times ?? []) : [];
      c.sync_days = body.mode === 'scheduled' ? (body.days ?? [1, 2, 3, 4, 5, 6, 7]) : [1, 2, 3, 4, 5, 6, 7];
      return c;
    }),
    '/v1/integrations/unite/connections/:id/sync-now': action('syncNow', (r) => {
      const c = find(r);
      c.last_manual_sync_at = '2030-03-11T08:00:00.000Z';
      return c;
    }),
    '/v1/integrations/unite/connections/:id/bind': action(
      'bind',
      (r) => {
        const c = find(r);
        const body = r.request().postDataJSON() as { location_id: string; external_clinic_id: string };
        const made = binding((w.bindings[c.id]?.length ?? 0) + 20, c.id, body.location_id, body.external_clinic_id);
        w.bindings[c.id] = [...(w.bindings[c.id] ?? []), made];
        return made;
      },
      201,
    ),
    '/v1/integrations/unite/connections/:id/unbind': action('unbind', (r) => {
      const c = find(r);
      const body = r.request().postDataJSON() as { location_id: string };
      const gone = (w.bindings[c.id] ?? []).find((b) => b.location_id === body.location_id);
      w.bindings[c.id] = (w.bindings[c.id] ?? []).filter((b) => b.location_id !== body.location_id);
      return { ...gone, state: 'disabled' };
    }),
    '/v1/integrations/unite/connections/:id/visit-types': (route) =>
      route.fulfill({ json: { data: w.visits[find(route).id] ?? [], next_cursor: null } }),
    '/v1/integrations/unite/connections/:id/visit-types/:id': action('map', (r) => {
      const c = find(r);
      const visitId = segments(r)[7];
      const body = r.request().postDataJSON() as { service_id: string | null };
      const row = (w.visits[c.id] ?? []).find((v) => v.id === visitId);
      if (row) row.service_id = body.service_id;
      return row;
    }),
    '/v1/integrations/unite/connections/:id/doctors': (route) =>
      route.fulfill({ json: { data: w.doctors[find(route).id] ?? [], next_cursor: null } }),
  };
}

export const SERVICES = [service(1), service(2, { name: 'Test whitening' }), FALLBACK];

/** The whole page's API: the Unite routes, the Locations of the tenant and the services. */
export async function mockUnite(
  page: import('@playwright/test').Page,
  w: World,
  locations: S['Location'][] = [location()],
  extra: Record<string, Answer> = {},
): Promise<void> {
  await mockApi(page, {
    '/v1/locations': page1(locations),
    '/v1/scheduling/services': page1(SERVICES),
    ...uniteRoutes(w),
    ...extra,
  });
}

export { json };
