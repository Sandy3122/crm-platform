// Helpers for API tests: a running server, sessions, service clients and signed bearer tokens.
import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { TestClock } from '../../src/platform/clock/index.ts';
import type { Config } from '../../src/platform/config/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import type { FeedRules } from '../../src/platform/feed/index.ts';
import type { Files } from '../../src/platform/files/index.ts';
import { CSRF_HEADER, csrfToken, hashSecret, SESSION_COOKIE } from '../../src/platform/http/auth.ts';
import type { UsageFlushPort } from '../../src/platform/http/client-usage.ts';
import type { DeprecatedPart } from '../../src/platform/http/deprecation.ts';
import { createJoseVerifier } from '../../src/platform/http/identity.ts';
import { type ApiServer, buildServer } from '../../src/platform/http/index.ts';
import type { ReferrerNameLookup } from '../../src/platform/http/routes/reports.ts';
import type { SecondFactorNotices } from '../../src/platform/http/routes/second-factor.ts';
import type { IdentityProvider } from '../../src/platform/identity/index.ts';
import type { InviteService } from '../../src/platform/identity/invite.ts';
import type { SignupService } from '../../src/platform/identity/signup.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { createLogger } from '../../src/platform/log/index.ts';
import type { PermissionCatalogue } from '../../src/platform/policy/index.ts';
import type { AdNameLookup, QueueSource } from '../../src/platform/reporting/index.ts';
import type { MembershipRemovedNotice } from '../../src/platform/runtime/index.ts';
import type { WorkRegistry } from '../../src/platform/work/index.ts';
import {
  keyOfClient,
  makeKey,
  rememberClientKey,
  THUMBPRINT_CLAIM,
  TOKEN_ENDPOINT_URL,
} from './service-client-keys.ts';
import { recordLog } from './telemetry-capture.ts';

export const AUDIENCE = 'crm-api';
export const ISSUER = 'https://id.test.invalid/realms/crm';

export const httpConfig: Config['http'] = {
  host: '127.0.0.1',
  port: 0,
  shutdownTimeoutMs: 5000,
  readinessTimeoutMs: 1500,
  idempotencyLockTimeoutMs: 2000,
  rateLimit: { copies: 1, partnerPerMinute: 60, clientShare: 0.5, uiPerMinute: 600, preAuthPerMinute: 6000 },
};

export interface ApiHarness {
  server: ApiServer;
  base: string;
  clock: TestClock;
  token(claims: {
    tenantId: string;
    clientId: string;
    issuer?: string;
    audience?: string;
    ttlSeconds?: number;
    /**
     * M10-05 (PADR-092): the key thumbprint claim every bearer token now carries. Default: the thumbprint of the key
     * makeServiceClient() registered for this client; `null` leaves the claim out (the token must then be refused).
     */
    thumbprint?: string | null;
  }): Promise<string>;
  stop(): Promise<void>;
}

export interface StartOptions {
  registry?: WorkRegistry;
  rateLimit?: Partial<Config['http']['rateLimit']>;
  idempotencyLockTimeoutMs?: number;
  /** person sign-in routes (/v1/auth/*) */
  identity?: IdentityProvider;
  /** staff invite routes */
  invites?: InviteService;
  /** M11-15: the self-serve signup routes (/v1/signup/*) */
  signup?: SignupService;
  trustProxyHops?: number;
  /** Meta webhook receiver (/webhooks/meta) */
  webhooks?: { appSecret: string; verifyToken?: string };
  /** the Gallabox receiver is served only with an explicit park key (M5-03) */
  gallabox?: { parkKey: string };
  /** receives every log line (JSON text); default discards */
  logSink?: (line: string) => void;
  /** permission catalogue including module permissions */
  permissions?: PermissionCatalogue;
  /** M12-11: who sees which change feed entry (the app's: src/app/feed-rules.ts); without it the feed shows nothing */
  feedRules?: Partial<FeedRules>;
  /** report routes: the platform switch for revenue (default false) */
  reports?: {
    revenueVisible?: boolean;
    queueSources?: QueueSource[];
    adNames?: AdNameLookup;
    referrerNames?: ReferrerNameLookup;
  };
  /** add routes before the listener starts */
  configure?: (server: ApiServer) => void;
  /** M6-08: told when a Membership is removed, in the removal's own transaction */
  publisherRemoved?: MembershipRemovedNotice;
  /** M10-04c: the e-mail notice of a changed second factor (the address keys, a mailer, a failure callback) */
  secondFactor?: { notices?: SecondFactorNotices };
  /** M11-11: the one files helper; the export routes (POST /v1/exports and the download) exist only when it is given */
  files?: Files;
  /** M15-IX group B: the media links' server key; with `files`, GET /v1/media-links/{token} is served */
  mediaLinkKey?: Buffer;
  /** M12-16: where the service clients' usage counts go (default: not counted) */
  clientUsage?: UsageFlushPort;
  /** M12-12b: the webhook endpoint routes (they also need `registry`) */
  webhookEndpoints?: NonNullable<Parameters<typeof buildServer>[0]['webhookEndpoints']>;
  /** M12-16: deprecated parts instead of the real table */
  deprecations?: readonly DeprecatedPart[];
  /** M17-12: the Razorpay and Stripe callbacks (they also need `registry`) */
  paymentHooks?: NonNullable<Parameters<typeof buildServer>[0]['paymentHooks']>;
  /** M17-03/04: the operator console's API (/ops/v1) on its own host */
  ops?: NonNullable<Parameters<typeof buildServer>[0]['ops']>;
}

export async function startApi(
  db: Database,
  clock = new TestClock(),
  opts: StartOptions = {},
): Promise<ApiHarness> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const signingKey = await exportJWK(privateKey);
  const bearer = createJoseVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    key: publicKey,
    now: () => clock.now(),
  });
  const log = createLogger({
    clock,
    destination: {
      write: (line: string) => {
        recordLog(line); // every HTTP test feeds the privacy scan (S17-36)
        opts.logSink?.(line);
        return true;
      },
    } as never,
  }).with({
    tenantId: 'platform',
    correlationId: 'test',
  });
  const config = {
    ...httpConfig,
    idempotencyLockTimeoutMs: opts.idempotencyLockTimeoutMs ?? httpConfig.idempotencyLockTimeoutMs,
    rateLimit: { ...httpConfig.rateLimit, ...opts.rateLimit },
    ...(opts.trustProxyHops ? { trustProxyHops: opts.trustProxyHops } : {}),
  };
  const server = buildServer({
    db,
    config,
    log,
    clock,
    bearer,
    // M10-05: the token endpoint signs with the same key the bearer verifier above trusts (the config shape is described
    // at the top of service-client-keys.ts); the endpoint URL is deliberately not the listener's address
    serviceTokens: {
      issuer: ISSUER,
      audience: AUDIENCE,
      endpointUrl: TOKEN_ENDPOINT_URL,
      signingKey,
      signingKid: 'test-platform-key-1',
    },
    ...(opts.registry ? { registry: opts.registry } : {}),
    ...(opts.feedRules ? { feedRules: opts.feedRules } : {}),
    ...(opts.identity ? { identity: opts.identity } : {}),
    ...(opts.invites ? { invites: opts.invites } : {}),
    ...(opts.signup ? { signup: opts.signup } : {}),
    ...(opts.webhooks ? { webhooks: opts.webhooks } : {}),
    ...(opts.gallabox ? { gallabox: opts.gallabox } : {}),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
    ...(opts.reports ? { reports: opts.reports } : {}),
    ...(opts.publisherRemoved ? { publisherRemoved: opts.publisherRemoved } : {}),
    ...(opts.secondFactor ? { secondFactor: opts.secondFactor } : {}),
    ...(opts.files ? { files: opts.files } : {}),
    ...(opts.mediaLinkKey ? { mediaLinkKey: opts.mediaLinkKey } : {}),
    ...(opts.clientUsage ? { clientUsage: opts.clientUsage } : {}),
    ...(opts.webhookEndpoints ? { webhookEndpoints: opts.webhookEndpoints } : {}),
    ...(opts.deprecations ? { deprecations: opts.deprecations } : {}),
    ...(opts.paymentHooks ? { paymentHooks: opts.paymentHooks } : {}),
    ...(opts.ops ? { ops: opts.ops } : {}),
  });
  opts.configure?.(server);
  const port = await server.listen();
  return {
    server,
    clock,
    base: `http://127.0.0.1:${port}`,
    async token({ tenantId, clientId, issuer = ISSUER, audience = AUDIENCE, ttlSeconds = 900, thumbprint }) {
      const iat = Math.floor(clock.now().getTime() / 1000);
      const claim = thumbprint === undefined ? keyOfClient(clientId)?.thumbprint : (thumbprint ?? undefined);
      return new SignJWT({
        tenant_id: tenantId,
        client_id: clientId,
        ...(claim ? { [THUMBPRINT_CLAIM]: claim } : {}),
      })
        .setProtectedHeader({ alg: 'ES256' })
        .setIssuer(issuer)
        .setAudience(audience)
        .setIssuedAt(iat)
        .setExpirationTime(iat + ttlSeconds)
        .sign(privateKey);
    },
    stop: () => server.shutdown(),
  };
}

/** Creates a session row for a Membership and returns the cookie value `s1.<tenant>.<secret>`. */
export async function makeSession(
  db: Database,
  tenantId: string,
  membershipId: string,
  at: Date,
  permissions: string[] = ['locations.view'],
): Promise<string> {
  await grantPermissions(db, tenantId, { kind: 'membership', id: membershipId }, permissions);
  const secret = randomBytes(32).toString('base64url');
  await db.withTenant(tenantId, async ({ db: tx }) => {
    await tx
      .insertInto('iam.session')
      .values({
        id: uuidv7(),
        token_hash: hashSecret(secret),
        membership_id: membershipId,
        authenticated_at: at,
        last_seen_at: at,
      })
      .execute();
  });
  return `s1.${tenantId}.${secret}`;
}

export async function makeServiceClient(
  db: Database,
  tenantId: string,
  clientId: string,
  permissions: string[] = ['locations.view'],
): Promise<void> {
  const id = uuidv7();
  // M10-05 (PADR-092): a client without a registered key can never be used, so the harness registers one and remembers it
  // for api.token(); a test that needs a keyless (legacy) row inserts it itself
  const key = makeKey('ES256');
  rememberClientKey(clientId, key);
  await db.withTenant(tenantId, async ({ db: tx }) => {
    await tx
      .insertInto('iam.service_client')
      .values({
        id,
        client_id: clientId,
        public_jwk: key.publicJwk,
        public_key_thumbprint: key.thumbprint,
      } as never)
      .execute();
  });
  await grantPermissions(db, tenantId, { kind: 'service_client', id }, permissions);
}

/** Test setup: a role holding these permissions, assigned tenant-wide or to one Location (bypasses escalation rules). */
export async function grantPermissions(
  db: Database,
  tenantId: string,
  actor: { kind: 'membership' | 'service_client'; id: string },
  permissions: string[],
  locationId?: string,
): Promise<void> {
  if (permissions.length === 0) return;
  await db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx
      .insertInto('iam.role')
      .values({ name: `test-${uuidv7()}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('iam.role_permission')
      .values(permissions.map((permission) => ({ role_id: role.id, permission })))
      .execute();
    await tx
      .insertInto('iam.role_assignment')
      .values({
        role_id: role.id,
        membership_id: actor.kind === 'membership' ? actor.id : null,
        service_client_id: actor.kind === 'service_client' ? actor.id : null,
        scope_type: locationId ? 'location' : 'tenant',
        location_id: locationId ?? null,
      })
      .execute();
  });
}

/** Test setup: the same as grantPermissions, but in the treating-doctor scope (M2-08): the Resources linked to the Membership decide. */
export async function grantTreatingPermissions(
  db: Database,
  tenantId: string,
  actor: { kind: 'membership' | 'service_client'; id: string },
  permissions: string[],
): Promise<void> {
  await db.withTenant(tenantId, async ({ db: tx }) => {
    const role = await tx
      .insertInto('iam.role')
      .values({ name: `test-treating-${uuidv7()}` })
      .returning('id')
      .executeTakeFirstOrThrow();
    await tx
      .insertInto('iam.role_permission')
      .values(permissions.map((permission) => ({ role_id: role.id, permission })))
      .execute();
    await tx
      .insertInto('iam.role_assignment')
      .values({
        role_id: role.id,
        membership_id: actor.kind === 'membership' ? actor.id : null,
        service_client_id: actor.kind === 'service_client' ? actor.id : null,
        scope_type: 'treating_doctor',
        location_id: null,
      })
      .execute();
  });
}

/** The X-CSRF-Token for a session, from its "s1.<tenant>.<secret>" value or a Cookie header that holds it. */
export const csrfOf = (cookie: string): string => {
  const m = /(?:^|; *)(?:__Host-crm_session=)?s1\.[0-9a-f-]{36}\.([A-Za-z0-9_-]+)/.exec(cookie);
  if (!m?.[1]) throw new Error('no session cookie in that value');
  return csrfToken(m[1]);
};

export const withSession = (cookie: string, extra: Record<string, string> = {}) => ({
  headers: { cookie: `${SESSION_COOKIE}=${cookie}`, [CSRF_HEADER]: csrfOf(cookie), ...extra },
});

export interface Captured {
  status: number;
  headers: [string, string][];
  body: string;
}

/** The whole response, for byte-level comparisons. */
export async function capture(url: string, init?: RequestInit): Promise<Captured> {
  const res = await fetch(url, init);
  return {
    status: res.status,
    headers: [...res.headers.entries()],
    body: await res.text(),
  };
}

/** Headers that legitimately differ between two responses. */
const VOLATILE = new Set(['date', 'x-correlation-id']);
export const stable = (c: Captured) => ({
  ...c,
  headers: c.headers.filter(([k]) => !VOLATILE.has(k)),
});
