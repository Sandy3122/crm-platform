// M1-18d: the settings behind dev sign-in. The keys come in a pair and are 32 bytes; the dev mail file is refused in
// production; `setup:dev` adds only what is missing and never changes a value that is there. No database.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createDevFileMailer } from '../src/app/dev-mail.ts';
import { loadConfig } from '../src/platform/config/index.ts';
import { ensureDevSignInSettings } from '../tools/env.ts';

const key = (n = 32) => Buffer.alloc(n, 7).toString('base64');
const dir = mkdtempSync(join(tmpdir(), 'crm-dev-settings-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('loadConfig: sign-in keys and the dev mail file', () => {
  it('no keys: sign-in is not configured', () => {
    expect(loadConfig({}).identity).toBeUndefined();
    expect(loadConfig({}).devMailFile).toBeUndefined();
  });
  it('both keys: configured', () => {
    const c = loadConfig({ CRM_IDENTITY_HMAC_KEY: key(), CRM_IDENTITY_ENCRYPTION_KEY: key() });
    expect(c.identity?.hmacKey.length).toBe(32);
    expect(c.identity?.encryptionKey.length).toBe(32);
  });
  it('one key without the other is refused', () => {
    expect(() => loadConfig({ CRM_IDENTITY_HMAC_KEY: key() })).toThrow(/together/);
    expect(() => loadConfig({ CRM_IDENTITY_ENCRYPTION_KEY: key() })).toThrow(/together/);
  });
  it('keys that are too short, or an encryption key that is not exactly 32 bytes, are refused', () => {
    expect(() => loadConfig({ CRM_IDENTITY_HMAC_KEY: key(8), CRM_IDENTITY_ENCRYPTION_KEY: key() })).toThrow(
      /32 bytes/,
    );
    expect(() => loadConfig({ CRM_IDENTITY_HMAC_KEY: key(), CRM_IDENTITY_ENCRYPTION_KEY: key(48) })).toThrow(
      /exactly 32/,
    );
  });
  it('the dev mail file is read in development and refused when NODE_ENV is production', () => {
    for (const NODE_ENV of ['development', 'test'])
      expect(loadConfig({ CRM_DEV_MAIL_FILE: '.local/m.txt', NODE_ENV }).devMailFile).toBe('.local/m.txt');
    expect(loadConfig({ CRM_DEV_MAIL_FILE: '' }).devMailFile).toBeUndefined();
  });
  it('fails closed: refused when NODE_ENV is production, unset, or any other value', () => {
    for (const NODE_ENV of ['production', 'prod', 'staging', '', undefined])
      expect(
        () =>
          loadConfig({ CRM_DEV_MAIL_FILE: '.local/m.txt', ...(NODE_ENV === undefined ? {} : { NODE_ENV }) }),
        String(NODE_ENV),
      ).toThrow(/development or test/);
  });
});

describe('createDevFileMailer', () => {
  it('keeps only the newest code, in a private file', async () => {
    const file = join(dir, 'a', 'mail.txt');
    const mailer = createDevFileMailer(file);
    await mailer.sendLoginCode({ to: 'one@example.invalid', code: '111111' });
    await mailer.sendLoginCode({ to: 'two@example.invalid', code: '222222' });
    expect(readFileSync(file, 'utf8')).toBe('to: two@example.invalid\ncode: 222222\n');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
  it('refuses an address that is not on a reserved example domain (a real person is never written to the file)', async () => {
    const mailer = createDevFileMailer(join(dir, 'real.txt'));
    await expect(mailer.sendLoginCode({ to: 'someone@gmail.com', code: '444444' })).rejects.toThrow(
      /reserved/,
    );
    await expect(
      mailer.sendInvite({ to: 'someone@clinic.ae', link: 'https://x.invalid/#t' }),
    ).rejects.toThrow(/reserved/);
    for (const to of ['a@example.invalid', 'a@example.com', 'a@mail.test'])
      await expect(mailer.sendLoginCode({ to, code: '444444' })).resolves.toBeUndefined();
  });
  it('makes a file that already existed private too', async () => {
    const file = join(dir, 'wide.txt');
    writeFileSync(file, 'old', { mode: 0o644 });
    await createDevFileMailer(file).sendLoginCode({ to: 'x@example.invalid', code: '333333' });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe('ensureDevSignInSettings', () => {
  it('adds the three settings to a file that has none, with random 32-byte keys, and loadConfig accepts them', () => {
    const file = join(dir, 'env-new');
    writeFileSync(file, 'CRM_DB_HOST=localhost'); // no trailing newline on purpose
    expect(ensureDevSignInSettings(file)).toEqual([
      'CRM_IDENTITY_HMAC_KEY',
      'CRM_IDENTITY_ENCRYPTION_KEY',
      'CRM_DEV_MAIL_FILE',
    ]);
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('CRM_DB_HOST=localhost\n')).toBe(true);
    const env = Object.fromEntries(
      text
        .split('\n')
        .filter((l) => /^[A-Z_]+=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    const c = loadConfig({ ...env, NODE_ENV: 'development' }); // as `npm run dev:api` runs
    expect(c.identity?.encryptionKey.length).toBe(32);
    expect(c.devMailFile).toBe('.local/dev-mail.txt');
    expect(env.CRM_IDENTITY_HMAC_KEY).not.toBe(env.CRM_IDENTITY_ENCRYPTION_KEY);
  });
  it('makes the file private to its owner (it holds keys), even when it was copied with wider rights', () => {
    const file = join(dir, 'env-wide');
    writeFileSync(file, 'A=1\n', { mode: 0o644 });
    ensureDevSignInSettings(file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
  it('tightens the file even when nothing is missing', () => {
    const file = join(dir, 'env-complete');
    writeFileSync(file, '');
    ensureDevSignInSettings(file);
    chmodSync(file, 0o644);
    expect(ensureDevSignInSettings(file)).toEqual([]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
  it('a second run adds nothing and changes nothing (the seed and the API must keep the same keys)', () => {
    const file = join(dir, 'env-again');
    writeFileSync(file, '');
    ensureDevSignInSettings(file);
    const before = readFileSync(file, 'utf8');
    expect(ensureDevSignInSettings(file)).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
  it('adds only what is missing and keeps a value that is there', () => {
    const file = join(dir, 'env-partial');
    writeFileSync(file, `CRM_IDENTITY_HMAC_KEY=${key()}\nCRM_DEV_MAIL_FILE=elsewhere.txt\n`);
    expect(ensureDevSignInSettings(file)).toEqual(['CRM_IDENTITY_ENCRYPTION_KEY']);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain(`CRM_IDENTITY_HMAC_KEY=${key()}`);
    expect(text).toContain('CRM_DEV_MAIL_FILE=elsewhere.txt');
    expect(text.match(/CRM_DEV_MAIL_FILE=/g)?.length).toBe(1);
  });
});
