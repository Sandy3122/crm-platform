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
] as const;

export async function bootstrapRoles(rootUrl: string, password: string): Promise<void> {
  const c = new pg.Client({ connectionString: rootUrl });
  await c.connect();
  try {
    for (const r of ROLES) {
      const exists = await c.query('select 1 from pg_roles where rolname = $1', [r.name]);
      const verb = exists.rowCount ? 'alter' : 'create';
      // password only for local/CI TCP connections; RDS uses Secrets Manager or IAM authentication
      await c.query(`${verb} role ${r.name} with ${r.attrs} password ${pg.escapeLiteral(password)}`);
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
    for (const ext of ['pg_trgm', 'unaccent', 'btree_gin', 'btree_gist']) {
      await c.query(`create extension if not exists ${ext}`);
    }
    // pgcrypto: wrapped for PG 16 where gen_random_uuid is already built-in
    await c.query(
      `do $$ begin create extension if not exists pgcrypto; exception when duplicate_function then null; end $$`,
    );
    // uuidv7 polyfill for PG < 18 (built into PG 18's pg_catalog); uses only pg_catalog
    // functions (random, md5, decode) so it works even with USAGE revoked on public schema
    const ver = await c.query("select current_setting('server_version_num')::int as v");
    if (ver.rows[0].v < 180000) {
      await c.query(`
        create or replace function pg_catalog.uuidv7() returns uuid
          language plpgsql volatile as $body$
        declare ts_ms bigint; uuid_bytes bytea; rand bytea;
        begin
          ts_ms := (extract(epoch from clock_timestamp()) * 1000)::bigint;
          rand := decode(md5(random()::text || clock_timestamp()::text), 'hex')
               || decode(md5(random()::text || random()::text), 'hex');
          uuid_bytes := decode(lpad(to_hex(ts_ms), 12, '0'), 'hex') || substring(rand from 1 for 10);
          uuid_bytes := set_byte(uuid_bytes, 6, (get_byte(uuid_bytes, 6) & x'0f'::int) | x'70'::int);
          uuid_bytes := set_byte(uuid_bytes, 8, (get_byte(uuid_bytes, 8) & x'3f'::int) | x'80'::int);
          return encode(uuid_bytes, 'hex')::uuid;
        end $body$;
      `);
    }
    const db = pg.escapeIdentifier(name);
    await c.query(`revoke all on database ${db} from public`);
    await c.query(`grant connect on database ${db} to crm_app, crm_dispatcher, crm_router, crm_provisioner`);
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
