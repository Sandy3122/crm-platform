// The only place that reads the environment (repo rule). Everything else receives a Config.

export interface DbRoleConfig {
  user: string;
  password: string | undefined;
  poolSize: number;
}

export interface Config {
  db: {
    host: string;
    port: number;
    database: string;
    statementTimeoutMs: number;
    app: DbRoleConfig;
    dispatcher: DbRoleConfig;
    provisioner: DbRoleConfig;
  };
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`invalid integer configuration value: ${value}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const password = env.CRM_DB_PASSWORD;
  return {
    db: {
      host: env.CRM_DB_HOST ?? 'localhost',
      port: int(env.CRM_DB_PORT, 5432),
      database: env.CRM_DB_NAME ?? 'crm_dev',
      statementTimeoutMs: int(env.CRM_DB_STATEMENT_TIMEOUT_MS, 5000),
      app: { user: 'crm_app', password, poolSize: int(env.CRM_DB_APP_POOL, 10) },
      dispatcher: { user: 'crm_dispatcher', password, poolSize: int(env.CRM_DB_DISPATCHER_POOL, 2) },
      provisioner: { user: 'crm_provisioner', password, poolSize: int(env.CRM_DB_PROVISIONER_POOL, 1) },
    },
  };
}
