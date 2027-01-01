// The only place that reads the environment (repo rule). Everything else receives a Config.
import { isAbsolute } from 'node:path';
import { isPlainAddress } from '../mail/address.ts';
import type { SmtpConfig } from '../mail/smtp.ts';

/** M15 C2: the S3 bucket of the files helper */
export interface AwsBucket {
  bucket: string;
  region: string;
  /** CRM_DEPLOYMENT_ID: the first part of every object name, so another deployment's files are never seen or removed */
  deployment: string;
}

export interface DbRoleConfig {
  user: string;
  password: string | undefined;
  poolSize: number;
}

export interface Config {
  /**
   * Whether the environment this Config was read from is production (NODE_ENV). Always set by `loadConfig`; wiring that
   * must fail closed there (the mail sender, PADR-094) reads it here instead of the process environment.
   */
  production?: boolean;
  /**
   * Keys of the platform's own e-mail-code sign-in (PADR-071). Absent = the /v1/auth routes are not served.
   * PADR-041 moves the real ones into the key service; until then they come from the environment.
   */
  identity: { hmacKey: Buffer; encryptionKey: Buffer } | undefined;
  /**
   * M10-04 (PADR-091, 041): the 32-byte AES-256-GCM key that seals stored TOTP secrets (CRM_SECOND_FACTOR_ENCRYPTION_KEY,
   * base64). Its OWN key, never the address key above. Absent: development and tests use a random per-process key (a
   * restart makes enrolled factors unusable, which the reset tool recovers); production refuses to start the API.
   */
  secondFactorKey?: Buffer | undefined;
  /**
   * M10-04c (PADR-091): the one platform-wide WebAuthn site for passkeys: CRM_WEBAUTHN_ORIGIN (the staff web app's
   * origin, https; http only for localhost) and CRM_WEBAUTHN_RP_ID (the relying-party id; default: the origin's host,
   * and it must be that host or a parent domain of it). Absent: development and tests use http://localhost:5173 with
   * relying party `localhost`; production refuses to start the API. A per-tenant relying party is a later migration path.
   * M10-13a: CRM_WEBAUTHN_ORIGIN is also the origin of the mailed invite links (`${origin}/invite#...`).
   */
  webauthn?: WebAuthnSiteConfig | undefined;
  /**
   * M10-05 (PADR-092, 041): the platform key that signs service-client access tokens, and where those tokens come from.
   * Absent: no token endpoint and no bearer verifier (every bearer call is 401); production refuses to start the API
   * (`assertApiProductionConfig`). The real key lives in the secret store; creating it is the owner's go-live action.
   */
  serviceTokens?: ServiceTokenConfig | undefined;
  /**
   * DEVELOPMENT ONLY: the file a sign-in code is written to instead of an e-mail (git-ignored, local, mode 0600).
   * Accepted only when NODE_ENV is `development` or `test`; every other value (unset, production, staging) refuses it.
   */
  devMailFile: string | undefined;
  /**
   * M10-13a-mail (PADR-094): the deployment's one SMTP sender: CRM_SMTP_HOST, CRM_SMTP_USER, CRM_SMTP_PASSWORD and
   * CRM_SMTP_FROM together or not at all; CRM_SMTP_PORT (default 587) and CRM_SMTP_TLS ('implicit' | 'starttls'; default
   * by port: 465 implicit, else starttls). Absent: development and tests use the dev file or the loud-failing mailer;
   * production refuses to start the API (`assertApiProductionConfig`).
   */
  smtp?: SmtpConfig | undefined;
  /**
   * DEVELOPMENT ONLY: the git-ignored folder of the local-file secret store (PADR-079 decision 10), from
   * CRM_DEV_SECRETS_DIR. Accepted only when NODE_ENV is `development` or `test`. Absent = no secret store: adding a Unite
   * connection answers 503 until the real secret manager exists (a go-live item).
   */
  devSecrets?: { dir: string; nodeEnv: 'development' | 'test' } | undefined;
  /**
   * M16-12a: the ad results simulator stands in for Meta and Google, only when NODE_ENV is `development` or `test` and not in
   * production. Absent: no sender (production until M16-13a and M16-14a): results wait and nothing calls out.
   */
  adResultsSimulator?: { nodeEnv: 'development' | 'test' } | undefined;
  /**
   * M16-12a part 2b: CRM_AD_RESULTS_STOPPED, a comma-separated list of ad platforms (`meta`, `google`) that this process sends
   * nothing to, for every business (also one made, moved in or restored later). The emergency stop of operations, together with
   * tools/ops/ad-results-stop.ts for the processes not yet restarted (runbook). A name that is no platform stops the start.
   */
  adResultsStopped?: readonly ('meta' | 'google')[] | undefined;
  /**
   * M12-12a (PADR-050): CRM_WEBHOOK_LOCAL_RECEIVERS, comma-separated plain-http origins on this machine
   * (`http://localhost:4010`) that webhooks may also be sent to. Everything else still needs https and a public address.
   * Accepted only when NODE_ENV is `development` or `test`; every other value stops the start of the API and the worker.
   */
  webhookLocalReceivers?: string[] | undefined;
  /**
   * The Unite API hosts as the server sets them (UNITE_SANDBOX_URL, UNITE_PRODUCTION_URL). M15-S2: they are the middle step
   * of the live lookup (src/platform/settings/unite-hosts.ts): an owner's value in the operator console comes first, these
   * next, then the built-in host, which only the sandbox has (https://ucexternalapiprod.uniteuae.care). Production has no
   * built-in host (Unite gives it at go-live): with neither set, its polls hold quietly.
   */
  unite?: { sandboxUrl: string | undefined; productionUrl: string | undefined };
  /**
   * The platform's own Meta app for lead ads (PADR-045; M5-03): CRM_META_APP_SECRET signs every webhook POST,
   * CRM_META_VERIFY_TOKEN answers the subscription handshake (both at least 16 characters, given together),
   * CRM_META_APP_ID names our app among a Page's subscribed apps, CRM_META_GRAPH_VERSION the Graph API version
   * (default v27.0, docs/status/META-LEADADS-FACTS.md section 5). Absent = `/webhooks/meta` is not served.
   */
  meta?:
    | { appSecret: string; verifyToken: string; appId: string | undefined; graphVersion: string }
    | undefined;
  /**
   * M16-14a (PADR-101, 041): the platform's own Google OAuth web client, for signing in to the Data Manager API:
   * CRM_GOOGLE_OAUTH_CLIENT_ID and CRM_GOOGLE_OAUTH_CLIENT_SECRET, together or not at all. Absent = Google sign-in is "not
   * available on this system yet". The secret is a function, so a printed or serialised Config never holds its value; an
   * error names the setting, never a value. Putting both into the secret store is the owner's go-live action.
   */
  googleOAuth?: { clientId: string; clientSecret: () => string } | undefined;
  /**
   * M16-14c: CRM_GOOGLE_ADS_LISTS=on once Google has approved the wider `adwords` access for our project ("Pick from a list"). Off
   * (absent): nothing of the lists shows and typing the numbers works as before. Any other value is refused at start.
   */
  googleAdsLists?: boolean | undefined;
  /**
   * M11-10 (PADR-030, 058): the one files helper (src/platform/files). FILES_ROOT is the absolute folder of the local-disk
   * adapter (development and tests); FILES_ENCRYPTION_KEY the 32-byte AES-256-GCM key (base64) that encrypts every stored
   * file. Both together or neither. No default anywhere: absent = no files helper (an export cannot be written).
   * FILES_ROOT is refused unless NODE_ENV is development or test.
   * M15 C2: CRM_FILES_S3_BUCKET (with CRM_AWS_REGION) puts the files in that S3 bucket instead, in any environment; it and
   * FILES_ROOT are never set together. The encryption key is FILES_ENCRYPTION_KEY in both cases.
   */
  files?:
    | { root: string; s3?: undefined; encryptionKey: Buffer }
    | { s3: AwsBucket; root?: undefined; encryptionKey: Buffer }
    | undefined;
  /**
   * M15 C1: CRM_SECRET_STORE=aws keeps integration credentials in AWS Secrets Manager (region CRM_AWS_REGION; new secrets
   * encrypted with CRM_SECRETS_KMS_KEY_ID when set, else the account's default key). Never together with CRM_DEV_SECRETS_DIR.
   * Both AWS stores need CRM_DEPLOYMENT_ID (letters, digits, dashes): secrets are tagged with it and object names start with it,
   * so a restored copy or a recovery test in the same account never reads, changes or removes production's.
   * Absent: the development store or none, as before.
   */
  secretStore?: { kind: 'aws'; region: string; kmsKeyId: string | undefined; deployment: string } | undefined;
  /**
   * M11-15 (PADR-021, 060): self-serve signup. Configuration, not a settings table (owner decision of 2026-12-22, taken as
   * recommended): a change is a deploy.
   * - countries: CRM_SELF_SERVE_COUNTRIES, comma-separated ISO 3166 alpha-2 codes; absent = every country with a locale
   *   pack (the composition refuses a listed country without one).
   * - dailyCap: CRM_SIGNUP_DAILY_CAP, tenants made by signup per UTC day across the platform (default 50; 0 = closed).
   * - hostingCountry: CRM_HOSTING_COUNTRY, where tenant data is hosted, shown before signup (default IN: ap-south-1).
   * - mailsPerHour: CRM_SIGNUP_MAILS_PER_HOUR, signup code mails per rolling hour across the platform (default 200); above
   *   it every start answers 429 the same way (review L2: bounds the mail a script can make us send).
   * Release note: keep CRM_SIGNUP_DAILY_CAP at 0 (signup closed) until no copy of the previous release is running.
   * Optional so narrower test configs still fit; absent = the defaults.
   */
  signup?: {
    countries: string[] | undefined;
    dailyCap: number;
    hostingCountry: string;
    mailsPerHour: number;
  };
  /**
   * M15 C4 (PADR-055 A, PADR-049): the work-queue pools this worker process runs (CRM_WORKER_POOLS, comma-separated, for
   * example `a,c`), so each pool can have its own deployment. Absent = every pool, as one process did before. An empty
   * value, an unknown name or a name given twice stops the start. The scheduler (the hourly checks and the queue samplers)
   * runs in the process that has pool b (src/platform/runtime `SCHEDULER_POOL`).
   */
  workerPools?: readonly WorkerPoolName[] | undefined;
  retention: {
    /** root of the per-tenant erasure fingerprint keys (base64, 32+ bytes); absent = erasure refuses to fingerprint */
    fingerprintRootKey: Buffer | undefined;
  };
  worker: {
    /**
     * M15-B1: CRM_WORKER_STOP_GRACE_MS, how long a stopping worker lets the items in hand finish before it gives the rest
     * back to the queue (default 100 s; 5 to 115 s, see stopGraceMs). The platform's own stop time (ECS: the task's
     * stopTimeout, at most 120 s) must be at least this plus 10 s, so the give-back runs before the process is killed.
     */
    stopGraceMs: number;
  };
  http: {
    host: string;
    port: number;
    /** how long shutdown waits for in-flight requests before closing connections */
    shutdownTimeoutMs: number;
    /** upper bound for the readiness database check */
    readinessTimeoutMs: number;
    /** how long a duplicate Idempotency-Key waits for the first request before answering 409 */
    idempotencyLockTimeoutMs: number;
    /**
     * M11-09 (PADR-021, 031): the Retry-After seconds of a 503 `tenant_maintenance` (CRM_MAINTENANCE_RETRY_AFTER_SECONDS,
     * default 300, at least 1). Optional so narrower test configs still fit; absent = 300.
     */
    maintenanceRetryAfterSeconds?: number;
    /**
     * load-balancer hops in front of the API whose X-Forwarded-For is believed (0 = none); sign-in limits and the IP
     * allow-list key on the client address. Must be set explicitly in production (`assertApiProductionConfig`).
     */
    trustProxyHops?: number;
    /**
     * The public https base URL of this platform, without a trailing slash (CRM_PUBLIC_BASE_URL): the webhook address
     * given to a messaging provider is built from it. Absent = a webhook cannot be (re-)registered by the worker.
     */
    publicBaseUrl?: string | undefined;
    /**
     * The key of the hashes of parked webhook events (CRM_WEBHOOK_PARK_KEY, at least 32 characters). Present = the
     * Gallabox webhook route `/webhooks/gallabox/:token` is served; absent = no provider can reach this platform.
     */
    webhookParkKey?: string | undefined;
    /**
     * M17-03/04 (PADR-102 point 2): the operator console's own address, `host` or `host:port` as the browser sends it in
     * the Host header (CRM_OPS_HOST). The /ops/v1 routes answer only for it; on any other address they answer like an
     * unknown route. Absent: no /ops/v1 route is served (development and tests default to `ops.localhost:<port>`).
     */
    opsHost?: string | undefined;
    rateLimit: {
      copies: number;
      partnerPerMinute: number;
      clientShare: number;
      uiPerMinute: number;
      preAuthPerMinute: number;
      webhookPerMinute?: number;
      /** public media link fetches per source address per minute (M15-IX group B); default in src/platform/http/rate-limit.ts */
      mediaLinkPerMinute?: number;
      /** staff invites per admin and per tenant per hour (M10-20); defaults in src/platform/http/rate-limit.ts */
      invitesPerInviterPerHour?: number;
      invitesPerTenantPerHour?: number;
      /** "try it" checks per person per minute (M16-08e); default in src/platform/http/rate-limit.ts, set lower by tests */
      workflowTriesPerUserPerMinute?: number;
    };
  };
  db: {
    host: string;
    port: number;
    database: string;
    statementTimeoutMs: number;
    app: DbRoleConfig;
    dispatcher: DbRoleConfig;
    provisioner: DbRoleConfig;
    router: DbRoleConfig;
    /** the erasure role (crm_eraser): only the erasure work uses it */
    eraser: DbRoleConfig;
    /** the connection-setup role (crm_connector): only the connect-WhatsApp command uses it (PADR-081) */
    connector: DbRoleConfig;
    /** the deletion role (crm_deleter): only the offboarding tool's step 5 uses it (PADR-031, M11-14) */
    deleter: DbRoleConfig;
  };
}

/** M10-04c: where passkeys are created and used (one platform-wide value). */
export interface WebAuthnSiteConfig {
  /** the relying-party id: a host name, no scheme or port */
  rpId: string;
  /** the exact origin the browser reports in clientDataJSON */
  origin: string;
}

/** A JSON Web Key as read from configuration (RFC 7517 members; checked again where it is imported). */
export interface ConfigJwk {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  n?: string;
  e?: string;
  /** present on a private key only */
  d?: string;
}

/**
 * M10-05 (PADR-092): the platform's service-token settings. `issuer` and `audience` go into (and are required of) every
 * access token; `endpointUrl` is the token endpoint's configured public URL, which a client assertion's `aud` must name
 * (never one built from the request's Host header). `signingKey` is the current PRIVATE JWK with its `signingKid`; the
 * optional previous key (its public part is used) keeps tokens it signed verifiable through the platform's own rotation.
 */
export interface ServiceTokenConfig {
  issuer: string;
  audience: string;
  endpointUrl: string;
  signingKey: ConfigJwk;
  signingKid: string;
  previousKey?: ConfigJwk | undefined;
  previousKid?: string | undefined;
}

export const DEFAULT_SERVICE_TOKEN_AUDIENCE = 'crm-api';

const SERVICE_TOKEN_REQUIRED = [
  'CRM_SERVICE_TOKEN_SIGNING_KEY',
  'CRM_SERVICE_TOKEN_SIGNING_KEY_KID',
  'CRM_SERVICE_TOKEN_ISSUER',
  'CRM_SERVICE_TOKEN_ENDPOINT_URL',
] as const;

function jwkSetting(value: string, name: string, requirePrivate: boolean): ConfigJwk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`${name} must be a JSON Web Key (JSON)`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error(`${name} must be a JSON Web Key object`);
  const jwk = parsed as ConfigJwk;
  if (typeof jwk.kty !== 'string') throw new Error(`${name} must name its key type (kty)`);
  if (requirePrivate && typeof jwk.d !== 'string') throw new Error(`${name} must be a private key`);
  return jwk;
}

function kidSetting(value: string | undefined, name: string): string {
  if (!value || !/^[A-Za-z0-9._-]{1,64}$/.test(value))
    throw new Error(`${name} must be 1-64 letters, digits, . _ or -`);
  return value;
}

function urlSetting(value: string, name: string, env: NodeJS.ProcessEnv): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  const local = env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  if ((u.protocol !== 'https:' && !(local && u.protocol === 'http:')) || u.username || u.password || u.hash)
    throw new Error(`${name} must be an https URL without credentials or fragment`);
  return value;
}

/** All four required settings together, or none (then no token endpoint). Throws naming a setting, never its value. */
function serviceTokens(env: NodeJS.ProcessEnv): ServiceTokenConfig | undefined {
  const given = SERVICE_TOKEN_REQUIRED.filter((n) => (env[n] ?? '') !== '');
  if (given.length === 0) return undefined;
  if (given.length !== SERVICE_TOKEN_REQUIRED.length)
    throw new Error(`${SERVICE_TOKEN_REQUIRED.join(', ')} must be set together`);
  const previousRaw = env.CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS;
  const previousKey = previousRaw
    ? jwkSetting(previousRaw, 'CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS', false)
    : undefined;
  return {
    issuer: urlSetting(env.CRM_SERVICE_TOKEN_ISSUER as string, 'CRM_SERVICE_TOKEN_ISSUER', env),
    audience: env.CRM_SERVICE_TOKEN_AUDIENCE || DEFAULT_SERVICE_TOKEN_AUDIENCE,
    endpointUrl: urlSetting(
      env.CRM_SERVICE_TOKEN_ENDPOINT_URL as string,
      'CRM_SERVICE_TOKEN_ENDPOINT_URL',
      env,
    ),
    signingKey: jwkSetting(
      env.CRM_SERVICE_TOKEN_SIGNING_KEY as string,
      'CRM_SERVICE_TOKEN_SIGNING_KEY',
      true,
    ),
    signingKid: kidSetting(env.CRM_SERVICE_TOKEN_SIGNING_KEY_KID, 'CRM_SERVICE_TOKEN_SIGNING_KEY_KID'),
    ...(previousKey
      ? {
          previousKey,
          previousKid: kidSetting(
            env.CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS_KID,
            'CRM_SERVICE_TOKEN_SIGNING_KEY_PREVIOUS_KID',
          ),
        }
      : {}),
  };
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid integer configuration value: ${value}`);
  return n;
}

const COUNTRY = /^[A-Z]{2}$/;

/** M11-15: the self-serve signup settings (see Config.signup). Names the setting when a value is malformed, never echoes it. */
function signupSettings(env: NodeJS.ProcessEnv): NonNullable<Config['signup']> {
  const raw = env.CRM_SELF_SERVE_COUNTRIES;
  let countries: string[] | undefined;
  if (raw !== undefined && raw.trim() !== '') {
    countries = [...new Set(raw.split(',').map((c) => c.trim().toUpperCase()))].filter((c) => c !== '');
    if (countries.some((c) => !COUNTRY.test(c)))
      throw new Error('CRM_SELF_SERVE_COUNTRIES must be comma-separated ISO 3166 alpha-2 country codes');
  }
  const hostingCountry = (env.CRM_HOSTING_COUNTRY ?? '').trim().toUpperCase() || 'IN';
  if (!COUNTRY.test(hostingCountry))
    throw new Error('CRM_HOSTING_COUNTRY must be an ISO 3166 alpha-2 country code');
  return {
    countries,
    dailyCap: int(env.CRM_SIGNUP_DAILY_CAP, 50),
    hostingCountry,
    mailsPerHour: int(env.CRM_SIGNUP_MAILS_PER_HOUR, 200),
  };
}

function key(value: string | undefined, name: string): Buffer | undefined {
  if (value === undefined || value === '') return undefined;
  const b = Buffer.from(value, 'base64');
  if (b.length < 32) throw new Error(`${name} must be at least 32 bytes, base64`);
  return b;
}

function identityKeys(env: NodeJS.ProcessEnv): Config['identity'] {
  const hmacKey = key(env.CRM_IDENTITY_HMAC_KEY, 'CRM_IDENTITY_HMAC_KEY');
  const encryptionKey = key(env.CRM_IDENTITY_ENCRYPTION_KEY, 'CRM_IDENTITY_ENCRYPTION_KEY');
  if (!hmacKey && !encryptionKey) return undefined;
  if (!hmacKey || !encryptionKey)
    throw new Error('CRM_IDENTITY_HMAC_KEY and CRM_IDENTITY_ENCRYPTION_KEY must be set together');
  // AES-256-GCM takes exactly 32 bytes
  if (encryptionKey.length !== 32)
    throw new Error('CRM_IDENTITY_ENCRYPTION_KEY must be exactly 32 bytes, base64');
  return { hmacKey, encryptionKey };
}

const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-[0-9]{1,2}$/;
// S3 bucket names: 3-63 lowercase letters, digits, dots and hyphens, starting and ending with a letter or digit
const S3_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const KMS_KEY = /^[A-Za-z0-9:/_+=.@-]{1,2048}$/;

/** M15: the region of the AWS stores, asked only when one of them is set. Throws naming the setting, never its value. */
function awsRegion(env: NodeJS.ProcessEnv, forWhat: string): string {
  const region = (env.CRM_AWS_REGION ?? '').trim();
  if (region === '') throw new Error(`CRM_AWS_REGION must be set with ${forWhat}`);
  if (!AWS_REGION.test(region))
    throw new Error('CRM_AWS_REGION must be an AWS region code such as ap-south-1');
  return region;
}

/** M15 re-audit: the deployment of the AWS stores, required with either of them. Throws naming the setting, never its value. */
function deploymentId(env: NodeJS.ProcessEnv, forWhat: string): string {
  const id = (env.CRM_DEPLOYMENT_ID ?? '').trim();
  if (id === '') throw new Error(`CRM_DEPLOYMENT_ID must be set with ${forWhat}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(id))
    throw new Error('CRM_DEPLOYMENT_ID must be letters, digits and dashes (at most 63)');
  return id;
}

/** M15 C1: CRM_SECRET_STORE=aws, never with CRM_DEV_SECRETS_DIR. Throws naming the setting, never its value. */
function secretStore(env: NodeJS.ProcessEnv): Config['secretStore'] {
  const kind = (env.CRM_SECRET_STORE ?? '').trim();
  const kmsKeyId = (env.CRM_SECRETS_KMS_KEY_ID ?? '').trim();
  if (kind === '') {
    if (kmsKeyId !== '') throw new Error('CRM_SECRETS_KMS_KEY_ID needs CRM_SECRET_STORE=aws');
    return undefined;
  }
  if (kind !== 'aws') throw new Error("CRM_SECRET_STORE must be 'aws' or not set");
  if ((env.CRM_DEV_SECRETS_DIR ?? '') !== '')
    throw new Error('CRM_SECRET_STORE and CRM_DEV_SECRETS_DIR must not be set together');
  if (kmsKeyId !== '' && !KMS_KEY.test(kmsKeyId))
    throw new Error('CRM_SECRETS_KMS_KEY_ID must be a KMS key id, key ARN or alias');
  return {
    kind: 'aws',
    region: awsRegion(env, 'CRM_SECRET_STORE'),
    kmsKeyId: kmsKeyId || undefined,
    deployment: deploymentId(env, 'CRM_SECRET_STORE'),
  };
}

/** The 32-byte files key, strictly checked. Throws naming the setting, never its value. */
function filesKey(rawKey: string): Buffer {
  const trimmed = rawKey.trim();
  const encryptionKey = Buffer.from(trimmed, 'base64');
  // strict base64: a typo that Node would silently skip must not shorten or change the key
  if (encryptionKey.toString('base64') !== trimmed)
    throw new Error('FILES_ENCRYPTION_KEY must be exactly 32 bytes, base64');
  // AES-256-GCM takes exactly 32 bytes
  if (encryptionKey.length !== 32) throw new Error('FILES_ENCRYPTION_KEY must be exactly 32 bytes, base64');
  return encryptionKey;
}

/**
 * M11-10: FILES_ROOT and FILES_ENCRYPTION_KEY together or not at all. M15 C2: or CRM_FILES_S3_BUCKET and FILES_ENCRYPTION_KEY
 * (with CRM_AWS_REGION), never both places. Throws naming the setting, never its value.
 */
function filesStore(env: NodeJS.ProcessEnv): Config['files'] {
  const root = (env.FILES_ROOT ?? '').trim();
  const bucket = (env.CRM_FILES_S3_BUCKET ?? '').trim();
  const rawKey = env.FILES_ENCRYPTION_KEY ?? '';
  if (root !== '' && bucket !== '')
    throw new Error('FILES_ROOT and CRM_FILES_S3_BUCKET must not be set together');
  if (bucket !== '') {
    if (rawKey === '') throw new Error('CRM_FILES_S3_BUCKET and FILES_ENCRYPTION_KEY must be set together');
    if (!S3_BUCKET.test(bucket) || bucket.includes('..'))
      throw new Error('CRM_FILES_S3_BUCKET must be an S3 bucket name');
    const encryptionKey = filesKey(rawKey);
    return {
      s3: {
        bucket,
        region: awsRegion(env, 'CRM_FILES_S3_BUCKET'),
        deployment: deploymentId(env, 'CRM_FILES_S3_BUCKET'),
      },
      encryptionKey,
    };
  }
  if (root === '' && rawKey === '') return undefined;
  if (root === '' || rawKey === '')
    throw new Error('FILES_ROOT and FILES_ENCRYPTION_KEY must be set together');
  // the local-disk adapter is for development and tests only (as CRM_DEV_SECRETS_DIR): production gets the S3 adapter
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
    throw new Error(
      'FILES_ROOT is a development setting and is refused unless NODE_ENV is development or test',
    );
  if (!isAbsolute(root)) throw new Error('FILES_ROOT must be an absolute path');
  return { root, encryptionKey: filesKey(rawKey) };
}

function secondFactorKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  const k = key(env.CRM_SECOND_FACTOR_ENCRYPTION_KEY, 'CRM_SECOND_FACTOR_ENCRYPTION_KEY');
  // AES-256-GCM takes exactly 32 bytes
  if (k && k.length !== 32)
    throw new Error('CRM_SECOND_FACTOR_ENCRYPTION_KEY must be exactly 32 bytes, base64');
  return k;
}

/** PADR-041: the second factor has its OWN key; the same bytes as the address key are refused at start. */
function secondFactorKeyApart(env: NodeJS.ProcessEnv): Buffer | undefined {
  const k = secondFactorKey(env);
  const addressKey = identityKeys(env)?.encryptionKey;
  if (k && addressKey && k.equals(addressKey))
    throw new Error('CRM_SECOND_FACTOR_ENCRYPTION_KEY must differ from CRM_IDENTITY_ENCRYPTION_KEY');
  return k;
}

/** M10-04c: CRM_WEBAUTHN_ORIGIN and CRM_WEBAUTHN_RP_ID, checked; undefined when the origin is not set. */
function webauthnSite(env: NodeJS.ProcessEnv): WebAuthnSiteConfig | undefined {
  const raw = env.CRM_WEBAUTHN_ORIGIN;
  if (raw === undefined || raw.trim() === '') return undefined;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('CRM_WEBAUTHN_ORIGIN must be an origin such as https://app.example.com');
  }
  const local = u.hostname === 'localhost';
  if (
    (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) ||
    u.username !== '' ||
    u.password !== '' ||
    u.search !== '' ||
    u.hash !== '' ||
    (u.pathname !== '/' && u.pathname !== '')
  )
    throw new Error('CRM_WEBAUTHN_ORIGIN must be an https origin (http only for localhost), with no path');
  const rpId = (env.CRM_WEBAUTHN_RP_ID ?? '').trim() || u.hostname;
  if (u.hostname !== rpId && !u.hostname.endsWith(`.${rpId}`))
    throw new Error('CRM_WEBAUTHN_RP_ID must be the host of CRM_WEBAUTHN_ORIGIN or a parent domain of it');
  return { rpId, origin: u.origin };
}

function devMailFile(env: NodeJS.ProcessEnv): string | undefined {
  const file = env.CRM_DEV_MAIL_FILE;
  if (file === undefined || file === '') return undefined;
  // an allow-list: a host with NODE_ENV unset or misspelt must fail closed, never write real sign-in codes to a file
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
    throw new Error(
      'CRM_DEV_MAIL_FILE is a development setting and is refused unless NODE_ENV is development or test',
    );
  return file;
}

const SMTP_REQUIRED = ['CRM_SMTP_HOST', 'CRM_SMTP_USER', 'CRM_SMTP_PASSWORD', 'CRM_SMTP_FROM'] as const;
const IDENTITY_REQUIRED = ['CRM_IDENTITY_HMAC_KEY', 'CRM_IDENTITY_ENCRYPTION_KEY'] as const;

/** PADR-094: the SMTP sender's settings, all four or none. Throws naming the settings, never a value. */
function smtpSender(env: NodeJS.ProcessEnv): SmtpConfig | undefined {
  const given = SMTP_REQUIRED.filter((n) => (env[n] ?? '').trim() !== '');
  if (given.length === 0) return undefined;
  if (given.length !== SMTP_REQUIRED.length)
    throw new Error(`${SMTP_REQUIRED.join(', ')} must be set together`);
  const port = int(env.CRM_SMTP_PORT, 587);
  if (port < 1 || port > 65535 || port === 25)
    throw new Error('CRM_SMTP_PORT must be a port number other than 25 (465 or 587)');
  const tlsRaw = (env.CRM_SMTP_TLS ?? '').trim();
  if (tlsRaw !== '' && tlsRaw !== 'implicit' && tlsRaw !== 'starttls')
    throw new Error("CRM_SMTP_TLS must be 'implicit' or 'starttls'");
  const from = (env.CRM_SMTP_FROM as string).trim();
  if (!isPlainAddress(from)) throw new Error('CRM_SMTP_FROM must be a plain e-mail address');
  return {
    host: (env.CRM_SMTP_HOST as string).trim(),
    port,
    user: env.CRM_SMTP_USER as string,
    password: env.CRM_SMTP_PASSWORD as string,
    from,
    tls: tlsRaw === 'implicit' || tlsRaw === 'starttls' ? tlsRaw : port === 465 ? 'implicit' : 'starttls',
  };
}

function devSecrets(env: NodeJS.ProcessEnv): Config['devSecrets'] {
  const dir = env.CRM_DEV_SECRETS_DIR;
  if (dir === undefined || dir === '') return undefined;
  if (env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test')
    throw new Error(
      'CRM_DEV_SECRETS_DIR is a development setting and is refused unless NODE_ENV is development or test',
    );
  return { dir, nodeEnv: env.NODE_ENV };
}

export const DEFAULT_GRAPH_VERSION = 'v27.0';

/** The work-queue pools (PADR-049): the same names as `Pool` in src/platform/work (src/platform/runtime checks they agree). */
export const WORKER_POOL_NAMES = ['a', 'b', 'c', 'd', 'e'] as const;
export type WorkerPoolName = (typeof WORKER_POOL_NAMES)[number];

/** CRM_WORKER_POOLS (M15 C4): absent = every pool; otherwise each named pool once, nothing unknown, nothing empty. */
function workerPools(env: NodeJS.ProcessEnv): readonly WorkerPoolName[] | undefined {
  const raw = env.CRM_WORKER_POOLS;
  if (raw === undefined) return undefined;
  const names = raw.split(',').map((n) => n.trim());
  const known = new Set<string>(WORKER_POOL_NAMES);
  const seen = new Set<string>();
  for (const n of names) {
    if (!known.has(n))
      throw new Error(
        `CRM_WORKER_POOLS must be a comma-separated list of pools (${WORKER_POOL_NAMES.join(', ')}), each once; leave it unset for every pool`,
      );
    if (seen.has(n)) throw new Error(`CRM_WORKER_POOLS names pool ${n} twice`);
    seen.add(n);
  }
  return names as WorkerPoolName[];
}

function webhookLocalReceivers(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = (env.CRM_WEBHOOK_LOCAL_RECEIVERS ?? '').trim();
  if (raw === '') return undefined;
  if (!isDevelopmentEnv(env))
    throw new Error(
      'CRM_WEBHOOK_LOCAL_RECEIVERS is a development setting and is refused unless NODE_ENV is development or test',
    );
  return raw.split(',').map((entry) => {
    const url = URL.parse(entry.trim());
    const loopback = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1';
    if (url?.protocol !== 'http:' || !loopback || url.href !== `${url.origin}/`)
      throw new Error(
        'CRM_WEBHOOK_LOCAL_RECEIVERS must be a comma-separated list of http://localhost:<port> origins',
      );
    return url.origin;
  });
}

function adResultsStopped(env: NodeJS.ProcessEnv): ('meta' | 'google')[] | undefined {
  const raw = (env.CRM_AD_RESULTS_STOPPED ?? '').trim();
  if (raw === '') return undefined;
  const out: ('meta' | 'google')[] = [];
  for (const entry of raw.split(',')) {
    const p = entry.trim();
    if (p !== 'meta' && p !== 'google')
      throw new Error('CRM_AD_RESULTS_STOPPED must be a comma-separated list of ad platforms: meta, google');
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function metaApp(env: NodeJS.ProcessEnv): Config['meta'] {
  const appSecret = env.CRM_META_APP_SECRET || undefined;
  const verifyToken = env.CRM_META_VERIFY_TOKEN || undefined;
  if (appSecret === undefined && verifyToken === undefined) return undefined;
  if (appSecret === undefined || verifyToken === undefined)
    throw new Error('CRM_META_APP_SECRET and CRM_META_VERIFY_TOKEN are given together or not at all');
  if (appSecret.length < 16 || verifyToken.length < 16)
    throw new Error('CRM_META_APP_SECRET and CRM_META_VERIFY_TOKEN must be at least 16 characters');
  const appId = env.CRM_META_APP_ID || undefined;
  if (appId !== undefined && !/^[0-9]{1,64}$/.test(appId)) throw new Error('CRM_META_APP_ID must be digits');
  const graphVersion = env.CRM_META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;
  if (!/^v\d{1,3}\.\d{1,2}$/.test(graphVersion))
    throw new Error('CRM_META_GRAPH_VERSION must look like v27.0');
  return { appSecret, verifyToken, appId, graphVersion };
}

/** Google's web client ids end in this domain (Cloud Console, "Clients" page). */
export const GOOGLE_CLIENT_ID = /^[0-9A-Za-z][0-9A-Za-z._-]{0,199}\.apps\.googleusercontent\.com$/;

function googleAdsLists(value: string | undefined): boolean {
  if (value === undefined || value === '') return false;
  if (value !== 'on') throw new Error('CRM_GOOGLE_ADS_LISTS must be `on` or left out');
  return true;
}

function googleOAuthClient(env: NodeJS.ProcessEnv): Config['googleOAuth'] {
  const clientId = env.CRM_GOOGLE_OAUTH_CLIENT_ID || undefined;
  const secret = env.CRM_GOOGLE_OAUTH_CLIENT_SECRET || undefined;
  if (clientId === undefined && secret === undefined) return undefined;
  if (clientId === undefined || secret === undefined)
    throw new Error(
      'CRM_GOOGLE_OAUTH_CLIENT_ID and CRM_GOOGLE_OAUTH_CLIENT_SECRET are given together or not at all',
    );
  if (!GOOGLE_CLIENT_ID.test(clientId))
    throw new Error(
      'CRM_GOOGLE_OAUTH_CLIENT_ID must be a Google web client id (*.apps.googleusercontent.com)',
    );
  if (secret.length < 16 || secret.length > 512 || /\s/.test(secret))
    throw new Error('CRM_GOOGLE_OAUTH_CLIENT_SECRET must be 16 to 512 characters without spaces');
  return { clientId, clientSecret: () => secret };
}

function webhookParkKey(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (value.length < 32) throw new Error('CRM_WEBHOOK_PARK_KEY must be at least 32 characters');
  return value;
}

const OPS_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*(:[0-9]{1,5})?$/;

/**
 * M17-03/04: CRM_OPS_HOST, the operator console's address (`host` or `host:port`, lower case, no scheme or path). Unset:
 * `ops.localhost:<port>` in development and test (a browser sends *.localhost to this machine), none in production.
 */
export function opsHost(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.CRM_OPS_HOST?.trim();
  if (raw === undefined || raw === '')
    return isDevelopmentEnv(env) ? `ops.localhost:${int(env.CRM_HTTP_PORT, 3000)}` : undefined;
  if (!OPS_HOST.test(raw))
    throw new Error('CRM_OPS_HOST must be a lower-case host name, optionally with :port (no scheme or path)');
  return raw;
}

function publicBaseUrl(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  const v = value.replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error('CRM_PUBLIC_BASE_URL must be an absolute https URL');
  }
  if (u.protocol !== 'https:' || u.search !== '' || u.hash !== '' || u.username !== '' || u.password !== '')
    throw new Error('CRM_PUBLIC_BASE_URL must be an https URL without query, fragment or credentials');
  return v;
}

/** Whether this process says it is a development or test one. An allow-list: NODE_ENV unset or misspelt is false. */
export function isDevelopmentEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
}

/**
 * Whether this process runs as production (NODE_ENV, read at call time). For wiring that must fail closed there, such
 * as a development-only fallback key.
 */
export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production';
}

/** The synthetic operator sign-in issuer for development and tests (a reserved `.invalid` name, never real). */
export const DEV_OPERATOR_ISSUER = 'https://ops.example.invalid/realms/support';

/**
 * M10-02 (PADR-023): the sign-in issuers whose identities are platform operators (CRM_OPERATOR_ISSUERS, comma-separated
 * https URLs). Only an identity from one of them may ask for operator access, so a staff identity pasted by mistake is
 * refused (the platform's own e-mail sign-in issuer is not an https URL, so it can never be listed). Unset: nobody in
 * production (fails closed), the synthetic DEV_OPERATOR_ISSUER in development and test. Read at call time.
 * M10-14: required in production; `assertApiProductionConfig` refuses to start the API when it is unset, empty or
 * malformed (runbook docs/runbooks/second-factor-lost.md needs a listed issuer).
 * M17-03 (section 50 of 05f, amendment 1 to PADR-091): a second fixed issuer, `crm-ops` (OPERATOR_ISSUER in
 * src/platform/ops), belongs to the operator console's own e-mail sign-in (PADR-102). Its identities are platform operators.
 * It is fixed in code, not listed here, and this list keeps its https rule for outside providers. Production now starts
 * with either this list or the console's sign-in configured (CRM_OPS_HOST).
 */
export function operatorIssuers(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.CRM_OPERATOR_ISSUERS;
  if (raw === undefined || raw.trim() === '')
    return env.NODE_ENV === 'development' || env.NODE_ENV === 'test' ? [DEV_OPERATOR_ISSUER] : [];
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const issuer of list) {
    let url: URL | undefined;
    try {
      url = new URL(issuer);
    } catch {
      url = undefined;
    }
    if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('CRM_OPERATOR_ISSUERS must be https URLs without credentials, query or fragment');
  }
  return list;
}

/**
 * Settings the API process (not the worker, not a tool) must be given on purpose in production; throws naming the
 * setting, never its value. Called once at API start, after `loadConfig`.
 * CRM_HTTP_TRUST_PROXY_HOPS: behind the load balancer, leaving it unset (default 0) makes req.ip the balancer's own
 * address for every caller, so the IP allow-list (M9-08) either matches everyone or locks everyone out, silently.
 * Any explicit value, 0 included (no balancer), is accepted: only "never decided" is refused.
 * CRM_OPERATOR_ISSUERS (M10-14): a valid, non-empty list, or no lost second factor can ever be reset. M17-03 (section 50):
 * OR the operator console's sign-in configured (CRM_OPS_HOST; its identity keys are required below anyway). A malformed
 * list still stops the start.
 * CRM_SMTP_HOST, CRM_SMTP_USER, CRM_SMTP_PASSWORD, CRM_SMTP_FROM (PADR-094): or no sign-in code or invite is delivered.
 * CRM_IDENTITY_HMAC_KEY, CRM_IDENTITY_ENCRYPTION_KEY (M10-13a): or nobody signs in and the invite route is missing.
 * CRM_DB_HOST, CRM_DB_NAME, CRM_DB_PASSWORD and CRM_ERASURE_FINGERPRINT_KEY (M12-29-F2, M12-20-F2): the same as the worker
 * (`assertWorkerProductionConfig`).
 */
export function assertApiProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionEnv(env)) return;
  const hops = env.CRM_HTTP_TRUST_PROXY_HOPS;
  if (hops === undefined || hops.trim() === '')
    throw new Error(
      'CRM_HTTP_TRUST_PROXY_HOPS must be set in production: the number of load balancers in front of the API (0 when there is none)',
    );
  // M10-05 (PADR-092): without the platform signing key, issuer and token endpoint URL no partner can authenticate, and
  // a per-process key would differ between API copies: refuse to start rather than run with service clients broken
  for (const name of SERVICE_TOKEN_REQUIRED)
    if ((env[name] ?? '').trim() === '')
      throw new Error(
        `${name} must be set in production: service-client tokens are signed and checked with it`,
      );
  // M10-14 (review HIGH-3, PADR-023/091): unset, nobody is an operator, so nobody can reset a lost second factor and the
  // person stays locked out, silently. Refuse to start; a malformed value stops the start too (operatorIssuers throws,
  // naming the setting, never its value), instead of failing on first use.
  // M17-03 (section 50): the operator console's own sign-in (issuer crm-ops) is an operator's way in as well, so either is
  // enough; the purpose stays that production always has a way for an operator to sign in and reset a lost factor
  const issuers = operatorIssuers(env);
  if (issuers.length === 0 && opsHost(env) === undefined)
    throw new Error(
      'CRM_OPERATOR_ISSUERS or CRM_OPS_HOST must be set in production: the https sign-in issuers of platform operators (comma-separated), or the operator console address',
    );
  // M17-23 (PADR-102 point 11, isolation audit): with the operator console, the one-time hand-off is the ONLY way an operator
  // reaches /v1. An older operator issuer would let an operator Membership sign in on /v1 another way (outside the console's
  // sessions, roles and read log), so production refuses to start with both
  if (issuers.length > 0 && opsHost(env) !== undefined)
    throw new Error(
      'CRM_OPERATOR_ISSUERS and CRM_OPS_HOST cannot both be set in production: with the operator console, its hand-off is the only way an operator reaches the CRM',
    );
  assertProductionMailSender(env);
  // M10-13a (review HIGH-1): without the identity keys there is no sign-in and no invite route (it would answer 404)
  for (const name of IDENTITY_REQUIRED)
    if ((env[name] ?? '').trim() === '')
      throw new Error(`${name} must be set in production: staff sign-in and invites are keyed with it`);
  assertDatabaseSettings(env);
  assertErasureKey(env);
}

/**
 * Settings the worker process must be given on purpose in production; throws naming the setting, never its value. Called once
 * at worker start, before `loadConfig`.
 */
export function assertWorkerProductionConfig(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProductionEnv(env)) return;
  assertDatabaseSettings(env);
  assertErasureKey(env);
}

/**
 * M12-29-F2 (A2): without these `loadConfig` means `localhost`, `crm_dev` and no password; on a machine with a tunnel or a local
 * database of that name the process would work on the wrong one without a word. Production names them on purpose.
 * The operator commands use the same check through `tools/ops/ops-config.ts` (`assertProductionDatabase`).
 */
export function assertProductionDatabase(env: NodeJS.ProcessEnv = process.env): void {
  if (isProductionEnv(env)) assertDatabaseSettings(env);
}

function assertDatabaseSettings(env: NodeJS.ProcessEnv): void {
  for (const name of ['CRM_DB_HOST', 'CRM_DB_NAME', 'CRM_DB_PASSWORD'] as const)
    if ((env[name] ?? '').trim() === '')
      throw new Error(
        `${name} must be set in production: without it the database would be localhost or crm_dev`,
      );
}

/**
 * M12-20-F2: CRM_ERASURE_FINGERPRINT_KEY. Without it an erasure of a person with an own number or e-mail is refused, an
 * erased person can come back through Unite or WhatsApp unseen, and work that may be from before an erasure waits. Only
 * missing or blank is refused here; a value that is too short is refused by `loadConfig`.
 */
function assertErasureKey(env: NodeJS.ProcessEnv): void {
  if ((env.CRM_ERASURE_FINGERPRINT_KEY ?? '').trim() === '')
    throw new Error(
      'CRM_ERASURE_FINGERPRINT_KEY must be set in production: erasures and the check that an erased person does not come back are keyed with it',
    );
}

/**
 * PADR-094: production refuses to run without the SMTP sender (the API and every ops tool that sends mail), or every
 * sign-in code and invite fails while only an event code is logged. Names the setting, never its value.
 */
export function assertProductionMailSender(env: NodeJS.ProcessEnv = process.env): void {
  if (isProductionEnv(env)) assertMailSenderSettings(env);
}

/** The same check for a Config already read: production, and no SMTP sender in it (PADR-094). */
export function assertConfigMailSender(config: Pick<Config, 'production' | 'smtp'>): void {
  if (config.production && !config.smtp) assertMailSenderSettings({});
}

function assertMailSenderSettings(env: NodeJS.ProcessEnv): void {
  for (const name of SMTP_REQUIRED)
    if ((env[name] ?? '').trim() === '')
      throw new Error(
        `${name} must be set in production: sign-in codes and invites are e-mailed over SMTP (PADR-094)`,
      );
}

/**
 * M12-09: the role that removes unused sign-ins (crm_identity_remover), with a password of its own
 * (CRM_DB_IDENTITY_REMOVER_PASSWORD). Not part of `loadConfig`, so the API and the workers never hold it: only the operator's
 * tool asks for it. Undefined in production when the variable is missing or is the password of the other roles; elsewhere
 * the usual development password stands in.
 */
export function identityRemoverRole(env: NodeJS.ProcessEnv = process.env): DbRoleConfig | undefined {
  const own = env.CRM_DB_IDENTITY_REMOVER_PASSWORD || undefined;
  if (isProductionEnv(env) && (own === undefined || own === env.CRM_DB_PASSWORD)) return undefined;
  return { user: 'crm_identity_remover', password: own ?? env.CRM_DB_PASSWORD, poolSize: 1 };
}

/**
 * M15-B1: CRM_WORKER_STOP_GRACE_MS in milliseconds, 5 to 115 seconds (default 100 s); anything else stops the start. Under 5 s
 * hardly any item could end in time; above 115 s nothing is left of ECS's 120 s for the give-back before the hard stop.
 */
function stopGraceMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 100_000;
  const n = Number(raw.trim());
  if (!/^[0-9]+$/.test(raw.trim()) || n < 5_000 || n > 115_000)
    throw new Error('CRM_WORKER_STOP_GRACE_MS must be a number of milliseconds from 5000 to 115000');
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const password = env.CRM_DB_PASSWORD;
  return {
    production: isProductionEnv(env),
    identity: identityKeys(env),
    secondFactorKey: secondFactorKeyApart(env),
    webauthn: webauthnSite(env),
    serviceTokens: serviceTokens(env),
    devMailFile: devMailFile(env),
    smtp: smtpSender(env),
    devSecrets: devSecrets(env),
    secretStore: secretStore(env),
    adResultsSimulator:
      !isProductionEnv(env) && (env.NODE_ENV === 'development' || env.NODE_ENV === 'test')
        ? { nodeEnv: env.NODE_ENV }
        : undefined,
    webhookLocalReceivers: webhookLocalReceivers(env),
    ...(adResultsStopped(env) ? { adResultsStopped: adResultsStopped(env) } : {}),
    workerPools: workerPools(env),
    unite: {
      sandboxUrl: env.UNITE_SANDBOX_URL || undefined,
      productionUrl: env.UNITE_PRODUCTION_URL || undefined,
    },
    meta: metaApp(env),
    googleOAuth: googleOAuthClient(env),
    googleAdsLists: googleAdsLists(env.CRM_GOOGLE_ADS_LISTS),
    files: filesStore(env),
    signup: signupSettings(env),
    retention: { fingerprintRootKey: key(env.CRM_ERASURE_FINGERPRINT_KEY, 'CRM_ERASURE_FINGERPRINT_KEY') },
    worker: { stopGraceMs: stopGraceMs(env.CRM_WORKER_STOP_GRACE_MS) },
    http: {
      host: env.CRM_HTTP_HOST ?? '127.0.0.1',
      port: int(env.CRM_HTTP_PORT, 3000),
      shutdownTimeoutMs: int(env.CRM_HTTP_SHUTDOWN_TIMEOUT_MS, 25_000),
      readinessTimeoutMs: int(env.CRM_HTTP_READINESS_TIMEOUT_MS, 2000),
      idempotencyLockTimeoutMs: Math.max(50, int(env.CRM_IDEMPOTENCY_LOCK_TIMEOUT_MS, 2000)),
      maintenanceRetryAfterSeconds: Math.max(1, int(env.CRM_MAINTENANCE_RETRY_AFTER_SECONDS, 300)),
      trustProxyHops: int(env.CRM_HTTP_TRUST_PROXY_HOPS, 0),
      publicBaseUrl: publicBaseUrl(env.CRM_PUBLIC_BASE_URL),
      webhookParkKey: webhookParkKey(env.CRM_WEBHOOK_PARK_KEY),
      opsHost: opsHost(env),
      rateLimit: {
        copies: Math.max(1, int(env.CRM_API_COPIES, 1)),
        partnerPerMinute: int(env.CRM_RATE_PARTNER_PER_MINUTE, 60),
        clientShare: 0.5,
        uiPerMinute: int(env.CRM_RATE_UI_PER_MINUTE, 600),
        preAuthPerMinute: int(env.CRM_RATE_PREAUTH_PER_MINUTE, 6000),
        webhookPerMinute: int(env.CRM_RATE_WEBHOOK_PER_MINUTE, 6000),
        // at least 1: a limit of 0 would refuse every invite (defaults 30 and 100, as in rate-limit.ts)
        invitesPerInviterPerHour: Math.max(1, int(env.CRM_RATE_INVITES_PER_ADMIN_PER_HOUR, 30)),
        invitesPerTenantPerHour: Math.max(1, int(env.CRM_RATE_INVITES_PER_TENANT_PER_HOUR, 100)),
      },
    },
    db: {
      host: env.CRM_DB_HOST ?? 'localhost',
      port: int(env.CRM_DB_PORT, 5432),
      database: env.CRM_DB_NAME ?? 'crm_dev',
      statementTimeoutMs: int(env.CRM_DB_STATEMENT_TIMEOUT_MS, 5000),
      app: { user: 'crm_app', password, poolSize: int(env.CRM_DB_APP_POOL, 10) },
      dispatcher: { user: 'crm_dispatcher', password, poolSize: int(env.CRM_DB_DISPATCHER_POOL, 2) },
      provisioner: { user: 'crm_provisioner', password, poolSize: int(env.CRM_DB_PROVISIONER_POOL, 1) },
      router: { user: 'crm_router', password, poolSize: int(env.CRM_DB_ROUTER_POOL, 2) },
      eraser: { user: 'crm_eraser', password, poolSize: int(env.CRM_DB_ERASER_POOL, 1) },
      connector: { user: 'crm_connector', password, poolSize: int(env.CRM_DB_CONNECTOR_POOL, 1) },
      deleter: { user: 'crm_deleter', password, poolSize: int(env.CRM_DB_DELETER_POOL, 1) },
    },
  };
}
