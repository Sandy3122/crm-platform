// Synthetic websites, URL values and new names, and a small stateful mock of the tracking API (M16-07). Invented ids,
// hosts and keys only (example.test hosts, plain marker strings). Every write is recorded in order. A request to a URL
// name (`/v1/tracking/url-values/<name>`) is answered by its own route, because the shared matcher knows only ids.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { type Answer, json, mockApi, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];

export const WEBSITES = '/ads/websites';
export const VALUES = '/ads/url-values';
export const NOW = '2030-03-11T08:00:00.000Z';
/** a website key looks like this: it is public, but it must never reach the address, the title or browser storage */
export const KEY = 'wk_marker-key-0001';

export const siteId = (n: number): string => `01900000-0000-7000-8000-a1${String(n).padStart(10, '0')}`;

export function website(n: number, over: Partial<S['TrackingWebsite']> = {}): S['TrackingWebsite'] {
  return {
    id: siteId(n),
    name: n === 1 ? 'Main website' : `Website ${n}`,
    public_key: n === 1 ? KEY : `wk_marker-key-000${n}`,
    allowed_origins: [`https://www${n}.example.test`],
    consent_mode: 'immediate',
    status: 'active',
    last_seen_at: '2030-03-11T07:30:00.000Z',
    version: 1,
    created_at: '2030-02-01T08:00:00.000Z',
    updated_at: '2030-03-01T08:00:00.000Z',
    whatsapp: { mode: 'marked', numbers: [], site_id: null },
    last_whatsapp_click_at: null,
    last_whatsapp_match_at: null,
    ...over,
  };
}

export function value(name: string, over: Partial<S['TrackingUrlValue']> = {}): S['TrackingUrlValue'] {
  return { name, label: null, state: 'kept', standard: true, click_id: false, version: 1, warnings: [], ...over };
}

export const seen = (name: string, n = 1): S['TrackingNameSeen'] => ({
  name,
  first_seen_at: `2030-03-0${n}T08:00:00.000Z`,
  last_seen_at: `2030-03-1${n}T07:00:00.000Z`,
});

export interface World {
  sites: S['TrackingWebsite'][];
  values: S['TrackingUrlValue'][];
  seen: S['TrackingNameSeen'][];
  /** false: the person may read the websites only, so `GET /url-values` and `/names-seen` answer 403 */
  may: boolean;
  sent: Sent[];
  /** the next write of this kind answers with this instead */
  refuse: Partial<Record<'addSite' | 'changeSite' | 'addValue' | 'changeValue', Answer>>;
  readRefuse: Partial<Record<'sites' | 'site' | 'values' | 'seen', Answer>>;
}

export const world = (over: Partial<World> = {}): World => ({
  sites: [website(1)],
  values: [
    value('utm_source'),
    value('utm_campaign'),
    value('gclid', { click_id: true }),
    value('utm_term', { state: 'ignored' }),
  ],
  seen: [seen('utm_audience', 1), seen('promo_code', 2)],
  may: true,
  sent: [],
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

const lastPart = (route: Route): string => new URL(route.request().url()).pathname.split('/').pop() ?? '';
const forbidden = refuse(403, 'forbidden', 'Forbidden');

/** A stale `If-Match` answers 412, the way the API does. */
const stale = (route: Route, version: number): boolean => {
  const header = route.request().headers()['if-match'];
  return header !== undefined && header !== `"${version}"`;
};

export async function mockAds(page: Page, w: World, extra: Record<string, Answer> = {}): Promise<void> {
  const write =
    (kind: keyof World['refuse'], run: (route: Route, sent: Sent) => void | Promise<void>): Answer =>
    async (route) => {
      const sent = logOf(route);
      w.sent.push(sent);
      const refusal = w.refuse[kind];
      if (refusal) return refusal(route);
      return run(route, sent);
    };
  const read = (name: keyof World['readRefuse'], answer: Answer): Answer => (route) =>
    w.readRefuse[name] ? w.readRefuse[name](route) : answer(route);
  const site = (route: Route) => w.sites.find((s) => s.id === lastPart(route));

  const handlers: Record<string, Answer> = {
    '/v1/tracking/websites': (route) => {
      if (route.request().method() === 'GET') return read('sites', json({ data: w.sites }))(route);
      return write('addSite', (r, sent) => {
        const b = sent.body as S['TrackingWebsiteCreate'];
        const made = website(w.sites.length + 1, {
          name: b.name,
          allowed_origins: b.allowed_origins,
          consent_mode: b.consent_mode ?? 'immediate',
          last_seen_at: null,
        });
        w.sites.push(made);
        return r.fulfill({ status: 201, json: { id: made.id, version: 1, warnings: [] } });
      })(route);
    },
    '/v1/tracking/websites/:id': (route) => {
      if (route.request().method() === 'GET') {
        return read('site', (r) => {
          const s = site(r);
          return s ? r.fulfill({ json: s, headers: { etag: `"${s.version}"` } }) : refuse(404, 'not_found', 'Not found')(r);
        })(route);
      }
      return write('changeSite', (r, sent) => {
        const s = site(r);
        if (!s) return refuse(404, 'not_found', 'Not found')(r);
        if (stale(r, s.version)) return refuse(412, 'precondition_failed', 'Precondition failed')(r);
        Object.assign(s, sent.body, { version: s.version + 1, updated_at: NOW });
        return r.fulfill({ json: { id: s.id, version: s.version, warnings: [] } });
      })(route);
    },
    '/v1/tracking/url-values': (route) => {
      if (route.request().method() === 'GET') {
        return read('values', (r) => (w.may ? r.fulfill({ json: { data: w.values } }) : forbidden(r)))(route);
      }
      return write('addValue', (r, sent) => {
        const b = sent.body as S['TrackingUrlValueCreate'];
        const made = value(b.name, { label: b.label ?? null, state: b.state ?? 'kept', standard: false });
        w.values.push(made);
        w.seen = w.seen.filter((n) => n.name !== b.name);
        return r.fulfill({ status: 201, json: { name: made.name, version: 1, warnings: [] } });
      })(route);
    },
    '/v1/tracking/names-seen': read('seen', (r) => (w.may ? r.fulfill({ json: { data: w.seen } }) : forbidden(r))),
    ...extra,
  };
  await mockApi(page, handlers);
  // a change of one URL name: the name is the last part of the path
  await page.route(/\/v1\/tracking\/url-values\/[a-z][a-z0-9_]*$/, (route) =>
    write('changeValue', (r, sent) => {
      const v = w.values.find((x) => x.name === lastPart(r));
      if (!v) return refuse(404, 'not_found', 'Not found')(r);
      if (stale(r, v.version)) return refuse(412, 'precondition_failed', 'Precondition failed')(r);
      Object.assign(v, sent.body, { version: v.version + 1 });
      return r.fulfill({ json: { name: v.name, version: v.version, warnings: v.warnings } });
    })(route),
  );
}

/** Opens a page with a world and waits for the heading. */
export async function visit(
  browser: Browser,
  w: World,
  opts: Parameters<typeof openWa>[1] & { path?: string } = {},
  extra: Record<string, Answer> = {},
): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockAds(page, w, extra);
  await page.goto(opts.path ?? WEBSITES);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}
