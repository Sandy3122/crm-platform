// HTTP server (PADR-055 F, 069 item 3: Fastify). Health routes sit outside /v1 and carry no tenant, token
// or cookie. Shutdown order: readiness goes down, the listener stops, in-flight requests finish (bounded),
// then the database pools close. There is no HTTP shutdown endpoint.
import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { type Clock, systemClock } from '../clock/index.ts';
import { type Config, isProductionEnv, type ServiceTokenConfig } from '../config/index.ts';
import { type Database, isRetryableConflict } from '../db/index.ts';
import type { FeedRules } from '../feed/index.ts';
import type { Files } from '../files/index.ts';
import type { IdentityKeys, IdentityProvider } from '../identity/index.ts';
import type { InviteService } from '../identity/invite.ts';
import type { SignupService } from '../identity/signup.ts';
import { uuidv7 } from '../ids.ts';
import type { BoundLogger } from '../log/index.ts';
import type { Mailer } from '../mail/index.ts';
import type { OpsActionPorts } from '../ops/action-ports.ts';
import type { OpsBusinessPorts } from '../ops/business-ports.ts';
import { admitView } from '../ops/handoff.ts';
import { type PermissionCatalogue, platformPermissions } from '../policy/index.ts';
import type { AdNameLookup, QueueSource } from '../reporting/index.ts';
import type { MembershipRemovedNotice } from '../runtime/index.ts';
import type { SecretStore } from '../secrets/index.ts';
import { createPlatformSigner } from '../security/jwt.ts';
import type { WebAuthnSite } from '../security/webauthn.ts';
import type { WorkRegistry } from '../work/index.ts';
import {
  createPipeline,
  type OperatorViewGate,
  type Pipeline,
  refuseOperatorViewDownloads,
  refuseOperatorViewWrites,
  rejectQueryCredentials,
} from './auth.ts';
import { ClientUsage, problemCodeOf, type UsageFlushPort } from './client-usage.ts';
import { createDeprecations, type DeprecatedPart } from './deprecation.ts';
import { checkReadiness } from './health.ts';
import { IDEMPOTENCY_EXPIRE_KIND } from './idempotency.ts';
import type { BearerVerifier } from './identity.ts';
import { opsAccessRoutes } from './ops/access-routes.ts';
import { opsAuthRoutes } from './ops/auth-routes.ts';
import { opsBillingRoutes } from './ops/billing-routes.ts';
import { opsBusinessRoutes } from './ops/business-routes.ts';
import { opsCloseRoutes } from './ops/close-routes.ts';
import { type OpsHealthDeps, opsHealthRoutes } from './ops/health-routes.ts';
import { opsNoticeRoutes } from './ops/notice-routes.ts';
import { opsPeopleRoutes } from './ops/people-routes.ts';
import { opsPlanRoutes } from './ops/plan-routes.ts';
import { type OpsRouteInfo, type OpsRoutes, registerOps } from './ops/router.ts';
import { opsStateRoutes } from './ops/state-routes.ts';
import { opsTeamRoutes } from './ops/team-routes.ts';
import { PROBLEM_CONTENT_TYPE, type ProblemCode, ProblemError, problemBody } from './problems.ts';
import { RateLimiter } from './rate-limit.ts';
import { registerAuthRoutes } from './routes/auth.ts';
import { registerBillingRoutes } from './routes/billing.ts';
import { registerChangeFeedRoutes } from './routes/changes.ts';
import { registerCustomFieldRoutes } from './routes/custom-fields.ts';
import { registerExportRoutes } from './routes/exports.ts';
import { type DeliveryStatusPort, registerGallaboxWebhookRoute } from './routes/gallabox-webhook.ts';
import { registerInviteRoutes } from './routes/invites.ts';
import { registerIpAllowlistRoutes } from './routes/ip-allowlist.ts';
import { registerLocationRoutes } from './routes/locations.ts';
import { registerMediaLinkRoute } from './routes/media-links.ts';
import { registerMemberRoutes } from './routes/members.ts';
import { registerNoticeRoutes } from './routes/notices.ts';
import { registerOperatorAccessRoutes } from './routes/operator-access.ts';
import { registerOperatorAccessLocationRoutes } from './routes/operator-access-locations.ts';
import { registerOperatorViewRoutes } from './routes/operator-view.ts';
import { registerPaymentHookRoutes } from './routes/payment-hooks.ts';
import { type ReferrerNameLookup, registerReportRoutes } from './routes/reports.ts';
import { registerRoleAdminRoutes } from './routes/roles.ts';
import { registerSecondFactorRoutes, type SecondFactorNotices } from './routes/second-factor.ts';
import { registerServiceClientRoutes, type ServiceTokenEndpoint } from './routes/service-clients.ts';
import { registerSignInPolicyRoutes } from './routes/sign-in-policy.ts';
import { registerSignupRoutes } from './routes/signup.ts';
import { registerUsageRoutes } from './routes/usage.ts';
import { registerWebhookDeliveryRoutes } from './routes/webhook-deliveries.ts';
import { registerWebhookEndpointRoutes, type WebhookEndpointDeps } from './routes/webhook-endpoints.ts';
import { registerWebhookRoutes } from './routes/webhooks.ts';

export const LIVENESS_PATH = '/livez';

/**
 * The second factor's keys: the given ones, or (outside production only) a random per-process key for each missing one,
 * so development and tests run without configuration. A restart then makes enrolled factors unusable (the reset tool
 * recovers that). Production refuses to start without both: a per-process key would differ between API copies.
 */
function secondFactorKeys(given: { sealKey?: Buffer; attemptKey?: Buffer } | undefined) {
  if (isProductionEnv() && (!given?.sealKey || !given.attemptKey))
    throw new Error(
      'second factor keys required in production: CRM_SECOND_FACTOR_ENCRYPTION_KEY and the identity HMAC key',
    );
  return {
    sealKey: given?.sealKey ?? randomBytes(32),
    attemptKey: given?.attemptKey ?? randomBytes(32),
  };
}
/** M10-04c: the WebAuthn site the platform's development web app uses (and the tests). Never used in production. */
export const DEV_WEBAUTHN_SITE: WebAuthnSite = Object.freeze({
  rpId: 'localhost',
  origin: 'http://localhost:5173',
});

/**
 * The passkey site: the configured one, or (outside production only) the development one. Production refuses to start
 * without it: a passkey is bound to its relying-party id, so a guessed value would make every passkey unusable later.
 * M10-13a: also the ONE resolver of the staff web app's origin for invite links (composeApi); never a second one.
 */
export function passkeySite(
  given: WebAuthnSite | undefined,
  /** whether this is production; a caller holding a Config passes `config.production` (default: the process env) */
  production: boolean = isProductionEnv(),
): WebAuthnSite {
  if (given) return given;
  if (production)
    throw new Error('passkey site required in production: CRM_WEBAUTHN_ORIGIN (and CRM_WEBAUTHN_RP_ID)');
  return DEV_WEBAUTHN_SITE;
}

export const READINESS_PATH = '/readyz';

export interface ApiServer {
  readonly app: FastifyInstance;
  /** the one request pipeline; routes added before listen() use it */
  readonly pipeline: Pipeline;
  /** the pipeline's rate limiter: routes with their own bucket (search) spend from the same one */
  readonly limiter: RateLimiter;
  /** M12-16: the usage counts of service clients; undefined when no writer was given (tests write them at once) */
  readonly usage: ClientUsage | undefined;
  /** M17-04: every /ops/v1 route and the action it declared (filled when the app is ready; empty without `ops`) */
  readonly opsRoutes: readonly OpsRouteInfo[];
  /**
   * M17-16/17: every route of the app as Fastify registered it (method and pattern), for the proof that a read-only operator
   * session is refused on every write route (test/proofs/m17-operator-view-read-only.test.ts); filled as routes register.
   */
  readonly routes: readonly { method: string; url: string }[];
  /** start listening; resolves to the bound port */
  listen(): Promise<number>;
  shutdown(): Promise<void>;
}

export function buildServer(deps: {
  db: Database;
  config: Config['http'];
  log: BoundLogger;
  clock?: Clock;
  bearer?: BearerVerifier;
  /** person sign-in; the /v1/auth routes exist only when a provider is given */
  identity?: IdentityProvider;
  /** staff invites; POST /v1/memberships/invites and /v1/auth/invite exist only when given */
  invites?: InviteService;
  /** M11-15: self-serve signup; /v1/signup/* exist only when given (the composition root wires the provisioning) */
  signup?: SignupService;
  /**
   * M6-08: called in the transaction that removes a Membership, so the automations that person published - which
   * keep running - reach the tenant's administrators. The composition root wires it
   * (`src/app/publisher-removed.ts`); without it a removal is unchanged.
   */
  publisherRemoved?: MembershipRemovedNotice;
  /** the permission catalogue: the platform's plus the modules' (default: the platform's) */
  permissions?: PermissionCatalogue;
  /** M12-11: who sees which change feed entry, per record type; a type without a rule is hidden */
  feedRules?: Partial<FeedRules>;
  /** work kinds, so a stored Idempotency-Key schedules its own clean-up */
  registry?: WorkRegistry;
  /** Meta webhook receiver; /webhooks/meta exists only when the app secret is given (GET handshake with the verify token) */
  webhooks?: { appSecret: string; verifyToken?: string };
  /**
   * Gallabox webhook receiver (PADR-081): `/webhooks/gallabox/:token` is served when this is given, with or without the
   * Meta secret. `parkKey` keys the hashes of parked events.
   */
  gallabox?: { parkKey: string; delivery?: DeliveryStatusPort };
  /**
   * reports: `revenueVisible` is the platform switch for revenue in every report (default false, owner item Q-018);
   * `referrerNames` gives the referral report its names, decided by the Contact module (wired by the app)
   */
  reports?: {
    revenueVisible?: boolean;
    queueSources?: QueueSource[];
    adNames?: AdNameLookup;
    referrerNames?: ReferrerNameLookup;
  };
  /**
   * M10-04 (PADR-091): the second factor's keys and its e-mail notice. `sealKey` seals TOTP secrets (its own key);
   * `attemptKey` keys the wrong-attempt counter (the identity HMAC key). In production both are required (the API refuses
   * to start); in development and tests a missing key is a random per-process one, as with the send recipient key.
   */
  secondFactor?: { sealKey?: Buffer; attemptKey?: Buffer; notices?: SecondFactorNotices };
  /**
   * M10-04c (PADR-091): the one platform-wide WebAuthn site for passkeys (CRM_WEBAUTHN_ORIGIN / CRM_WEBAUTHN_RP_ID).
   * Absent: development and tests use DEV_WEBAUTHN_SITE; production refuses to start.
   */
  webauthn?: WebAuthnSite;
  /**
   * M10-05 (PADR-092): the platform key that signs service-client access tokens, its issuer and audience, and the
   * configured token-endpoint URL a client assertion must name. Present: `POST /v1/oauth/token` is served (the bearer
   * verifier given above must trust the same key). Absent: no token endpoint; production refuses to start without it
   * (`assertApiProductionConfig`).
   */
  serviceTokens?: ServiceTokenConfig;
  /**
   * M11-11 (PADR-030): the one files helper the tenant export writes to and the download reads from. Absent (production
   * before the S3 adapter): the export routes still exist, and starting or downloading an export answers 503.
   */
  files?: Files;
  /**
   * M15-IX group B (PADR-111): the media links' server key (`mediaLinkKey` of the files encryption key). With `files`, the public
   * media link route is served; without it, not.
   */
  mediaLinkKey?: Buffer;
  /** M12-16: where the usage counts of service clients are written; absent: nothing is counted */
  clientUsage?: UsageFlushPort;
  /**
   * M17-21: called once on shutdown after the in-flight requests are done and before the database closes (the mail delivery
   * notes still held in memory); its failure is ignored
   */
  onDrained?: () => Promise<void>;
  /** M12-12b: the webhook endpoint routes exist only when it is given; without a secret store no key can be made (503) */
  webhookEndpoints?: Pick<WebhookEndpointDeps, 'egress' | 'secrets'>;
  /**
   * M17-12 (PADR-097 amendment 1 point 7): the Razorpay and Stripe callbacks `/ops-hooks/razorpay` and `/ops-hooks/stripe`
   * are served when the secret store is given (their signing secrets live there); with no secret stored every call is 401.
   */
  paymentHooks?: { secrets: SecretStore };
  /** M12-16: the deprecated routes and fields (default: the one table in deprecation.ts); tests pass their own */
  deprecations?: readonly DeprecatedPart[];
  /**
   * M17-03/04 (PADR-102): the operator console's API under /ops/v1, answered only for `host` (CRM_OPS_HOST). Its sign-in
   * uses the identity keys (code hashes, sealed addresses, the session HMAC), the second factor's keys and the mailer.
   * Absent: no /ops/v1 route. `routes`: later tasks' ops routes (each declares an action of src/platform/ops/policy.ts).
   */
  ops?: {
    host: string;
    identityKeys: IdentityKeys;
    mailer: Mailer;
    routes?: readonly OpsRoutes[];
    /** M17-07: the shared functions of create-tenant and create-sandbox, and the invite; without them those routes answer 503 */
    businesses?: OpsBusinessPorts;
    /** M17-09/10: what State and Close account need from the application; without them those routes answer 503 */
    actions?: OpsActionPorts;
    /**
     * M17-11 to M17-13: the money routes' secret store (provider keys; absent: keys and switches answer 503) and the
     * deployment's production flag (absent: the environment's), passed to every provider key and switch call
     */
    billing?: { secrets?: SecretStore; production: boolean };
    /** M17-19: system health; `sources` are the modules' own counts (absent: the platform's numbers only) */
    health?: OpsHealthDeps;
  };
}): ApiServer {
  const { db, config, log } = deps;
  const clock = deps.clock ?? systemClock;
  // Fastify's own logger stays off: every line goes through the platform logger.
  const app = Fastify({
    logger: false,
    genReqId: () => uuidv7(),
    // a form's field key is a path parameter of up to 200 characters (M5-05), percent-encoded up to three bytes each;
    // Fastify's default (100) answers longer ones outside the problem+json handler, echoing the path
    routerOptions: { maxParamLength: 1000 },
    // req.ip is the client only when the known number of balancer hops is trusted; never `true` (spoofable). proxy-addr
    // numbers the socket peer 0 and the X-Forwarded-For entries from the right 1, 2, …: with N balancers the peer and the
    // N-1 entries they appended are trusted (hop < N), so req.ip is the entry the outermost balancer wrote, never an
    // entry the client wrote itself (isolation audit M5-07 H1: `hop <= N` trusted one entry too many)
    ...(config.trustProxyHops
      ? { trustProxy: (_address: string, hop: number) => hop < (config.trustProxyHops ?? 0) }
      : {}),
  });
  let shuttingDown = false;
  // M17-16/17: a hand-off session (support view, founder look) never writes; refused before the body is even read
  app.addHook('onRequest', async (req) => refuseOperatorViewWrites(req));
  // ... and never takes a file away: whatever a route answers it, a download becomes 403 (registered first: the others see it)
  app.addHook('onSend', async (req, reply, payload) => refuseOperatorViewDownloads(req, reply, payload));
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) routes.push({ method: String(method), url: r.url });
  });

  // While stopping, tell clients to drop the connection after each response so keep-alive sockets cannot
  // hold shutdown open.
  app.addHook('onSend', async (_req, reply) => {
    if (shuttingDown) reply.header('connection', 'close');
  });

  // M12-16: the deprecation notice of every answer, then the count of a service client's call. Read from the answer that
  // goes out, because some routes send a problem without throwing it. A fault in the count never reaches the caller.
  const deprecations = createDeprecations(deps.deprecations);
  const usage = deps.clientUsage ? new ClientUsage({ clock, port: deps.clientUsage, log }) : undefined;
  app.addHook('onSend', async (req, reply, payload) => {
    const notice = deprecations.headersFor(req, reply.statusCode);
    if (notice) {
      const link = reply.getHeader('link');
      reply.header('deprecation', notice.deprecation);
      reply.header('sunset', notice.sunset);
      reply.header('link', link ? `${String(link)}, ${notice.link}` : notice.link);
    }
    usage?.finish(req, {
      problemCode: () => problemCodeOf(reply.getHeader('content-type'), payload),
      deprecated: notice !== undefined,
    });
  });

  // Every response carries a correlation id in a header (not in the body: a cross-tenant 404 must stay
  // byte-identical to an unknown-id 404). V1 requests may not carry credentials in the URL.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-correlation-id', req.id);
    // the matched route too: a path written with percent signs (`/%761/locations`) reaches the same route
    if (req.url.startsWith('/v1') || req.routeOptions.url?.startsWith('/v1')) rejectQueryCredentials(req.url);
  });

  const sendProblem = (
    reply: import('fastify').FastifyReply,
    code: ProblemCode,
    extra?: Parameters<typeof problemBody>[1],
  ) =>
    reply
      .code(problemBody(code).status)
      .header('cache-control', 'no-store')
      .type(PROBLEM_CONTENT_TYPE)
      .send(problemBody(code, extra));

  app.setNotFoundHandler(async (_req, reply) => sendProblem(reply, 'not_found'));
  app.setErrorHandler(async (err: FastifyError | ProblemError, req, reply) => {
    if (err instanceof ProblemError) {
      // a 500 the code chose (M12-20-F2: a missing server setting, such as the erasure key) is logged like any other, with
      // its reason when that is a code (never free text); the alarm on `reason_code` finds it
      if (err.code === 'internal_error')
        log.error('http.unhandled_error', {
          error_code: 'internal_error',
          ...(/^[a-z_]{1,64}$/.test(err.extra?.detail ?? '') ? { reason_code: err.extra?.detail } : {}),
          route: req.routeOptions?.url ?? 'unknown',
          method: req.method,
        });
      if (err.retryAfterSeconds !== undefined) reply.header('retry-after', String(err.retryAfterSeconds));
      return sendProblem(reply, err.code, err.extra);
    }
    const validation = (err as FastifyError).validation;
    if (validation) {
      const errors = validation.map((v) => ({
        // field names come from the schema's own paths, never from what the caller sent
        field: v.instancePath.replace(/^\//, '') || 'request',
        code: v.keyword,
      }));
      return sendProblem(reply, 'bad_request', { errors });
    }
    // A deadlock or serialization failure rolled the whole transaction back (an Idempotency-Key row with it): the
    // client may retry, with the same key for a write. The pg message names relations and processes: never logged.
    if (isRetryableConflict(err)) {
      log.warn('http.retryable_conflict', {
        error_code: 'database_unavailable',
        route: req.routeOptions?.url ?? 'unknown',
        method: req.method,
      });
      reply.header('retry-after', '1');
      return sendProblem(reply, 'database_unavailable');
    }
    const status = (err as FastifyError).statusCode;
    if (status && status >= 400 && status < 500) return sendProblem(reply, 'bad_request');
    log.error('http.unhandled_error', {
      error_code: 'internal_error',
      route: req.routeOptions?.url ?? 'unknown',
      method: req.method,
    });
    return sendProblem(reply, 'internal_error');
  });

  // A registry given to the server must know the clean-up kind, or every write would fail at enqueue.
  deps.registry?.get(IDEMPOTENCY_EXPIRE_KIND);
  const limiter = new RateLimiter(clock, config.rateLimit);
  const pipeline = createPipeline({
    db,
    clock,
    idempotencyLockTimeoutMs: config.idempotencyLockTimeoutMs,
    ...(config.maintenanceRetryAfterSeconds !== undefined
      ? { maintenanceRetryAfterSeconds: config.maintenanceRetryAfterSeconds }
      : {}),
    limiter,
    ...(deps.bearer ? { bearer: deps.bearer } : {}),
    ...(deps.registry ? { registry: deps.registry } : {}),
    ...(deps.permissions ? { permissions: deps.permissions } : {}),
    ...(usage ? { usage } : {}),
    // M17-16/17 (PADR-102 point 11): hand-off sessions exist only where the operator console does
    ...(deps.ops ? { views: operatorViewGate(db, deps.ops.identityKeys) } : {}),
  });
  registerLocationRoutes(app, pipeline, clock);
  // M17-16/17: the CRM side of the hand-off (a one-time code from /ops/v1 -> a read-only session)
  if (deps.ops) registerOperatorViewRoutes(app, { db, clock, keys: deps.ops.identityKeys, limiter });
  registerChangeFeedRoutes(app, pipeline, { clock, log, rules: deps.feedRules ?? {} });
  registerReportRoutes(app, {
    pipeline,
    clock,
    db,
    catalogue: deps.permissions ?? platformPermissions(),
    ...(deps.registry ? { registry: deps.registry } : {}),
    ...(deps.reports?.queueSources ? { queueSources: deps.reports.queueSources } : {}),
    revenueVisible: deps.reports?.revenueVisible === true,
    ...(deps.reports?.adNames ? { adNames: deps.reports.adNames } : {}),
    ...(deps.reports?.referrerNames ? { referrerNames: deps.reports.referrerNames } : {}),
  });
  if (deps.identity) registerAuthRoutes(app, { db, clock, pipeline, identity: deps.identity });
  if (deps.signup) registerSignupRoutes(app, { db, clock, pipeline, signup: deps.signup, limiter });
  if (deps.invites) registerInviteRoutes(app, { db, clock, pipeline, invites: deps.invites, limiter });
  // Team and roles; the sign-in e-mail of a member is read through the invite service's keys (null without it)
  registerMemberRoutes(app, {
    pipeline,
    clock,
    ...(deps.permissions ? { permissions: deps.permissions } : {}),
    ...(deps.invites ? { invites: deps.invites } : {}),
    ...(deps.publisherRemoved ? { publisherRemoved: deps.publisherRemoved } : {}),
  });
  // Custom roles: create, edit, delete and move-and-delete (M15-DEL3, PADR-107)
  if (deps.registry)
    registerRoleAdminRoutes(app, {
      pipeline,
      clock,
      registry: deps.registry,
      ...(deps.permissions ? { permissions: deps.permissions } : {}),
    });
  // Operator access requests (M10-02, PADR-023): the tenant's admin decides; the request itself is the ops tool's
  registerOperatorAccessRoutes(app, {
    pipeline,
    clock,
    ...(deps.permissions ? { permissions: deps.permissions } : {}),
  });
  // The signed-in person's second factor (M10-04, PADR-091); the approval of operator access reads its stamp
  const sfKeys = secondFactorKeys(deps.secondFactor);
  registerSecondFactorRoutes(app, {
    pipeline,
    clock,
    db,
    keys: sfKeys,
    site: passkeySite(deps.webauthn),
    log,
    ...(deps.secondFactor?.notices ? { notices: deps.secondFactor.notices } : {}),
  });
  // Service clients (M10-05, PADR-092): the tenant admin's routes, and the token endpoint when the platform key is given.
  // The signing key is imported once; a key that does not import fails listen(), not the first request.
  const tokens: Promise<ServiceTokenEndpoint> | undefined = deps.serviceTokens
    ? createPlatformSigner(deps.serviceTokens).then((signer) => ({
        signer,
        endpointUrl: (deps.serviceTokens as ServiceTokenConfig).endpointUrl,
      }))
    : undefined;
  tokens?.catch(() => undefined); // surfaced by listen() below, never as an unhandled rejection
  registerServiceClientRoutes(app, {
    pipeline,
    clock,
    db,
    limiter,
    log,
    registry: deps.registry,
    tokens,
    catalogue: deps.permissions ?? platformPermissions(),
  });
  // M12-12b (PADR-043): webhook endpoints; they need the work queue, for the removal of keys
  if (deps.webhookEndpoints && deps.registry) {
    registerWebhookEndpointRoutes(app, {
      ...deps.webhookEndpoints,
      pipeline,
      db: deps.db,
      log: deps.log,
      clock,
      registry: deps.registry,
    });
    // M12-14 (PADR-050): their health and deliveries, a replay, a test ping
    registerWebhookDeliveryRoutes(app, {
      pipeline,
      clock,
      limiter,
      registry: deps.registry,
      rules: deps.feedRules ?? {},
    });
  }
  // The tenant's allowed operator access locations (M10-03): self-declared labels the request step checks
  registerOperatorAccessLocationRoutes(app, { pipeline, clock });
  // The tenant's sign-in policy (M10-04b); the pipeline's sign-in second-factor gate enforces it on every request
  registerSignInPolicyRoutes(app, { pipeline, clock });
  // M11-04: the plan's limits, this month's usage and WhatsApp volume (usage.view)
  registerUsageRoutes(app, { pipeline, clock });
  // M17-22: the platform notices our team wrote for this business, and dismissing one (per person)
  registerNoticeRoutes(app, { pipeline, clock });
  // M11-06: the bundle, days left and the invoice records (billing.view)
  // M17-14: "Pay now" and automatic renewal (billing.pay); links and renewals are queued through the work registry
  registerBillingRoutes(app, { pipeline, clock, ...(deps.registry ? { registry: deps.registry } : {}) });
  // M11-11: the tenant export (export.run): request, status and the download through the API only
  registerExportRoutes(app, {
    pipeline,
    clock,
    ...(deps.registry ? { registry: deps.registry } : {}),
    ...(deps.files ? { files: deps.files } : {}),
  });
  // M15-IX group B (PADR-111): the short-lived link a messaging provider fetches a staff file through (no login; the token)
  if (deps.files && deps.mediaLinkKey)
    registerMediaLinkRoute(app, { db, clock, files: deps.files, limiter, key: deps.mediaLinkKey });
  // Custom field definitions (UI1-12)
  registerCustomFieldRoutes(app, {
    pipeline,
    clock,
    ...(deps.permissions ? { permissions: deps.permissions } : {}),
    ...(deps.registry ? { registry: deps.registry } : {}),
  });
  // The tenant's IP allow-list settings (M9-09); the pipeline enforces the list on every request (M9-08)
  registerIpAllowlistRoutes(app, {
    pipeline,
    clock,
    log,
    trustProxyHops: config.trustProxyHops ?? 0,
    production: isProductionEnv(),
  });
  if (deps.webhooks) {
    if (!deps.registry) throw new Error('webhooks need the work registry (inbox processing is a work item)');
    registerWebhookRoutes(app, {
      db,
      log,
      clock,
      registry: deps.registry,
      appSecret: deps.webhooks.appSecret,
      ...(deps.webhooks.verifyToken ? { verifyToken: deps.webhooks.verifyToken } : {}),
      limiter: new RateLimiter(clock, config.rateLimit),
    });
  }
  // only an explicit park key serves Gallabox: the Meta app secret never switches it on (M5-03)
  const gallaboxKey = deps.gallabox?.parkKey;
  if (gallaboxKey) {
    if (!deps.registry) throw new Error('webhooks need the work registry (inbox processing is a work item)');
    // Gallabox (PADR-081): one path token per connection; a platform key also keys the hashes of parked events
    registerGallaboxWebhookRoute(app, {
      db,
      log,
      clock,
      registry: deps.registry,
      limiter: new RateLimiter(clock, config.rateLimit),
      parkKey: gallaboxKey,
      ...(deps.gallabox?.delivery ? { delivery: deps.gallabox.delivery } : {}),
    });
  }

  if (deps.paymentHooks) {
    if (!deps.registry)
      throw new Error('payment callbacks need the work registry (recording is a work item)');
    registerPaymentHookRoutes(app, {
      db,
      log,
      clock,
      registry: deps.registry,
      secrets: deps.paymentHooks.secrets,
      limiter: new RateLimiter(clock, config.rateLimit),
    });
  }

  // M17-03/04 (PADR-102): the operator console's API, its own plugin with its own rules (src/platform/http/ops/router.ts)
  const opsRoutes: OpsRouteInfo[] = deps.ops
    ? registerOps(
        app,
        {
          db,
          clock,
          log,
          limiter,
          host: deps.ops.host,
          keys: { identity: deps.ops.identityKeys, secondFactor: sfKeys },
          mailer: deps.ops.mailer,
          crmOrigin: passkeySite(deps.webauthn).origin,
        },
        [
          opsAuthRoutes,
          opsBusinessRoutes(deps.ops.businesses),
          // M17-08 to M17-10: plans and limits, state and decision-due, close account and moves
          opsPlanRoutes,
          opsStateRoutes(deps.ops.actions),
          opsCloseRoutes(deps.ops.actions),
          opsAccessRoutes(),
          opsBillingRoutes({
            secrets: deps.ops.billing?.secrets,
            registry: deps.registry,
            production: deps.ops.billing?.production ?? isProductionEnv(),
          }),
          opsHealthRoutes(deps.ops.health),
          opsPeopleRoutes,
          opsTeamRoutes,
          // M17-22: notices to businesses (owner and support)
          opsNoticeRoutes(),
          ...(deps.ops.routes ?? []),
        ],
      )
    : [];

  app.get(LIVENESS_PATH, async (_req, reply) =>
    reply.header('cache-control', 'no-store').send({ status: 'ok' }),
  );

  app.get(READINESS_PATH, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    const result = shuttingDown
      ? ({ ready: false, code: 'shutting_down' } as const)
      : await checkReadiness(db, config.readinessTimeoutMs);
    if (result.ready) return reply.send({ status: 'ready' });
    if (!shuttingDown) log.warn('http.not_ready', { reason_code: result.code, status_code: 503 });
    return sendProblem(reply, result.code);
  });

  let stopped: Promise<void> | undefined;
  return {
    app,
    pipeline,
    limiter,
    usage,
    opsRoutes,
    routes,
    async listen() {
      if (tokens) await tokens; // a service-token key that does not import stops the start, loudly
      await app.listen({ host: config.host, port: config.port });
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : config.port;
      usage?.start();
      log.info('http.listening', { count: port });
      return port;
    },
    shutdown() {
      stopped ??= (async () => {
        shuttingDown = true;
        log.info('http.shutdown_started');
        let outcome = 'drained';
        const timer = setTimeout(() => {
          outcome = 'timeout';
          app.server.closeAllConnections();
        }, config.shutdownTimeoutMs);
        try {
          await app.close(); // stops accepting; resolves when in-flight requests are done
        } finally {
          clearTimeout(timer);
          await usage?.stop(); // the last counts, for a bounded time; never rejects
          await deps.onDrained?.().catch(() => undefined);
          await db.close();
        }
        log.info('http.shutdown_finished', { outcome });
      })();
      return stopped;
    },
  };
}

/** M17-16/17: the pipeline's gate for hand-off sessions (src/platform/ops/handoff.ts admitView, log first). */
function operatorViewGate(db: Database, keys: IdentityKeys): OperatorViewGate {
  return { admit: (input) => admitView(db, keys, input) };
}
