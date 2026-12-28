// The /ops/v1 router (M17-04, PADR-102 points 2, 5, 6): the operator console's API, contract api/ops-openapi.yaml (not
// public). One Fastify plugin under /ops/v1 with its own problem codes and error handler, so nothing of it reaches the
// public contract's registry. Rules here, for every ops route:
//  * answered only when the request's Host header is the configured ops address; on any other address the answer is the
//    application's own 404, byte for byte the same as an unknown route. The raw Host header is read, never
//    X-Forwarded-Host (a caller could set that through the balancer and so reach ops routes on the CRM address);
//  * credentials never in the URL; a per-address budget before any database work;
//  * a route that needs a session declares an action code: the session is checked (`__Host-crm_ops_session` only; a CRM
//    session cookie is never read here), then the CSRF header, then the one permission point (src/platform/ops/policy.ts);
//    a refusal of the permission point is written to the activity log before the answer.
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteShorthandOptions,
} from 'fastify';
import type { Clock } from '../../clock/index.ts';
import { type Database, isRetryableConflict } from '../../db/index.ts';
import type { BoundLogger } from '../../log/index.ts';
import type { Mailer } from '../../mail/index.ts';
import {
  authenticateOperatorSession,
  csrfMatches,
  decideOps,
  isOpsAction,
  OPS_ACTIONS,
  OPS_CSRF_HEADER,
  OPS_SESSION_COOKIE,
  type OperatorPrincipal,
  type OpsActionRule,
  type OpsActor,
  type OpsKeys,
  recordOpsRefusal,
  stepUpOperator,
} from '../../ops/index.ts';
import { rejectQueryCredentials } from '../auth.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from '../problems.ts';
import type { RateLimiter } from '../rate-limit.ts';

export const OPS_PREFIX = '/ops/v1';

/** The ops API's own problem codes (contract: .local/m17-plans/ops-api-contract.md, api/ops-openapi.yaml). */
export const OPS_PROBLEMS = {
  validation_failed: { status: 422, title: 'The request is not valid' },
  code_invalid: { status: 400, title: 'The code is wrong or no longer valid' },
  totp_invalid: { status: 400, title: 'The authenticator code is wrong' },
  session_required: { status: 401, title: 'Sign in required' },
  csrf_failed: { status: 403, title: 'CSRF token missing or wrong' },
  role_forbidden: { status: 403, title: 'Your role may not do this' },
  step_up_required: { status: 403, title: 'Enter your authenticator code again' },
  not_found: { status: 404, title: 'Not found' },
  conflict: { status: 409, title: 'Conflict' },
  // M17-18: the last active owner of the console cannot be disabled or demoted
  last_owner: { status: 409, title: 'The last active owner cannot be disabled or demoted' },
  rate_limited: { status: 429, title: 'Too many requests' },
  internal_error: { status: 500, title: 'Internal error' },
  unavailable: { status: 503, title: 'Service not ready' },
} as const;
export type OpsProblemCode = keyof typeof OPS_PROBLEMS;

export interface OpsProblemExtra {
  errors?: { field: string; code: string }[];
  retryAfterSeconds?: number;
  stepUpRequired?: true;
  /** M17-09/10: what a refusal of a shared function is about (connection, Location or booking ids; never a person) */
  ids?: string[];
  /** M17-09: how many records a refusal is about, where their ids would point at people (erased records) */
  count?: number;
}

/** Thrown in an ops route; the ops error handler answers it. A 4xx also tells the activity log it was a refusal. */
export class OpsProblem extends Error {
  readonly code: OpsProblemCode;
  readonly extra: OpsProblemExtra | undefined;
  constructor(code: OpsProblemCode, extra?: OpsProblemExtra) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
  get refusalCode(): string | undefined {
    return OPS_PROBLEMS[this.code].status < 500 ? this.code : undefined;
  }
}

function sendOps(reply: FastifyReply, code: OpsProblemCode, extra?: OpsProblemExtra): FastifyReply {
  const { status, title } = OPS_PROBLEMS[code];
  if (extra?.retryAfterSeconds !== undefined) reply.header('retry-after', String(extra.retryAfterSeconds));
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send({ type: 'about:blank', title, status, code, ...extra });
}

/** The application's own 404 (problems.ts), so an ops route on another address is an unknown route, nothing more. */
const sendAppNotFound = (reply: FastifyReply) =>
  reply
    .code(404)
    .header('cache-control', 'no-store')
    .type(PROBLEM_CONTENT_TYPE)
    .send(problemBody('not_found'));

export const readCookie = (req: FastifyRequest, name: string): string | undefined => {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
};

export const csrfHeader = (req: FastifyRequest): string | undefined => {
  const v = req.headers[OPS_CSRF_HEADER];
  return typeof v === 'string' ? v : undefined;
};

const COOKIE_ATTRS = 'Path=/; HttpOnly; Secure; SameSite=Strict';
/** A cookie of the ops API: __Host- name, Secure, HttpOnly, SameSite=Strict, Path=/, no Domain. */
export const opsCookie = (name: string, value: string, maxAgeMs: number): string =>
  `${name}=${value}; ${COOKIE_ATTRS}; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
export const clearedOpsCookie = (name: string): string => `${name}=; ${COOKIE_ATTRS}; Max-Age=0`;

export interface OpsDeps {
  db: Database;
  clock: Clock;
  log: BoundLogger;
  limiter: RateLimiter;
  /** the ops address, `host` or `host:port`, compared with the raw Host header */
  host: string;
  keys: OpsKeys;
  mailer: Mailer;
  /** M17-16/17: the CRM's web address (the staff app's origin), where a hand-off code is exchanged */
  crmOrigin?: string;
}

/** What an ops route with an action gets: the signed-in operator, the checked reason and ticket, the log's actor. */
export interface OpsContext {
  principal: OperatorPrincipal;
  /** the session cookie value (for the CSRF token in an answer) */
  cookie: string;
  reason: string | null;
  ticket: string | null;
  actor: OpsActor;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * The only routes of /ops/v1 that skip the permission point: the sign-in steps (no session yet) and sign-out (always
 * answers 204). Pinned here and in test/ops-policy.test.ts; `publicRoute` refuses any other path.
 */
export const OPS_PUBLIC_ROUTES: readonly string[] = [
  'GET /auth/start',
  'POST /auth/code-request',
  'POST /auth/code-verify',
  'POST /auth/totp/enrol/start',
  'POST /auth/totp/enrol/confirm',
  'POST /auth/totp/verify',
  'POST /auth/sign-out',
];

/** Set only by `route()`: a registered /ops/v1 route without it never passed the permission point (the test catches it). */
const POLICY_MARK: unique symbol = Symbol('ops-policy-checked');

export interface OpsRouter {
  readonly deps: OpsDeps;
  /**
   * A route that needs a session: session and CSRF (non-GET) before the body is validated (401 before 422), then the one
   * permission point for `action` (refusals logged), then the handler. `path` is relative to /ops/v1. The handler writes its
   * own activity-log row through src/platform/ops/activity.ts (runPlatformAction / runBusinessAction).
   */
  route<B = unknown>(
    method: Method,
    path: string,
    action: string,
    opts: Pick<RouteShorthandOptions, 'schema'>,
    handler: (req: FastifyRequest<{ Body: B }>, reply: FastifyReply, ctx: OpsContext) => Promise<unknown>,
  ): void;
  /**
   * One of the pinned `OPS_PUBLIC_ROUTES` (sign-in and sign-out), with no permission point; the handler does its own checks.
   * `action` names the activity-log action of the route, for the contract (sign-out), or null.
   */
  publicRoute<B = unknown>(
    method: Method,
    path: string,
    opts: Pick<RouteShorthandOptions, 'schema' | 'preValidation'> & { action?: string },
    handler: (req: FastifyRequest<{ Body: B }>, reply: FastifyReply) => Promise<unknown>,
  ): void;
}

/** One registered /ops/v1 route: the action it declared, and whether it went through the permission point. */
export interface OpsRouteInfo {
  method: string;
  url: string;
  action: string | null;
  /** true only for routes added with `route()` (the marker); false for the pinned public routes and anything else */
  policy: boolean;
}

/** Adds routes to the ops router (the sign-in routes, and later tasks' routes). Later files get the router, never the app. */
export type OpsRoutes = (router: OpsRouter) => void;

declare module 'fastify' {
  interface FastifyContextConfig {
    /** M17-04: the ops action a /ops/v1 route declares (src/platform/ops/policy.ts) */
    opsAction?: string;
    /** M17-04: set by the ops router's route() only */
    opsPolicy?: symbol;
  }
}

/** The session of this request, or 401 session_required. Ends an expired one (that end commits) first. */
export async function requireOperator(
  deps: OpsDeps,
  req: FastifyRequest,
): Promise<{ principal: OperatorPrincipal; cookie: string }> {
  const cookie = readCookie(req, OPS_SESSION_COOKIE);
  if (!cookie) throw new OpsProblem('session_required');
  const principal = await deps.db.withPlatform((tx) =>
    authenticateOperatorSession(tx, deps.keys.identity, cookie, deps.clock.now()),
  );
  if (!principal) throw new OpsProblem('session_required');
  return { principal, cookie };
}

/**
 * Registers the ops plugin under /ops/v1 and returns the list of its routes (filled when the application is ready), which
 * test/ops-policy.test.ts holds against the policy table and api/ops-openapi.yaml.
 */
export function registerOps(
  app: FastifyInstance,
  deps: OpsDeps,
  routes: readonly OpsRoutes[],
): OpsRouteInfo[] {
  const registered: OpsRouteInfo[] = [];
  const host = deps.host.toLowerCase();
  const onOpsHost = (req: FastifyRequest): boolean => {
    const h = req.headers.host;
    return typeof h === 'string' && h.toLowerCase() === host;
  };

  // defence in depth: the CRM API (/v1) is never answered on the ops address (its own 404, like any unknown route)
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? '';
    // the matched route too: a percent-encoded path (/%761/...) reaches a /v1 route without starting with /v1
    const route = req.routeOptions?.url ?? '';
    if (
      onOpsHost(req) &&
      (path === '/v1' || path.startsWith('/v1/') || route === '/v1' || route.startsWith('/v1/'))
    )
      return sendAppNotFound(reply);
  });

  app.register(
    async (ops) => {
      ops.addHook('onRoute', (r) => {
        const methods = Array.isArray(r.method) ? r.method : [r.method];
        for (const m of methods) {
          if (m === 'HEAD' || m === 'OPTIONS') continue;
          registered.push({
            method: m,
            url: r.url,
            action: r.config?.opsAction ?? null,
            policy: r.config?.opsPolicy === POLICY_MARK,
          });
        }
      });
      ops.addHook('onRequest', async (req, reply) => {
        if (!onOpsHost(req)) return sendAppNotFound(reply);
        rejectQueryCredentials(req.url);
        deps.limiter.preAuth(req.ip, 'ops'); // a budget per address before any database work
        // every ops answer: never cached, never framed, never sniffed into another type, never a document that runs
        reply.headers({
          'cache-control': 'no-store',
          'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
          'x-frame-options': 'DENY',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
        });
      });
      ops.setNotFoundHandler(async (req, reply) =>
        onOpsHost(req) ? sendOps(reply, 'not_found') : sendAppNotFound(reply),
      );
      ops.setErrorHandler(async (err: FastifyError | OpsProblem | ProblemError, req, reply) => {
        if (err instanceof OpsProblem) return sendOps(reply, err.code, err.extra);
        if (err instanceof ProblemError) {
          if (err.code === 'rate_limited')
            return sendOps(reply, 'rate_limited', { retryAfterSeconds: err.retryAfterSeconds ?? 1 });
          if (err.code === 'not_found') return sendOps(reply, 'not_found');
          const status = problemBody(err.code).status;
          if (status < 500)
            return sendOps(reply, 'validation_failed', { errors: [{ field: 'request', code: err.code }] });
        }
        const validation = (err as FastifyError).validation;
        if (validation)
          return sendOps(reply, 'validation_failed', {
            // field names come from the schema's own paths, never from what the caller sent
            errors: validation.map((v) => ({
              field: v.instancePath.replace(/^\//, '') || 'request',
              code: v.keyword,
            })),
          });
        if (isRetryableConflict(err)) return sendOps(reply, 'unavailable', { retryAfterSeconds: 1 });
        const status = (err as FastifyError).statusCode;
        if (status && status >= 400 && status < 500)
          return sendOps(reply, 'validation_failed', { errors: [{ field: 'request', code: 'malformed' }] });
        deps.log.error('http.unhandled_error', {
          error_code: 'internal_error',
          route: req.routeOptions?.url ?? 'unknown',
          method: req.method,
        });
        return sendOps(reply, 'internal_error');
      });

      const sessions = new WeakMap<FastifyRequest, { principal: OperatorPrincipal; cookie: string }>();
      const router: OpsRouter = {
        deps,
        route(method, path, action, opts, handler) {
          if (!isOpsAction(action)) throw new Error(`ops action ${action} is not in the policy table`);
          ops.route({
            method,
            url: path,
            config: { opsAction: action, opsPolicy: POLICY_MARK },
            ...(opts.schema ? { schema: opts.schema } : {}),
            // before the body is validated: no session is 401 and a forged request 403, never a 422 that probes the schema
            preValidation: async (req) => {
              const current = await requireOperator(deps, req);
              if (method !== 'GET' && !csrfMatches(deps.keys.identity, current.cookie, csrfHeader(req)))
                throw new OpsProblem('csrf_failed');
              sessions.set(req, current);
            },
            handler: async (req, reply) => {
              const current = sessions.get(req);
              if (!current) throw new OpsProblem('session_required');
              const { principal, cookie } = current;
              const body = (req.body ?? {}) as { reason?: unknown; ticket?: unknown; businessId?: unknown };
              const actor: OpsActor = {
                operatorId: principal.operatorId,
                role: principal.role,
                correlationId: req.id,
              };
              const decision = decideOps(action, principal, body, deps.clock.now());
              if (!decision.allowed) {
                // every refusal of the permission point is in the activity log (codes and ids only)
                const reasonCode =
                  typeof body.reason === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(body.reason)
                    ? body.reason
                    : null;
                await recordOpsRefusal(deps.db, deps.clock, actor, { action, reasonCode }, decision.code);
                if (decision.code === 'validation_failed')
                  throw new OpsProblem('validation_failed', { errors: decision.errors });
                if (decision.code === 'step_up_required')
                  throw new OpsProblem('step_up_required', { stepUpRequired: true });
                throw new OpsProblem('role_forbidden');
              }
              // M17-17: an action that needs the authenticator code at this moment (founder_look.start) checks it here, after
              // the table allowed it and before the handler; a wrong code is logged by stepUpOperator and as this action's refusal
              const rule: OpsActionRule = OPS_ACTIONS[action as keyof typeof OPS_ACTIONS];
              if (rule.codeNow) {
                const code = (body as { code?: unknown }).code;
                const refuse = (refusal: string) =>
                  recordOpsRefusal(
                    deps.db,
                    deps.clock,
                    actor,
                    { action, reasonCode: decision.reason },
                    refusal,
                  );
                if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) {
                  await refuse('validation_failed');
                  throw new OpsProblem('validation_failed', {
                    errors: [{ field: 'code', code: 'required' }],
                  });
                }
                const checked = await stepUpOperator(
                  { db: deps.db, clock: deps.clock, mailer: deps.mailer, keys: deps.keys },
                  principal,
                  { code, source: req.ip },
                );
                if (checked.status === 'rate_limited') {
                  await refuse('rate_limited');
                  throw new OpsProblem('rate_limited', { retryAfterSeconds: checked.retryAfterSeconds });
                }
                if (checked.status !== 'stepped_up') {
                  await refuse('totp_invalid');
                  throw new OpsProblem('totp_invalid');
                }
              }
              return handler(req as FastifyRequest<{ Body: never }>, reply, {
                principal,
                cookie,
                reason: decision.reason,
                ticket: decision.ticket,
                actor,
              });
            },
          });
        },
        publicRoute(method, path, opts, handler) {
          if (!OPS_PUBLIC_ROUTES.includes(`${method} ${path}`))
            throw new Error(`${method} ${path} is not one of the pinned public ops routes`);
          if (opts.action !== undefined && !isOpsAction(opts.action))
            throw new Error(`ops action ${opts.action} is not in the policy table`);
          ops.route({
            method,
            url: path,
            config: opts.action === undefined ? {} : { opsAction: opts.action },
            ...(opts.schema ? { schema: opts.schema } : {}),
            ...(opts.preValidation ? { preValidation: opts.preValidation } : {}),
            handler: (req, reply) => handler(req as FastifyRequest<{ Body: never }>, reply),
          });
        },
      };
      for (const add of routes) add(router);
    },
    { prefix: OPS_PREFIX },
  );
  return registered;
}
