// Synthetic values waiting for a meaning, a fill preview and a fill state, with a small stateful mock of the three routes
// (M16-07, A3b). Invented words only. Every request is recorded in order, with the same shape as the other Ads mocks. The
// state answers from a queue: each read takes the next one until one is left, so a test can show running, then done.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { mockMeaning, type MeaningWorld } from './ads-meaning';
import { mockAds } from './ads';
import { MEANING } from './ads-meaning';
import { type Answer, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];

export const unmapped = (name: string, rows: [string, number][], over: Partial<S['TrackingUnmappedValues']> = {}): S['TrackingUnmappedValues'] => ({
  name,
  data: rows.map(([value, leads]) => ({ value, leads })),
  more: false,
  omitted: false,
  looks_personal_count: 0,
  ...over,
});

export const preview = (over: Partial<S['TrackingFillPreview']> = {}): S['TrackingFillPreview'] => ({
  leads_scanned: 1200,
  would_fill: 340,
  fields: [{ field_id: '01900000-0000-7000-8000-a400000000001', would_fill: 300 }, { field_id: '01900000-0000-7000-8000-a400000000002', would_fill: 40 }],
  complete: true,
  settings_tag: 'tag-1',
  ...over,
});

export const fillState = (over: Partial<S['TrackingFillState']> = {}): S['TrackingFillState'] => ({
  state: 'idle',
  reason: null,
  started_at: null,
  finished_at: null,
  ...over,
});

export interface FillWorld {
  /** by URL name; a name not here answers an empty list */
  unmapped: Record<string, S['TrackingUnmappedValues']>;
  preview: S['TrackingFillPreview'];
  /** each read of the state takes the next one; the last stays */
  states: S['TrackingFillState'][];
  /** the next preview, start or state read answers with this instead (once) */
  refuse: Partial<Record<'unmapped' | 'preview' | 'start' | 'state', Answer>>;
  sent: Sent[];
}

export const fillWorld = (over: Partial<FillWorld> = {}): FillWorld => ({
  unmapped: {},
  preview: preview(),
  states: [fillState()],
  refuse: {},
  sent: [],
  ...over,
});

export async function mockFill(page: Page, f: FillWorld): Promise<void> {
  const record = (route: Route): Sent => {
    const req = route.request();
    let body: unknown;
    try {
      body = req.postDataJSON() ?? undefined;
    } catch {
      body = undefined;
    }
    const s: Sent = { method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body };
    f.sent.push(s);
    return s;
  };
  const once = (kind: keyof FillWorld['refuse'], route: Route): Answer | null => {
    const refusal = f.refuse[kind];
    if (!refusal) return null;
    delete f.refuse[kind];
    return refusal;
  };
  await page.route(/\/v1\/tracking\/unmapped-values/, (route) => {
    const name = new URL(route.request().url()).searchParams.get('name') ?? '';
    f.sent.push({ method: 'GET', path: new URL(route.request().url()).pathname, headers: route.request().headers(), body: { name } });
    return (once('unmapped', route) ?? ((r: Route) => r.fulfill({ json: f.unmapped[name] ?? unmapped(name, []) })))(route);
  });
  await page.route(/\/v1\/tracking\/fill\/preview$/, (route) => {
    record(route);
    return (once('preview', route) ?? ((r: Route) => r.fulfill({ json: f.preview })))(route);
  });
  await page.route(/\/v1\/tracking\/fill$/, (route) => {
    if (route.request().method() === 'POST') {
      record(route);
      return (
        once('start', route) ??
        ((r: Route) => {
          // started: the next read of the state says running
          f.states.unshift(fillState({ state: 'running', started_at: '2030-03-11T08:00:00.000Z' }));
          return r.fulfill({ status: 202, json: fillState({ state: 'running', started_at: '2030-03-11T08:00:00.000Z' }) });
        })
      )(route);
    }
    const next = f.states.length > 1 ? (f.states.shift() as S['TrackingFillState']) : (f.states[0] as S['TrackingFillState']);
    return (once('state', route) ?? ((r: Route) => r.fulfill({ json: next })))(route);
  });
}

/** Opens the page Meaning of values with the fill mocks as well. */
export async function visitFill(
  browser: Browser,
  w: MeaningWorld,
  f: FillWorld,
  opts: Parameters<typeof openWa>[1] = {},
): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockAds(page, w.ads);
  await mockMeaning(page, w);
  await mockFill(page, f);
  await page.goto(MEANING);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}

export { refuse };
