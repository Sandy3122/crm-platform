// Synthetic incoming webhooks (lead sources), their last tests, maps and stuck deliveries, and a small stateful mock of the
// API (M16-07, A4). Invented ids, hosts and secrets only (example.test hosts, plain marker strings). Every write is recorded
// in order. A real secret starts with `whsec_`; these are markers, so a test can search the page, the address, the title and
// browser storage for them.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { expect, type Sent } from '../fixtures';
import { type Answer, id, json, mockApi, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];
type Source = S['LeadSource'];
type Mapping = S['LeadSourceMapping'];

export const INCOMING = '/integrations/incoming';
export const LEADS_PAGE = '/integrations/attention?tab=leads';
export const NOW = '2030-03-11T08:00:00.000Z';
export const SECRET = 'whsec_marker-secret-one';
export const SECRET2 = 'whsec_marker-secret-two';

export const sourceId = (n: number): string => `01900000-0000-7000-8000-b1${String(n).padStart(10, '0')}`;
export const entryId = (n: number): string => `01900000-0000-7000-8000-c1${String(n).padStart(10, '0')}`;

export function source(n: number, over: Partial<Source> = {}): Source {
  return {
    id: sourceId(n),
    name: n === 1 ? 'Website builder' : `Source ${n}`,
    public_id: `pub-marker-${n}`,
    location_id: id('location', 1),
    source_category: 'website',
    status: 'testing',
    id_path: null,
    rate_limit_per_minute: 600,
    secrets: [{ id: `01900000-0000-7000-8000-d1${String(n).padStart(10, '0')}`, created_at: '2030-03-01T08:00:00.000Z', expires_at: null }],
    tests_received: 0,
    last_test_at: null,
    last_received_at: null,
    last_refused_at: null,
    last_refused_code: null,
    warnings: [],
    version: 1,
    created_at: '2030-03-01T08:00:00.000Z',
    updated_at: '2030-03-01T08:00:00.000Z',
    ...over,
  };
}

export const testField = (path: string, over: Partial<S['LeadSourceTestField']> = {}): S['LeadSourceTestField'] => ({
  path,
  type: 'text',
  values: ['sample'],
  mapping: null,
  automatic: null,
  ...over,
});

export function entry(n: number, over: Partial<S['WebhookLeadAttention']> = {}): S['WebhookLeadAttention'] {
  return {
    inbox_id: entryId(n),
    lead_source_id: sourceId(1),
    received_at: `2030-03-0${n}T09:00:00.000Z`,
    status: 'needs_action',
    reason: 'lead_not_identified',
    next_try_at: null,
    kept_until: '2030-03-20T09:00:00.000Z',
    ...over,
  };
}

export const metaEntry = (n: number): S['LeadAttention'] => ({
  inbox_id: entryId(50 + n),
  system: n % 2 === 0 ? 'hosted_form' : 'meta_leadgen',
  route_id: null,
  hosted_form_id: null,
  external_id: `ext-${n}`,
  arrived_by: 'webhook',
  received_at: `2030-03-0${n}T10:00:00.000Z`,
  status: 'needs_action',
  reason: 'route_disconnected',
  next_try_at: null,
});

export interface World {
  sources: Source[];
  tests: Record<string, S['LeadSourceTest']>;
  maps: Record<string, Mapping[]>;
  entries: S['WebhookLeadAttention'][];
  details: Record<string, S['WebhookLeadDetail']>;
  meta: S['LeadAttention'][];
  sent: Sent[];
  /** how many times a source was read: a test can make it change after the first read */
  reads: number;
  /** runs before every read of a source: lets a spec make a test arrive */
  onRead?: (w: World, s: Source) => void;
  /** the version the field map is read at, when another person saved the map after the source was read */
  mapVersion?: number;
  /** every read of a source fails (a refresh that does not work), until a spec sets it back */
  failReads?: boolean;
  /** a create that is a repeat of one already answered: no secret, no public id */
  createReplay?: boolean;
  /** what Dismiss answers (default `dismissed`) */
  dismissResult?: string;
  /** how many stuck deliveries wait over all incoming webhooks, when more than were read */
  webhookTotal?: number;
  refuse: Partial<Record<'create' | 'change' | 'map' | 'rotate' | 'retry' | 'dismiss', Answer>>;
  readRefuse: Partial<Record<'list' | 'webhook' | 'meta', Answer>>;
}

export const world = (over: Partial<World> = {}): World => ({
  sources: [source(1)],
  tests: {},
  maps: {},
  entries: [],
  details: {},
  meta: [],
  sent: [],
  reads: 0,
  refuse: {},
  readRefuse: {},
  ...over,
});

const logOf = (route: Route): Sent => {
  const req = route.request();
  let body: unknown;
  try {
    body = req.postDataJSON() ?? undefined;
  } catch {
    body = undefined;
  }
  return { method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body };
};

const idOf = (route: Route, from: number): string =>
  new URL(route.request().url()).pathname.split('/')[from] ?? '';
const stale = (route: Route, version: number): boolean => {
  const header = route.request().headers()['if-match'];
  return header !== undefined && header !== `"${version}"`;
};
const notFound = refuse(404, 'not_found', 'Not found');
const preconditionFailed = refuse(412, 'precondition_failed', 'Precondition failed');

/** A 400 with `errors[]`, the way the API words a refusal of a field. */
export const refuseField =
  (field: string, code: string): Answer =>
  (route) =>
    route.fulfill({
      status: 400,
      contentType: 'application/problem+json',
      headers: { 'x-correlation-id': 'corr-0001' },
      body: JSON.stringify({
        type: 'https://example.test/problems/bad_request',
        title: 'Bad request',
        status: 400,
        code: 'bad_request',
        errors: [{ field, code }],
      }),
    });

export async function mockIncoming(page: Page, w: World, extra: Record<string, Answer> = {}): Promise<void> {
  const write =
    (kind: keyof World['refuse'], run: (route: Route, sent: Sent) => void | Promise<void>): Answer =>
    async (route) => {
      const sent = logOf(route);
      w.sent.push(sent);
      const refusal = w.refuse[kind];
      if (refusal) return refusal(route);
      return run(route, sent);
    };
  const read =
    (name: keyof World['readRefuse'], answer: Answer): Answer =>
    (route) => {
      const refusal = w.readRefuse[name];
      return refusal ? refusal(route) : answer(route);
    };
  const find = (route: Route) => w.sources.find((s) => s.id === idOf(route, 4));
  const present = (s: Source) => ({ json: s, headers: { etag: `"${s.version}"` } });
  const bump = (s: Source) => {
    s.version += 1;
    s.updated_at = NOW;
  };

  const handlers: Record<string, Answer> = {
    '/v1/integrations/lead-sources': (route) => {
      if (route.request().method() === 'GET') return read('list', json({ data: w.sources }))(route);
      return write('create', (r, sent) => {
        if (w.createReplay)
          return r.fulfill({
            status: 201,
            json: { source: { ...source(1), id: sourceId(1), public_id: '' }, secret: null },
          });
        const b = sent.body as S['LeadSourceCreate'];
        const made = source(w.sources.length + 1, {
          name: b.name,
          location_id: b.location_id,
          source_category: b.source_category ?? 'website',
          id_path: b.id_path ?? null,
          rate_limit_per_minute: b.rate_limit_per_minute ?? 600,
        });
        w.sources.push(made);
        return r.fulfill({ status: 201, ...present(made), json: { source: made, secret: SECRET } });
      })(route);
    },
    '/v1/integrations/lead-sources/:id': (route) => {
      const method = route.request().method();
      if (method === 'GET') {
        const s = find(route);
        if (!s) return notFound(route);
        w.onRead?.(w, s);
        w.reads += 1;
        if (w.failReads) return refuse(500, 'internal', 'Internal error')(route);
        return route.fulfill(present(s));
      }
      return write('change', (r, sent) => {
        const s = find(r);
        if (!s) return notFound(r);
        if (stale(r, s.version)) return preconditionFailed(r);
        if (method === 'DELETE') {
          w.sources = w.sources.filter((x) => x.id !== s.id);
          return r.fulfill({ status: 204 });
        }
        Object.assign(s, sent.body);
        if ((sent.body as { status?: string }).status === 'active' && s.tests_received === 0)
          s.warnings = ['no_test_received'];
        bump(s);
        return r.fulfill(present(s));
      })(route);
    },
    '/v1/integrations/lead-sources/:id/rotate-secret': write('rotate', (r) => {
      const s = find(r);
      if (!s) return notFound(r);
      if (stale(r, s.version)) return preconditionFailed(r);
      if (s.secrets.some((k) => k.expires_at !== null)) return refuse(409, 'key_overlap_active', 'Overlap')(r);
      s.secrets = [
        ...s.secrets.map((k) => ({ ...k, expires_at: '2030-03-12T08:00:00.000Z' })),
        { id: `01900000-0000-7000-8000-d2${String(w.sent.length).padStart(10, '0')}`, created_at: NOW, expires_at: null },
      ];
      bump(s);
      return r.fulfill({ json: { source: s, secret: SECRET2 }, headers: { etag: `"${s.version}"` } });
    }),
    '/v1/integrations/lead-sources/:id/previous-secret/revoke': write('rotate', (r) => {
      const s = find(r);
      if (!s) return notFound(r);
      if (stale(r, s.version)) return preconditionFailed(r);
      s.secrets = s.secrets.filter((k) => k.expires_at === null);
      bump(s);
      return r.fulfill(present(s));
    }),
    '/v1/integrations/lead-sources/:id/last-test': (route) =>
      route.fulfill({
        json: w.tests[idOf(route, 4)] ?? {
          received_at: null,
          tests_received: 0,
          values_shown: true,
          hidden_fields: 0,
          fields: [],
        },
      }),
    '/v1/integrations/lead-sources/:id/field-map': (route) => {
      const id = idOf(route, 4);
      const s = find(route);
      if (!s) return notFound(route);
      if (route.request().method() === 'GET') {
        const at = w.mapVersion ?? s.version;
        return route.fulfill({
          json: { version: at, data: w.maps[id] ?? [], warnings: s.warnings },
          headers: { etag: `"${at}"` },
        });
      }
      return write('map', (r, sent) => {
        if (stale(r, w.mapVersion ?? s.version)) return preconditionFailed(r);
        s.version = Math.max(s.version, w.mapVersion ?? 0);
        w.mapVersion = undefined;
        const body = sent.body as { mappings: { path: string; kind: Mapping['kind']; target?: object }[] };
        w.maps[id] = body.mappings.map((m) => ({ path: m.path, kind: m.kind, target: m.target ?? {}, updated_at: NOW }));
        const t = w.tests[id];
        if (t) t.fields = t.fields.map((f) => ({ ...f, values: null }));
        bump(s);
        return r.fulfill({
          json: { version: s.version, data: w.maps[id], warnings: s.warnings },
          headers: { etag: `"${s.version}"` },
        });
      })(route);
    },
    '/v1/integrations/lead-sources/:id/retry-failed': write('retry', (r) =>
      r.fulfill({ json: { queued: w.entries.filter((e) => e.lead_source_id === idOf(r, 4) && e.kept_until).length } }),
    ),
    '/v1/integrations/lead-attention/webhook-leads': read(
      'webhook',
      (r) => r.fulfill({ json: { data: w.entries, total: w.webhookTotal ?? w.entries.length } }),
    ),
    '/v1/integrations/lead-attention': read('meta', (r) => r.fulfill({ json: { data: w.meta, total: w.meta.length } })),
    '/v1/integrations/lead-attention/:id': (route) => {
      const d = w.details[idOf(route, 4)];
      return d ? route.fulfill({ json: d }) : notFound(route);
    },
    '/v1/integrations/lead-attention/:id/retry': write('retry', (r) =>
      r.fulfill({ json: { inbox_id: idOf(r, 4), result: 'queued' } }),
    ),
    '/v1/integrations/lead-attention/:id/dismiss': write('dismiss', (r) => {
      const id = idOf(r, 4);
      w.entries = w.entries.filter((e) => e.inbox_id !== id);
      return r.fulfill({ json: { inbox_id: id, result: w.dismissResult ?? 'dismissed' } });
    }),
    // the Needs attention page reads the Unite sync items too: none here
    '/v1/integrations/unite/attention': json({ data: [], next_cursor: null }),
    ...extra,
  };
  await mockApi(page, handlers);
}

/** Opens a page with a world and waits for the heading. */
export async function visit(
  browser: Browser,
  w: World,
  opts: Parameters<typeof openWa>[1] & { path?: string } = {},
  extra: Record<string, Answer> = {},
): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockIncoming(page, w, extra);
  await page.goto(opts.path ?? INCOMING);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}

/**
 * One write of the incoming webhooks page: the method and path, a UUID Idempotency-Key, `If-Match` exactly as wanted (a
 * change, a new secret, a map or a removal carries the version; a create, a retry and a dismiss carry none) and the body.
 */
export function expectSent(
  sent: Sent | undefined,
  want: { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; ifMatch?: string; body?: unknown },
): void {
  expect(sent, `a ${want.method} ${want.path} was sent`).toBeDefined();
  if (!sent) return;
  expect(`${sent.method} ${sent.path}`).toBe(`${want.method} ${want.path}`);
  expect(sent.headers['idempotency-key'] ?? '', 'Idempotency-Key is a UUID').toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  expect(sent.headers['if-match']).toBe(want.ifMatch);
  if ('body' in want) expect(sent.body).toEqual(want.body);
}
