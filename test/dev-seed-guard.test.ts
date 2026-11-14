// F8 (M2 isolation audit): the dev seed refuses a database that is not on this machine, even when NODE_ENV=development.
// `assertLocalDatabase(url)` (tools/dev/seed-guard.ts) throws a clear error for any other host and never prints the
// password. Synthetic values only: the passwords below are invented.
//
// What this file does NOT prove: that tools/dev-seed.ts calls the guard before it connects. The script-level test below
// runs the real script against a `.invalid` host and expects it to stop at the guard, before any connection attempt.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { assertLocalDatabase } from '../tools/dev/seed-guard.ts';

const PW = 'S3cretPw-Quillon-77';

const refusal = (url: string): string => {
  let message = '';
  try {
    assertLocalDatabase(url);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  return message;
};

describe('assertLocalDatabase: accepts only a database on this machine', () => {
  it.each([
    ['localhost', `postgres://crm_owner:${PW}@localhost:5432/crm_dev`],
    ['127.0.0.1', `postgres://crm_owner:${PW}@127.0.0.1:5432/crm_dev`],
    ['::1', `postgres://crm_owner:${PW}@[::1]:5432/crm_dev`],
    ['host.docker.internal', `postgres://crm_owner:${PW}@host.docker.internal:5432/crm_dev`],
    ['postgresql scheme', `postgresql://crm_owner:${PW}@localhost/crm_dev`],
    ['upper-case host name', `postgres://crm_owner:${PW}@LOCALHOST:5432/crm_dev`],
    ['unix socket, no host', `postgres:///crm_dev`],
    ['unix socket, host in the query', `postgres:///crm_dev?host=/var/run/postgresql`],
    ['unix socket, percent-encoded host', `postgres://crm_owner:${PW}@%2Fvar%2Frun%2Fpostgresql/crm_dev`],
  ])('accepts %s', (_label, url) => {
    expect(() => assertLocalDatabase(url)).not.toThrow();
  });

  it.each([
    ['a named remote host', `postgres://crm_owner:${PW}@db.prod-clinic.example.com:5432/crm`],
    ['a private-network address', `postgres://crm_owner:${PW}@10.0.4.12:5432/crm`],
    ['a public address', `postgres://crm_owner:${PW}@203.0.113.9:5432/crm`],
    ['an AWS-style host name', `postgres://crm_owner:${PW}@crm.cluster-abc.ap-south-1.rds.example.com/crm`],
    ['a host that only starts with localhost', `postgres://crm_owner:${PW}@localhost.example.com/crm`],
    ['a host that only starts with 127.0.0.1', `postgres://crm_owner:${PW}@127.0.0.1.example.com/crm`],
    ['a host that ends with localhost', `postgres://crm_owner:${PW}@notlocalhost/crm`],
    ['localhost in the user name, remote host', `postgres://localhost:${PW}@db.example.com/crm`],
    ['localhost in the path', `postgres://crm_owner:${PW}@db.example.com/localhost`],
    ['a remote host in the query over a local authority', `postgres://localhost/crm?host=db.example.com`],
    ['a remote hostaddr in the query', `postgres://localhost/crm?hostaddr=203.0.113.9`],
    ['an empty string', ''],
    ['text that is not a URL', `not a url ${PW}`],
  ])('refuses %s', (_label, url) => {
    expect(() => assertLocalDatabase(url)).toThrow();
  });

  it('the refusal says why in plain words and never prints the password, the user or the full URL', () => {
    for (const url of [
      `postgres://crm_owner:${PW}@db.prod-clinic.example.com:5432/crm`,
      `postgres://localhost:${PW}@db.example.com/crm`,
      `not a url ${PW}`,
    ]) {
      const message = refusal(url);
      expect(message, url).not.toBe('');
      expect(message).not.toContain(PW);
      expect(message).not.toContain('crm_owner');
      expect(message).not.toContain(url);
      expect(message).toMatch(/local/i);
    }
  });

  it('names the host that was refused, so the person can see which database it was', () => {
    expect(refusal(`postgres://crm_owner:${PW}@db.prod-clinic.example.com:5432/crm`)).toContain(
      'db.prod-clinic.example.com',
    );
  });
});

describe('tools/dev-seed.ts stops at the guard', () => {
  it('NODE_ENV=development with a remote database host exits non-zero before connecting, and prints no password', () => {
    const key = () => randomBytes(32).toString('base64');
    const run = spawnSync(process.execPath, ['tools/dev-seed.ts'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'development',
        // valid sign-in keys, so the script would otherwise go on and open the database
        CRM_IDENTITY_HMAC_KEY: key(),
        CRM_IDENTITY_ENCRYPTION_KEY: key(),
        CRM_DB_HOST: 'db.prod-clinic.invalid',
        CRM_DB_PORT: '5432',
        CRM_DB_NAME: 'crm_prod',
        CRM_DB_PASSWORD: PW,
      },
    });
    const output = `${run.stdout}\n${run.stderr}`;
    expect(run.status).toBe(1);
    expect(output).toMatch(/local/i);
    expect(output).toContain('db.prod-clinic.invalid');
    expect(output).not.toContain(PW);
    // it never tried to reach the host: no name-lookup or connection error came back
    expect(output).not.toMatch(/ENOTFOUND|getaddrinfo|ECONNREFUSED|EAI_AGAIN/);
  });
});
