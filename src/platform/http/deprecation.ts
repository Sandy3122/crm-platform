// Deprecation notices (M12-16; PADR-013: `/v1` is additive only, a retired part keeps working for at least 12 months).
// ONE table of the deprecated routes and fields. A part listed here must carry `deprecated: true` in api/openapi.yaml and
// the other way round (test/http-deprecation.test.ts). A call that uses a listed part is answered with
//   Deprecation: @<unix seconds>            (RFC 9745, a structured-field date)
//   Sunset: <HTTP date>                     (RFC 8594), never less than 12 months after the deprecation
//   Link: <page>; rel="deprecation", <page>; rel="sunset"
// A whole route: on every answer. A query or body field: only when the call sent it. A response field: on every
// successful answer, because we cannot see whether the caller reads it. The page behind the link names the field.
import type { FastifyRequest } from 'fastify';

export interface DeprecatedPart {
  /** as the contract writes them: `GET /v1/things/{id}` */
  operations: readonly string[];
  /** absent: the whole route. `name` is a path of property names, `[]` for the items of a list: `items[].old_code` */
  field?: { in: 'query' | 'body' | 'response'; name: string };
  /** the UTC day it was declared deprecated, yyyy-mm-dd */
  deprecatedOn: string;
  /** the UTC day it may stop working, yyyy-mm-dd: at least 12 months later */
  sunsetOn: string;
  /** the https page that says what to use instead */
  link: string;
}

/** Nothing is deprecated today. Add the mark in the contract in the same change. */
export const DEPRECATED_PARTS: readonly DeprecatedPart[] = [];

const OPERATION = /^(GET|POST|PUT|PATCH|DELETE) \/v1\/[^\s?]+$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function dayOf(text: string): Date {
  const d = new Date(`${text}T00:00:00Z`);
  if (!DAY.test(text) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text)
    throw new Error(`deprecation table: ${text} is not a day`);
  return d;
}

/** One key for the contract's `/x/{id}` and the router's `/x/:id`; the parameter's own name does not matter. */
const routeKey = (method: string, path: string): string =>
  `${method} ${path.replace(/\/(?:\{[^/}]+\}|:[^/]+)/g, '/*')}`;

function present(value: unknown, path: readonly string[]): boolean {
  const [head, ...rest] = path;
  if (head === undefined) return true;
  if (head === '[]') return Array.isArray(value) && value.some((v) => present(v, rest));
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, head)) return false;
  return present((value as Record<string, unknown>)[head], rest);
}

const segments = (name: string): string[] =>
  name.split('.').flatMap((s) => {
    const lists = /^(.*?)((?:\[\])*)$/.exec(s) as RegExpExecArray;
    return [
      ...(lists[1] ? [lists[1]] : []),
      ...Array.from({ length: (lists[2] ?? '').length / 2 }, () => '[]'),
    ];
  });

export interface DeprecationHeaders {
  deprecation: string;
  sunset: string;
  link: string;
}

export interface Deprecations {
  /** the headers of this answer, or undefined when the call used no deprecated part */
  headersFor(req: FastifyRequest, status: number): DeprecationHeaders | undefined;
}

/** Checks the table (a bad entry stops the start, never a request) and prepares the look-up. */
export function createDeprecations(parts: readonly DeprecatedPart[] = DEPRECATED_PARTS): Deprecations {
  interface Entry {
    field?: { in: 'query' | 'body' | 'response'; path: string[] };
    from: Date;
    until: Date;
    link: string;
  }
  const byRoute = new Map<string, Entry[]>();
  for (const p of parts) {
    const from = dayOf(p.deprecatedOn);
    const until = dayOf(p.sunsetOn);
    const earliest = new Date(from);
    earliest.setUTCFullYear(earliest.getUTCFullYear() + 1);
    if (until < earliest)
      throw new Error('deprecation table: sunset is less than 12 months after deprecation');
    // the address goes into a header as it is
    if (!/^https:\/\/[\x21-\x7e]+$/.test(p.link) || /[<>"]/.test(p.link))
      throw new Error('deprecation table: the link is not an https address');
    if (p.operations.length === 0) throw new Error('deprecation table: an entry names no operation');
    if (p.field?.name === '') throw new Error('deprecation table: a field without a name');
    const entry: Entry = {
      from,
      until,
      link: p.link,
      ...(p.field
        ? {
            field: {
              in: p.field.in,
              // a query parameter's name is taken whole: it may hold brackets or dots
              path: p.field.in === 'query' ? [p.field.name] : segments(p.field.name),
            },
          }
        : {}),
    };
    for (const op of p.operations) {
      if (!OPERATION.test(op)) throw new Error(`deprecation table: ${op} is not an operation`);
      const [method, path] = op.split(' ') as [string, string];
      const key = routeKey(method, path);
      byRoute.set(key, [...(byRoute.get(key) ?? []), entry]);
    }
  }

  return {
    headersFor(req, status) {
      const url = req.routeOptions?.url;
      if (byRoute.size === 0 || !url) return undefined;
      const hits = byRoute
        .get(routeKey(req.method === 'HEAD' ? 'GET' : req.method, url))
        ?.filter(({ field }) => {
          if (!field) return true;
          if (field.in === 'response') return status >= 200 && status < 300;
          return present(field.in === 'query' ? req.query : req.body, field.path);
        });
      if (!hits || hits.length === 0) return undefined;
      // several parts in one call: the earliest dates, and every page
      const first = (dates: Date[]) => new Date(Math.min(...dates.map((d) => d.getTime())));
      return {
        deprecation: `@${first(hits.map((h) => h.from)).getTime() / 1000}`,
        sunset: first(hits.map((h) => h.until)).toUTCString(),
        link: [...new Set(hits.map((h) => h.link))]
          .flatMap((l) => [
            `<${l}>; rel="deprecation"; type="text/html"`,
            `<${l}>; rel="sunset"; type="text/html"`,
          ])
          .join(', '),
      };
    },
  };
}
