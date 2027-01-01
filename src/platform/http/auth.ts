// The request pipeline for /v1 (PADR-019, 039, 044): credential → tenant → tenant transaction → Membership
// or service-client check inside it → tenant IP allow-list → handler. The tenant comes only from the credential (the session
// cookie's tenant part is a selector: authority is the hash of the secret found under that tenant's row
// level security; a bearer token carries one tenant). A tenant header that disagrees is a 400; a requested
// record never chooses the tenant. Whatever is wrong with a credential answers the same 401.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from '../clock/index.ts';
import { type Database, sql, type TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import {
  type Access,
  createAccess,
  isAdminTierMembership,
  type PermissionCatalogue,
  platformPermissions,
} from '../policy/index.ts';
import { ipAllowedBy, listIpAllowlist } from '../security/ip-allowlist.ts';
import { policySatisfied, readRequiredMethods } from '../security/sign-in-policy.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import type { WorkRegistry } from '../work/index.ts';
import type { ClientUsage } from './client-usage.ts';
import {
  fingerprint,
  IDEMPOTENCY_HEADER,
  readKey,
  type StoredResponse,
  withIdempotency,
} from './idempotency.ts';
import type { BearerVerifier } from './identity.ts';
import { PROBLEM_CONTENT_TYPE, ProblemError, problemBody } from './problems.ts';
import type { RateLimiter } from './rate-limit.ts';

// The __Host- prefix makes the browser refuse the cookie unless it is Secure, has Path=/ and no Domain, so a
// sibling subdomain cannot plant or overwrite it.
export const SESSION_COOKIE = '__Host-crm_session';
export const CSRF_HEADER = 'x-csrf-token';
export const TENANT_HEADER = 'x-tenant-id';
export const SESSION_OVERALL_MS = 24 * 3_600_000;
export const SESSION_IDLE_MS = 3_600_000;
const TOUCH_AFTER_MS = 60_000;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const SECRET = /^[A-Za-z0-9_-]{32,128}$/;
// Names of a query parameter that carries a credential, as `lettersOf` writes them: `X-API-Key`, `api_key` and `apiKey` are
// one name. Whole names only, never a part of one: `monkey` and `token_count` stay usable. No parameter of the contract may
// have one of these names (test/http-pipeline.test.ts).
const CREDENTIAL_PARAMS = new Set([
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'token',
  'bearer',
  'jwt',
  'authorization',
  'auth',
  'apikey',
  'xapikey',
  'key',
  'privatekey',
  'secret',
  'clientsecret',
  'clientassertion', // the token endpoint's signed assertion (PADR-092)
  'sig',
  'signature',
  'password',
  'session',
  'sessionid',
  'sid',
  'crmsession',
  'hostcrmsession', // SESSION_COOKIE
]);
const lettersOf = (name: string): string => name.toLowerCase().replace(/[^a-z]/g, '');

/** Whether a query parameter of this name is refused as a credential. */
export const isCredentialParam = (name: string): boolean => CREDENTIAL_PARAMS.has(lettersOf(name));

/**
 * M17-16/17 (PADR-102 point 11): a session made by the hand-off for one support-access grant or one founder look. A support
 * view's principal is the grant's temporary operator Membership; a founder look has NO Membership: its principal id is the
 * look's id (platform.founder_look), which matches no row of the business, and the fixed read-only template is applied at
 * the one permission point. It ends with its grant or look. `sessionId` of such a principal is the hand-off row
 * (platform.operator_handoff), not an iam.session row.
 */
export interface OperatorView {
  kind: 'support' | 'look';
  handoffId: string;
  /** when the grant or look ends */
  endsAt: Date;
}

export type Principal =
  | {
      kind: 'membership';
      id: string;
      tenantId: string;
      sessionId: string;
      authenticatedAt: Date;
      /** set only for a hand-off session (support view or founder look) */
      view?: OperatorView;
    }
  | { kind: 'service_client'; id: string; tenantId: string };

/** What the pipeline needs of the hand-off (src/platform/ops/handoff.ts admitView), injected so http does not own it. */
export interface OperatorViewGate {
  /**
   * Finds the live view session of this secret in this business and writes the read row FIRST, before the business's
   * transaction opens; null when there is none. Throws when the read row cannot be written (the request is then refused).
   */
  admit(input: {
    businessId: string;
    secret: string;
    method: string;
    route: string;
    params: unknown;
    now: Date;
  }): Promise<{
    handoffId: string;
    /** the grant's operator Membership; null for a look */
    membershipId: string | null;
    kind: 'support' | 'look';
    lookId: string | null;
    grantId: string | null;
    lookEndsAt: Date | null;
    createdAt: Date;
  } | null>;
}

export interface PipelineContext {
  /**
   * The request's one transaction. A handler never opens a second one (the database helper refuses it): a write holds the
   * tenant's lifecycle lock to its commit, and a second transaction that waited for a command would wait for this one.
   */
  tx: TenantTx;
  principal: Principal;
  /** the one permission check (PADR-007, 040); handlers call access.require() before touching data */
  access: Access;
}

type Credential =
  | { kind: 'session'; tenantId: string; secret: string; view: boolean }
  | { kind: 'bearer'; token: string };

/** What the sign-in second-factor gate needs to know about a session, read with the session itself (no extra query). */
interface SessionFacts {
  membershipKind: 'staff' | 'operator';
  /** the kind of the second-factor stamp on THIS session, or null when it has none (or one dated in the future) */
  stampKind: string | null;
}

/**
 * Routes a session restricted by the sign-in second-factor gate may still reach (M10-04b), so it is never locked out: the
 * second-factor routes (to enrol and verify), "am I signed in?", and sign-out. Matched on the route's pattern, never on
 * the raw URL. Everything else answers 403 second_factor_required until the session satisfies the gate.
 */
const SECOND_FACTOR_PREFIX = '/v1/me/second-factor/';
function allowedWhileRestricted(req: FastifyRequest): boolean {
  const route = req.routeOptions.url ?? '';
  if (route.startsWith(SECOND_FACTOR_PREFIX)) return true;
  if (req.method === 'GET' && route === '/v1/auth/session') return true;
  return req.method === 'POST' && route === '/v1/auth/logout';
}

/**
 * What a tenant admin may still do while the tenant is suspended (M11-07, PADR-031): read (GET, HEAD, which covers the
 * export status and the download), plus sign-out, switching tenant, the second-factor routes and "am I signed in?" (the
 * second-factor gate's list), starting a tenant export (M11-11: an admin may still take the tenant's data out), and paying a
 * due bundle or stopping automatic renewal (M17-14: paying never changes the state; reactivation stays an operator's).
 * Matched on the route's pattern, never on the raw URL. Everything else is 403 tenant_suspended.
 */
/** M17-14: a suspended business may still pay a due bundle online and stop its automatic renewal (route patterns) */
const PAY_WHILE_SUSPENDED: ReadonlySet<string> = new Set([
  '/v1/billing/bundles/:bundleId/pay',
  '/v1/billing/renewal/cancel',
]);
function allowedWhileSuspended(req: FastifyRequest): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  if (req.method === 'POST' && req.routeOptions.url === '/v1/exports') return true;
  if (req.method === 'POST' && PAY_WHILE_SUSPENDED.has(req.routeOptions.url ?? '')) return true;
  return allowedWhileRestricted(req) || leavingTenant(req);
}

/**
 * What a tenant admin may still do while the tenant is offboarding (M11-14, PADR-031 step 3): read the offboarding export
 * and download its files, plus sign-out, switching tenant, the second-factor routes and "am I signed in?". Nothing
 * else, not even other reads: normal activity stopped at the freeze. Route patterns, never raw URLs.
 */
const OFFBOARDING_READS: ReadonlySet<string> = new Set(['/v1/exports/:id', '/v1/exports/:id/files/:name']);
function allowedWhileOffboarding(req: FastifyRequest): boolean {
  if ((req.method === 'GET' || req.method === 'HEAD') && OFFBOARDING_READS.has(req.routeOptions.url ?? ''))
    return true;
  return allowedWhileRestricted(req) || leavingTenant(req) || readingOwnSession(req);
}

/**
 * M17-17 (05f section 49 point 4): GET routes an operator session may never call even though they only read: every export
 * and download route (a look and a support view never take data out). Route patterns, never raw URLs.
 */
const OPERATOR_REFUSED_READS: ReadonlySet<string> = new Set([
  '/v1/exports',
  '/v1/exports/:id',
  '/v1/exports/:id/files/:name',
]);
/**
 * M17-17: read-only POSTs that still write the business's audit on every use (the held-records search; M15-IX-5 the inbox
 * search, one `conversation.searched` row per page): never for operators
 */
const AUDITED_READ_POSTS: ReadonlySet<string> = new Set(['/v1/search/held', '/v1/conversations/search']);

/**
 * M17-16/17 (05f section 49 point 4, PADR-102 point 11): what a session of an operator Membership (a support view or a founder
 * look) may call, whatever its template holds: reads (GET, HEAD) other than exports and downloads, the read-only POSTs that
 * write nothing (search, previews), and its own sign-out. Every other route, every write, is 403 operator_read_only. Route
 * patterns, never raw URLs. test/proofs/m17-operator-view-read-only.test.ts calls every write route of the composed API.
 */
export function operatorMayCall(method: string, route: string): boolean {
  if (method === 'GET' || method === 'HEAD') return !OPERATOR_REFUSED_READS.has(route);
  if (method !== 'POST') return false;
  if (route === '/v1/auth/logout') return true;
  return READ_ONLY_POSTS.has(route) && !AUDITED_READ_POSTS.has(route);
}

/**
 * M17-16/17: the first refusal of a hand-off session (cookie `h1.`), as a Fastify onRequest hook: before the body is read
 * or validated, before any database work, a request with a hand-off cookie to any /v1 route an operator may not call is
 * 403 operator_read_only. Every route counts, public ones too: the window of a support view or a founder look only reads.
 * The pipeline checks the same rule again after it authenticated the session (and for every operator Membership).
 */
export function refuseOperatorViewWrites(req: FastifyRequest): void {
  const route = req.routeOptions.url;
  if (!route?.startsWith('/v1/')) return;
  const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
  if (!cookie?.startsWith('h1.')) return;
  // a new sign-in or hand-off REPLACES the cookie (after a look was ended early its cookie is still in the browser)
  if (req.method === 'POST' && SIGN_IN_POSTS.has(route)) return;
  if (!operatorMayCall(req.method, route)) throw new ProblemError('operator_read_only');
}
/** a body a view may take away: JSON (an answer or a problem); anything else is a file */
const VIEW_BODY_TYPES = /^application\/([a-z0-9.+-]*\+)?json\b|^application\/problem\+json\b/i;
/** a URL that carries its own permission (a pre-signed file address) */
const SIGNED_URL = /[?&](x-amz-signature|x-amz-credential|signature|sig|se|token)=/i;

/**
 * M17-16/17 (05f section 49 point 4: no downloads), as a Fastify onSend hook, the guard that holds by default whatever a
 * route answers: a response to a hand-off session (cookie `h1.`) on /v1 that is a file (Content-Disposition attachment, or a
 * successful body that is not JSON) or that points to a pre-signed address (Location) becomes 403 operator_read_only, and
 * the file is never sent. Not a list of routes: a new download route is refused without anyone adding it anywhere.
 */
export function refuseOperatorViewDownloads(
  req: FastifyRequest,
  reply: FastifyReply,
  payload: unknown,
): unknown {
  if (!req.routeOptions.url?.startsWith('/v1/')) return payload;
  if (!readCookie(req.headers.cookie, SESSION_COOKIE)?.startsWith('h1.')) return payload;
  const disposition = String(reply.getHeader('content-disposition') ?? '');
  const type = String(reply.getHeader('content-type') ?? '');
  const location = String(reply.getHeader('location') ?? '');
  const hasBody = payload !== null && payload !== undefined && payload !== '';
  const file =
    /attachment/i.test(disposition) ||
    SIGNED_URL.test(location) ||
    (reply.statusCode < 300 && hasBody && !VIEW_BODY_TYPES.test(type));
  if (!file) return payload;
  const stream = payload as { destroy?: () => void } | null;
  if (stream && typeof stream === 'object' && typeof stream.destroy === 'function') stream.destroy();
  for (const h of ['content-disposition', 'location', 'content-length', 'etag', 'last-modified'])
    reply.removeHeader(h);
  reply.code(403);
  reply.header('content-type', PROBLEM_CONTENT_TYPE);
  return JSON.stringify(problemBody('operator_read_only'));
}

/** M17-16/17: the public routes that start a new session in place of a hand-off cookie */
const SIGN_IN_POSTS: ReadonlySet<string> = new Set(['/v1/auth/code', '/v1/auth/session', '/v1/auth/handoff']);

/** M11-09: the Retry-After of a 503 tenant_maintenance when configuration gives none (seconds) */
export const DEFAULT_MAINTENANCE_RETRY_AFTER_SECONDS = 300;

/**
 * M11-09: POST routes that only read (a search or a preview: the query is in the body so it never reaches a URL). Route
 * patterns, never raw URLs. A new read-only POST is added here on purpose; anything not listed is a write.
 */
const READ_ONLY_POSTS: ReadonlySet<string> = new Set([
  '/v1/search',
  '/v1/search/held',
  '/v1/search/suggest',
  '/v1/inquiries/bulk/preview',
  // M15-IX-5: the inbox search (the words in the body); it writes only its audit row, so operators may not (AUDITED_READ_POSTS)
  '/v1/conversations/search',
  // NOT '/v1/inquiry-settings/inactivity/preview': it stores the preview it answers (a write, so it waits in maintenance)
]);

/**
 * M11-09: the routes that keep working in maintenance besides reads: sign-out, switching tenant and verifying a second
 * factor (TOTP verify, the passkey authentication challenge and its verify), so nobody is locked out. Enrolling or
 * removing a second factor is a write and waits. Route patterns, never raw URLs.
 */
const MAINTENANCE_POSTS: ReadonlySet<string> = new Set([
  '/v1/auth/logout',
  '/v1/auth/switch',
  `${SECOND_FACTOR_PREFIX}verify`,
  `${SECOND_FACTOR_PREFIX}passkey/authenticate/options`,
  `${SECOND_FACTOR_PREFIX}passkey/authenticate/verify`,
]);

/**
 * What still works while the tenant is in maintenance (M11-09, PADR-021, 031), for every caller, service clients
 * included: reads (GET, HEAD, which takes in GET /v1/auth/session), the read-only POSTs and MAINTENANCE_POSTS. Its own
 * list, deliberately not the suspension one: a restore may be running, so a route added to the suspended allow-list (an
 * export) does not open here. Everything else is 503 tenant_maintenance with Retry-After.
 */
function allowedInMaintenance(req: FastifyRequest): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  if (req.method !== 'POST') return false;
  const route = req.routeOptions.url ?? '';
  return READ_ONLY_POSTS.has(route) || MAINTENANCE_POSTS.has(route);
}

/**
 * Sign-out and switching to another tenant (M11-07): any Membership session may still leave a suspended tenant, admin
 * or not, so nobody is stuck in it. Matched on the route's pattern.
 */
function leavingTenant(req: FastifyRequest): boolean {
  const route = req.routeOptions.url ?? '';
  return req.method === 'POST' && (route === '/v1/auth/logout' || route === '/v1/auth/switch');
}

/**
 * M11-16: "am I signed in?" (GET /v1/auth/session) and the tenant's standing (GET /v1/auth/session/standing) answer any
 * Membership session of a suspended tenant, admin or not, so a non-admin's client gets its CSRF token and can sign out
 * properly (otherwise the server session lives on until the idle timeout) and can say why changes are off. They return
 * ids, the token and two standing codes only. Matched on the route's pattern.
 */
const OWN_SESSION_READS: ReadonlySet<string> = new Set(['/v1/auth/session', '/v1/auth/session/standing']);
function readingOwnSession(req: FastifyRequest): boolean {
  return req.method === 'GET' && OWN_SESSION_READS.has(req.routeOptions.url ?? '');
}

export function hashSecret(secret: string): Buffer {
  return createHash('sha256').update(secret).digest();
}

/**
 * The anti-CSRF token of a session (PADR-039 Stage 06). Derived from the cookie's secret, which only the
 * server and the HttpOnly cookie hold, so another site can neither read nor compute it; nothing is stored.
 * The prefix keeps it distinct from the stored hash of the secret.
 */
export function csrfToken(secret: string): string {
  return createHash('sha256').update(`csrf:${secret}`).digest('base64url');
}

/** The CSRF token for the session cookie on this request (call only after the pipeline accepted it). */
export function csrfTokenOf(req: FastifyRequest): string {
  const cred = parseCredential(req);
  if (cred.kind !== 'session') throw new ProblemError('forbidden');
  return csrfToken(cred.secret);
}

/** A state change made with the session cookie must carry the session's token in the X-CSRF-Token header. */
function checkCsrf(req: FastifyRequest, secret: string): void {
  if (SAFE_METHODS.has(req.method)) return;
  const sent = req.headers[CSRF_HEADER];
  const want = Buffer.from(csrfToken(secret));
  const got = Buffer.from(typeof sent === 'string' ? sent : '');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new ProblemError('csrf_token_invalid');
}

/** Credentials belong in the Authorization header or the session cookie, never in the URL. */
export function rejectQueryCredentials(rawUrl: string): void {
  const q = rawUrl.indexOf('?');
  if (q < 0) return;
  for (const key of new URLSearchParams(rawUrl.slice(q + 1)).keys()) {
    if (isCredentialParam(key)) throw new ProblemError('credentials_in_query');
  }
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function parseCredential(req: FastifyRequest): Credential {
  const auth = req.headers.authorization;
  if (auth !== undefined) {
    const m = /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(auth);
    if (!m?.[1]) throw new ProblemError('unauthenticated');
    return { kind: 'bearer', token: m[1] };
  }
  const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
  const m = cookie ? /^(s1|h1)\.([0-9a-f-]{36})\.([A-Za-z0-9_-]+)$/.exec(cookie) : null;
  if (!m?.[2] || !m[3] || !isUuid(m[2]) || !SECRET.test(m[3])) throw new ProblemError('unauthenticated');
  // h1: a hand-off session (M17-16/17), admitted through the operator view gate before the tenant transaction
  return { kind: 'session', tenantId: m[2], secret: m[3], view: m[1] === 'h1' };
}

type ViewAdmitted = NonNullable<Awaited<ReturnType<OperatorViewGate['admit']>>>;

export interface Pipeline {
  run<T>(req: FastifyRequest, fn: (ctx: PipelineContext) => Promise<T>): Promise<T>;
  /**
   * Creates and actions: requires an Idempotency-Key and runs the handler once per key, in the same
   * transaction as the key row. A replay returns the stored status and body and runs nothing.
   */
  runWrite<T>(
    req: FastifyRequest,
    fn: (ctx: PipelineContext) => Promise<StoredResponse<T>>,
  ): Promise<StoredResponse<T> & { replayed: boolean }>;
  /**
   * M11-07 (PADR-031, PADR-098): may this Membership sign in while its tenant is suspended? Only an admin-tier one
   * (`isAdminTierMembership`, through the one enforcement point); it then reads only, plus the allow-list
   * (`allowedWhileSuspended`). Called by sign-in inside the tenant's transaction. Optional only so narrower test
   * pipelines still fit; without it nobody signs in to a suspended tenant.
   */
  admitsWhileSuspended?(tx: TenantTx, membershipId: string): Promise<boolean>;
  /**
   * M11-09 (PADR-021, 031): for a route outside the pipeline that writes for a tenant (invite redemption): throws 503
   * tenant_maintenance, with the configured Retry-After, when the transaction's tenant is in maintenance. Optional only
   * so narrower test pipelines still fit. The route takes the lifecycle lock (shared) first, as the pipeline does (M12-02d).
   */
  refuseInMaintenance?(tx: TenantTx): Promise<void>;
}

export function createPipeline(deps: {
  db: Database;
  clock: Clock;
  limiter: RateLimiter;
  registry?: WorkRegistry;
  bearer?: BearerVerifier;
  permissions?: PermissionCatalogue;
  idempotencyLockTimeoutMs: number;
  /** M11-09: Retry-After seconds of a 503 tenant_maintenance, from configuration (never from the request) */
  maintenanceRetryAfterSeconds?: number;
  /** M12-16: the usage counts of service clients (in memory only; it can neither fail nor slow a call) */
  usage?: ClientUsage;
  /** M17-16/17: the hand-off sessions' gate; without it every hand-off cookie is a plain 401 */
  views?: OperatorViewGate;
}): Pipeline {
  const { db, clock, bearer, limiter, registry, idempotencyLockTimeoutMs } = deps;
  const maintenanceRetryAfter = Math.max(
    1,
    deps.maintenanceRetryAfterSeconds ?? DEFAULT_MAINTENANCE_RETRY_AFTER_SECONDS,
  );
  const maintenanceProblem = () => new ProblemError('tenant_maintenance', undefined, maintenanceRetryAfter);
  const catalogue = deps.permissions ?? platformPermissions();

  async function authenticate(
    tx: TenantTx,
    cred: Credential,
    identity: { clientId: string; keyThumbprint: string } | undefined,
    admitted: ViewAdmitted | null,
  ): Promise<{ principal: Principal; session?: SessionFacts }> {
    const now = clock.now();
    if (cred.kind === 'session' && cred.view) {
      if (!admitted) throw new ProblemError('unauthenticated');
      return authenticateView(tx, admitted, now);
    }
    if (cred.kind === 'bearer' && identity) {
      const client = await tx.db
        .selectFrom('iam.service_client')
        .select(['id', 'public_key_thumbprint', 'previous_key_thumbprint', 'previous_key_expires_at'])
        .where('client_id', '=', identity.clientId)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (!client) throw new ProblemError('unauthenticated');
      // M10-05 (PADR-092 Decision 4): the key that obtained the token must still be valid NOW, on every request: the
      // current key, or the previous one before its overlap ends. So a rotation's expiry, ending the overlap and
      // disabling all stop a live token at its next request, not only at the next mint. A client with no key on file
      // (a row from before M10-05) matches nothing and is refused.
      const t = identity.keyThumbprint;
      const current = client.public_key_thumbprint !== null && t === client.public_key_thumbprint;
      const overlapping =
        client.previous_key_thumbprint !== null &&
        client.previous_key_expires_at !== null &&
        t === client.previous_key_thumbprint &&
        now.getTime() < new Date(client.previous_key_expires_at).getTime();
      if (!current && !overlapping) throw new ProblemError('unauthenticated');
      return { principal: { kind: 'service_client', id: client.id, tenantId: tx.tenantId } };
    }
    if (cred.kind !== 'session') throw new ProblemError('unauthenticated');
    const row = await tx.db
      .selectFrom('iam.session as s')
      .innerJoin('iam.membership as m', 'm.id', 's.membership_id')
      // M17-15: a blocked sign-in stops a live session at its next request too (the block also ends them all)
      .innerJoin('iam.identity as i', 'i.id', 'm.identity_id')
      .select([
        'i.sign_in_blocked_at',
        's.id as session_id',
        's.authenticated_at',
        's.last_seen_at',
        's.second_factor_verified_at',
        's.second_factor_kind',
        'm.id as membership_id',
        'm.kind as membership_kind',
        'm.status',
        'm.removed_at',
        'm.expires_at',
      ])
      .where('s.token_hash', '=', hashSecret(cred.secret))
      .where('s.ended_at', 'is', null)
      .executeTakeFirst();
    const t = now.getTime();
    const live =
      row &&
      row.status === 'active' &&
      row.removed_at === null &&
      row.sign_in_blocked_at === null &&
      (row.expires_at === null || new Date(row.expires_at).getTime() > t) &&
      t - new Date(row.authenticated_at).getTime() <= SESSION_OVERALL_MS &&
      t - new Date(row.last_seen_at).getTime() <= SESSION_IDLE_MS;
    if (!row || !live) throw new ProblemError('unauthenticated');
    if (t - new Date(row.last_seen_at).getTime() > TOUCH_AFTER_MS) {
      await tx.db
        .updateTable('iam.session')
        .set({ last_seen_at: now })
        .where('id', '=', row.session_id)
        .execute();
    }
    // a stamp dated more than a minute ahead of the clock is not trusted (the same rule as the step-up check)
    const stamped =
      row.second_factor_verified_at !== null &&
      new Date(row.second_factor_verified_at).getTime() - t <= 60_000;
    return {
      principal: {
        kind: 'membership',
        id: row.membership_id,
        tenantId: tx.tenantId,
        sessionId: row.session_id,
        authenticatedAt: new Date(row.authenticated_at),
      },
      session: {
        membershipKind: row.membership_kind,
        stampKind: stamped ? row.second_factor_kind : null,
      },
    };
  }

  /**
   * M17-16/17: a hand-off session. A founder look is authorised from its look row alone (admitView found it open, for this
   * operator, in this business): nothing of the business is read here and no Membership exists. A support view is re-checked
   * inside the business on every request (the per-request Membership check of PADR-102 point 11): the grant's temporary
   * operator Membership is active and not past its end, and the grant is still approved, not revoked and not past its end.
   * The operator signed in to the console with the authenticator code, so the view carries a 'totp' stamp for the operator
   * second-factor rule.
   */
  async function authenticateView(
    tx: TenantTx,
    a: ViewAdmitted,
    now: Date,
  ): Promise<{ principal: Principal; session: SessionFacts }> {
    const t = now.getTime();
    const viewSession: SessionFacts = { membershipKind: 'operator', stampKind: 'totp' };
    if (a.kind === 'look') {
      if (a.lookId === null || a.lookEndsAt === null || a.lookEndsAt.getTime() <= t)
        throw new ProblemError('unauthenticated');
      return {
        principal: {
          kind: 'membership',
          id: a.lookId,
          tenantId: tx.tenantId,
          sessionId: a.handoffId,
          authenticatedAt: a.createdAt,
          view: { kind: 'look', handoffId: a.handoffId, endsAt: a.lookEndsAt },
        },
        session: viewSession,
      };
    }
    if (a.membershipId === null) throw new ProblemError('unauthenticated');
    const m = await tx.db
      .selectFrom('iam.membership')
      .select(['id', 'kind', 'status', 'removed_at', 'expires_at'])
      .where('id', '=', a.membershipId)
      .executeTakeFirst();
    if (
      !m ||
      m.kind !== 'operator' ||
      m.status !== 'active' ||
      m.removed_at !== null ||
      m.expires_at === null ||
      new Date(m.expires_at).getTime() <= t
    )
      throw new ProblemError('unauthenticated');
    let endsAt = new Date(m.expires_at).getTime();
    {
      const grant = a.grantId
        ? await tx.db
            .selectFrom('iam.operator_access_request')
            .select(['status', 'membership_id', 'expires_at'])
            .where('id', '=', a.grantId)
            .executeTakeFirst()
        : undefined;
      if (
        !grant ||
        grant.status !== 'approved' ||
        grant.membership_id !== m.id ||
        grant.expires_at === null ||
        new Date(grant.expires_at).getTime() <= t
      )
        throw new ProblemError('unauthenticated');
      endsAt = Math.min(endsAt, new Date(grant.expires_at).getTime());
    }
    return {
      principal: {
        kind: 'membership',
        id: m.id,
        tenantId: tx.tenantId,
        sessionId: a.handoffId,
        authenticatedAt: a.createdAt,
        view: { kind: 'support', handoffId: a.handoffId, endsAt: new Date(endsAt) },
      },
      session: viewSession,
    };
  }

  /**
   * The sign-in second-factor gate (M10-04b, PADR-091 Future Migration Path 1, PADR-071 D5/D6), the one place it is
   * enforced. Only for Membership sessions: a bearer (service-client) call never reaches it. An operator Membership needs
   * a second-factor stamp on this session whatever the tenant's policy says (a platform rule, 05f section 7.2). Any other
   * Membership is gated only when it holds an admin-tier permission tenant-wide AND the tenant's required methods share
   * nothing with the session's verified methods ('email_otp' plus the stamp's kind). A stamp lives on one tenant's session,
   * so it never crosses tenants (a switch starts a new session without one). Policy and grants are read in the request's
   * own tenant transaction; the grants are the request's own, loaded once and reused by the handler.
   */
  async function checkSignInSecondFactor(
    req: FastifyRequest,
    tx: TenantTx,
    session: SessionFacts,
    access: Access,
  ) {
    if (allowedWhileRestricted(req)) return;
    if (session.membershipKind === 'operator') {
      if (session.stampKind === null) throw new ProblemError('second_factor_required');
      return;
    }
    if (policySatisfied(await readRequiredMethods(tx.db), session.stampKind)) return;
    if (await isAdminTierMembership(access)) throw new ProblemError('second_factor_required');
  }

  async function run<T>(req: FastifyRequest, fn: (ctx: PipelineContext) => Promise<T>): Promise<T> {
    {
      const cred = parseCredential(req);
      let tenantId: string;
      let identity: { clientId: string; keyThumbprint: string } | undefined;
      if (cred.kind === 'bearer') {
        if (!bearer) throw new ProblemError('unauthenticated');
        try {
          const verified = await bearer.verifyBearer(cred.token);
          tenantId = verified.tenantId;
          identity = { clientId: verified.clientId, keyThumbprint: verified.keyThumbprint };
        } catch {
          throw new ProblemError('unauthenticated');
        }
        deps.usage?.begin(req, tenantId, identity.clientId); // before the limit: a 429 is counted too
        limiter.partner(tenantId, identity.clientId); // the token is signed: limit before the database
      } else {
        tenantId = cred.tenantId;
        limiter.preAuth(req.ip, tenantId); // only a selector so far: bound per source address before the database
        checkCsrf(req, cred.secret); // before the database: a forged request costs nothing
      }
      const header = req.headers[TENANT_HEADER];
      if (header !== undefined && header !== tenantId) throw new ProblemError('tenant_mismatch');
      // M17-16/17: a hand-off session. A write is refused before anything is read or logged; a read is logged FIRST in its
      // own platform transaction (05f section 49 point 6), and when that row cannot be written the read does not run
      let admitted: ViewAdmitted | null = null;
      if (cred.kind === 'session' && cred.view) {
        const route = req.routeOptions.url ?? '';
        if (!operatorMayCall(req.method, route)) throw new ProblemError('operator_read_only');
        if (!deps.views) throw new ProblemError('unauthenticated');
        try {
          admitted = await deps.views.admit({
            businessId: tenantId,
            secret: cred.secret,
            method: req.method,
            route,
            params: req.params,
            now: clock.now(),
          });
        } catch {
          throw new ProblemError('database_unavailable');
        }
        if (!admitted) throw new ProblemError('unauthenticated');
      }

      return db.withTenant(tenantId, async (tx) => {
        // M17-16/17: the business's transaction of a hand-off session is READ ONLY: whatever a read handler would write
        // (a first-use setup, a stored preview), the database refuses it, so a view leaves nothing in the business
        if (admitted) await sql`set transaction read only`.execute(tx.db);
        // M12-02d: a write holds the lifecycle lock (shared) to its commit, so the mode it reads below is still true when it
        // commits: maintenance or a freeze begins before it or after it, never during it. A statement of its own, and the
        // first: the read below must see what the command it waited for has written, and no row may be locked before it.
        if (!allowedInMaintenance(req)) await lifecycleLock(tx, tenantId, 'shared');
        const { principal, session } = await authenticate(tx, cred, identity, admitted);
        // M17-16/17 (05f section 49 point 4): an operator Membership never writes, exports or downloads, whatever its
        // template holds; the one enforcement point refuses it here, before the tenant's state, the handler or any key row
        if (
          session?.membershipKind === 'operator' &&
          !operatorMayCall(req.method, req.routeOptions.url ?? '')
        )
          throw new ProblemError('operator_read_only');
        const tenant = await tx.db.selectFrom('platform.tenant').select(['state', 'mode']).executeTakeFirst();
        if (!tenant) throw new ProblemError('unauthenticated');
        // M11-14 (PADR-031): a deleted tenant answers like an unknown one, for every caller
        if (tenant.state === 'deleted') throw new ProblemError('unauthenticated');
        // M11-07: a suspended tenant keeps its admins, read-only plus the allow-list (the admin tier is checked below,
        // once the grants are loaded); M11-14: an offboarding one keeps them for its export only. Any other state, a
        // service client and any other request are refused here
        const suspended = tenant.state === 'suspended';
        const offboarding = tenant.state === 'offboarding';
        if (
          tenant.state !== 'active' &&
          !(
            principal.kind === 'membership' &&
            ((suspended && allowedWhileSuspended(req)) || (offboarding && allowedWhileOffboarding(req)))
          )
        )
          throw new ProblemError('tenant_suspended');
        // M9-08 (PADR-017): the tenant's IP allow-list, read under this tenant's row level security, so one tenant's
        // list never touches another's requests. req.ip is the one client address, made trustworthy by
        // trustProxyHops in server.ts. Only after authentication: an unknown caller still gets the plain 401 and
        // learns nothing about a tenant. The 403 names neither the address nor the list.
        if (!ipAllowedBy(req.ip, await listIpAllowlist(tx.db))) throw new ProblemError('ip_not_allowed');
        // M11-09 (PADR-021, 031): maintenance is mode 'maintenance' on an active tenant. Reads and the allow-list go on;
        // every other request, from a Membership or a service client, is 503 with Retry-After from configuration. Thrown
        // before the handler and before any Idempotency-Key row, so nothing of the request is stored.
        if (tenant.mode === 'maintenance' && !allowedInMaintenance(req)) throw maintenanceProblem();
        // a view session has its own bucket: an operator's reads never use up the business's own staff budget
        if (principal.kind === 'membership') {
          if (principal.view) limiter.view(principal.view.handoffId);
          else limiter.ui(tenantId);
        }
        const access = createAccess({
          tx,
          catalogue,
          // M17-17: a founder look has no Membership; the one permission point gives it the fixed read-only look template
          // (05f section 53: customers, leads, messages and appointments, read only)
          actor:
            principal.kind === 'membership' && principal.view?.kind === 'look'
              ? { kind: 'membership', id: principal.id, operatorLook: true }
              : { kind: principal.kind, id: principal.id },
          clock,
        });
        // M11-07 (PADR-031): while suspended only an admin-tier Membership gets in, and only to read or to reach the
        // allow-list; every other request is 403 tenant_suspended. Any Membership may still leave, and (M11-16) read its
        // own session, so it can sign out with its CSRF token.
        if (
          (suspended || offboarding) &&
          !leavingTenant(req) &&
          !readingOwnSession(req) &&
          !(await isAdminTierMembership(access))
        )
          throw new ProblemError('tenant_suspended');
        // M10-04b: right after the IP allow-list, in the same tenant transaction; Membership sessions only (never bearer)
        if (principal.kind === 'membership' && session)
          await checkSignInSecondFactor(req, tx, session, access);
        if (!admitted) return fn({ tx, principal, access });
        try {
          return await fn({ tx, principal, access });
        } catch (e) {
          // 25006: a write in the read-only transaction of a view session (a handler that writes on a read)
          if ((e as { code?: string }).code === '25006') throw new ProblemError('operator_read_only');
          throw e;
        }
      });
    }
  }

  return {
    run,
    runWrite: async (req, fn) => {
      const result = await run(req, (ctx) => {
        const key = readKey(req.headers[IDEMPOTENCY_HEADER]);
        const hash = fingerprint(req.method, req.url, req.body);
        return withIdempotency(
          ctx.tx,
          clock,
          registry,
          {
            principalId: ctx.principal.id,
            key,
            hash,
            correlationId: String(req.id),
            lockTimeoutMs: idempotencyLockTimeoutMs,
          },
          () => fn(ctx),
        );
      });
      if (result.replayed) deps.usage?.replayed(req);
      return result;
    },
    refuseInMaintenance: async (tx) => {
      const t = await tx.db.selectFrom('platform.tenant').select('mode').executeTakeFirst();
      if (t?.mode === 'maintenance') throw maintenanceProblem();
    },
    admitsWhileSuspended: (tx, membershipId) =>
      isAdminTierMembership(
        createAccess({ tx, catalogue, actor: { kind: 'membership', id: membershipId }, clock }),
      ),
  };
}
