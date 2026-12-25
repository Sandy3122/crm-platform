// Synthetic meanings, source rules and choice fields, and a small stateful mock of the tracking API for the page Meaning of
// values (M16-07, A3a). Invented ids and words only. Every write is recorded in order. The URL values come from
// `support/ads.ts` (the page reads them to offer the names). The mock answers like the API: a stale `If-Match` is a 412, and an
// order whose ids are not exactly the list is a 400 on `ids`.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { mockAds, type World, world as adsWorld } from './ads';
import { fieldProblem } from './forms';
import { type Answer, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];

export const MEANING = '/ads/meaning';
export const mapId = (n: number): string => `01900000-0000-7000-8000-a2${String(n).padStart(10, '0')}`;
export const ruleId = (n: number): string => `01900000-0000-7000-8000-a3${String(n).padStart(10, '0')}`;
export const fieldId = (n: number): string => `01900000-0000-7000-8000-a4${String(n).padStart(10, '0')}`;

export function field(n: number, label: string, options: string[]): S['TrackingField'] {
  return { id: fieldId(n), label, options: options.map((o, i) => ({ id: `opt-${n}-${i + 1}`, label: o })) };
}

export function map(n: number, over: Partial<S['TrackingValueMap']> = {}): S['TrackingValueMap'] {
  return {
    id: mapId(n),
    url_name: 'utm_campaign',
    field_id: fieldId(1),
    option_id: 'opt-1-1',
    match: 'starts_with',
    pattern: `gimplant${n}`,
    case_sensitive: false,
    position: n - 1,
    version: 1,
    warnings: [],
    ...over,
  };
}

export function rule(n: number, over: Partial<S['TrackingSourceRule']> = {}): S['TrackingSourceRule'] {
  return {
    id: ruleId(n),
    url_name: 'utm_source',
    match: 'exact',
    pattern: `search${n}`,
    case_sensitive: false,
    category: 'google_ads',
    position: n - 1,
    standard: false,
    version: 1,
    warnings: [],
    ...over,
  };
}

export interface MeaningWorld {
  maps: S['TrackingValueMap'][];
  rules: S['TrackingSourceRule'][];
  fields: S['TrackingField'][];
  ads: World;
  sent: Sent[];
  /** the next write answers with this instead (once) */
  refuse: Partial<Record<'addMap' | 'changeMap' | 'orderMaps' | 'deleteMap' | 'addRule' | 'changeRule' | 'orderRules' | 'deleteRule', Answer>>;
  /** a read of the page answers with this instead */
  readRefuse: Partial<Record<'maps' | 'rules' | 'fields', Answer>>;
}

export const meaningWorld = (over: Partial<MeaningWorld> = {}): MeaningWorld => ({
  maps: [map(1), map(2, { pattern: 'implant_dubai', match: 'exact' }), map(3, { pattern: 'whitening', option_id: 'opt-1-2' })],
  rules: [rule(1, { match: 'present', pattern: null, url_name: 'gclid', category: 'google_ads', standard: true }), rule(2)],
  fields: [field(1, 'Product', ['Implants', 'Whitening']), field(2, 'Campaign group', ['Spring', 'Summer'])],
  ads: adsWorld({ seen: [] }),
  sent: [],
  refuse: {},
  readRefuse: {},
  ...over,
});

const bodyOf = (route: Route, sent: Sent[]): Sent => {
  const req = route.request();
  let body: unknown;
  try {
    body = req.postDataJSON() ?? undefined;
  } catch {
    body = undefined;
  }
  const s: Sent = { method: req.method(), path: new URL(req.url()).pathname, headers: req.headers(), body };
  sent.push(s);
  return s;
};
const lastPart = (route: Route): string => new URL(route.request().url()).pathname.split('/').pop() ?? '';
const stale = (route: Route, version: number): boolean => {
  const header = route.request().headers()['if-match'];
  return header !== undefined && header !== `"${version}"`;
};
const reposition = <T extends { position: number }>(rows: T[]) => rows.forEach((r, i) => Object.assign(r, { position: i }));

export async function mockMeaning(page: Page, w: MeaningWorld): Promise<void> {
  type Row = { id: string; version: number; position: number };
  const crud = async <R extends Row>(
    base: 'value-maps' | 'source-rules',
    rows: () => R[],
    set: (next: R[]) => void,
    kinds: { add: keyof MeaningWorld['refuse']; change: keyof MeaningWorld['refuse']; order: keyof MeaningWorld['refuse']; del: keyof MeaningWorld['refuse'] },
    make: (n: number, body: Record<string, unknown>) => R,
    readKey: 'maps' | 'rules',
  ) => {
    const answer = async (route: Route, kind: keyof MeaningWorld['refuse'], run: (sent: Sent) => void | Promise<void>) => {
      const sent = bodyOf(route, w.sent);
      const refusal = w.refuse[kind];
      if (refusal) {
        delete w.refuse[kind];
        return refusal(route);
      }
      return run(sent);
    };
    await page.route(new RegExp(`/v1/tracking/${base}$`), (route) =>
      route.request().method() === 'GET'
        ? (w.readRefuse[readKey] ?? ((r: Route) => r.fulfill({ json: { data: rows() } })))(route)
        : answer(route, kinds.add, (sent) => {
            const made = make(rows().length + 1, sent.body as Record<string, unknown>);
            set([...rows(), { ...made, position: rows().length }]);
            return route.fulfill({ status: 201, json: { id: made.id, version: 1, warnings: [] } });
          }),
    );
    await page.route(new RegExp(`/v1/tracking/${base}/order$`), (route) =>
      answer(route, kinds.order, (sent) => {
        const ids = (sent.body as { ids: string[] }).ids;
        const have = rows().map((r) => r.id);
        if (ids.length !== have.length || ids.some((id) => !have.includes(id)))
          return fieldProblem(400, [{ field: 'ids', code: 'invalid' }])(route);
        const next = ids.map((id) => rows().find((r) => r.id === id) as R);
        reposition(next);
        set(next);
        return route.fulfill({ json: { data: next.map((r) => ({ id: r.id, position: r.position, version: r.version })) } });
      }),
    );
    await page.route(new RegExp(`/v1/tracking/${base}/[0-9a-f-]{36}$`), (route) => {
      const row = rows().find((r) => r.id === lastPart(route));
      if (route.request().method() === 'DELETE')
        return answer(route, kinds.del, () => {
          if (!row) return refuse(404, 'not_found', 'Not found')(route);
          set(rows().filter((r) => r !== row));
          reposition(rows());
          return route.fulfill({ status: 204, body: '' });
        });
      return answer(route, kinds.change, (sent) => {
        if (!row) return refuse(404, 'not_found', 'Not found')(route);
        if (stale(route, row.version)) return refuse(412, 'precondition_failed', 'Precondition failed')(route);
        Object.assign(row, sent.body, { version: row.version + 1 });
        return route.fulfill({ json: { id: row.id, version: row.version, warnings: [] } });
      });
    });
  };
  await crud(
    'value-maps',
    () => w.maps as unknown as (S['TrackingValueMap'] & Row)[],
    (next) => {
      w.maps = next;
    },
    { add: 'addMap', change: 'changeMap', order: 'orderMaps', del: 'deleteMap' },
    (n, b) => map(n + 10, { ...(b as Partial<S['TrackingValueMap']>) }) as S['TrackingValueMap'] & Row,
    'maps',
  );
  await crud(
    'source-rules',
    () => w.rules as unknown as (S['TrackingSourceRule'] & Row)[],
    (next) => {
      w.rules = next;
    },
    { add: 'addRule', change: 'changeRule', order: 'orderRules', del: 'deleteRule' },
    (n, b) => rule(n + 10, { ...(b as Partial<S['TrackingSourceRule']>) }) as S['TrackingSourceRule'] & Row,
    'rules',
  );
  await page.route(/\/v1\/tracking\/fields$/, (route) =>
    (w.readRefuse.fields ?? ((r: Route) => r.fulfill({ json: { data: w.fields } })))(route),
  );
}

/** Opens the page with a world and waits for the heading. */
export async function visitMeaning(
  browser: Browser,
  w: MeaningWorld,
  opts: Parameters<typeof openWa>[1] = {},
): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockAds(page, w.ads);
  await mockMeaning(page, w);
  await page.goto(MEANING);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}
