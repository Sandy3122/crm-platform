// Synthetic webhooks, deliveries, service clients and a small stateful mock of the webhook API (M12-15). Invented ids, hosts
// and keys only (example.test hosts, plain marker strings). Own id prefixes in hex so the `:id` matcher of synthetic.ts takes
// them; synthetic.ts is not edited. Every write is recorded in order.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { type Answer, json, mockApi, page1, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];

export const PAGE = '/settings/developers/webhooks';
export const USAGE_PAGE = '/settings/developers/api-usage';
export const NOW = '2030-03-11T08:00:00.000Z';

export const endpointId = (n: number): string => `01900000-0000-7000-8000-d1${String(n).padStart(10, '0')}`;
export const clientId = (n: number): string => `01900000-0000-7000-8000-d2${String(n).padStart(10, '0')}`;
export const deliveryId = (n: number): string => `01900000-0000-7000-8000-d3${String(n).padStart(10, '0')}`;

/** What a v1 endpoint's secret looks like: it must never reach storage, the address, the title or a later page. */
export const SECRET = 'whsec_marker-marker-marker-marker';
export const PUBLIC_KEY = 'whpk_marker-marker-marker-marker';

export function client(n: number, over: Partial<S['ServiceClient']> = {}): S['ServiceClient'] {
  return {
    id: clientId(n),
    client_id: `sc1.test.client${n}`,
    name: n === 1 ? 'Partner booking app' : `Partner client ${n}`,
    purpose: 'Test purpose',
    owner_membership_id: null,
    status: 'active',
    auth_method: 'private_key_jwt',
    public_key_thumbprint: 'thumb-test',
    previous_key_thumbprint: null,
    previous_key_expires_at: null,
    key_rotated_at: null,
    created_at: '2030-02-01T08:00:00.000Z',
    disabled_at: null,
    etag: '1',
    ...over,
  };
}

export function endpoint(n: number, over: Partial<S['WebhookEndpoint']> = {}): S['WebhookEndpoint'] {
  return {
    id: endpointId(n),
    name: n === 1 ? 'Booking sync' : `Receiver ${n}`,
    service_client_id: clientId(1),
    service_client_status: 'active',
    url: `https://hooks${n}.example.test/in/${n}`,
    signature_scheme: 'v2a',
    subscriptions: [
      { resource_type: 'contact', change_types: ['created', 'updated', 'merged', 'erased', 'removed_from_scope'] },
      { resource_type: 'booking', change_types: ['created', 'updated'] },
    ],
    state: 'healthy',
    keys: [{ id: `01900000-0000-7000-8000-d4${String(n).padStart(10, '0')}`, public_key: PUBLIC_KEY, created_at: '2030-02-10T08:00:00.000Z', expires_at: null }],
    created_at: '2030-02-10T08:00:00.000Z',
    updated_at: '2030-03-01T08:00:00.000Z',
    etag: `e${n}-1`,
    ...over,
  };
}

export function delivery(n: number, over: Partial<S['WebhookDelivery']> = {}): S['WebhookDelivery'] {
  return {
    id: deliveryId(n),
    webhook_id: `msg_test_${n}`,
    kind: 'change',
    type: 'contact.updated',
    state: 'delivered',
    attempts: 1,
    replays: 0,
    created_at: '2030-03-11T07:00:00.000Z',
    next_attempt_at: null,
    last_attempt_at: '2030-03-11T07:00:02.000Z',
    last_status: 200,
    last_error: null,
    last_duration_ms: 420,
    finished_at: '2030-03-11T07:00:02.000Z',
    ...over,
  };
}

export const health = (over: Partial<S['WebhookEndpointHealth']> = {}): S['WebhookEndpointHealth'] => ({
  state: 'healthy',
  state_changed_at: '2030-03-01T08:00:00.000Z',
  consecutive_failures: 0,
  failing_since: null,
  last_success_at: '2030-03-11T07:00:02.000Z',
  waits_until: null,
  waiting: 0,
  oldest_waiting_at: null,
  response_time_p95_ms: 640,
  response_time_sample: 120,
  ...over,
});

export const usageDay = (day: string, requests: number, over: Partial<S['ServiceClientUsageDay']> = {}): S['ServiceClientUsageDay'] => ({
  day,
  requests,
  idempotency_replays: 0,
  deprecated_calls: 0,
  errors: [],
  ...over,
});

export interface World {
  endpoints: S['WebhookEndpoint'][];
  clients: S['ServiceClient'][];
  deliveries: Record<string, S['WebhookDelivery'][]>;
  health: Record<string, S['WebhookEndpointHealth']>;
  usage: Record<string, S['ServiceClientUsageDay'][]>;
  /** the plan's cap for webhook endpoints, as GET /v1/usage reports it; null: the usage answer has none */
  cap: { current: number; max: number } | null;
  sandbox: boolean;
  sent: Sent[];
  /** the next write of this kind answers with this instead */
  refuse: Partial<Record<'create' | 'change' | 'rotate' | 'revoke' | 'enable' | 'delete' | 'ping' | 'replay', Answer>>;
  readRefuse: Partial<Record<'list' | 'one' | 'health' | 'deliveries' | 'clients' | 'usage' | 'plan', Answer>>;
}

export const world = (over: Partial<World> = {}): World => ({
  endpoints: [endpoint(1)],
  clients: [client(1)],
  deliveries: {},
  health: {},
  usage: {},
  cap: { current: 1, max: 3 },
  sandbox: false,
  sent: [],
  refuse: {},
  readRefuse: {},
  ...over,
});

/** Three endpoints in three states, a dead delivery on the first: what the list and the detail screens are looked at with. */
export const busy = (): World =>
  world({
    endpoints: [
      endpoint(1, { state: 'failing' }),
      endpoint(2, { state: 'paused' }),
      endpoint(3, { state: 'disabled', signature_scheme: 'v1', keys: [{ id: 'k3', public_key: null, created_at: '2030-02-10T08:00:00.000Z', expires_at: null }] }),
      endpoint(4, { service_client_id: clientId(2), service_client_status: 'disabled', keys: [] }),
    ],
    clients: [client(1), client(2, { status: 'disabled', disabled_at: '2030-03-05T08:00:00.000Z' })],
    cap: { current: 4, max: 10 },
    health: {
      [endpointId(1)]: health({
        state: 'failing',
        consecutive_failures: 6,
        failing_since: '2030-03-10T20:00:00.000Z',
        waiting: 14,
        oldest_waiting_at: '2030-03-10T20:05:00.000Z',
        waits_until: '2030-03-11T08:03:00.000Z',
        response_time_p95_ms: 5400,
        response_time_sample: 60,
      }),
    },
    deliveries: {
      [endpointId(1)]: [
        delivery(1, { state: 'dead', attempts: 10, last_status: 503, last_error: 'http_error', last_duration_ms: 1800 }),
        delivery(2, { state: 'waiting', attempts: 3, next_attempt_at: '2030-03-11T08:30:00.000Z', last_status: null, last_error: 'timeout', last_duration_ms: 15000 }),
        delivery(3, { kind: 'ping', type: 'webhook.ping', state: 'delivered' }),
        delivery(4, { type: 'booking.created' }),
        delivery(5, { state: 'dead', type: 'contact.erased', created_at: '2030-03-10T07:00:00.000Z', last_status: null, last_error: 'redirect_refused' }),
      ],
    },
  });

export function logOf(route: Route): Sent {
  const req = route.request();
  let body: unknown;
  try {
    body = req.postDataJSON() ?? undefined;
  } catch {
    body = undefined;
  }
  return { method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body };
}

const idAt = (route: Route, at: number): string => new URL(route.request().url()).pathname.split('/')[at] ?? '';

export async function mockWebhooks(page: Page, w: World, extra: Record<string, Answer> = {}): Promise<void> {
  const one = (route: Route) => w.endpoints.find((e) => e.id === idAt(route, 3));
  const etagged = (route: Route, e: S['WebhookEndpoint'], status = 200, body: unknown = e) =>
    route.fulfill({ status, json: body, headers: { etag: `"${e.etag}"` } });
  const bump = (e: S['WebhookEndpoint']) => {
    e.etag = `${e.etag.split('-')[0]}-${Number(e.etag.split('-')[1] ?? '1') + 1}`;
    e.updated_at = NOW;
  };
  const write = (kind: keyof World['refuse'], run: (route: Route, sent: Sent) => void | Promise<void>): Answer => {
    return async (route) => {
      const sent = logOf(route);
      w.sent.push(sent);
      const refusal = w.refuse[kind];
      if (refusal) return refusal(route);
      return run(route, sent);
    };
  };
  const read = (name: keyof World['readRefuse'], answer: Answer): Answer => (route) =>
    w.readRefuse[name] ? w.readRefuse[name](route) : answer(route);

  const handlers: Record<string, Answer> = {
    '/v1/webhook-endpoints': (route) => {
      if (route.request().method() === 'GET') return read('list', json({ data: w.endpoints }))(route);
      return write('create', (r, sent) => {
        const b = sent.body as S['WebhookEndpointCreate'];
        const made = endpoint(w.endpoints.length + 10, {
          name: b.name,
          url: b.url,
          service_client_id: b.service_client_id ?? clientId(1),
          signature_scheme: b.signature_scheme ?? 'v2a',
          subscriptions: b.subscriptions,
          keys: [{ id: 'knew', public_key: b.signature_scheme === 'v1' ? null : PUBLIC_KEY, created_at: NOW, expires_at: null }],
        });
        w.endpoints.unshift(made);
        return etagged(r, made, 201, { endpoint: made, signing_secret: made.signature_scheme === 'v1' ? SECRET : null });
      })(route);
    },
    '/v1/webhook-endpoints/:id': (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        return read('one', (r) => {
          const e = one(r);
          return e ? etagged(r, e) : refuse(404, 'not_found', 'Not found')(r);
        })(route);
      }
      if (method === 'PATCH') {
        return write('change', (r, sent) => {
          const e = one(r);
          if (!e) return refuse(404, 'not_found', 'Not found')(r);
          Object.assign(e, sent.body);
          bump(e);
          return etagged(r, e);
        })(route);
      }
      return write('delete', (r) => {
        const e = one(r);
        if (!e) return refuse(404, 'not_found', 'Not found')(r);
        w.endpoints = w.endpoints.filter((x) => x.id !== e.id);
        return json({ id: e.id })(r);
      })(route);
    },
    '/v1/webhook-endpoints/:id/rotate-key': write('rotate', (route) => {
      const e = one(route);
      if (!e) return refuse(404, 'not_found', 'Not found')(route);
      const old = e.keys[0];
      e.keys = [
        { id: 'krot', public_key: e.signature_scheme === 'v1' ? null : `${PUBLIC_KEY}-NEW`, created_at: NOW, expires_at: null },
        ...(old ? [{ ...old, expires_at: '2030-03-12T08:00:00.000Z' }] : []),
      ];
      bump(e);
      return etagged(route, e, 200, { endpoint: e, signing_secret: e.signature_scheme === 'v1' ? `${SECRET}-NEW` : null });
    }),
    '/v1/webhook-endpoints/:id/previous-key/revoke': write('revoke', (route) => {
      const e = one(route);
      if (!e) return refuse(404, 'not_found', 'Not found')(route);
      e.keys = e.keys.slice(0, 1);
      bump(e);
      return etagged(route, e);
    }),
    '/v1/webhook-endpoints/:id/enable': write('enable', (route) => {
      const e = one(route);
      if (!e) return refuse(404, 'not_found', 'Not found')(route);
      e.state = 'healthy';
      bump(e);
      return etagged(route, e);
    }),
    '/v1/webhook-endpoints/:id/health': read('health', (route) => {
      const e = one(route);
      return e ? json(w.health[e.id] ?? health({ state: e.state }))(route) : refuse(404, 'not_found', 'Not found')(route);
    }),
    '/v1/webhook-endpoints/:id/deliveries': read('deliveries', (route) => {
      const e = one(route);
      if (!e) return refuse(404, 'not_found', 'Not found')(route);
      const state = new URL(route.request().url()).searchParams.get('state');
      const rows = (w.deliveries[e.id] ?? []).filter((d) => !state || d.state === state);
      return page1(rows)(route);
    }),
    '/v1/webhook-endpoints/:id/deliveries/:id/replay': write('replay', (route) => {
      const e = one(route);
      const d = (e ? w.deliveries[e.id] : undefined)?.find((x) => x.id === idAt(route, 5));
      if (!d) return refuse(404, 'not_found', 'Not found')(route);
      Object.assign(d, { state: 'waiting', attempts: 0, replays: d.replays + 1, next_attempt_at: NOW });
      return route.fulfill({ status: 202, json: d });
    }),
    '/v1/webhook-endpoints/:id/ping': write('ping', (route) => {
      const e = one(route);
      if (!e) return refuse(404, 'not_found', 'Not found')(route);
      const made = delivery(90, { kind: 'ping', type: null, state: 'waiting', attempts: 0, last_attempt_at: null, last_status: null, last_duration_ms: null, next_attempt_at: NOW });
      w.deliveries[e.id] = [made, ...(w.deliveries[e.id] ?? [])];
      return route.fulfill({ status: 202, json: made });
    }),
    '/v1/service-clients': read('clients', (route) => json({ data: w.clients })(route)),
    '/v1/service-clients/:id/usage': read('usage', (route) => {
      const days = w.usage[idAt(route, 3)] ?? [];
      return json({ from: '2030-02-10', to: '2030-03-11', data: days })(route);
    }),
    '/v1/usage': read('plan', (route) =>
      json({
        plan: 'plan1',
        period: '2030-03-01',
        limits: w.cap ? [{ name: 'webhook_endpoints', kind: 'cap', plan_value: w.cap.max, override: null, effective: w.cap.max, current: w.cap.current }] : [],
        whatsapp: { period: '2030-03-01', by_category: { transactional: 0, marketing: 0, service: 0 } },
      })(route)),
    ...extra,
  };
  await mockApi(page, handlers);
  if (w.sandbox) {
    await page.route('**/v1/auth/session/standing', (route) =>
      route.fulfill({ json: { tenant_state: 'active', tenant_mode: 'normal', tenant_kind: 'sandbox' } }),
    );
  }
}

/** Opens a page with a world and waits for the heading. */
export async function visit(
  browser: Browser,
  w: World,
  opts: Parameters<typeof openWa>[1] & { path?: string } = {},
  extra: Record<string, Answer> = {},
): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockWebhooks(page, w, extra);
  await page.goto(opts.path ?? PAGE);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}
