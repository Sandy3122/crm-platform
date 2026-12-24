// M12-29: the role bootstrap decides what it may do before it connects. The real program, as an operator starts it.
// Not covered here: that it makes a new database (`npm run setup:dev` on an empty server does, see the task file).
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { bootstrapSettings } from '../tools/db/settings.ts';
import { ROOT_DATABASE_URL, TEMPLATE_DB, urlFor } from './support/env.ts';

const ROOT_PW = 'RootPw-Quillon-77';
const PW = 'AppPw-Quillon-78';
const OWN = 'RemoverPw-Quillon-79';
const KNOWN = 'dev-only-not-secret';
const LOCAL = `postgres://postgres:${ROOT_PW}@127.0.0.1:1/postgres`; // nothing listens there
const production = {
  NODE_ENV: 'production',
  ROOT_DATABASE_URL: `postgres://master:${ROOT_PW}@db.clinic.invalid:5432/postgres`,
  CRM_DB_PASSWORD: PW,
  CRM_DB_IDENTITY_REMOVER_PASSWORD: OWN,
  CRM_DB_NAME: 'crm',
};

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
    ['another host, nothing said', { NODE_ENV: '' }, /NODE_ENV must be set/],
    [
      'another host in PGHOST',
      { NODE_ENV: '', ROOT_DATABASE_URL: 'postgres:///x', PGHOST: 'db.clinic.invalid' },
      /NODE_ENV must be set/,
    ],
    ['a misspelt NODE_ENV', { NODE_ENV: 'prod' }, /NODE_ENV must be production/],
    [
      'this machine, nothing said, the known password',
      { NODE_ENV: '', ROOT_DATABASE_URL: LOCAL, CRM_DB_PASSWORD: KNOWN },
      /CRM_DB_PASSWORD must not/,
    ],
  ])('refuses: %s', (_label, change, names) => {
    const run = spawnSync(process.execPath, ['tools/db/bootstrap.ts'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: process.env.PATH ?? '', ...production, ...change },
    });
    const output = `${run.stdout}${run.stderr}`;
    expect(run.status).toBe(1);
    expect(output).toMatch(/^bootstrap: refused, nothing was changed: .+\n$/); // one line
    expect(output).toMatch(names);
    for (const value of [ROOT_PW, PW, OWN, KNOWN, 'clinic.invalid']) expect(output).not.toContain(value);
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
