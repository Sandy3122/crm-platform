// M12-29: the role bootstrap decides what it may do before it connects. The real program, as an operator starts it.
// Not covered here: that it makes a new database, and that no password reaches the server's log (tried by hand, see the task file).
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { ensureDatabase } from '../tools/db/bootstrap.ts';
import { bootstrapSettings } from '../tools/db/settings.ts';
import { loadLocalEnv } from '../tools/env.ts';
import { createTestDb } from './support/db.ts';
import { DB_PASSWORD, ROOT_DATABASE_URL, TEMPLATE_DB, urlFor } from './support/env.ts';

const ROOT_PW = 'RootPw-Quillon-77';
const PW = 'AppPw-Quillon-78';
const OWN = 'RemoverPw-Quillon-79';
const KNOWN = 'dev-only-not-secret';
/** M15: the owner's own password, made at run time (test/bootstrap-owner-password.test.ts) */
const OWNER_PW = randomBytes(18).toString('base64url');
const LOCAL = `postgres://postgres:${ROOT_PW}@127.0.0.1:1/postgres`; // nothing listens there
const production = {
  NODE_ENV: 'production',
  ROOT_DATABASE_URL: `postgres://master:${ROOT_PW}@db.clinic.invalid:5432/postgres`,
  CRM_DB_PASSWORD: PW,
  CRM_DB_IDENTITY_REMOVER_PASSWORD: OWN,
  CRM_DB_OWNER_PASSWORD: OWNER_PW,
  CRM_DB_NAME: 'crm',
};

/** Starts the program with exactly these settings; it must refuse in one line that names the setting and shows no value. */
function expectRefused(env: Record<string, string>, names: RegExp, program = 'tools/db/bootstrap.ts'): void {
  const run = spawnSync(process.execPath, [program], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { PATH: process.env.PATH ?? '', ...env },
  });
  const output = `${run.stdout}${run.stderr}`;
  expect(output).toMatch(/^bootstrap: refused, nothing was changed: .+\n$/);
  expect(output).toMatch(names);
  expect(run.status).toBe(1);
  for (const value of [ROOT_PW, PW, OWN, OWNER_PW, KNOWN, 'clinic.invalid'])
    expect(output).not.toContain(value);
}

describe('the bootstrap', () => {
  it.each<[string, Record<string, string>, RegExp]>([
    ['production, no password', { CRM_DB_PASSWORD: '' }, /CRM_DB_PASSWORD must be set/],
    ['production, the known password', { CRM_DB_PASSWORD: KNOWN }, /CRM_DB_PASSWORD must not/],
    [
      'the known one for the remover',
      { CRM_DB_IDENTITY_REMOVER_PASSWORD: KNOWN },
      /REMOVER_PASSWORD must not/,
    ],
    ['one password for both', { CRM_DB_IDENTITY_REMOVER_PASSWORD: PW }, /REMOVER_PASSWORD must differ/],
    ['production, no database name', { CRM_DB_NAME: '' }, /CRM_DB_NAME must be set/],
    ['another host, nothing said', { NODE_ENV: '' }, /NODE_ENV must be production or development/],
    [
      'another host in PGHOST',
      { NODE_ENV: '', ROOT_DATABASE_URL: 'postgres:///x', PGHOST: 'db.clinic.invalid' },
      /NODE_ENV must be production or development/,
    ],
    ['a misspelt NODE_ENV', { NODE_ENV: 'prod' }, /NODE_ENV must be production/],
    [
      'this machine, nothing said, the known password',
      { NODE_ENV: '', ROOT_DATABASE_URL: LOCAL, CRM_DB_PASSWORD: KNOWN },
      /CRM_DB_PASSWORD must not .*npm run setup:dev/,
    ],
    [
      'the same under NODE_ENV=test',
      { NODE_ENV: 'test', ROOT_DATABASE_URL: LOCAL, CRM_DB_PASSWORD: KNOWN },
      /CRM_DB_PASSWORD must not/,
    ],
    ['a name with other signs', { CRM_DB_NAME: 'crm?host=x' }, /CRM_DB_NAME may hold only/],
    [
      'one name for both databases',
      { NODE_ENV: '', ROOT_DATABASE_URL: LOCAL, CRM_SHADOW_DB_NAME: 'crm' },
      /must differ/,
    ],
  ])('refuses: %s', (_label, change, names) => {
    expectRefused({ ...production, ...change }, names);
  });

  it("never takes a developer's .env.local for a real database", () => {
    // a checkout of its own: the program finds the file next to its own folder, and the real one is not touched
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), 'crm-bootstrap-')));
    try {
      cpSync('tools', join(checkout, 'tools'), { recursive: true });
      for (const name of ['src', 'node_modules', 'package.json'])
        symlinkSync(resolve(name), join(checkout, name));
      const program = join(checkout, 'tools/db/bootstrap.ts');
      const file = (nodeEnv: string) =>
        writeFileSync(
          join(checkout, '.env.local'),
          `NODE_ENV=${nodeEnv}\nCRM_DB_PASSWORD=${PW}\nCRM_DB_IDENTITY_REMOVER_PASSWORD=${OWN}\nCRM_DB_NAME=crm\n`,
        );
      const { NODE_ENV, ROOT_DATABASE_URL: remote } = production;
      file('development');
      expectRefused({ NODE_ENV, ROOT_DATABASE_URL: remote }, /CRM_DB_PASSWORD must be set/, program);
      expectRefused({ ROOT_DATABASE_URL: remote }, /NODE_ENV must be production or development/, program);
      file('production');
      expectRefused({ ROOT_DATABASE_URL: remote }, /NODE_ENV is production in \.env\.local/, program);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it('does not read the file under another word, such as staging', () => {
    const dir = mkdtempSync(join(tmpdir(), 'crm-env-'));
    try {
      const file = join(dir, 'env');
      writeFileSync(file, 'CRM_M1229_PROBE=1\n');
      vi.stubEnv('NODE_ENV', 'staging');
      expect(() => loadLocalEnv(file)).toThrow(/^NODE_ENV must be production, development or test$/);
      expect(process.env.CRM_M1229_PROBE).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
    const run = spawnSync(process.execPath, ['tools/db/migrate.ts', 'status'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', NODE_ENV: 'staging' },
    });
    expect(`${run.stdout}${run.stderr}`).toMatch(
      /^migrate: refused, nothing was changed: NODE_ENV must be .+\n$/,
    );
    expect(run.status).toBe(1);
  });

  it('finishes a database that an earlier run left half-made', async () => {
    const t = await createTestDb();
    try {
      const root = await t.raw('postgres');
      // as a new database is before its set-up: everybody may connect, our roles have no right of their own, an extension is missing
      await root.query(`grant connect, temporary on database ${t.name} to public`);
      await root.query(`revoke connect on database ${t.name} from crm_app`);
      await root.query('grant usage on schema public to public');
      await root.query('drop extension btree_gin');
      expect(await ensureDatabase(ROOT_DATABASE_URL, t.name)).toBe(false);
      const after = await root.query(
        `select (select count(*)::int from pg_database d, aclexplode(d.datacl) a where d.datname = $1 and a.grantee = 0)
              + (select count(*)::int from pg_namespace n, aclexplode(n.nspacl) a where n.nspname = 'public' and a.grantee = 0) as everybody,
                has_database_privilege('crm_app', $1, 'connect') as app,
                (select count(*)::int from pg_extension where extname = 'btree_gin') as extension`,
        [t.name],
      );
      expect(after.rows).toEqual([{ everybody: 0, app: true, extension: 1 }]);
    } finally {
      await t.dispose();
    }
  });

  it('refuses a database that belongs to somebody else, and changes nothing', async () => {
    const t = await createTestDb();
    try {
      const root = await t.raw('postgres');
      await root.query(`alter database ${t.name} owner to postgres`);
      const state = async () =>
        (
          await root.query(
            `select (select datacl::text from pg_database where datname = $1) as rights,
                    (select rolpassword from pg_authid where rolname = 'crm_app') as password`,
            [t.name],
          )
        ).rows;
      const before = await state();
      expectRefused(
        { NODE_ENV: 'development', ROOT_DATABASE_URL, CRM_DB_PASSWORD: DB_PASSWORD, CRM_DB_NAME: t.name },
        /does not belong to crm_owner; .* run this again/,
      );
      expect(await state()).toEqual(before);
      await expect(ensureDatabase(ROOT_DATABASE_URL, t.name)).rejects.toThrow(/does not belong to crm_owner/);
      expect(await state()).toEqual(before);
    } finally {
      await t.dispose();
    }
  });

  it('keeps a database that is already there, with its data', async () => {
    const t = await createTestDb();
    try {
      const owner = await t.raw('crm_owner');
      await owner.query('create table platform.m1229_kept as select 1 as n');
      expect(await ensureDatabase(ROOT_DATABASE_URL, t.name)).toBe(false);
      expect((await owner.query('select n from platform.m1229_kept')).rows).toEqual([{ n: 1 }]);
    } finally {
      await t.dispose();
    }
  });

  it('development and CI go on as before; production gets its own name and no shadow database', () => {
    const usual = { database: 'crm_dev', shadowDatabase: 'crm_shadow' };
    expect(bootstrapSettings({ NODE_ENV: 'development' })).toMatchObject({ ...usual, password: KNOWN });
    // .github/workflows/ci.yml, job "database": no NODE_ENV
    const ci = 'ci-only-not-secret';
    const url = `postgres://postgres:${ci}@localhost:5432/postgres`;
    expect(bootstrapSettings({ ROOT_DATABASE_URL: url, CRM_DB_PASSWORD: ci })).toMatchObject({
      ...usual,
      password: ci,
    });
    expect(bootstrapSettings(production)).toMatchObject({ database: 'crm', shadowDatabase: undefined });
  });

  it('stores a password the roles can sign in with', async () => {
    // the roles were made by the global setup, with the same function
    const root = new pg.Client({ connectionString: ROOT_DATABASE_URL });
    await root.connect();
    const stored = await root.query("select rolpassword as p from pg_authid where rolname = 'crm_app'");
    await root.end();
    expect(stored.rows[0].p).toMatch(/^SCRAM-SHA-256\$4096:/);
    const app = new pg.Client({ connectionString: urlFor(TEMPLATE_DB, 'crm_app') });
    await app.connect();
    expect((await app.query('select current_user as u')).rows[0].u).toBe('crm_app');
    await app.end();
  });
});
