// What the role and database bootstrap may do, decided before it opens a connection (M12-29). It gives every database role its
// password, so a guess here can put a password that stands in this repository on a real database.
// "Development" must be said with NODE_ENV, as in src/platform/config: unset is not development. A refusal names the setting
// and never shows a value.
import { isDevelopmentEnv, isProductionEnv } from '../../src/platform/config/index.ts';
import { assertLocalDatabase } from '../dev/seed-guard.ts';

/** In .env.docker.example and compose.yaml. */
const DEVELOPMENT_PASSWORD = 'dev-only-not-secret';
/** In .github/workflows/ci.yml, which does not set NODE_ENV: refused in production only. */
const CI_PASSWORD = 'ci-only-not-secret';

export class BootstrapRefused extends Error {}

export interface BootstrapSettings {
  rootUrl: string;
  /** every role but crm_identity_remover */
  password: string;
  identityRemoverPassword: string;
  database: string;
  /** development and CI only: production has no shadow database */
  shadowDatabase: string | undefined;
}

function isLocal(rootUrl: string, env: NodeJS.ProcessEnv): boolean {
  try {
    assertLocalDatabase(rootUrl);
    // an address without a host: the database package takes PGHOST
    if (env.PGHOST) assertLocalDatabase(`postgres:///?host=${encodeURIComponent(env.PGHOST)}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * The settings of one run, or a BootstrapRefused. `developmentCommand`: the caller is itself a development command (setup:dev),
 * which counts as saying it for a database on this machine, never for another host.
 */
export function bootstrapSettings(
  env: NodeJS.ProcessEnv = process.env,
  o: { developmentCommand?: boolean } = {},
): BootstrapSettings {
  const production = isProductionEnv(env);
  if (production && o.developmentCommand)
    throw new BootstrapRefused('NODE_ENV is production: this command is for development only');
  if (env.NODE_ENV && !production && !isDevelopmentEnv(env))
    throw new BootstrapRefused('NODE_ENV must be production, development or test');

  if (production && !env.ROOT_DATABASE_URL)
    throw new BootstrapRefused('ROOT_DATABASE_URL must be set in production');
  const rootUrl = env.ROOT_DATABASE_URL || 'postgres://postgres@localhost:54318/postgres?host=/tmp';
  if (!/^postgres(ql)?:\/\//.test(rootUrl) || !URL.canParse(rootUrl))
    throw new BootstrapRefused('ROOT_DATABASE_URL must be a postgres:// address');
  // `test` is set by the test runner without anybody saying it, so it does not open another host either
  if (!production && env.NODE_ENV !== 'development' && !isLocal(rootUrl, env))
    throw new BootstrapRefused(
      'NODE_ENV must be set: ROOT_DATABASE_URL names a database that is not on this machine',
    );

  const development = isDevelopmentEnv(env) || o.developmentCommand === true;
  const checked = (name: string, fallback?: string): string => {
    const value = env[name] || fallback;
    if (value === undefined) throw new BootstrapRefused(`${name} must be set outside development`);
    if ((!development && value === DEVELOPMENT_PASSWORD) || (production && value === CI_PASSWORD))
      throw new BootstrapRefused(
        `${name} must not be a password from this repository outside development (NODE_ENV)`,
      );
    // other characters are rewritten differently by different database clients
    if (!/^[\x21-\x7e]+$/.test(value))
      throw new BootstrapRefused(`${name} may hold only ASCII letters, digits and signs, no space`);
    return value;
  };
  const password = checked('CRM_DB_PASSWORD', development ? DEVELOPMENT_PASSWORD : undefined);
  const identityRemoverPassword = checked(
    'CRM_DB_IDENTITY_REMOVER_PASSWORD',
    production ? undefined : password,
  );
  if (production && identityRemoverPassword === password)
    throw new BootstrapRefused('CRM_DB_IDENTITY_REMOVER_PASSWORD must differ from CRM_DB_PASSWORD');

  if (production && !env.CRM_DB_NAME) throw new BootstrapRefused('CRM_DB_NAME must be set in production');
  return {
    rootUrl,
    password,
    identityRemoverPassword,
    database: env.CRM_DB_NAME || 'crm_dev',
    shadowDatabase: production ? undefined : env.CRM_SHADOW_DB_NAME || 'crm_shadow',
  };
}
