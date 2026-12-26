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
  /** every role but crm_owner and crm_identity_remover */
  password: string;
  /** crm_owner, the owner of every table: never given to the API or the worker. Outside production CRM_DB_PASSWORD stands in */
  ownerPassword: string;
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

function databaseName(setting: string, value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value))
    throw new BootstrapRefused(`${setting} may hold only a-z, 0-9 and _, no digit first, at most 63 signs`);
  return value;
}

/**
 * The settings of one run, or a BootstrapRefused. `developmentCommand`: the caller is itself a development command (setup:dev,
 * the test setup), which counts as saying it for a database on this machine, never for another host. A tunnel to a real database
 * looks like this machine and cannot be told apart: only NODE_ENV=production protects there.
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
      'NODE_ENV must be production or development: ROOT_DATABASE_URL names a database that is not on this machine',
    );

  const development = env.NODE_ENV === 'development' || o.developmentCommand === true;
  const help = production
    ? ''
    : '; on your own machine run "npm run setup:dev", or put NODE_ENV=development in front';
  const checked = (name: string, fallback?: string): string => {
    const value = env[name] || fallback;
    if (value === undefined) throw new BootstrapRefused(`${name} must be set outside development${help}`);
    if ((!development && value === DEVELOPMENT_PASSWORD) || (production && value === CI_PASSWORD))
      throw new BootstrapRefused(
        `${name} must not be a password from this repository outside development${help}`,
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
  const database = databaseName('CRM_DB_NAME', env.CRM_DB_NAME || 'crm_dev');
  const shadowDatabase = production
    ? undefined
    : databaseName('CRM_SHADOW_DB_NAME', env.CRM_SHADOW_DB_NAME || 'crm_shadow');
  if (database === shadowDatabase)
    throw new BootstrapRefused('CRM_DB_NAME and CRM_SHADOW_DB_NAME must differ');

  // the owner can switch row level security off: a process that knows the application's password must not become it.
  // Its own password in production and for every database that is not on this machine, even under NODE_ENV=development
  const ownOwner = production || !isLocal(rootUrl, env);
  if (ownOwner && !env.CRM_DB_OWNER_PASSWORD)
    throw new BootstrapRefused(
      'CRM_DB_OWNER_PASSWORD must be set in production and for a database that is not on this machine',
    );
  const ownerPassword = checked('CRM_DB_OWNER_PASSWORD', password);
  if (ownOwner && (ownerPassword === password || ownerPassword === identityRemoverPassword))
    throw new BootstrapRefused(
      'CRM_DB_OWNER_PASSWORD must differ from CRM_DB_PASSWORD and CRM_DB_IDENTITY_REMOVER_PASSWORD',
    );
  return {
    rootUrl,
    password,
    ownerPassword,
    identityRemoverPassword,
    database,
    shadowDatabase,
  };
}
