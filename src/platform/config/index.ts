// The only place that reads the environment (repo rule). Everything else receives a Config.

export interface DbRoleConfig {
  user: string;
  password: string | undefined;
  poolSize: number;
}

export interface Config {
  retention: {
    /** root of the per-tenant erasure fingerprint keys (base64, 32+ bytes); absent = erasure refuses to fingerprint */
    fingerprintRootKey: Buffer | undefined;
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
    /** load-balancer hops in front of the API whose X-Forwarded-For is believed (0 = none); sign-in limits key on the client address */
    trustProxyHops?: number;
    rateLimit: {
      copies: number;
      partnerPerMinute: number;
      clientShare: number;
      uiPerMinute: number;
      preAuthPerMinute: number;
      webhookPerMinute?: number;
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
  };
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid integer configuration value: ${value}`);
  return n;
}

function key(value: string | undefined, name: string): Buffer | undefined {
  if (value === undefined || value === '') return undefined;
  const b = Buffer.from(value, 'base64');
  if (b.length < 32) throw new Error(`${name} must be at least 32 bytes, base64`);
  return b;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const password = env.CRM_DB_PASSWORD;
  return {
    retention: { fingerprintRootKey: key(env.CRM_ERASURE_FINGERPRINT_KEY, 'CRM_ERASURE_FINGERPRINT_KEY') },
    http: {
      host: env.CRM_HTTP_HOST ?? '127.0.0.1',
      port: int(env.CRM_HTTP_PORT, 3000),
      shutdownTimeoutMs: int(env.CRM_HTTP_SHUTDOWN_TIMEOUT_MS, 25_000),
      readinessTimeoutMs: int(env.CRM_HTTP_READINESS_TIMEOUT_MS, 2000),
      idempotencyLockTimeoutMs: Math.max(50, int(env.CRM_IDEMPOTENCY_LOCK_TIMEOUT_MS, 2000)),
      trustProxyHops: int(env.CRM_HTTP_TRUST_PROXY_HOPS, 0),
      rateLimit: {
        copies: Math.max(1, int(env.CRM_API_COPIES, 1)),
        partnerPerMinute: int(env.CRM_RATE_PARTNER_PER_MINUTE, 60),
        clientShare: 0.5,
        uiPerMinute: int(env.CRM_RATE_UI_PER_MINUTE, 600),
        preAuthPerMinute: int(env.CRM_RATE_PREAUTH_PER_MINUTE, 6000),
        webhookPerMinute: int(env.CRM_RATE_WEBHOOK_PER_MINUTE, 6000),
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
    },
  };
}
