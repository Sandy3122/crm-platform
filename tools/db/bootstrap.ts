// Cluster bootstrap for local development and CI (PADR-003, PADR-019, PADR-021, PADR-045).
// Runs as a superuser, or as a master user without SUPERUSER as on Amazon RDS (rds_superuser: CREATEROLE and CREATEDB only;
// M12-29-F2). The application never connects as a superuser, the owner or an rds_superuser member.
//
//   NODE_ENV=development node tools/db/bootstrap.ts    the roles, crm_dev and crm_shadow (`npm run setup:dev` does more)
//   NODE_ENV=production  node tools/db/bootstrap.ts    the roles and the database CRM_DB_NAME; every setting must be given
// Refused before anything is changed: see settings.ts.
//   ROOT_DATABASE_URL=postgres://postgres@/postgres?host=/tmp&port=54318
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import pg from 'pg';
import { EnvFileRefused, loadLocalEnv } from '../env.ts';
import { BootstrapRefused, type BootstrapSettings, bootstrapSettings } from './settings.ts';

/** Which password a role gets: the owner and the identity remover each have one of their own, the others share one. */
type Secret = 'owner' | 'identityRemover' | 'application';
export interface Role {
  name: string;
  attrs: string;
  secret: Secret;
}

const ROLES: readonly Role[] = [
  // owner/migration role: owns every table; used only by migrations and audited tooling. Its own password
  // (CRM_DB_OWNER_PASSWORD), so a process that knows the application's cannot log in as the owner and switch RLS off
  { name: 'crm_owner', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls', secret: 'owner' },
  // API and workers: owns nothing, no BYPASSRLS, cannot alter tables or policies
  { name: 'crm_app', attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls', secret: 'application' },
  // cross-tenant discovery: scheduling columns and claim columns only
  {
    name: 'crm_dispatcher',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'application',
  },
  // inbound router: reads the routing table only (PADR-045)
  {
    name: 'crm_router',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'application',
  },
  // provisioning: creates tenants, cannot read tenant data (PADR-021)
  {
    name: 'crm_provisioner',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'application',
  },
  // erasure (PADR-029, M1-09, owner-approved 2026-11-06): deletes the consent records and contact points of an
  // erased person, which crm_app may never delete; under RLS, only the columns the catalog check allows
  {
    name: 'crm_eraser',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'application',
  },
  // connection setup (PADR-081, M4-03; owner-approved 2026-11-21): the only role that may write the routing table and
  // the messaging connection; used only by the connect-WhatsApp command, inside the tenant's own context
  {
    name: 'crm_connector',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'application',
  },
  // tenant deletion (PADR-031 step 5, M11-14; owner-authorised 2026-12-22): deletes the rows of one offboarded tenant,
  // under RLS inside that tenant's context; DELETE only (no reads of tenant columns), never the kept invoice records.
  // Used only by the offboarding tool (src/platform/tenancy/offboarding.ts)
  {
    name: 'crm_deleter',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'application',
  },
  // unused sign-ins (M12-09; the owner decided on 2026-12-22 to build it, and was shown these lines before the merge):
  // deletes a sign-in identity and its links to a deleted clinic, nothing else; reads ids and the issuer, never an address. Used only by src/platform/tenancy/unused-identities.ts
  {
    name: 'crm_identity_remover',
    attrs: 'login nosuperuser nocreatedb nocreaterole nobypassrls',
    secret: 'identityRemover',
  },
];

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

async function isSuperuser(c: pg.Client): Promise<boolean> {
  const r = await c.query<{ s: boolean }>('select rolsuper as s from pg_roles where rolname = current_user');
  return r.rows[0]?.s === true;
}

/**
 * The attributes said for one role. M12-29-F2: only a superuser may name SUPERUSER, BYPASSRLS or REPLICATION in ALTER ROLE, even
 * to switch them off, so a master user without it leaves them out there. A role it made cannot have them (nobody without
 * SUPERUSER can give them), and `checkRoleAttributes` proves it after every run.
 */
function attributes(r: Role, superuser: boolean, exists: boolean): string {
  if (superuser || !exists) return `${r.attrs} noreplication`;
  return r.attrs
    .split(' ')
    .filter((a) => a !== 'nosuperuser' && a !== 'nobypassrls')
    .join(' ');
}

/** After every run, whoever ran it: no role of ours may have more than LOGIN. Names roles, never a password. */
async function checkRoleAttributes(c: pg.Client, roles: readonly Role[]): Promise<void> {
  const r = await c.query<{ name: string }>(
    `select rolname as name from pg_roles where rolname = any($1)
        and (rolsuper or rolbypassrls or rolreplication or rolcreatedb or rolcreaterole or not rolcanlogin) order by 1`,
    [roles.map((x) => x.name)],
  );
  if (r.rows.length > 0)
    throw new Error(
      `${r.rows.map((x) => x.name).join(', ')}: SUPERUSER, BYPASSRLS, REPLICATION, CREATEDB or CREATEROLE, or no LOGIN; only a superuser can take that away`,
    );
}

/** The password of one role, from the settings of this run. */
function passwordOf(r: Role, s: BootstrapSettings): string {
  if (r.secret === 'owner') return s.ownerPassword;
  if (r.secret === 'identityRemover') return s.identityRemoverPassword;
  return s.password;
}

/**
 * Only with settings from `bootstrapSettings`, which refuses unsafe ones (M12-29). `roles`: the nine roles; a test passes stand-ins
 * of its own, so the shared test server keeps the passwords every other test uses.
 */
export async function bootstrapRoles(s: BootstrapSettings, roles: readonly Role[] = ROLES): Promise<void> {
  const c = new pg.Client({ connectionString: s.rootUrl });
  await c.connect();
  try {
    const superuser = await isSuperuser(c);
    // M12-29-F2 (PostgreSQL 16 and later): a role made by a user without SUPERUSER gives that user ADMIN on it, so later runs
    // may change it; SET and INHERIT come only for one step (`asOwner`), whatever the server's parameter group says
    if (!superuser) {
      await c.query("set createrole_self_grant = ''");
      // a run that was killed during its owner step left this user a member of crm_owner: taken away first (review M1)
      if ((await c.query("select 1 from pg_roles where rolname = 'crm_owner'")).rowCount === 1)
        await takeOwnerMembershipAway(c);
    }
    for (const r of roles) {
      const exists = (await c.query('select 1 from pg_roles where rolname = $1', [r.name])).rowCount === 1;
      const verb = exists ? 'alter' : 'create';
      // password only for local/CI TCP connections; RDS uses Secrets Manager or IAM authentication
      // M12-09: crm_identity_remover has its own, so a process that knows the password of the others cannot become it;
      // M15: so has crm_owner (passwordOf)
      await c.query(
        `${verb} role ${pg.escapeIdentifier(r.name)} with ${attributes(r, superuser, exists)} password ${pg.escapeLiteral(scramVerifier(passwordOf(r, s)))}`,
      );
    }
    await checkRoleAttributes(c, roles);
  } finally {
    await c.end();
  }
}

/**
 * M12-29-F2. A master user without SUPERUSER (Amazon RDS) may make a database owned by crm_owner, connect to it and set it up
 * only as a member of crm_owner (PostgreSQL 16 and later: SET to name it the owner, INHERIT to act as the owner). It holds
 * ADMIN on the role because it made it, so it gives itself the membership for this step and takes it away at the end, also
 * when the step fails (a run that was killed in between is cleaned up by the next one). For a superuser nothing changes.
 * crm_owner itself becomes a member of nothing, and the application roles are not touched.
 */
async function asOwner<T>(rootUrl: string, step: () => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    // two runs at once wait for each other here, so one never takes the membership away while the other still needs it;
    // the lock ends with this connection (review L2)
    await c.query("select pg_advisory_lock(hashtextextended('crm.bootstrap.owner_step', 0))");
    if (await isSuperuser(c)) return await step();
    await c.query('grant crm_owner to current_user with inherit true, set true');
    let failure: { error: unknown } | undefined;
    let result: T | undefined;
    try {
      result = await step();
    } catch (e) {
      failure = { error: e };
    }
    try {
      await takeOwnerMembershipAway(c);
    } catch (e) {
      // the first error is the one the operator sees; this one is said, and `refuseOwnerMembership` stops the run (review M1)
      console.error(`bootstrap: the membership in crm_owner could not be taken away: ${reason(e)}`);
      failure ??= { error: e };
    }
    if (failure) throw failure.error;
    return result as T;
  } finally {
    await c.end();
  }
}

/** Only the membership this user gave itself (`asOwner`); its ADMIN on the role stays, RDS cannot take that away. */
async function takeOwnerMembershipAway(c: pg.Client): Promise<void> {
  await c.query('revoke crm_owner from current_user');
}

/**
 * After the last step (review M1): the user that ran the bootstrap must not stay a member of crm_owner with SET or INHERIT, from
 * this run, a killed one or anybody else's grant. Otherwise the run fails, naming what to do and never a password.
 */
export async function refuseOwnerMembership(rootUrl: string): Promise<void> {
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    if (await isSuperuser(c)) return;
    const r = await c.query(
      `select 1 from pg_auth_members
        where roleid = 'crm_owner'::regrole and member = (select oid from pg_roles where rolname = current_user)
          and (set_option or inherit_option)`,
    );
    if (r.rows.length > 0)
      throw new Error(
        'the user that runs the bootstrap is still a member of crm_owner with SET or INHERIT; an administrator must take that away ("revoke crm_owner from <user> granted by <grantor>"), then run this again',
      );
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

// Extensions are created by the user that runs the bootstrap (a superuser, or on RDS the master user, which then owns them;
// all five are trusted extensions); only the PADR-055 C list.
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
  'CRM_DB_NAME or CRM_SHADOW_DB_NAME names a database that does not belong to crm_owner; give another name, or, if that database is empty, let an administrator remove it, and run this again: it makes the database itself';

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
export function ensureDatabase(rootUrl: string, name: string): Promise<boolean> {
  return asOwner(rootUrl, () => ensureDatabaseAsOwner(rootUrl, name));
}

async function ensureDatabaseAsOwner(rootUrl: string, name: string): Promise<boolean> {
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
    await refuseOwnerMembership(s.rootUrl);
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
