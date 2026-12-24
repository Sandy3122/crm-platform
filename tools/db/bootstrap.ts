// Cluster bootstrap for local development and CI (PADR-003, PADR-019, PADR-021, PADR-045).
// Runs as a superuser. The master user of RDS is none and is expected to be stopped half-way: open, see "Not solved" in
// docs/build/TASKS-M12.md, M12-29. The application never connects as a superuser, the owner or an rds_superuser member.
//
//   NODE_ENV=development node tools/db/bootstrap.ts    the roles, crm_dev and crm_shadow (`npm run setup:dev` does more)
//   NODE_ENV=production  node tools/db/bootstrap.ts    the roles and the database CRM_DB_NAME; every setting must be given
// Refused before anything is changed: see settings.ts.
//   ROOT_DATABASE_URL=postgres://postgres@/postgres?host=/tmp&port=54318
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import pg from 'pg';
import { EnvFileRefused, loadLocalEnv } from '../env.ts';
import { BootstrapRefused, type BootstrapSettings, bootstrapSettings } from './settings.ts';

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
 * What the server stores for a password (SCRAM-SHA-256, RFC 5803), made here: the statement never carries the password itself, so
 * it cannot stand in the server's log. ASCII passwords only (checked in settings.ts).
 */
function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, 'sha256');
  const hmac = (text: string) => createHmac('sha256', salted).update(text).digest();
  const stored = createHash('sha256').update(hmac('Client Key')).digest('base64');
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:${hmac('Server Key').toString('base64')}`;
}

/** Only with settings from `bootstrapSettings`, which refuses unsafe ones (M12-29). */
export async function bootstrapRoles(s: BootstrapSettings): Promise<void> {
  const c = new pg.Client({ connectionString: s.rootUrl });
  await c.connect();
  try {
    for (const r of ROLES) {
      const exists = await c.query('select 1 from pg_roles where rolname = $1', [r.name]);
      const verb = exists.rowCount ? 'alter' : 'create';
      // password only for local/CI TCP connections; RDS uses Secrets Manager or IAM authentication
      // M12-09: crm_identity_remover has its own, so a process that knows the password of the others cannot become it
      const password = r.name === 'crm_identity_remover' ? s.identityRemoverPassword : s.password;
      await c.query(
        `${verb} role ${r.name} with ${r.attrs} password ${pg.escapeLiteral(scramVerifier(password))}`,
      );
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
// Safe to repeat on a database in use: an extension that is there is left alone, and the rights change only the database's and the
// schema's own row. No migration may grant anything to PUBLIC on either: the next bootstrap takes it away.
export async function prepareDatabase(rootUrl: string, name: string): Promise<void> {
  const url = new URL(rootUrl);
  url.pathname = `/${encodeURIComponent(name)}`;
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

const FOREIGN_OWNER =
  'CRM_DB_NAME or CRM_SHADOW_DB_NAME names a database that does not belong to crm_owner; give another name, or, if it is the right one and still empty, make crm_owner its owner (ALTER DATABASE ... OWNER TO crm_owner) and run this again';

async function hasForeignOwner(c: pg.Client, names: string[]): Promise<boolean> {
  const r = await c.query(
    "select 1 from pg_database where datname = any($1) and pg_get_userbyid(datdba) <> 'crm_owner'",
    [names],
  );
  return r.rows.length > 0;
}

/** Before the roles are touched (M12-29-F1): a database somebody else made is not ours to set up. */
export async function refuseForeignDatabases(s: BootstrapSettings): Promise<void> {
  const c = new pg.Client({ connectionString: s.rootUrl });
  await c.connect();
  try {
    const names = [s.database, s.shadowDatabase].filter((n) => n !== undefined);
    if (await hasForeignOwner(c, names)) throw new BootstrapRefused(FOREIGN_OWNER);
  } finally {
    await c.end();
  }
}

/**
 * Creates the database if it does not exist, and sets it up in both cases, so a run that stopped half-way is finished by the next.
 * Never drops: "already exists" is the server's answer, not an earlier look. True when it was created.
 */
export async function ensureDatabase(rootUrl: string, name: string): Promise<boolean> {
  let created = true;
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    await c.query(`create database ${pg.escapeIdentifier(name)} owner crm_owner`);
  } catch (e) {
    if ((e as { code?: string }).code !== '42P04') throw e;
    created = false;
    if (await hasForeignOwner(c, [name])) throw new Error(FOREIGN_OWNER);
  } finally {
    await c.end();
  }
  await prepareDatabase(rootUrl, name);
  return created;
}

/** Never the error object itself: it can carry the address, with its password. A refused connection has no message, only a code. */
function reason(e: unknown): string {
  return (e as Error | undefined)?.message || (e as { code?: string } | undefined)?.code || 'unknown error';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    loadLocalEnv();
    const s = bootstrapSettings();
    await refuseForeignDatabases(s);
    await bootstrapRoles(s);
    for (const name of [s.database, s.shadowDatabase]) {
      if (name === undefined) continue;
      const created = await ensureDatabase(s.rootUrl, name);
      console.log(`bootstrap: ${name} ${created ? 'created' : 'kept'}`);
    }
    console.log('bootstrap: roles ready');
  } catch (e) {
    console.error(
      e instanceof BootstrapRefused || e instanceof EnvFileRefused
        ? `bootstrap: refused, nothing was changed: ${e.message}`
        : `bootstrap: stopped: ${reason(e)} (some roles may already be changed; the command can be run again)`,
    );
    process.exitCode = 1;
  }
}
