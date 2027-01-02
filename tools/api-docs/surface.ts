// What partners see of the contract (M12-18): the operations of `api/openapi.yaml` that a service client can use, the few
// staff routes that are shown because a partner needs to know them (marked), and only the schemas those reach.
// `test/api-docs-routes.test.ts` calls every published route with a real client, so a route in the wrong list fails there.
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

// biome-ignore lint/suspicious/noExplicitAny: an OpenAPI document is walked as plain JSON
export type Json = any;

export const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options'] as const;

/** Every tag of the contract is in one of these two lists; a new tag fails the test until somebody decides. */
export const PARTNER_TAGS = [
  'Service clients',
  'Changes',
  'Webhooks',
  'Contacts',
  'Companies',
  'Inquiries',
  'Inquiry settings',
  'Tasks',
  'Conversations',
  'Deals',
  'Scheduling',
  'Bookings',
  'Locations',
  'Custom fields',
  'Search',
  'Reports',
  'Form entries',
];
/** Staff screens, the clinic's own account and security, and connections to other systems. */
export const LEFT_OUT_TAGS = [
  'Authentication',
  'Signup',
  'Second factor',
  'Memberships',
  'Security',
  'Operator access',
  'Break-glass',
  'Retention',
  'Usage',
  'Billing',
  'Notices', // M17-22: the platform team's notices to staff; staff sessions only
  'Exports',
  'Saved views',
  'Integrations',
  'Workflows',
  'Notification types',
  'Tracking',
  'AI assistant', // M15-IX group C: the business's AI keys and settings; staff sessions only
];
/** One route of a tag that is otherwise left out, shown under a name of its own. */
const MOVED: Record<string, string> = { 'POST /v1/form-submissions': 'Form entries' };
const MOVED_TAGS = [
  {
    name: 'Form entries',
    description: 'Send the entries of a form on your own website to the CRM, from your server.',
  },
];
/** Not for a client although the tag is: refused to every service client, or switched off for everybody. */
export const LEFT_OUT = [
  'GET /v1/reports/portfolio',
  'GET /v1/reports/revenue-by-source',
  'GET /v1/reports/lifetime-value',
  // M15-IX group B: a staff member's own notes, mention marks and uploads (the author is a person: a client gets 403)
  'POST /v1/conversations/{id}/notes',
  'PUT /v1/conversations/{id}/notes/{note_id}',
  'DELETE /v1/conversations/{id}/notes/{note_id}',
  'POST /v1/conversations/{id}/mentions/read',
  'POST /v1/conversations/{id}/attachments',
  // M15-IX: the link the messaging provider fetches a staff file through; nothing a partner calls
  'GET /v1/media-links/{token}',
  'PUT /v1/conversations/{id}/pin', // a person's own pin: a service client has none (M15-IX)
  'DELETE /v1/conversations/{id}/pin',
  // M15-IX group C: AI help for a staff member in the inbox (a client gets 403)
  'POST /v1/conversations/{id}/ai/summary',
  'POST /v1/conversations/{id}/ai/reply-draft',
  'POST /v1/conversations/{id}/ai/assist',
];
/** Shown and marked: only a signed-in staff member can call them. */
export const isStaffRoute = (name: string): boolean => /^[A-Z]+ \/v1\/service-clients(\/|$)/.test(name);
export const STAFF_MARK = '(staff only)';

export const readContract = (): Json => yaml.load(readFileSync('api/openapi.yaml', 'utf8'));

export interface Operation {
  name: string;
  method: string;
  path: string;
  tag: string;
  op: Json;
  item: Json;
}

export const operationsOf = (doc: Json): Operation[] =>
  Object.entries(doc.paths as Record<string, Json>).flatMap(([path, item]) =>
    METHODS.filter((m) => item[m]).map((method) => {
      const name = `${method.toUpperCase()} ${path}`;
      return { name, method, path, tag: MOVED[name] ?? item[method].tags?.[0], op: item[method], item };
    }),
  );

export const isPublished = (o: Operation): boolean =>
  PARTNER_TAGS.includes(o.tag) && !LEFT_OUT.includes(o.name);

/** The value a local reference points to. */
export const lookUp = (doc: Json, ref: string): Json =>
  ref
    .slice(2)
    .split('/')
    .reduce((at, key) => at?.[key], doc);

/** Every reference inside `node`, followed to the end. */
export function refsIn(doc: Json, node: Json, seen = new Set<string>()): Set<string> {
  if (node === null || typeof node !== 'object') return seen;
  const ref = node.$ref;
  if (typeof ref === 'string' && !seen.has(ref)) {
    seen.add(ref);
    refsIn(doc, lookUp(doc, ref), seen);
  }
  for (const value of Object.values(node)) refsIn(doc, value, seen);
  return seen;
}

/** A header for browser sessions only: a client with a token never sends it. */
const CSRF = '#/components/parameters/CsrfToken';

/** The contract as partners read it. The source file is not changed. */
export function publishedContract(source: Json): Json {
  const doc = structuredClone(source);
  const paths: Json = {};
  for (const o of operationsOf(doc)) {
    if (!isPublished(o)) continue;
    paths[o.path] ??= o.item.parameters ? { parameters: o.item.parameters } : {};
    const staff = isStaffRoute(o.name);
    const open = Array.isArray(o.op.security) && o.op.security.length === 0;
    paths[o.path][o.method] = {
      ...o.op,
      tags: [o.tag],
      ...(o.op.parameters && !staff
        ? { parameters: o.op.parameters.filter((p: Json) => p.$ref !== CSRF) }
        : {}),
      security: open ? [] : [staff ? { sessionCookie: [] } : { bearerToken: [] }],
      ...(staff
        ? {
            summary: `${o.op.summary} ${STAFF_MARK}`,
            description: `**Staff only.** A service client gets 403 here; a signed-in staff member of the clinic does this.\n\n${o.op.description ?? ''}`,
          }
        : {}),
    };
  }
  const used = refsIn(doc, paths);
  const components: Json = { securitySchemes: doc.components.securitySchemes };
  for (const [kind, entries] of Object.entries(doc.components as Json)) {
    if (kind === 'securitySchemes') continue;
    const kept = Object.entries(entries as Json).filter(([key]) => used.has(`#/components/${kind}/${key}`));
    if (kept.length) components[kind] = Object.fromEntries(kept);
  }
  const tags = [...doc.tags, ...MOVED_TAGS];
  return {
    openapi: doc.openapi,
    info: doc.info,
    servers: doc.servers,
    security: [{ bearerToken: [] }],
    tags: PARTNER_TAGS.map((name) => tags.find((t: Json) => t.name === name)),
    paths,
    components,
  };
}
