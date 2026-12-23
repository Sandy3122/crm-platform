// A small stateful mock of the service-client API for the client page (M12-25b): clients, their roles, the roles of the
// workspace, and every write recorded in order. Invented ids and plain marker words only; no real key shape.
import type { Browser, Page, Route } from '@playwright/test';
import type { components } from '../../src/api/schema.gen';
import type { Sent } from '../fixtures';
import { type Answer, json, mockApi, refuse } from './synthetic';
import { client, clientId, logOf, NOW } from './webhooks';
import { openWa } from './whatsapp';

type S = components['schemas'];

export const CLIENTS_PAGE = '/settings/developers/api-usage';
export const PROGRAM = '01900000-0000-7000-8000-d800000000a1';
export const REPORTS = '01900000-0000-7000-8000-d800000000a2';
export const DOCTOR = '01900000-0000-7000-8000-d800000000a3';

const role = (id: string, name: string, over: Partial<S['Role']> = {}): S['Role'] => ({
  id,
  name,
  permissions: [],
  member_count: 0,
  is_system: false,
  for_programs: false,
  client_allowed: false,
  ...over,
});
const perm = (key: string, description: string) => ({ key, module: 'platform', description });
export const ROLES: S['Role'][] = [
  role(DOCTOR, 'Doctor'),
  role(REPORTS, 'Reports reader', { client_allowed: true, permissions: [perm('reports.view', 'Read reports')] }),
  role(PROGRAM, 'Partner program', {
    client_allowed: true,
    for_programs: true,
    permissions: [perm('changes.view', 'Read the change feed'), perm('contacts.view', 'See contacts')],
  }),
];

export interface World {
  clients: S['ServiceClient'][];
  grants: Record<string, S['ServiceClientGrant'][]>;
  sent: Sent[];
  /** the next write of this kind answers with this once, then the world goes on as normal */
  refuseOnce: Partial<Record<'revoke' | 'disable', Answer>>;
  readRefuse: Partial<Record<'clients' | 'roles', Answer>>;
}
export const world = (over: Partial<World> = {}): World => ({
  clients: [client(1)],
  grants: { [clientId(1)]: [{ role_id: PROGRAM, role_name: 'Partner program', scope_type: 'tenant', location_id: null, expires_at: null }] },
  sent: [],
  refuseOnce: {},
  readRefuse: {},
  ...over,
});

const idAt = (route: Route, at: number): string => new URL(route.request().url()).pathname.split('/')[at] ?? '';

export async function mockClients(page: Page, w: World): Promise<void> {
  const one = (route: Route) => w.clients.find((c) => c.id === idAt(route, 3));
  const write = (kind: keyof World['refuseOnce'], run: (route: Route, sent: Sent) => void | Promise<void>): Answer => async (route) => {
    const sent = logOf(route);
    w.sent.push(sent);
    const refusal = w.refuseOnce[kind];
    if (refusal) {
      delete w.refuseOnce[kind];
      return refusal(route);
    }
    return run(route, sent);
  };
  const bump = (c: S['ServiceClient']) => {
    c.etag = String(Number(c.etag) + 1);
  };
  const handlers: Record<string, Answer> = {
    '/v1/service-clients': (route) => (w.readRefuse.clients ?? json({ data: w.clients }))(route),
    '/v1/service-clients/:id/grants': (route) => json({ data: w.grants[idAt(route, 3)] ?? [] })(route),
    '/v1/service-clients/:id/previous-key/revoke': write('revoke', (r) => {
      const c = one(r);
      if (!c) return refuse(404, 'not_found', 'Not found')(r);
      Object.assign(c, { previous_key_thumbprint: null, previous_key_expires_at: null });
      bump(c);
      return r.fulfill({ json: c, headers: { etag: `"${c.etag}"` } });
    }),
    '/v1/service-clients/:id/disable': write('disable', (r) => {
      const c = one(r);
      if (!c) return refuse(404, 'not_found', 'Not found')(r);
      Object.assign(c, { status: 'disabled', disabled_at: NOW });
      bump(c);
      return r.fulfill({ json: c, headers: { etag: `"${c.etag}"` } });
    }),
    '/v1/service-clients/:id/usage': json({ from: '2030-02-10', to: '2030-03-11', data: [] }),
    '/v1/roles': (route) => (w.readRefuse.roles ?? json({ data: ROLES, catalogue: [] }))(route),
  };
  await mockApi(page, handlers);
}

export async function visit(browser: Browser, w: World, opts: Parameters<typeof openWa>[1] & { path?: string } = {}): Promise<Page> {
  const page = await openWa(browser, opts);
  await mockClients(page, w);
  await page.goto(opts.path ?? CLIENTS_PAGE);
  await page.getByRole('main').getByRole('heading', { level: 1 }).waitFor();
  return page;
}
