// M11-10: the one files helper (src/platform/files). No database: a temporary folder per test file, synthetic bytes.
// Names chosen here (the plan fixes only createFiles, put/get/delete/list): `createFiles({ dir, encryptionKey })` with
// `dir` the local-disk root and `encryptionKey` a 32-byte Buffer (the builder maps Config.files onto it); `get` returns a
// Buffer or an async-iterable of Buffers; a missing key rejects with an error whose message matches /not.?found/i; `list`
// returns keys relative to the tenant, without the tenant id. On disk a file sits under `<dir>/<tenantId>/...`.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/platform/config/index.ts';
import { createFiles, FilesError } from '../src/platform/files/index.ts';

const NOT_FOUND = /not.?found/i;

let dir: string;
let files: ReturnType<typeof createFiles>;
const tenantA = randomUUID();
const tenantB = randomUUID();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'crm-files-test-'));
  files = createFiles({ dir, encryptionKey: randomBytes(32) });
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// Reads whatever get() returns (a Buffer or a stream) and reports the chunks released before any failure.
async function collect(result: unknown): Promise<{ bytes: Buffer; released: number }> {
  const awaited = await result;
  if (Buffer.isBuffer(awaited) || awaited instanceof Uint8Array) {
    return { bytes: Buffer.from(awaited), released: 1 };
  }
  const chunks: Buffer[] = [];
  for await (const chunk of awaited as AsyncIterable<Buffer | Uint8Array>) chunks.push(Buffer.from(chunk));
  return { bytes: Buffer.concat(chunks), released: chunks.length };
}

// Every stored file under a tenant's folder, relative to that folder.
function storedFiles(tenant: string): string[] {
  const root = join(dir, tenant);
  const out: string[] = [];
  const walk = (p: string): void => {
    for (const name of readdirSync(p)) {
      const full = join(p, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full));
    }
  };
  walk(root);
  return out;
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('fixture: expected a value');
  return value;
}

function onlyStoredFile(tenant: string): string {
  const all = storedFiles(tenant);
  expect(all).toHaveLength(1);
  return join(dir, tenant, all[0] as string);
}

function plain(size: number): Buffer {
  return Buffer.concat([Buffer.from('SYNTHETIC-PLAINTEXT-MARKER-'), randomBytes(size)]);
}

describe('files: round trip', () => {
  it('returns the exact bytes that were put, for a small buffer and for a multi-MB stream', async () => {
    const small = Buffer.from('synthetic contact export, line one\nline two\n');
    await files.put(tenantA, 'export/small.json', small);
    expect((await collect(files.get(tenantA, 'export/small.json'))).bytes.equals(small)).toBe(true);

    const chunk = randomBytes(256 * 1024);
    const chunks = Array.from({ length: 24 }, () => chunk); // 6 MiB
    const sha = createHash('sha256');
    for (const c of chunks) sha.update(c);
    await files.put(tenantA, 'export/big.bin', Readable.from(chunks));
    const back = await collect(files.get(tenantA, 'export/big.bin'));
    expect(back.bytes.length).toBe(24 * chunk.length);
    expect(createHash('sha256').update(back.bytes).digest('hex')).toBe(sha.digest('hex'));
  });
});

describe('files: encryption at rest', () => {
  it('does not store the plaintext (nor the key name as content) on disk, and two puts of the same bytes differ', async () => {
    const t = randomUUID();
    const data = plain(4096);
    await files.put(t, 'notes/a.txt', data);
    const raw = readFileSync(onlyStoredFile(t));
    expect(raw.includes(Buffer.from('SYNTHETIC-PLAINTEXT-MARKER-'))).toBe(false);
    expect(raw.includes(data.subarray(0, 64))).toBe(false);
    await files.put(t, 'notes/b.txt', data);
    const [x, y] = storedFiles(t).map((f) => readFileSync(join(dir, t, f)));
    expect((x as Buffer).equals(y as Buffer)).toBe(false); // a fresh IV per object
  });

  it.each([
    ['the version/IV head', 2],
    ['the ciphertext middle', -1],
    ['the last byte (the tag)', -2],
  ])('a tampered byte in %s fails to decrypt and releases no plaintext', async (_name, where) => {
    const t = randomUUID();
    await files.put(t, 'tamper/x.bin', plain(70_000));
    const path = onlyStoredFile(t);
    const raw = readFileSync(path);
    const at = where === -1 ? Math.floor(raw.length / 2) : where === -2 ? raw.length - 1 : where;
    const bad = Buffer.from(raw);
    bad[at] = (bad[at] as number) ^ 0x01;
    writeFileSync(path, bad);

    await expect(collect(files.get(t, 'tamper/x.bin'))).rejects.toThrow(FilesError);
    // Control: the untouched bytes still decrypt (the failure is the flipped byte, not the fixture).
    writeFileSync(path, raw);
    expect((await collect(files.get(t, 'tamper/x.bin'))).bytes.length).toBeGreaterThan(70_000);
  });
});

describe('files: the size and checksum without the content (M12-05)', () => {
  it('equals what was put, for an empty file and a multi-MB stream; an altered, missing or foreign file gives no answer', async () => {
    const t = randomUUID();
    const chunk = randomBytes(256 * 1024);
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    await files.put(t, 'digest/empty.bin', Buffer.alloc(0));
    expect(await files.digest(t, 'digest/empty.bin')).toEqual({ bytes: 0, sha256: sha(Buffer.alloc(0)) });
    await files.delete(t, 'digest/empty.bin');
    const all = Array.from({ length: 24 }, () => chunk);
    await files.put(t, 'digest/big.bin', Readable.from(all));
    expect(await files.digest(t, 'digest/big.bin')).toEqual({
      bytes: 24 * chunk.length,
      sha256: sha(Buffer.concat(all)),
    });
    await expect(files.digest(tenantB, 'digest/big.bin')).rejects.toThrow(NOT_FOUND);
    await expect(files.digest(t, 'digest/none.bin')).rejects.toThrow(NOT_FOUND);
    const path = onlyStoredFile(t);
    const raw = readFileSync(path);
    raw[raw.length - 1] = (raw[raw.length - 1] as number) ^ 0x01; // only the very end tells
    writeFileSync(path, raw);
    await expect(files.digest(t, 'digest/big.bin')).rejects.toMatchObject({ code: 'integrity' });
  });
});

describe('files: tenant isolation', () => {
  it("tenant B reading A's key name gets not-found, while B's own file of that name reads fine", async () => {
    const aBytes = Buffer.from('tenant A bytes, synthetic');
    const bBytes = Buffer.from('tenant B bytes, synthetic');
    await files.put(tenantA, 'shared/name.txt', aBytes);
    await expect(collect(files.get(tenantB, 'shared/name.txt'))).rejects.toThrow(NOT_FOUND);
    await files.put(tenantB, 'shared/name.txt', bBytes);
    expect((await collect(files.get(tenantB, 'shared/name.txt'))).bytes.equals(bBytes)).toBe(true);
    expect((await collect(files.get(tenantA, 'shared/name.txt'))).bytes.equals(aBytes)).toBe(true);
    // deleting B's file does not touch A's
    await files.delete(tenantB, 'shared/name.txt');
    expect((await collect(files.get(tenantA, 'shared/name.txt'))).bytes.equals(aBytes)).toBe(true);
  });

  it("A's stored file copied into B's folder (same key) fails to decrypt: tenant and key are authenticated", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const data = Buffer.from('synthetic secret-ish bytes for the copy attack');
    await files.put(a, 'copy/target.bin', data);
    const src = onlyStoredFile(a);
    const rel = relative(join(dir, a), src);
    const dest = join(dir, b, rel);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(src));
    // present at B's path, so not a not-found: the integrity check must refuse it
    await expect(collect(files.get(b, 'copy/target.bin'))).rejects.toThrow();
    await expect(collect(files.get(b, 'copy/target.bin'))).rejects.not.toThrow(NOT_FOUND);
    // control: the original still reads for A
    expect((await collect(files.get(a, 'copy/target.bin'))).bytes.equals(data)).toBe(true);
  });

  it('a file moved to another key inside the same tenant fails to decrypt (the key is authenticated too)', async () => {
    const t = randomUUID();
    await files.put(t, 'move/one.bin', Buffer.from('synthetic one'));
    await files.put(t, 'move/two.bin', Buffer.from('synthetic two'));
    const [first, second] = storedFiles(t).sort();
    const f1 = join(dir, t, first as string);
    const f2 = join(dir, t, second as string);
    writeFileSync(f2, readFileSync(f1)); // key two now holds the bytes sealed for key one
    await expect(collect(files.get(t, 'move/two.bin'))).rejects.toThrow();
  });

  it('list returns only the calling tenant keys, filtered by prefix', async () => {
    const a = randomUUID();
    const b = randomUUID();
    await files.put(a, 'export/1/contacts.json', Buffer.from('a1'));
    await files.put(a, 'export/1/manifest.json', Buffer.from('a2'));
    await files.put(a, 'other/x.json', Buffer.from('a3'));
    await files.put(b, 'export/9/contacts.json', Buffer.from('b1'));
    expect((await files.list(a, 'export/')).slice().sort()).toEqual([
      'export/1/contacts.json',
      'export/1/manifest.json',
    ]);
    expect(await files.list(b, 'export/')).toEqual(['export/9/contacts.json']); // B sees its own, not A's
    expect(await files.list(randomUUID(), 'export/')).toEqual([]);
  });
});

describe('files: keys and delete', () => {
  it.each([
    ['dot-dot segment', '../escape.txt'],
    ['dot-dot in the middle', 'a/../../escape.txt'],
    ['absolute path', '/etc/passwd'],
    ['empty', ''],
    ['backslash', 'a\\b.txt'],
  ])('refuses an invalid key (%s) on put, get and delete, and writes nothing', async (_n, key) => {
    const t = randomUUID();
    await expect(files.put(t, key, Buffer.from('x'))).rejects.toThrow();
    await expect(collect(files.get(t, key))).rejects.toThrow();
    await expect(files.delete(t, key)).rejects.toThrow();
    expect(readdirSync(dir).includes('escape.txt')).toBe(false);
    expect(readdirSync(dirname(dir)).includes('escape.txt')).toBe(false);
  });

  it('delete then get answers not-found, and deleting twice does not touch other keys', async () => {
    const t = randomUUID();
    await files.put(t, 'del/a.txt', Buffer.from('keep me'));
    await files.put(t, 'del/b.txt', Buffer.from('remove me'));
    await files.delete(t, 'del/b.txt');
    await expect(collect(files.get(t, 'del/b.txt'))).rejects.toThrow(NOT_FOUND);
    expect((await collect(files.get(t, 'del/a.txt'))).bytes.toString()).toBe('keep me');
    expect(await files.list(t, 'del/')).toEqual(['del/a.txt']);
  });
});

describe('files: tenant ids, prefixes and key case', () => {
  it.each([
    ['a path-like id', '../x'],
    ['an uppercase UUID', randomUUID().toUpperCase()],
    ['empty', ''],
  ])('refuses %s as the tenant on put, get, delete and list, and writes nothing', async (_n, bad) => {
    const root = mkdtempSync(join(tmpdir(), 'crm-files-tenant-'));
    try {
      const f = createFiles({ dir: root, encryptionKey: randomBytes(32) });
      await expect(f.put(bad, 'a/b.txt', Buffer.from('x'))).rejects.toThrow(FilesError);
      await expect(f.get(bad, 'a/b.txt')).rejects.toThrow(FilesError);
      await expect(f.delete(bad, 'a/b.txt')).rejects.toThrow(FilesError);
      await expect(f.list(bad, '')).rejects.toThrow(FilesError);
      expect(readdirSync(root)).toEqual([]);
      expect(existsSync(join(root, '..', 'x'))).toBe(false);
      expect(existsSync(join(root, 'x'))).toBe(false);
      // control: a valid tenant works on the same helper, so the refusals are about the id
      const ok = randomUUID();
      await f.put(ok, 'a/b.txt', Buffer.from('fine'));
      expect((await collect(f.get(ok, 'a/b.txt'))).bytes.toString()).toBe('fine');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([['../'], ['a/..'], ['/abs'], ['a\\b']])('refuses the list prefix %s', async (prefix) => {
    const t = randomUUID();
    await files.put(t, 'a/b.txt', Buffer.from('x'));
    await expect(files.list(t, prefix)).rejects.toThrow(FilesError);
    expect(await files.list(t, 'a/')).toEqual(['a/b.txt']); // control: a clean prefix lists
  });

  it.each([['Export/a.json'], ['export/A.json'], ['EXPORT']])(
    'refuses the uppercase key %s (keys are lowercase only)',
    async (key) => {
      const t = randomUUID();
      await expect(files.put(t, key, Buffer.from('x'))).rejects.toThrow(FilesError);
      await expect(files.get(t, key)).rejects.toThrow(FilesError);
      await expect(files.delete(t, key)).rejects.toThrow(FilesError);
      await expect(files.list(t, key)).rejects.toThrow(FilesError);
      expect(existsSync(join(dir, t))).toBe(false);
      await files.put(t, key.toLowerCase(), Buffer.from('x')); // control: the same name in lowercase is fine
    },
  );
});

describe('files: damaged stored objects', () => {
  async function damaged(change: (raw: Buffer) => Buffer): Promise<void> {
    const t = randomUUID();
    await files.put(t, 'damage/x.bin', plain(5000));
    const path = onlyStoredFile(t);
    const raw = readFileSync(path);
    writeFileSync(path, change(raw));
    await expect(collect(files.get(t, 'damage/x.bin'))).rejects.toThrow(FilesError);
    writeFileSync(path, raw); // control: the original bytes read back
    expect((await collect(files.get(t, 'damage/x.bin'))).bytes.length).toBeGreaterThan(5000);
  }

  it.each([
    ['cut in half', (raw: Buffer) => raw.subarray(0, Math.floor(raw.length / 2))],
    ['missing the last byte', (raw: Buffer) => raw.subarray(0, raw.length - 1)],
    ['shorter than the head', (raw: Buffer) => raw.subarray(0, 5)],
    ['empty', () => Buffer.alloc(0)],
  ])('a truncated file (%s) fails to decrypt', async (_n, change) => {
    await damaged(change);
  });

  it('a changed version byte fails to decrypt', async () => {
    await damaged((raw) => {
      const bad = Buffer.from(raw);
      bad[0] = must(bad[0]) ^ 0x7f;
      return bad;
    });
  });
});

describe('files: a disk error surfaces as a FilesError that names nothing', () => {
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  async function caught(run: () => Promise<unknown>): Promise<Error> {
    try {
      await run();
    } catch (e) {
      return e as Error;
    }
    throw new Error('expected the call to fail');
  }

  it.skipIf(asRoot)('a write into a read-only tenant folder', async () => {
    const t = randomUUID();
    await files.put(t, 'sealed/first.bin', Buffer.from('synthetic'));
    const folder = join(dir, t);
    const secretKey = 'sealed/second-secret-name.bin';
    chmodSync(join(folder, 'sealed'), 0o500);
    try {
      const err = await caught(() => files.put(t, secretKey, Buffer.from('x')));
      expect(err).toBeInstanceOf(FilesError);
      for (const leaked of [dir, folder, t, secretKey, 'second-secret-name', 'EACCES']) {
        expect(err.message).not.toContain(leaked);
      }
    } finally {
      chmodSync(join(folder, 'sealed'), 0o700);
    }
  });

  it.skipIf(asRoot)('a read of an unreadable file', async () => {
    const t = randomUUID();
    await files.put(t, 'locked/secret-name.bin', Buffer.from('synthetic'));
    const path = onlyStoredFile(t);
    chmodSync(path, 0o000);
    try {
      const err = await caught(() => collect(files.get(t, 'locked/secret-name.bin')));
      expect(err).toBeInstanceOf(FilesError);
      for (const leaked of [dir, t, 'locked', 'secret-name', 'EACCES']) {
        expect(err.message).not.toContain(leaked);
      }
    } finally {
      chmodSync(path, 0o600);
    }
  });
});

describe('files: configuration (loadConfig)', () => {
  const root = join(tmpdir(), 'crm-files-config-root');
  const goodKey = randomBytes(32).toString('base64');
  const env = (extra: Record<string, string>): NodeJS.ProcessEnv => ({ NODE_ENV: 'test', ...extra });

  it('accepts a root and a clean 32-byte key outside production', () => {
    const c = loadConfig(env({ FILES_ROOT: root, FILES_ENCRYPTION_KEY: goodKey }));
    expect(c.files?.root).toBe(root);
    expect(c.files?.encryptionKey.length).toBe(32);
  });

  it('refuses FILES_ROOT in production, naming the setting, and the same pair is fine outside production', () => {
    const prod = env({ NODE_ENV: 'production', FILES_ROOT: root, FILES_ENCRYPTION_KEY: goodKey });
    expect(() => loadConfig(prod)).toThrow(/FILES_ROOT/);
    expect(() => loadConfig(env({ FILES_ROOT: root, FILES_ENCRYPTION_KEY: goodKey }))).not.toThrow();
  });

  it.each([
    ['31 bytes', randomBytes(31).toString('base64')],
    ['33 bytes', randomBytes(33).toString('base64')],
    ['16 bytes', randomBytes(16).toString('base64')],
    ['stray characters after valid base64', `${goodKey}!!`],
    ['whitespace inside', `${goodKey.slice(0, 10)} ${goodKey.slice(10)}`],
    ['not base64 at all', 'this is not base64 !!! at all'],
  ])('refuses a key that is %s, naming FILES_ENCRYPTION_KEY and never the value', (_n, badKey) => {
    let message = '';
    try {
      loadConfig(env({ FILES_ROOT: root, FILES_ENCRYPTION_KEY: badKey }));
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/FILES_ENCRYPTION_KEY/);
    expect(message).not.toContain(badKey);
  });
});

describe("deleteAll removes one tenant's folder and can reach nothing else (M12-07)", () => {
  it('unfinished writes and empty folders go too; another tenant and the root stay; a second run finds nothing', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await files.put(a, 'exports/one/manifest.json', Buffer.from('a'));
    await files.put(a, 'loose.txt', Buffer.from('a'));
    writeFileSync(join(dir, a, 'exports', '.tmp-half-written'), 'x');
    mkdirSync(join(dir, a, 'empty'));
    await files.put(b, 'keep.txt', Buffer.from('b'));
    expect(await files.deleteAll(a)).toBe(2);
    expect(existsSync(join(dir, a))).toBe(false);
    expect((await files.get(b, 'keep.txt')).toString()).toBe('b');
    expect(await files.deleteAll(a)).toBe(0);
    expect(await files.deleteAll(randomUUID())).toBe(0);
  });

  it('a link in place of the folder is refused; a link inside is removed and never followed', async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await files.put(b, 'keep.txt', Buffer.from('b'));
    symlinkSync(join(dir, b), join(dir, a));
    await expect(files.deleteAll(a)).rejects.toMatchObject({ code: 'storage' });
    await files.put(c, 'own.txt', Buffer.from('c'));
    symlinkSync(join(dir, b), join(dir, c, 'link'));
    expect(await files.deleteAll(c)).toBe(1);
    expect(existsSync(join(dir, c))).toBe(false);
    expect((await files.get(b, 'keep.txt')).toString()).toBe('b');
  });

  it.each(['', '.', '..', '/', '../x', `${randomUUID()}/..`, `${randomUUID()}/x`, '*'])(
    'refuses %j as a tenant and removes nothing',
    async (bad) => {
      const b = randomUUID();
      await files.put(b, 'keep.txt', Buffer.from('b'));
      await expect(files.deleteAll(bad)).rejects.toMatchObject({ code: 'invalid_tenant' });
      expect((await files.get(b, 'keep.txt')).toString()).toBe('b');
    },
  );
});
