// Synthetic ad results and a small stateful mock of /v1/ad-results for the three Ads pages Connections, What is sent and Log
// (M16-12b, part 2). Invented ids, numbers and words only; no real token. Every write is recorded in order. The mock answers like
// the API: a stale `If-Match` is a 412, a write that needs a second factor answers 403 `second_factor_required` while
// `world.stepUp` is set, and a log row's `lead_id` is null where the viewer may not see that lead.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { fieldProblem } from './forms';
import { type Answer, id, location, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];
export type Platform = S['AdResultPlatform'];
export type Conn = S['AdResultConnection'];
export type Rule = S['AdResultRule'];
export type Result = S['AdResult'];

export const PAGE = {
  connections: '/ads/connections',
  results: '/ads/results',
  log: '/ads/log',
} as const;

const uid = (prefix: string, n: number): string => `01900000-0000-7000-8000-${prefix}${String(n).padStart(10, '0')}`;
export const connId = (n: number): string => uid('b1', n);
export const ruleId = (n: number): string => uid('b2', n);
export const resultId = (n: number): string => uid('b3', n);
export const stageId = (n: number): string => uid('b4', n);
export const leadId = (n: number): string => uid('b5', n);
export const LOCATION = id('location', 1);
export const LOCATION_2 = id('location', 2);

export function conn(n: number, over: Partial<Conn> = {}): Conn {
  return {
    id: connId(n),
    platform: 'meta',
    purpose: 'results',
    account_id: '123456789012345',
    wa_account_id: null,
    status: 'active',
    health: 'ok',
    health_code: null,
    health_changed_at: null,
    connected_at: '2030-03-05T09:30:00.000Z',
    token_set: true,
    version: 1,
    ...over,
  };
}

export function platform(key: 'meta' | 'google', over: Partial<Platform> = {}): Platform {
  return {
    platform: key,
    mode: 'off',
    live_since: null,
    test_since: null,
    automation_stages: false,
    send_phone_hash: false,
    send_email_hash: false,
    send_website_leads: false,
    version: 0,
    locations: [
      { location_id: LOCATION, enabled: false, changed_at: null },
      { location_id: LOCATION_2, enabled: false, changed_at: null },
    ],
    waiting: 0,
    checking: 0,
    connections: [],
    sending_available: false,
    warnings: [],
    ...over,
  };
}

export function rule(n: number, over: Partial<Rule> = {}): Rule {
  return {
    id: ruleId(n),
    platform: 'meta',
    channel: 'main',
    location_id: null,
    event: 'lead_received',
    stage_id: null,
    target: 'Lead',
    wait_minutes: 1440,
    value_mode: 'none',
    value_amount: null,
    value_field_id: null,
    currency: null,
    enabled: true,
    on_since: null,
    in_force: true,
    version: 1,
    warnings: [],
    created_at: '2030-03-05T09:30:00.000Z',
    updated_at: '2030-03-05T09:30:00.000Z',
    ...over,
  };
}

export function result(n: number, over: Partial<Result> = {}): Result {
  return {
    id: resultId(n),
    platform: 'meta',
    channel: 'main',
    event: 'lead_received',
    stage_id: null,
    target: 'Lead',
    state: 'accepted',
    reason: null,
    provider_code: null,
    attempts: 1,
    occurred_at: '2030-03-10T09:30:00.000Z',
    created_at: '2030-03-10T09:30:00.000Z',
    finished_at: '2030-03-10T09:35:00.000Z',
    next_attempt_at: null,
    before_live: false,
    lead_id: leadId(n),
    value_sent: null,
    currency_sent: null,
    can_send_again: false,
    ...over,
  };
}

type Kind =
  | 'change'
  | 'goLive'
  | 'addRule'
  | 'changeRule'
  | 'removeRule'
  | 'connect'
  | 'disconnect'
  | 'sendAgain';

export interface AdWorld {
  platforms: Platform[];
  rules: Rule[];
  log: Result[];
  sent: Sent[];
  /** the query of every read of the log, in order */
  logQueries: string[];
  /** while set, a write that needs a second factor answers 403 `second_factor_required` (the test clears it) */
  stepUp: boolean;
  /** the next write of this kind answers with this instead (once) */
  refuse: Partial<Record<Kind, Answer>>;
  /** the `Allow` header of the platforms answer: `GET, PATCH` with the right to manage, `GET` without; null: no header (older server) */
  allow: string | null;
  /** a read answers with this instead */
  readRefuse: Partial<Record<'platforms' | 'rules' | 'log', Answer>>;
}

export const adWorld = (over: Partial<AdWorld> = {}): AdWorld => ({
  platforms: [platform('meta'), platform('google')],
  rules: [],
  log: [],
  sent: [],
  logQueries: [],
  stepUp: false,
  allow: null,
  refuse: {},
  readRefuse: {},
  ...over,
});

const stale = (route: Route, version: number): boolean => {
  const header = route.request().headers()['if-match'];
  return header !== undefined && header !== `"${version}"`;
};
const secondFactor = refuse(403, 'second_factor_required', 'A second factor is needed');
const NOT_FOUND = refuse(404, 'not_found', 'Not found');
const STALE = refuse(412, 'precondition_failed', 'Precondition failed');

export async function mockAdResults(page: Page, w: AdWorld): Promise<void> {
  const keep = (route: Route): Sent => {
    const req = route.request();
    let body: unknown;
    try {
      body = req.postDataJSON() ?? undefined;
    } catch {
      body = undefined;
    }
    const s: Sent = { method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body };
    w.sent.push(s);
    return s;
  };
  const answer = async (route: Route, kind: Kind, run: (sent: Sent) => void | Promise<void>) => {
    const sent = keep(route);
    const refusal = w.refuse[kind];
    if (refusal) {
      delete w.refuse[kind];
      return refusal(route);
    }
    return run(sent);
  };
  const lastPart = (route: Route): string => new URL(route.request().url()).pathname.split('/').pop() ?? '';
  const platformOf = (key: string): Platform | undefined => w.platforms.find((p) => p.platform === key);
  const read = (key: 'platforms' | 'rules' | 'log', data: unknown) => (route: Route) =>
    (w.readRefuse[key] ?? ((r: Route) => r.fulfill({ json: data })))(route);

  await page.route(/\/v1\/locations(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        data: [location({ id: LOCATION, name: 'Marina' }), location({ id: LOCATION_2, name: 'Downtown' })],
        next_cursor: null,
      },
    }),
  );
  await page.route(/\/v1\/inquiry-stages$/, (route) =>
    route.fulfill({
      json: {
        data: [
          { id: stageId(1), key: 'new', label: 'New', category: 'open', position: 0, is_initial: true, is_inactivity_target: false, retired_at: null, version: 1 },
          { id: stageId(2), key: 'qualified', label: 'Qualified', category: 'open', position: 1, is_initial: false, is_inactivity_target: false, retired_at: null, version: 1 },
        ],
      },
    }),
  );
  await page.route(/\/v1\/ad-results\/platforms$/, (route) =>
    w.allow === null || w.readRefuse.platforms
      ? read('platforms', { data: w.platforms })(route)
      : route.fulfill({ json: { data: w.platforms }, headers: { allow: w.allow } }),
  );
  await page.route(/\/v1\/ad-results\/rules$/, (route) => {
    if (route.request().method() === 'GET') return read('rules', { data: w.rules })(route);
    return answer(route, 'addRule', (sent) => {
      const n = w.rules.length + 1;
      const body = sent.body as Partial<Rule>;
      const made = rule(n, { ...body, id: ruleId(n + 20), version: 1 } as Partial<Rule>);
      if (body.target && /\d{6,}|@/.test(body.target)) made.warnings = ['target_looks_personal'];
      w.rules.push(made);
      return route.fulfill({ status: 201, json: made });
    });
  });
  await page.route(/\/v1\/ad-results\/rules\/[0-9a-f-]{36}$/, (route) => {
    const row = w.rules.find((r) => r.id === lastPart(route));
    if (route.request().method() === 'DELETE')
      return answer(route, 'removeRule', () => {
        if (!row) return NOT_FOUND(route);
        w.rules = w.rules.filter((r) => r !== row);
        return route.fulfill({ json: { id: row.id } });
      });
    return answer(route, 'changeRule', (sent) => {
      if (!row) return NOT_FOUND(route);
      if (stale(route, row.version)) return STALE(route);
      Object.assign(row, sent.body, { version: row.version + 1 });
      return route.fulfill({ json: row });
    });
  });
  await page.route(/\/v1\/ad-results\/platforms\/(meta|google)$/, (route) =>
    answer(route, 'change', (sent) => {
      const p = platformOf(lastPart(route));
      if (!p) return NOT_FOUND(route);
      if (stale(route, p.version)) return STALE(route);
      const body = sent.body as Partial<Platform> & { locations?: { location_id: string; enabled: boolean }[] };
      if ((body.send_phone_hash || body.send_email_hash) && w.stepUp) return secondFactor(route);
      const { locations, ...rest } = body;
      Object.assign(p, rest, { version: p.version + 1 });
      for (const l of locations ?? []) {
        const mine = p.locations.find((x) => x.location_id === l.location_id);
        if (mine) Object.assign(mine, { enabled: l.enabled, changed_at: '2030-03-11T08:00:00.000Z' });
      }
      return route.fulfill({ json: p });
    }),
  );
  await page.route(/\/v1\/ad-results\/platforms\/(meta|google)\/go-live$/, (route) =>
    answer(route, 'goLive', () => {
      const p = platformOf(new URL(route.request().url()).pathname.split('/').at(-2) ?? '');
      if (!p) return NOT_FOUND(route);
      if (stale(route, p.version)) return STALE(route);
      if (w.stepUp) return secondFactor(route);
      Object.assign(p, { mode: 'live', live_since: '2030-03-11T08:00:00.000Z', version: p.version + 1 });
      return route.fulfill({ json: p });
    }),
  );
  await page.route(/\/v1\/ad-results\/connections\/meta\/(results|test|whatsapp)$/, (route) =>
    answer(route, 'connect', (sent) => {
      const p = platformOf('meta');
      const purpose = lastPart(route) as Conn['purpose'];
      if (!p) return NOT_FOUND(route);
      const body = sent.body as { account_id: string; wa_account_id?: string | null };
      const current = p.connections.find((c) => c.purpose === purpose);
      if (current && stale(route, current.version)) return STALE(route);
      if (w.stepUp) return secondFactor(route);
      const digits = body.account_id.replace(/[\s-]/g, '');
      if (!/^\d{1,20}$/.test(digits)) return fieldProblem(400, [{ field: 'account_id', code: 'invalid' }])(route);
      const made = conn(p.connections.length + 30, {
        purpose,
        account_id: digits,
        wa_account_id: purpose === 'whatsapp' ? (body.wa_account_id ?? null) : null,
      });
      p.connections = [...p.connections.filter((c) => c.purpose !== purpose), made];
      const warnings = current && current.account_id !== digits ? ['new_dataset'] : ['health_categories'];
      return route.fulfill({ json: { ...made, warnings }, headers: { etag: `"${made.version}"` } });
    }),
  );
  await page.route(/\/v1\/ad-results\/connections\/[0-9a-f-]{36}$/, (route) =>
    answer(route, 'disconnect', () => {
      const p = w.platforms.find((x) => x.connections.some((c) => c.id === lastPart(route)));
      const c = p?.connections.find((x) => x.id === lastPart(route));
      if (!p || !c) return NOT_FOUND(route);
      if (stale(route, c.version)) return STALE(route);
      if (w.stepUp) return secondFactor(route);
      p.connections = p.connections.filter((x) => x !== c);
      const before = p.mode;
      if (before !== 'off' && c.purpose === 'results') p.mode = 'off';
      return route.fulfill({ json: { removed: true, results_ended: p.waiting, mode: p.mode } });
    }),
  );
  await page.route(/\/v1\/ad-results\/[0-9a-f-]{36}\/send-again$/, (route) =>
    answer(route, 'sendAgain', () => {
      const row = w.log.find((r) => r.id === new URL(route.request().url()).pathname.split('/').at(-2));
      if (!row) return NOT_FOUND(route);
      Object.assign(row, { state: 'waiting', reason: null, provider_code: null, can_send_again: false });
      return route.fulfill({ json: { id: row.id, state: 'waiting', can_send_again: false } });
    }),
  );
  await page.route(/\/v1\/ad-results(\?.*)?$/, (route) => {
    w.logQueries.push(new URL(route.request().url()).search);
    const q = new URL(route.request().url()).searchParams;
    const rows = w.log.filter(
      (r) =>
        (!q.get('platform') || r.platform === q.get('platform')) &&
        (!q.get('state') || r.state === q.get('state')) &&
        (!q.get('reason') || r.reason === q.get('reason')),
    );
    return read('log', { data: rows, next_cursor: null })(route);
  });
}

/** Opens a page with a world and waits for its heading. */
export async function visitAds(
  browser: Browser,
  path: (typeof PAGE)[keyof typeof PAGE],
  w: AdWorld,
  opts: Parameters<typeof openWa>[1] = {},
): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockAdResults(page, w);
  await page.goto(path);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}
