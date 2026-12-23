// M3-03: the secret-store seam (PADR-079 decision 10) and what keeps a credential out of logs and out of the code.
// Pure: no database. Synthetic values only.
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { redact } from '../src/platform/log/redact.ts';
import {
  InMemorySecretStore,
  isStored,
  LocalFileSecretStore,
  newSecretRef,
  SecretError,
  type SecretRef,
  type SecretStore,
} from '../src/platform/secrets/index.ts';

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(path.join(tmpdir(), 'crm-secrets-'));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop() as string, { recursive: true, force: true });
});

const code = (fn: () => Promise<unknown>) =>
  fn().then(
    () => 'no error',
    (e: unknown) => (e instanceof SecretError ? e.code : `other: ${String(e)}`),
  );

function contract(name: string, make: () => Promise<SecretStore>) {
  describe(`${name}: the SecretStore contract`, () => {
    it('put, reveal, rotate, remove', async () => {
      const s = await make();
      const ref = await s.put('unite_connection', 'synthetic-app-key-1');
      expect(await s.reveal(ref)).toBe('synthetic-app-key-1');
      await s.rotate(ref, 'synthetic-app-key-2');
      expect(await s.reveal(ref)).toBe('synthetic-app-key-2');
      await s.remove(ref);
      expect(await code(() => s.reveal(ref))).toBe('not_found');
    });

    it('isStored: true while a value is there, false before and after, and never the value', async () => {
      const s = await make();
      const ref = newSecretRef('unite_connection');
      expect(await isStored(s, ref)).toBe(false);
      await s.putAt(ref, 'synthetic-app-key-1');
      expect(await isStored(s, ref)).toBe(true);
      await s.remove(ref);
      expect(await isStored(s, ref)).toBe(false);
    });

    it('a reference made first is filled once, and a crash before that leaves nothing in the store', async () => {
      const s = await make();
      const ref = newSecretRef('webhook_key');
      expect(await code(() => s.reveal(ref))).toBe('not_found');
      await s.putAt(ref, 'first');
      expect(await code(() => s.putAt(ref, 'second'))).toBe('invalid');
      expect(await s.reveal(ref)).toBe('first');
      expect(await code(() => s.putAt('nope' as SecretRef, 'x'))).toBe('not_found');
    });

    it('a reference reveals nothing about the value and two puts give two references', async () => {
      const s = await make();
      const a = await s.put('unite_connection', 'same-value');
      const b = await s.put('unite_connection', 'same-value');
      expect(a).not.toBe(b);
      expect(a).toMatch(/^sec_unite_connection_[0-9a-f]{32}$/);
      expect(a).not.toContain('same-value');
    });

    it('unknown and malformed references answer the same way; the error never carries the value', async () => {
      const s = await make();
      await s.put('unite_connection', 'very-secret-value');
      for (const ref of [
        'nope',
        '',
        'sec_unite_connection_00000000000000000000000000000000',
        '../../etc/passwd',
      ])
        expect(await code(() => s.reveal(ref as SecretRef)), ref).toBe('not_found');
      const err = await s.reveal('nope' as SecretRef).catch((e: Error) => e);
      expect(String((err as Error).message)).not.toContain('very-secret-value');
      expect(await code(() => s.rotate('nope' as SecretRef, 'x'))).toBe('not_found');
      expect(await code(() => s.remove('nope' as SecretRef))).toBe('not_found');
    });

    it('refuses an empty value and a bad purpose', async () => {
      const s = await make();
      expect(await code(() => s.put('unite_connection', ''))).toBe('invalid');
      expect(await code(() => s.put('Not A Purpose', 'v'))).toBe('invalid');
      expect(await code(() => s.put('x/../y', 'v'))).toBe('invalid');
    });
  });
}

contract('in memory', async () => new InMemorySecretStore());
contract('local file', async () => new LocalFileSecretStore(await tmp(), { NODE_ENV: 'development' }));

describe('the local file store', () => {
  it('is refused in production', async () => {
    expect(() => new LocalFileSecretStore('/nonexistent', { NODE_ENV: 'production' })).toThrow(SecretError);
  });

  it('keeps the file private (0600) and survives a new instance', async () => {
    const dir = await tmp();
    const s = new LocalFileSecretStore(dir, { NODE_ENV: 'development' });
    const ref = await s.put('unite_connection', 'persisted-value');
    const file = path.join(dir, 'secrets.local.json');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await new LocalFileSecretStore(dir, { NODE_ENV: 'development' }).reveal(ref)).toBe(
      'persisted-value',
    );
    expect(await readFile(file, 'utf8')).toContain(ref);
  });

  it('concurrent puts do not lose each other', async () => {
    const s = new LocalFileSecretStore(await tmp(), { NODE_ENV: 'development' });
    const refs = await Promise.all(Array.from({ length: 20 }, (_, i) => s.put('unite_connection', `v${i}`)));
    const values = await Promise.all(refs.map((r) => s.reveal(r)));
    expect(values).toEqual(Array.from({ length: 20 }, (_, i) => `v${i}`));
  });
});

describe('redaction of Unite credentials in log text', () => {
  it('the authorize URL never keeps the app id or key', () => {
    const line =
      'GET https://ucexternalapi-test.example.invalid/gateway/authorize?app_id=abc123&app_key=s3cr3tk3y failed';
    const out = redact(line);
    expect(out).not.toContain('abc123');
    expect(out).not.toContain('s3cr3tk3y');
    expect(out).toContain('?[query]');
  });

  it('a bare query fragment and a form body are redacted too', () => {
    expect(redact('retry /gateway/authorize?app_id=abc123&app_key=s3cr3tk3y')).not.toMatch(
      /abc123|s3cr3tk3y/,
    );
    expect(redact('body app_key=s3cr3tk3y&x=1')).toBe('body app_key=[redacted]&x=1');
    expect(redact('refresh_token=zzzz1234 ok')).toBe('refresh_token=[redacted] ok');
  });

  it('a UUID and plain text are left alone', () => {
    expect(redact('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b')).toBe('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b');
    expect(redact('poll finished')).toBe('poll finished');
  });
});

describe('isStored when the store itself fails', () => {
  it('a store that cannot be read, or refuses, is an error and never "not there"', async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, 'secrets.local.json'), 'not json');
    const broken = new LocalFileSecretStore(dir, {});
    await expect(isStored(broken, newSecretRef('unite_connection'))).rejects.toThrow(SyntaxError);
    const refusing = new InMemorySecretStore();
    refusing.reveal = () => Promise.reject(new SecretError('refused'));
    expect(await code(() => isStored(refusing, newSecretRef('unite_connection')))).toBe('refused');
  });
});
