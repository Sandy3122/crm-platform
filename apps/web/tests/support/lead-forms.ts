// Synthetic hosted forms and a small stateful mock of the Lead forms API (M5-09). Invented ids, keys and answers only; the
// samples are plain test words, never a real person's. Own id prefix in hex so the `:id` matcher of synthetic.ts accepts
// them; synthetic.ts is not edited. Every write is recorded in order.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { type Answer, json, location, mockApi, page1, refuse } from './synthetic';
import { openWa } from './whatsapp';

type S = components['schemas'];

export const PAGE = '/settings/integrations/lead-forms';
export const formId = (n: number): string => `01900000-0000-7000-8000-f1${String(n).padStart(10, '0')}`;
export const optionId = (n: number): string => `01900000-0000-7000-8000-f2${String(n).padStart(10, '0')}`;
export const fieldId = (n: number): string => `01900000-0000-7000-8000-f3${String(n).padStart(10, '0')}`;
/** Meta Pages and their requests: own prefixes in hex, so the `:id` matcher of synthetic.ts takes them. */
export const metaId = (n: number): string => `01900000-0000-7000-8000-f4${String(n).padStart(10, '0')}`;
export const reqId = (n: number): string => `01900000-0000-7000-8000-f5${String(n).padStart(10, '0')}`;

export function form(n: number, over: Partial<S['HostedForm']> = {}): S['HostedForm'] {
  return {
    id: formId(n),
    form_key: `TESTKEY_FORM_${n}_ABCDEFGHIJKLMNOP`,
    allowed_origins: [`https://clinic${n}.example`, 'https://www.clinic.example'],
    rate_limit_per_minute: 60,
    rate_limit_per_source_per_minute: 10,
    status: 'active',
    created_at: '2030-03-01T08:00:00.000Z',
    ...over,
  };
}

export function metaPage(n: number, over: Partial<S['MetaPage']> = {}): S['MetaPage'] {
  return {
    id: metaId(n),
    route_id: `01900000-0000-7000-8000-f6${String(n).padStart(10, '0')}`,
    page_id: `10000000000${n}`,
    page_name: `Test Page ${n}`,
    status: 'active',
    health: 'ok',
    default_location_id: location().id,
    last_success_at: '2030-03-11T06:00:00.000Z',
    connected_at: '2030-03-01T08:00:00.000Z',
    ...over,
  };
}

/** The Token a test types: it must never appear in storage, the address, the title or a later page. */
export const TOKEN = 'TESTTOKEN-SECRET-MARKER-0003';

export function map(key: string, kind: S['FormFieldMap']['kind'], target: Record<string, unknown> = {}): S['FormFieldMap'] {
  return { form_id: 'hosted', field_key: key, kind, target, updated_at: '2030-03-10T08:00:00.000Z' };
}

export function unmapped(key: string, reason: S['UnmappedAnswer']['reason'], count = 3, samples: string[] = []): S['UnmappedAnswer'] {
  return { form_id: 'hosted', field_key: key, reason, count, last_seen: '2030-03-11T06:00:00.000Z', samples };
}

export const choiceField = (): S['CustomFieldDefinition'] => ({
  id: fieldId(1),
  key: 'treatment',
  label: 'Treatment wanted',
  field_type: 'choice',
  required: false,
  options: [
    { id: optionId(1), label: 'Implants', retired: false },
    { id: optionId(2), label: 'Braces', retired: false },
    { id: optionId(3), label: 'Old option', retired: true },
  ],
  filterable: true,
  classification: 'normal',
  status: 'active',
  etag: '"1"',
});
export const textField = (): S['CustomFieldDefinition'] => ({ ...choiceField(), id: fieldId(2), key: 'notes', label: 'Notes', field_type: 'text', options: [] });

export interface World {
  forms: S['HostedForm'][];
  maps: Record<string, S['FormFieldMap'][]>;
  unmapped: Record<string, S['UnmappedAnswer'][]>;
  fields: S['CustomFieldDefinition'][];
  sent: Sent[];
  /** the next write of this kind answers with this (a refusal) instead */
  refuse: Partial<
    Record<'create' | 'update' | 'map' | 'unmap' | 'connect' | 'reconnect' | 'pause' | 'resume' | 'remove' | 'patch', Answer>
  >;
  readRefuse: Partial<Record<'forms' | 'maps' | 'unmapped' | 'fields' | 'pages' | 'page' | 'request', Answer>>;
  /** the connected Meta Pages the list returns */
  pages: S['MetaPage'][];
  /** the requests queued so far, with how many times each was asked about */
  requests: Record<string, { request: S['MetaPageRequest']; asked: number; body?: unknown }>;
  /** how many answers say `pending` before a request ends (0: the first question already sees the end) */
  pendingPolls: number;
  /** how a request ends: `failed` with this code, or `pending` for ever; absent: done */
  ending: Partial<Record<S['MetaPageRequest']['kind'], { status: 'failed' | 'pending'; code?: S['MetaPageRequest']['error_code'] }>>;
  /** a remove that Meta did not confirm: the Page leaves the list and `GET {id}` says unsubscribe_unconfirmed */
  removeUnconfirmed: boolean;
  /** Pages that left the list, by id (GET one still answers for them, as the API does) */
  gone: Record<string, S['MetaPage']>;
  /** the version `GET {id}` sends as its ETag and PATCH must send back */
  pageVersion: number;
}

export const world = (over: Partial<World> = {}): World => ({
  forms: [form(1)],
  maps: {},
  unmapped: {},
  fields: [choiceField(), textField()],
  sent: [],
  refuse: {},
  readRefuse: {},
  pages: [metaPage(1)],
  requests: {},
  pendingPolls: 0,
  ending: {},
  removeUnconfirmed: false,
  gone: {},
  pageVersion: 1,
  ...over,
});

/** A form with two mapped questions and four kinds of unmapped answers (the screen the mapping tests open). */
export const busy = (): World =>
  world({
    forms: [form(1), form(2, { status: 'disabled', allowed_origins: ['http://localhost:5173'] })],
    maps: {
      [formId(1)]: [
        map('full_name', 'contact', { field: 'full_name' }),
        map('phone', 'contact', { field: 'phone' }),
        map('treatment', 'inquiry_field', { field_key: 'treatment', options: { 'Dental implants': optionId(1) } }),
        map('clinic', 'location', { values: { 'Marina branch': location().id } }),
        map('offers_ok', 'consent', { channel: 'whatsapp', purpose: 'marketing' }),
        map('referrer_note', 'ignore'),
      ],
    },
    unmapped: {
      [formId(1)]: [
        unmapped('budget', 'no_mapping', 7),
        unmapped('treatment', 'unknown_option', 4, ['Test answer one', 'Test answer two']),
        unmapped('clinic', 'unknown_location', 2),
        unmapped('newsletter', 'checkbox_no_mapping', 1),
        unmapped('offers_ok', 'consent_without_contact_point', 1),
      ],
    },
  });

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
const part = (route: Route, at: number): string => new URL(route.request().url()).pathname.split('/')[at] ?? '';

type Read = (name: keyof World['readRefuse'], answer: Answer) => Answer;
type Write = (kind: keyof World['refuse'], run: (route: Route, sent: Sent) => void | Promise<void>) => Answer;

/** The Meta Pages API: a stateful mock. A request ends when it is asked about (after `pendingPolls` pending answers). */
function metaHandlers(w: World, read: Read, write: Write): Record<string, Answer> {
  const base = '/v1/integrations/lead-ads/pages';
  const queue = (kind: S['MetaPageRequest']['kind'], connectionId: string | null, route: Route, sent: Sent): Promise<void> => {
    const n = Object.keys(w.requests).length + 1;
    const request: S['MetaPageRequest'] = {
      id: reqId(n),
      kind,
      connection_id: connectionId,
      status: 'pending',
      error_code: null,
      created_at: '2030-03-11T08:00:00.000Z',
      updated_at: '2030-03-11T08:00:00.000Z',
      completed_at: null,
    };
    // the body the browser sent is kept on the request, so it can be finished the way the worker would
    w.requests[request.id] = { request, asked: 0, body: sent.body };
    return route.fulfill({ status: 202, json: request });
  };
  const finish = (entry: World['requests'][string]): void => {
    const { request } = entry;
    const end = w.ending[request.kind];
    if (end?.status === 'pending') return;
    if (end?.status === 'failed') {
      Object.assign(request, { status: 'failed', error_code: end.code ?? 'provider_failed', completed_at: '2030-03-11T08:00:05.000Z' });
      return;
    }
    const at = w.pages.findIndex((p) => p.id === request.connection_id);
    if (request.kind === 'connect') {
      const b = (entry.body ?? {}) as { page_id: string; page_name: string; default_location_id?: string | null };
      const made = metaPage(w.pages.length + 2, { page_id: b.page_id, page_name: b.page_name, default_location_id: b.default_location_id ?? null, last_success_at: null });
      w.pages.push(made);
      request.connection_id = made.id;
    } else if (at >= 0) {
      const page = w.pages[at] as S['MetaPage'];
      if (request.kind === 'pause') page.status = 'paused';
      if (request.kind === 'resume') page.status = 'active';
      if (request.kind === 'remove') {
        w.pages.splice(at, 1);
        w.gone[page.id] = { ...page, status: w.removeUnconfirmed ? 'unsubscribe_unconfirmed' : 'removed' };
      }
    }
    Object.assign(request, { status: 'done', completed_at: '2030-03-11T08:00:05.000Z' });
  };
  const one = (route: Route): S['MetaPage'] | undefined => {
    const id = part(route, 5);
    return w.pages.find((p) => p.id === id) ?? w.gone[id];
  };
  const action = (kind: 'pause' | 'resume' | 'remove'): Answer =>
    write(kind, (route, sent) => {
      const page = w.pages.find((p) => p.id === part(route, 5));
      return page ? queue(kind, page.id, route, sent) : refuse(404, 'not_found', 'Not found')(route);
    });
  return {
    [base]: (route) =>
      route.request().method() === 'GET'
        ? read('pages', (r) => json({ data: w.pages })(r))(route)
        : write('connect', (r, sent) => queue('connect', null, r, sent))(route),
    [`${base}/:id`]: (route) =>
      route.request().method() === 'GET'
        ? read('page', (r) => {
            const page = one(r);
            return page
              ? r.fulfill({ json: page, headers: { etag: `"${w.pageVersion}"` } })
              : refuse(404, 'not_found', 'Not found')(r);
          })(route)
        : write('patch', (r, sent) => {
            const page = w.pages.find((p) => p.id === part(r, 5));
            if (!page) return refuse(404, 'not_found', 'Not found')(r);
            if (sent.headers['if-match'] !== `"${w.pageVersion}"`) return refuse(412, 'precondition_failed', 'Precondition failed')(r);
            page.default_location_id = (sent.body as { default_location_id: string | null }).default_location_id;
            w.pageVersion += 1;
            return r.fulfill({ json: page, headers: { etag: `"${w.pageVersion}"` } });
          })(route),
    [`${base}/:id/reconnect`]: write('reconnect', (route, sent) => {
      const page = w.pages.find((p) => p.id === part(route, 5));
      return page ? queue('reconnect', page.id, route, sent) : refuse(404, 'not_found', 'Not found')(route);
    }),
    [`${base}/:id/pause`]: action('pause'),
    [`${base}/:id/resume`]: action('resume'),
    [`${base}/:id/remove`]: action('remove'),
    [`${base}/requests/:id`]: read('request', (route) => {
      const entry = w.requests[part(route, 6)];
      if (!entry) return refuse(404, 'not_found', 'Not found')(route);
      if (entry.request.status === 'pending') {
        if (entry.asked >= w.pendingPolls) finish(entry);
        entry.asked += 1;
      }
      return json(entry.request)(route);
    }),
  };
}

export async function mockLeadForms(page: Page, w: World, extra: Record<string, Answer> = {}): Promise<void> {
  const read = (name: keyof World['readRefuse'], answer: Answer): Answer => (route) =>
    w.readRefuse[name] ? w.readRefuse[name](route) : answer(route);
  const write = (kind: keyof World['refuse'], run: (route: Route, sent: Sent) => void | Promise<void>): Answer => async (route) => {
    const sent = logOf(route);
    w.sent.push(sent);
    const refusal = w.refuse[kind];
    if (refusal) return refusal(route);
    return run(route, sent);
  };
  const handlers: Record<string, Answer> = {
    '/v1/integrations/hosted-forms': (route) =>
      route.request().method() === 'GET'
        ? read('forms', (r) => json({ data: w.forms })(r))(route)
        : write('create', (r, sent) => {
            const body = sent.body as Partial<S['HostedForm']> & { allowed_origins: string[] };
            const made = form(w.forms.length + 1, {
              allowed_origins: body.allowed_origins,
              rate_limit_per_minute: body.rate_limit_per_minute ?? 60,
              rate_limit_per_source_per_minute: body.rate_limit_per_source_per_minute ?? 10,
            });
            w.forms.push(made);
            return r.fulfill({ status: 201, json: made });
          })(route),
    '/v1/integrations/hosted-forms/:id': write('update', (route, sent) => {
      const f = w.forms.find((x) => x.id === part(route, 4));
      if (!f) return refuse(404, 'not_found', 'Not found')(route);
      Object.assign(f, sent.body);
      return json(f)(route);
    }),
    '/v1/integrations/hosted-forms/:id/field-maps': read('maps', (route) => json({ data: w.maps[part(route, 4)] ?? [] })(route)),
    '/v1/integrations/hosted-forms/:id/unmapped-answers': read('unmapped', (route) => json({ data: w.unmapped[part(route, 4)] ?? [] })(route)),
    '/v1/custom-field-definitions': read('fields', (route) => json({ data: w.fields })(route)),
    ...metaHandlers(w, read, write),
    ...extra,
  };
  await mockApi(page, handlers);
  // a question key is a word, not an id, so the `:id` matcher of mockApi cannot take it
  await page.route(/\/v1\/integrations\/hosted-forms\/[^/]+\/field-maps\/[^/?]+(\?.*)?$/, (route) => {
    const method = route.request().method();
    return write(method === 'DELETE' ? 'unmap' : 'map', (r, sent) => {
      const id = part(r, 4);
      const key = decodeURIComponent(part(r, 6));
      const list = (w.maps[id] ??= []);
      const at = list.findIndex((m) => m.field_key === key);
      if (method === 'DELETE') {
        if (at < 0) return refuse(404, 'not_found', 'Not found')(r);
        list.splice(at, 1);
        return r.fulfill({ status: 204, body: '' });
      }
      const body = sent.body as { kind: S['FormFieldMap']['kind']; target?: Record<string, unknown> };
      const saved = map(key, body.kind, body.target ?? {});
      if (at < 0) list.push(saved);
      else list[at] = saved;
      w.unmapped[id] = (w.unmapped[id] ?? []).filter((u) => u.field_key !== key);
      return json(saved)(r);
    })(route);
  });
}

/** Opens the page with a world and waits for the heading. */
export async function visit(browser: Browser, w: World, opts: Parameters<typeof openWa>[1] = {}, extra: Record<string, Answer> = {}): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockLeadForms(page, w, extra);
  await page.goto(PAGE);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}

export { page1 };
