// Test support for the builder API of M16-08d (pull request B1): one lab with the production wiring and the real workflow
// routes over HTTP, a session per person with exactly the permissions the test names, and small request helpers.
// Synthetic data only. Nothing here knows the code of the builder beyond the routes of api/openapi.yaml.
import { buildPermissionCatalogue } from '../../src/app/compose.ts';
import { registerWorkflowRoutes } from '../../src/platform/automation/routes.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { type ApiHarness, makeSession, startApi, withSession } from './api.ts';
import { testKeys } from './identity.ts';
import { type Lab, startLab, type World } from './workflow-lead.ts';

export type Json = Record<string, unknown>;

export interface Http {
  lab: Lab;
  /** the keys the routes open sign-in addresses with: staff made with them have a readable address */
  keys: ReturnType<typeof testKeys>;
  http: ApiHarness;
  stop(): Promise<void>;
}

export async function bootHttp(): Promise<Http> {
  const lab = await startLab();
  const keys = testKeys();
  const http = await startApi(lab.t.db, lab.clock, {
    registry: lab.api.registry,
    permissions: buildPermissionCatalogue(),
    configure: (server) =>
      registerWorkflowRoutes(server.app, server.pipeline, {
        clock: lab.clock,
        registry: lab.api.registry,
        automation: lab.api.automation,
        identityKeys: keys,
      }),
  });
  return {
    lab,
    keys,
    http,
    stop: async () => {
      await http.stop();
      await lab.dispose();
    },
  };
}

/** What a person who builds and publishes lead automations holds. No `members.manage`, no `custom_fields.manage`. */
export const BUILDER = [
  'workflows.view',
  'workflows.manage',
  'workflows.publish',
  'tasks.manage',
  'inquiries.manage',
  'inquiries.view',
  'locations.view',
];

/** A session of a new staff member of the world's business holding exactly these permissions (tenant-wide). */
export async function sessionFor(h: Http, w: World, permissions: string[]): Promise<string> {
  return makeSession(h.lab.t.db, w.tenant.tenantId, (await w.member([])).id, h.lab.clock.now(), permissions);
}

export interface Answer {
  status: number;
  etag: string | null;
  body: Json;
  text: string;
}

export async function call(
  h: Http,
  cookie: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await fetch(`${h.http.base}${path}`, {
    method,
    ...withSession(cookie, {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'GET' ? {} : { 'idempotency-key': uuidv7() }),
      ...headers,
    }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    etag: res.headers.get('etag'),
    body: text === '' ? {} : (JSON.parse(text) as Json),
    text,
  };
}

/** The error entries of a refusal: `errors[]` of a Problem. */
export const errorsOf = (a: Answer): { field: string; code: string }[] =>
  (a.body.errors as { field: string; code: string }[] | undefined) ?? [];
