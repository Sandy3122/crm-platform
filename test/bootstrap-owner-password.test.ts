// M15 security fix: crm_owner (owner of every table, can switch row level security off) gets its own password,
// CRM_DB_OWNER_PASSWORD, so a process that knows the application's password cannot log in as the owner. Locally and in tests
// CRM_DB_PASSWORD stands in; with NODE_ENV=production (the RDS bootstrap path) or for a database on another host the bootstrap
// refuses one that is missing or equal.
//
// The shared test server keeps the nine real roles as every other test needs them: the real bootstrap code gives two stand-in
// roles of this file the owner's and the application's passwords. Every password here is made at run time.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { bootstrapRoles, type Role } from '../tools/db/bootstrap.ts';
import { bootstrapSettings } from '../tools/db/settings.ts';
import { ROOT_DATABASE_URL } from './support/env.ts';

const made = () => randomBytes(18).toString('base64url');
const ATTRS = 'login nosuperuser nocreatedb nocreaterole nobypassrls';

/** A login on the test server as this user with this password, on the database postgres. */
async function signIn(user: string, password: string): Promise<string> {
  const u = new URL(ROOT_DATABASE_URL);
  u.username = user;
  u.password = password;
  u.pathname = '/postgres';
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return (await c.query<{ u: string }>('select current_user as u')).rows[0]?.u ?? '';
  } finally {
    await c.end();
  }
}

describe('the owner password', () => {
  it("gives the owner a password of its own, and the application's does not open it", async () => {
    const app = made();
    const owner = made();
    const s = bootstrapSettings({
      NODE_ENV: 'development',
      ROOT_DATABASE_URL,
      CRM_DB_PASSWORD: app,
      CRM_DB_OWNER_PASSWORD: owner,
    });
    expect(s.ownerPassword).toBe(owner);
    expect(s.password).toBe(app);
    // locally an unset owner password falls back to the application's, as DATABASE_URL and the tests expect
    expect(
      bootstrapSettings({ NODE_ENV: 'development', ROOT_DATABASE_URL, CRM_DB_PASSWORD: app }).ownerPassword,
    ).toBe(app);

    const suffix = randomBytes(4).toString('hex');
    const roles: Role[] = [
      { name: `m15_owner_${suffix}`, attrs: ATTRS, secret: 'owner' },
      { name: `m15_app_${suffix}`, attrs: ATTRS, secret: 'application' },
    ];
    const root = new pg.Client({ connectionString: ROOT_DATABASE_URL });
    await root.connect();
    try {
      await bootstrapRoles(s, roles);
      const [ownerRole, appRole] = roles.map((r) => r.name) as [string, string];
      expect(await signIn(ownerRole, owner)).toBe(ownerRole);
      expect(await signIn(appRole, app)).toBe(appRole);
      await expect(signIn(ownerRole, app)).rejects.toMatchObject({ code: '28P01' });
      await expect(signIn(appRole, owner)).rejects.toMatchObject({ code: '28P01' });
    } finally {
      for (const r of roles) await root.query(`drop role if exists ${pg.escapeIdentifier(r.name)}`);
      await root.end();
    }
  });

  it.each<[string, (p: { app: string; remover: string }) => Record<string, string>, RegExp]>([
    ['missing', () => ({}), /CRM_DB_OWNER_PASSWORD must be set/],
    [
      'the application password',
      ({ app }) => ({ CRM_DB_OWNER_PASSWORD: app }),
      /CRM_DB_OWNER_PASSWORD must differ/,
    ],
    [
      "the identity remover's password",
      ({ remover }) => ({ CRM_DB_OWNER_PASSWORD: remover }),
      /CRM_DB_OWNER_PASSWORD must differ/,
    ],
    // NODE_ENV=development does not open another host with the shared password
    [
      'missing, under development, for a database on another host',
      () => ({ NODE_ENV: 'development' }),
      /CRM_DB_OWNER_PASSWORD must be set .*not on this machine/,
    ],
    [
      'the application password, under development, for a database on another host',
      ({ app }) => ({ NODE_ENV: 'development', CRM_DB_OWNER_PASSWORD: app }),
      /CRM_DB_OWNER_PASSWORD must differ/,
    ],
  ])('a real database refuses an owner password that is %s, naming no value', (_label, owner, names) => {
    const app = made();
    const remover = made();
    const rootPassword = made();
    const env = {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'production',
      // nothing listens there: the refusal comes before any connection
      ROOT_DATABASE_URL: `postgres://master:${rootPassword}@db.example.invalid:5432/postgres`,
      CRM_DB_PASSWORD: app,
      CRM_DB_IDENTITY_REMOVER_PASSWORD: remover,
      CRM_DB_NAME: 'crm',
      ...owner({ app, remover }),
    };
    const run = spawnSync(process.execPath, ['tools/db/bootstrap.ts'], {
      encoding: 'utf8',
      timeout: 30_000,
      env,
    });
    const output = `${run.stdout}${run.stderr}`;
    expect(output).toMatch(/^bootstrap: refused, nothing was changed: .+\n$/);
    expect(output).toMatch(names);
    expect(run.status).toBe(1);
    for (const value of [app, remover, rootPassword]) expect(output).not.toContain(value);
  });
});
