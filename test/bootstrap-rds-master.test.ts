// M12-29-F2: the role and database bootstrap run by a master user without SUPERUSER, as on Amazon RDS for PostgreSQL 18
// (rds_superuser: CREATEROLE and CREATEDB, no SUPERUSER, no BYPASSRLS). The real program, as an operator starts it.
//
// The shared test server is used without harming the other tests: the stand-in master and both databases are this file's own,
// and the nine roles keep the password every test uses. The roles already exist here, so the stand-in gets what PostgreSQL 16
// and later gives a user that made a role itself: ADMIN on it, without INHERIT and without SET (createrole_self_grant empty).
// Making the roles from nothing as such a user was tried on 2026-12-26 in a throwaway postgres:18 container (see the task file,
// M12-29-F2). Only a real RDS can show what its own roles add.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkCatalog } from '../tools/checks/db-catalog.ts';
import { ensureDatabase } from '../tools/db/bootstrap.ts';
import { DB_PASSWORD, ROOT_DATABASE_URL, TEMPLATE_DB, urlFor } from './support/env.ts';

const ROLES = [
  'crm_owner',
  'crm_app',
  'crm_dispatcher',
  'crm_router',
  'crm_provisioner',
  'crm_eraser',
  'crm_connector',
  'crm_deleter',
  'crm_identity_remover',
];
const suffix = randomBytes(4).toString('hex');
const MASTER = `m1229f2_master_${suffix}`;
/** the made-up master user's login, new for every run */
const LOGIN = [MASTER, randomBytes(12).toString('hex')] as const;
const DB = `crm_m1229f2_${suffix}`;
const SHADOW = `crm_m1229f2_shadow_${suffix}`;
let root: pg.Client;

/** the address of the test cluster, with the made-up master user in place of the superuser */
const masterUrl = (): string => ROOT_DATABASE_URL.replace(/\/\/[^@]*@/, () => `//${LOGIN.join(':')}@`);

/** The program with exactly these settings: development, so the nine roles keep the password the other tests use. */
function bootstrap(): { output: string; status: number | null } {
  const run = spawnSync(process.execPath, ['tools/db/bootstrap.ts'], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'development',
      ROOT_DATABASE_URL: masterUrl(),
      CRM_DB_PASSWORD: DB_PASSWORD,
      ...(process.env.CRM_DB_IDENTITY_REMOVER_PASSWORD
        ? { CRM_DB_IDENTITY_REMOVER_PASSWORD: process.env.CRM_DB_IDENTITY_REMOVER_PASSWORD }
        : {}),
      CRM_DB_NAME: DB,
      CRM_SHADOW_DB_NAME: SHADOW,
    },
  });
  return { output: `${run.stdout}${run.stderr}`, status: run.status };
}

/** Each right on the database and on the schema public, as (grantor, grantee, right): to compare with a superuser's database. */
async function rights(database: string): Promise<string[]> {
  const db = new URL(ROOT_DATABASE_URL);
  db.pathname = `/${database}`;
  const c = new pg.Client({ connectionString: db.toString() });
  await c.connect();
  try {
    const r = await c.query<{ r: string }>(
      `select 'database ' || pg_get_userbyid(a.grantor) || ' ' || coalesce(nullif(pg_get_userbyid(a.grantee), '-'), 'public')
              || ' ' || a.privilege_type as r
         from pg_database d, aclexplode(d.datacl) a where d.datname = current_database()
       union all
       select 'schema ' || pg_get_userbyid(a.grantor) || ' ' || coalesce(nullif(pg_get_userbyid(a.grantee), '-'), 'public')
              || ' ' || a.privilege_type
         from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = 'public'
       union all
       select 'extension ' || extname from pg_extension
       union all
       select 'owner ' || pg_get_userbyid(datdba) from pg_database where datname = current_database()
       order by 1`,
    );
    return r.rows.map((x) => x.r);
  } finally {
    await c.end();
  }
}

/** One migration as graphile-migrate runs it (as test/support/global-setup.ts does). */
async function apply(owner: pg.Client, text: string): Promise<void> {
  if (/^--! no-transaction\s*$/m.test(text)) {
    await owner.query(text);
    return;
  }
  await owner.query('begin');
  await owner.query(text);
  await owner.query('commit');
}

/** The stand-in and its databases, also those a killed earlier run of this file left (review L3). */
async function removeMaster(name: string): Promise<void> {
  const own = name.slice('m1229f2_master_'.length);
  for (const db of [`crm_m1229f2_${own}`, `crm_m1229f2_shadow_${own}`, `crm_m1229f2_mine_${own}`])
    await root.query(`drop database if exists ${pg.escapeIdentifier(db)} with (force)`);
  const id = pg.escapeIdentifier(name);
  await root.query(`revoke crm_owner from ${id} granted by ${id}`);
  await root.query(`drop owned by ${id}`);
  await root.query(`drop role if exists ${id}`);
}
/** How the stand-in is a member of crm_owner: one row per grant. */
const ownerMembership = async () =>
  (
    await root.query(
      `select pg_get_userbyid(grantor) = $1 as by_itself, admin_option, inherit_option, set_option
         from pg_auth_members where roleid = 'crm_owner'::regrole and member = $1::regrole order by 1`,
      [MASTER],
    )
  ).rows;
const ONLY_ADMIN = [{ by_itself: false, admin_option: true, inherit_option: false, set_option: false }];

beforeAll(async () => {
  root = new pg.Client({ connectionString: ROOT_DATABASE_URL });
  await root.connect();
  const left = await root.query<{ name: string }>(
    `select rolname as name from pg_roles r where rolname like 'm1229f2\\_master\\_%'
        and not exists (select 1 from pg_stat_activity a where a.usename = r.rolname)`,
  );
  for (const { name } of left.rows) await removeMaster(name);
  await root.query(
    `create role ${MASTER} login nosuperuser createrole createdb password ${pg.escapeLiteral(LOGIN[1])}`,
  );
  for (const role of ROLES)
    await root.query(`grant ${role} to ${MASTER} with admin true, inherit false, set false`);
});

afterAll(async () => {
  await removeMaster(MASTER);
  await root.end();
});

describe('the bootstrap run by a master user without SUPERUSER (RDS)', () => {
  it('makes and sets up both databases, twice, and the rights end as a superuser leaves them', async () => {
    const first = bootstrap();
    expect(first.output).toBe(
      `bootstrap: ${DB} created\nbootstrap: ${SHADOW} created\nbootstrap: roles ready\n`,
    );
    expect(first.status).toBe(0);
    const second = bootstrap();
    expect(second.output).toBe(`bootstrap: ${DB} kept\nbootstrap: ${SHADOW} kept\nbootstrap: roles ready\n`);
    expect(second.status).toBe(0);
    for (const run of [first, second]) expect(run.output).not.toContain(LOGIN[1]);

    const owners = await root.query(
      'select pg_get_userbyid(datdba) as owner from pg_database where datname = any($1)',
      [[DB, SHADOW]],
    );
    expect(owners.rows).toEqual([{ owner: 'crm_owner' }, { owner: 'crm_owner' }]);

    // no role of ours has more than LOGIN; the master keeps only the ADMIN it had, the membership for the run is gone
    const roles = await root.query(
      `select rolname from pg_roles where rolname = any($1)
          and (rolsuper or rolbypassrls or rolreplication or rolcreatedb or rolcreaterole or not rolcanlogin)`,
      [ROLES],
    );
    expect(roles.rows).toEqual([]);
    const memberships = await root.query(
      `select pg_get_userbyid(roleid) as role, admin_option, inherit_option, set_option
         from pg_auth_members where member = $1::regrole order by 1`,
      [MASTER],
    );
    expect(memberships.rows).toEqual(
      [...ROLES]
        .sort()
        .map((role) => ({ role, admin_option: true, inherit_option: false, set_option: false })),
    );
    const ofOurs = await root.query(
      'select 1 from pg_auth_members where member = any(select oid from pg_roles where rolname = any($1))',
      [ROLES],
    );
    expect(ofOurs.rowCount, 'a role of ours is a member of another').toBe(0);

    // the application signs in to it, the migrations run on it, and the catalog check passes on the result
    const app = new pg.Client({ connectionString: urlFor(DB, 'crm_app') });
    await app.connect();
    expect((await app.query('select current_user as u')).rows[0].u).toBe('crm_app');
    await app.end();
    const dir = new URL('../migrations/', import.meta.url);
    const owner = new pg.Client({ connectionString: urlFor(DB, 'crm_owner') });
    await owner.connect();
    try {
      for (const f of readdirSync(new URL('committed/', dir))
        .filter((x) => x.endsWith('.sql'))
        .sort())
        await apply(owner, readFileSync(new URL(`committed/${f}`, dir), 'utf8'));
      const current = readFileSync(new URL('current.sql', dir), 'utf8');
      if (current.replace(/--.*$/gm, '').trim()) await apply(owner, current);
    } finally {
      await owner.end();
    }
    expect(await checkCatalog(urlFor(DB, 'postgres'))).toEqual([]);
    // the same rights, extensions and owner as the template, which a superuser set up and migrated (test/support/global-setup.ts)
    const superusers = await rights(TEMPLATE_DB);
    expect(await rights(DB)).toEqual(superusers);

    // and once more on the database in use: kept, the rights unchanged
    const third = bootstrap();
    expect(third.output).toContain(`bootstrap: ${DB} kept\n`);
    expect(third.status).toBe(0);
    expect(await rights(DB)).toEqual(superusers);
    expect(await checkCatalog(urlFor(DB, 'postgres'))).toEqual([]);
  }, 180_000);

  it('a step that fails still takes the membership away, and the error of the step is the one seen', async () => {
    // a database of the stand-in itself, not of crm_owner: the owner step stops on it
    await root.query(`create database crm_m1229f2_mine_${suffix} owner ${MASTER}`);
    await expect(ensureDatabase(masterUrl(), `crm_m1229f2_mine_${suffix}`)).rejects.toThrow(
      /does not belong to crm_owner/,
    );
    expect(await ownerMembership()).toEqual(ONLY_ADMIN);
  });

  it('a killed run left the membership: the next run takes it away first and ends well', async () => {
    const master = new pg.Client({ connectionString: masterUrl() });
    await master.connect();
    await master.query('grant crm_owner to current_user with inherit true, set true'); // as asOwner does, then killed
    await master.end();
    expect((await ownerMembership()).length).toBe(2);
    const run = bootstrap();
    expect(run.output).toContain('bootstrap: roles ready\n');
    expect(run.status).toBe(0);
    expect(await ownerMembership()).toEqual(ONLY_ADMIN);
  }, 60_000);

  it('a membership with SET or INHERIT the run cannot take away: it stops, and says what to do', async () => {
    await root.query(`grant crm_owner to ${MASTER} with set true`); // somebody else's grant (here: the superuser's)
    try {
      const run = bootstrap();
      expect(run.output).toMatch(
        /^bootstrap: stopped: the user that runs the bootstrap is still a member of crm_owner with SET or INHERIT; an administrator must take that away/m,
      );
      expect(run.output).not.toContain(LOGIN[1]);
      expect(run.status).toBe(1);
    } finally {
      await root.query(`grant crm_owner to ${MASTER} with set false`);
    }
    expect(await ownerMembership()).toEqual(ONLY_ADMIN);
  }, 60_000);
});
