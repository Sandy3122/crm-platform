// Cluster bootstrap for local development and CI (PADR-003, PADR-019, PADR-021, PADR-045).
// Runs as a superuser. On RDS the same statements run once from infrastructure code as the master
// user; the application never connects as a superuser, the owner or an rds_superuser member.
//
//   node tools/db/bootstrap.ts            create roles and the development databases
//   ROOT_DATABASE_URL=postgres://postgres@/postgres?host=/tmp&port=54318
import pg from 'pg';
import { loadLocalEnv } from '../env.ts';

const ROLES = [
  // owner/migration role: owns every table; used only by migrations and audited tooling
  { name: 'crm_owner', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // API and workers: owns nothing, no BYPASSRLS, cannot alter tables or policies
  { name: 'crm_app', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // cross-tenant discovery: scheduling columns and claim columns only
  { name: 'crm_dispatcher', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // inbound router: reads the routing table only (PADR-045)
  { name: 'crm_router', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // provisioning: creates tenants, cannot read tenant data (PADR-021)
  { name: 'crm_provisioner', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // erasure (PADR-029, M1-09, owner-approved 2026-11-06): deletes the consent records and contact points of an
  // erased person, which crm_app may never delete; under RLS, only the columns the catalog check allows
  { name: 'crm_eraser', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // connection setup (PADR-081, M4-03; owner-approved 2026-11-21): the only role that may write the routing table and
  // the messaging connection; used only by the connect-WhatsApp command, inside the tenant's own context
  { name: 'crm_connector', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // tenant deletion (PADR-031 step 5, M11-14; owner-authorised 2026-12-22): deletes the rows of one offboarded tenant,
  // under RLS inside that tenant's context; DELETE only (no reads of tenant columns), never the kept invoice records.
  // Used only by the offboarding tool (src/platform/tenancy/offboarding.ts)
  { name: 'crm_deleter', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
  // unused sign-ins (M12-09; the owner decided on 2026-12-22 to build it, and was shown these lines before the merge):
  // deletes a sign-in identity and its links to a deleted clinic, nothing else; reads ids and the issuer, never an address. Used only by src/platform/tenancy/unused-identities.ts
  { name: 'crm_identity_remover', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls' },
] as const;

/**
 * M12-09: crm_identity_remover has a password of its own (CRM_DB_IDENTITY_REMOVER_PASSWORD), so a process that knows the
 * password of the other roles cannot become it. Refused in production when it is missing or the same; elsewhere the usual one.
 */
function identityRemoverPassword(password: string, env: NodeJS.ProcessEnv = process.env): string {
  const own = env.CRM_DB_IDENTITY_REMOVER_PASSWORD || undefined;
  if (env.NODE_ENV === 'production' && (own === undefined || own === password))
    throw new Error(
      'CRM_DB_IDENTITY_REMOVER_PASSWORD must be set, and differ from CRM_DB_PASSWORD, in production',
    );
  return own ?? password;
}

export async function bootstrapRoles(rootUrl: string, password: string): Promise<void> {
  const removerPassword = identityRemoverPassword(password);
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    for (const r of ROLES) {
      const exists = await c.query('select 1 from pg_roles where rolname = $1', [r.name]);
      const verb = exists.rowCount ? 'alter' : 'create';
      // password only for local/CI TCP connections; RDS uses Secrets Manager or IAM authentication
      const own = r.name === 'crm_identity_remover' ? removerPassword : password;
      await c.query(`${verb} role ${r.name} with ${r.attrs} password ${pg.escapeLiteral(own)}`);
    }
  } finally {
    await c.end();
  }
}

export async function createDatabase(rootUrl: string, name: string, template?: string): Promise<void> {
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    const id = pg.escapeIdentifier(name);
    await c.query(`drop database if exists ${id} with (force)`);
    await c.query(
      `create database ${id} owner crm_owner ${template ? `template ${pg.escapeIdentifier(template)}` : ''}`,
    );
    if (!template) await prepareDatabase(rootUrl, name);
  } finally {
    await c.end();
  }
}

// Extensions are created by the superuser (on RDS: rds_superuser); only the PADR-055 C list.
export async function prepareDatabase(rootUrl: string, name: string): Promise<void> {
  const url = new URL(rootUrl);
  url.pathname = `/${name}`;
  const c = new pg.Client({ connectionString: url.toString() });
  await c.connect();
  try {
    // PostgreSQL 18 only (05f §7.1 #16): uuidv7() is built in, so there is no stand-in to install.
    const ver = await c.query("select current_setting('server_version_num')::int as v");
    if (ver.rows[0].v < 180000)
      throw new Error(`this project needs PostgreSQL 18 or later (found ${ver.rows[0].v})`);
    for (const ext of ['pg_trgm', 'unaccent', 'btree_gin', 'btree_gist', 'pgcrypto']) {
      await c.query(`create extension if not exists ${ext}`);
    }
    const db = pg.escapeIdentifier(name);
    await c.query(`revoke all on database ${db} from public`);
    await c.query(
      `grant connect on database ${db} to crm_app, crm_dispatcher, crm_router, crm_provisioner, crm_eraser, crm_connector, crm_deleter, crm_identity_remover`,
    );
    await c.query('revoke all on schema public from public');
  } finally {
    await c.end();
  }
}

/** Create the database only if it does not exist (never drops). */
export async function ensureDatabase(rootUrl: string, name: string): Promise<boolean> {
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    const exists = (await c.query('select 1 from pg_database where datname = $1', [name])).rowCount;
    if (exists) return false;
  } finally {
    await c.end();
  }
  await createDatabase(rootUrl, name);
  return true;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  loadLocalEnv();
  const root = process.env.ROOT_DATABASE_URL ?? 'postgres://postgres@localhost:54318/postgres?host=/tmp';
  const password = process.env.CRM_DB_PASSWORD ?? 'dev-only-not-secret';
  await bootstrapRoles(root, password);
  for (const name of ['crm_dev', 'crm_shadow']) {
    const created = await ensureDatabase(root, name);
    console.log(`bootstrap: ${name} ${created ? 'created' : 'kept'}`);
  }
  console.log('bootstrap: roles ready');
}
