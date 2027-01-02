// Synthetic WhatsApp connections and a small stateful mock of the admin API (M4-10). Invented ids and numbers only; no
// credential has a real shape (the markers are plain strings a test can search for). Own id prefixes in hex so the `:id`
// matcher of synthetic.ts accepts them; synthetic.ts is not edited. Every write is recorded in order.
import type { Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import { type Sent } from '../fixtures';
import { type Answer, contact, id, json, location, mockApi, page1, refuse } from './synthetic';

type S = components['schemas'];

export const wid = (kind: 'e1' | 'e2' | 'e3' | 'e4', n: number): string =>
  `01900000-0000-7000-8000-${kind}${String(n).padStart(10, '0')}`;

export const LAST_EVENT = '2030-03-10T19:00:00.000Z'; // 23:00 on the 10th in Dubai
export const API_KEY = 'TEST-KEY-MARKER-0001';
export const API_SECRET = 'TEST-SECRET-MARKER-0002';
export const ITEMS = ['bots', 'auto_reply', 'welcome_message', 'away_message', 're_engagement', 'working_hours', 'assignment_rules', 'agent_inbox', 'opt_in_out_update', 'opt_in_out_reply'] as const;

const HEALTH_OK: NonNullable<S['WhatsAppConnectionHealth']> = {
  quality_rating: 'high',
  tier: 'TIER_1K',
  broadcast_limit: 1000,
  unhealthy: false,
  needs_rotation: false,
  last_checked_at: '2030-03-11T07:00:00.000Z',
};

export function conn(n: number, over: Partial<S['WhatsAppConnectionDetail']> = {}): S['WhatsAppConnectionDetail'] {
  const confirmed = over.checklist_confirmed ?? ITEMS.length;
  return {
    id: wid('e1', n),
    provider: 'gallabox',
    status: 'active',
    display_phone: `+971 50 000 000${n}`,
    account_id: `acct_test_${n}`,
    channel_id: `chan_test_${n}`,
    last_event_at: LAST_EVENT,
    created_at: '2030-03-01T08:00:00.000Z',
    health: HEALTH_OK,
    location_ids: [id('location', 1)],
    checklist_confirmed: confirmed,
    checklist_total: ITEMS.length,
    checklist_complete: confirmed === ITEMS.length,
    checklist: ITEMS.map((item, i) => ({
      item,
      confirmed: i < confirmed,
      confirmed_by: i < confirmed ? wid('e4', 1) : null,
      confirmed_at: i < confirmed ? '2030-03-02T08:00:00.000Z' : null,
    })),
    latest_request: null,
    ...over,
  };
}

export function request(n: number, kind: S['WhatsAppConnectionRequest']['kind'], over: Partial<S['WhatsAppConnectionRequest']> = {}): S['WhatsAppConnectionRequest'] {
  return {
    id: wid('e2', n),
    kind,
    connection_id: null,
    status: 'pending',
    error_code: null,
    created_at: '2030-03-11T08:00:00.000Z',
    updated_at: '2030-03-11T08:00:00.000Z',
    completed_at: null,
    ...over,
  };
}

export function template(n: number, over: Partial<S['WhatsAppTemplate']> = {}): S['WhatsAppTemplate'] {
  return {
    id: wid('e3', n),
    connection_id: wid('e1', 1),
    name: `test_template_${n}`,
    language: 'en',
    platform_category: 'transactional',
    provider_category: 'UTILITY',
    effective_category: 'transactional',
    status: 'APPROVED',
    awaiting_platform_category: false,
    sendable: true,
    blocked_reason: null,
    open_sends: 0,
    affected_bookings: 0,
    last_synced_at: '2030-03-11T06:00:00.000Z',
    updated_at: '2030-03-11T06:00:00.000Z',
    ...over,
  };
}

export const WINDOWS = {
  morning: { start_minute: 540, end_minute: 720 },
  afternoon: { start_minute: 720, end_minute: 1020 },
  evening: { start_minute: 1020, end_minute: 1200 },
};

export interface World {
  conns: S['WhatsAppConnectionDetail'][];
  templates: S['WhatsAppTemplate'][];
  links: Record<string, string | null>;
  defaultPref: S['WhatsAppContactTime']['default_preference'];
  windows: Record<string, typeof WINDOWS>;
  requests: S['WhatsAppConnectionRequest'][];
  /** a request answers `pending` this many reads, then its outcome */
  pollsUntilDone: number;
  outcome: { status: 'done' } | { status: 'failed'; error_code: NonNullable<S['WhatsAppConnectionRequest']['error_code']> };
  /** the next write of this kind answers with this (a refusal) instead */
  refuse: Partial<Record<string, Answer>>;
  /** reads of a path part answered with this instead (a refusal or a failure) */
  readRefuse: Partial<Record<'connections' | 'locations' | 'templates' | 'contact-time' | 'requests' | 'checklist', Answer>>;
  polls: Record<string, number>;
  sent: Sent[];
  contactPref: S['ContactTimePreference']['preference'];
}

export const world = (over: Partial<World> = {}): World => ({
  conns: [conn(1)],
  templates: [template(1)],
  links: {},
  defaultPref: 'morning',
  windows: {},
  requests: [],
  pollsUntilDone: 2,
  outcome: { status: 'done' },
  refuse: {},
  readRefuse: {},
  polls: {},
  sent: [],
  contactPref: null,
  ...over,
});

const summary = ({ checklist: _c, latest_request: _l, ...rest }: S['WhatsAppConnectionDetail']): S['WhatsAppConnection'] => rest;

function logOf(route: Route): Sent {
  const req = route.request();
  let body: unknown;
  try {
    body = req.postDataJSON() ?? undefined;
  } catch {
    body = undefined;
  }
  return { method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body };
}

const idOfUrl = (route: Route, from: string): string => new URL(route.request().url()).pathname.split('/')[from] ?? '';

/** Installs every call the WhatsApp page, the overview and the Contact screen make. */
export async function mockWhatsApp(page: Page, w: World, extra: Record<string, Answer> = {}): Promise<void> {
  const write = (kind: string, run: (route: Route, sent: Sent) => void | Promise<void>): Answer => async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ status: 405, body: '' });
    const sent = logOf(route);
    w.sent.push(sent);
    const refusal = w.refuse[kind];
    if (refusal) return refusal(route);
    return run(route, sent);
  };
  const queue = (kind: S['WhatsAppConnectionRequest']['kind'], connectionId: string | null) => {
    const r = request(w.requests.length + 1, kind, { connection_id: connectionId });
    w.requests.push(r);
    return r;
  };
  const settle = (r: S['WhatsAppConnectionRequest']): S['WhatsAppConnectionRequest'] => {
    const n = (w.polls[r.id] = (w.polls[r.id] ?? 0) + 1);
    if (r.status !== 'pending' || n <= w.pollsUntilDone) return r;
    const done = w.outcome.status === 'done';
    r.status = w.outcome.status;
    r.error_code = w.outcome.status === 'failed' ? w.outcome.error_code : null;
    r.completed_at = '2030-03-11T08:00:05.000Z';
    if (done) {
      if (r.kind === 'connect') {
        const c = conn(w.conns.length + 1, { checklist_confirmed: 0 });
        w.conns.push(c);
        r.connection_id = c.id;
      }
      const c = w.conns.find((x) => x.id === r.connection_id);
      if (c && r.kind === 'pause') c.status = 'disabled';
      if (c && r.kind === 'resume') c.status = 'active';
      if (c && r.kind === 'remove') c.status = 'removed';
    }
    return r;
  };
  const connAction = (kind: S['WhatsAppConnectionRequest']['kind']): Answer =>
    write(kind, (route) => route.fulfill({ status: 202, json: queue(kind, idOfUrl(route, 5)) }));
  const read = (part: keyof World['readRefuse'], answer: Answer): Answer => (route) => (w.readRefuse[part] ? w.readRefuse[part](route) : answer(route));

  const handlers: Record<string, Answer> = {
    // the switch for leads from new chats (M15-S7-5): on, the default; a spec answers otherwise through `extra`
    '/v1/integrations/whatsapp/chat-leads': json({ make_leads: true }),
    '/v1/integrations/whatsapp/connections': (route) =>
      route.request().method() === 'GET'
        ? read('connections', json({ data: w.conns.filter((c) => c.status !== 'removed').map(summary) }))(route)
        : write('connect', (r) => r.fulfill({ status: 202, json: queue('connect', null) }))(route),
    '/v1/integrations/whatsapp/connections/:id': (route) => {
      const c = w.conns.find((x) => x.id === idOfUrl(route, 5));
      return c ? read('checklist', json(c))(route) : refuse(404, 'not_found', 'Not found')(route);
    },
    '/v1/integrations/whatsapp/connections/:id/pause': connAction('pause'),
    '/v1/integrations/whatsapp/connections/:id/resume': connAction('resume'),
    '/v1/integrations/whatsapp/connections/:id/rotate-token': connAction('rotate'),
    '/v1/integrations/whatsapp/connections/:id/remove': connAction('remove'),
    '/v1/integrations/whatsapp/connections/:id/templates': read('templates', (route) => json({ data: w.templates.filter((t) => t.connection_id === idOfUrl(route, 5)) })(route)),
    '/v1/integrations/whatsapp/templates/:id/platform-category': write('category', (route, sent) => {
      const t = w.templates.find((x) => x.id === idOfUrl(route, 5));
      if (!t) return refuse(404, 'not_found', 'Not found')(route);
      const category = (sent.body as { platform_category: 'transactional' | 'marketing' }).platform_category;
      Object.assign(t, { platform_category: category, effective_category: category, awaiting_platform_category: false, blocked_reason: null, sendable: true });
      return json(t)(route);
    }),
    '/v1/integrations/whatsapp/requests': read('requests', (route) => json({ data: [...w.requests].reverse().map((r) => ({ ...r })), next_cursor: null })(route)),
    '/v1/integrations/whatsapp/requests/:id': (route) => {
      const r = w.requests.find((x) => x.id === idOfUrl(route, 5));
      return r ? json(settle(r))(route) : refuse(404, 'not_found', 'Not found')(route);
    },
    '/v1/integrations/whatsapp/locations': read('locations', (route) => json({ data: Object.entries(w.links).map(([location_id, connection_id]) => ({ location_id, connection_id, created_at: '2030-03-02T08:00:00.000Z' })) })(route)),
    '/v1/integrations/whatsapp/locations/:id': write('location', (route, sent) => {
      const locationId = idOfUrl(route, 5);
      const next = sent.method === 'DELETE' ? null : (sent.body as { connection_id: string }).connection_id;
      w.links[locationId] = next;
      return json({ location_id: locationId, connection_id: next, created_at: next ? '2030-03-11T08:00:00.000Z' : null })(route);
    }),
    '/v1/integrations/whatsapp/contact-time': read('contact-time', (route) =>
      json({
        default_preference: w.defaultPref,
        locations: [location()].map((l) => ({ location_id: l.id, windows: w.windows[l.id] ?? WINDOWS })),
      })(route)),
    '/v1/integrations/whatsapp/contact-time/default': write('default', (route, sent) => {
      w.defaultPref = (sent.body as { preference: World['defaultPref'] }).preference;
      return json({ default_preference: w.defaultPref, locations: [] })(route);
    }),
    '/v1/integrations/whatsapp/contact-time/locations/:id': write('windows', (route, sent) => {
      const locationId = idOfUrl(route, 6);
      w.windows[locationId] = { ...(w.windows[locationId] ?? WINDOWS), ...(sent.body as object) };
      return json({ location_id: locationId, windows: w.windows[locationId] })(route);
    }),
    '/v1/contacts/:id/contact-time': (route) => {
      if (route.request().method() === 'GET') {
        if (w.readRefuse['contact-time']) return w.readRefuse['contact-time'](route);
        return json({ contact_id: id('contact', 1), preference: w.contactPref, effective: w.contactPref ?? w.defaultPref, updated_at: null })(route);
      }
      return write('contact-pref', (r, sent) => {
        w.contactPref = (sent.body as { preference: World['contactPref'] }).preference;
        return json({ contact_id: id('contact', 1), preference: w.contactPref, effective: w.contactPref ?? w.defaultPref, updated_at: '2030-03-11T08:00:00.000Z' })(r);
      })(route);
    },
    '/v1/contacts/:id': json(contact(1)),
    ...extra,
  };
  await mockApi(page, handlers);
  // checklist items are named by a word, not an id, so the `:id` matcher of mockApi cannot take them
  await page.route(/\/v1\/integrations\/whatsapp\/connections\/[^/]+\/checklist\/[^/?]+(\?.*)?$/, write('checklist', (route, sent) => {
    const parts = new URL(route.request().url()).pathname.split('/');
    const c = w.conns.find((x) => x.id === parts[5]);
    const entry = c?.checklist.find((e) => e.item === parts[7]);
    if (!c || !entry) return refuse(404, 'not_found', 'Not found')(route);
    entry.confirmed = (sent.body as { confirmed: boolean }).confirmed;
    entry.confirmed_at = entry.confirmed ? '2030-03-11T08:00:00.000Z' : null;
    entry.confirmed_by = entry.confirmed ? wid('e4', 1) : null;
    c.checklist_confirmed = c.checklist.filter((e) => e.confirmed).length;
    c.checklist_complete = c.checklist_confirmed === c.checklist_total;
    return json({ connection_id: c.id, complete: c.checklist_complete, items: c.checklist })(route);
  }));
}

export { page1 };

import type { Browser } from '@playwright/test';
import { mockSignedIn } from '../fixtures';

export const NOW = '2030-03-11T08:00:00.000Z';
export const PAGE = '/integrations/whatsapp';

/** A browser the way the inbox specs open one: Dubai, a fixed clock (timers still run), no animation, scheme and direction. */
export async function openWa(
  browser: Browser,
  opts: { scheme?: 'light' | 'dark'; rtl?: boolean; viewport?: { width: number; height: number } } = {},
): Promise<Page> {
  const context = await browser.newContext({
    colorScheme: opts.scheme ?? 'light',
    timezoneId: 'Asia/Dubai',
    viewport: opts.viewport ?? { width: 1280, height: 900 },
    reducedMotion: 'reduce',
  });
  if (opts.rtl) await context.addInitScript(() => localStorage.setItem('crm-locale', 'ar'));
  await mockSignedIn(context);
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(NOW));
  return page;
}

/** Opens the page with a world and waits for the heading. */
export async function visit(browser: Browser, w: World, opts: Parameters<typeof openWa>[1] = {}, extra: Record<string, Answer> = {}): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockWhatsApp(page, w, extra);
  await page.goto(PAGE);
  await page.getByRole('main').getByRole('heading', { name: 'WhatsApp', level: 1 }).waitFor();
  return page;
}
