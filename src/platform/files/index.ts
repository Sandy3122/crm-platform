// The one files helper (M11-10; AGENTS.md "files go through their one helper"; PADR-030 exports, PADR-058).
// Every stored file (tenant exports first, M11-11) is put, read, listed and deleted here, and nowhere else touches the
// storage folder or bucket.
//
//  * Keys are relative and always stored under the tenant: `<tenantId>/<key>`. The tenant is an argument the caller
//    takes from its own context (the session or the work item), never parsed from a key or a requested record. A key
//    of another tenant is simply not in this tenant's folder: it answers not-found.
//  * Key rules: 1-16 segments joined by `/`, each 1-128 of lowercase letters, digits, `.`, `_`, `-`, not starting with `.`
//    (so no `..`, no hidden or temporary names; lowercase only, so a case-insensitive disk or bucket cannot fold two
//    keys into one); no leading `/`, no backslash, at most 512 characters. Keys carry codes
//    and ids only (entity type, export id), never a name, phone or other personal data.
//  * Encrypted at rest (crypto.ts): AES-256-GCM with the key from configuration; version, key id, tenant and key are
//    authenticated.
//  * `get` returns the whole verified plaintext (no byte before the integrity check passed). `put` takes bytes or a
//    stream and encrypts as it writes. `digest` answers only the size and checksum, without holding the file.
//  * Errors are FilesError with a fixed message: not_found, invalid_key, invalid_tenant, integrity, conflict, and
//    storage (any other disk or bucket failure, carrying only its error code such as EACCES).
//    Nothing here logs; callers log the error code only.
import type { Config } from '../config/index.ts';
import { isUuid } from '../ids.ts';
import { type FilesAdapter, LocalDiskAdapter } from './adapter.ts';
import { digest, open, seal } from './crypto.ts';
import { FilesError } from './errors.ts';

export type { FilesAdapter } from './adapter.ts';
export { LocalDiskAdapter } from './adapter.ts';
export { FilesError, type FilesErrorCode } from './errors.ts';

export type FileBody = Uint8Array | AsyncIterable<Uint8Array | string>;

export interface Files {
  put(tenantId: string, key: string, body: FileBody): Promise<void>;
  /** The verified plaintext; FilesError('not_found') when the tenant has no such key, 'integrity' when it was altered. */
  get(tenantId: string, key: string): Promise<Buffer>;
  /** Size and SHA-256 (hex) of the verified plaintext, read as a stream: for a file of any size. Errors as `get`. */
  digest(tenantId: string, key: string): Promise<{ bytes: number; sha256: string }>;
  /** Deleting a missing key is not an error (a retried work item may delete twice). */
  delete(tenantId: string, key: string): Promise<void>;
  /** The tenant's keys starting with `prefix` ('' = all), relative to the tenant, in no fixed order. */
  list(tenantId: string, prefix?: string): Promise<string[]>;
  /** The tenant's whole folder goes (its deletion, PADR-031), unfinished writes too. Answers how many files it held. */
  deleteAll(tenantId: string): Promise<number>;
}

export type FilesOptions =
  | { dir: string; encryptionKey: Buffer }
  | { adapter: FilesAdapter; encryptionKey: Buffer };

const SEGMENT = /^[a-z0-9_-][a-z0-9._-]{0,127}$/;
const MAX_KEY = 512;
const MAX_SEGMENTS = 16;

function checkTenant(tenantId: string): void {
  if (!isUuid(tenantId)) throw new FilesError('invalid_tenant');
}

function checkKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY)
    throw new FilesError('invalid_key');
  const segments = key.split('/');
  if (segments.length > MAX_SEGMENTS || !segments.every((s) => SEGMENT.test(s)))
    throw new FilesError('invalid_key');
}

/** A prefix is a key, a key with a trailing `/`, or the start of a last segment; '' lists everything. */
function checkPrefix(prefix: string): void {
  if (typeof prefix !== 'string' || prefix.length > MAX_KEY) throw new FilesError('invalid_key');
  if (prefix === '') return;
  const segments = prefix.split('/');
  const last = segments.pop() as string;
  if (segments.length >= MAX_SEGMENTS || !segments.every((s) => SEGMENT.test(s)))
    throw new FilesError('invalid_key');
  if (last !== '' && !SEGMENT.test(last)) throw new FilesError('invalid_key');
}

async function* asChunks(body: FileBody): AsyncGenerator<Uint8Array | string> {
  if (body instanceof Uint8Array) yield body;
  else yield* body;
}

export function createFiles(options: FilesOptions): Files {
  const { encryptionKey } = options;
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32)
    throw new Error('the files encryption key must be exactly 32 bytes');
  const adapter = 'adapter' in options ? options.adapter : new LocalDiskAdapter(options.dir);

  return {
    async put(tenantId, key, body) {
      checkTenant(tenantId);
      checkKey(key);
      await adapter.write(`${tenantId}/${key}`, seal(encryptionKey, tenantId, key, asChunks(body)));
    },

    async get(tenantId, key) {
      checkTenant(tenantId);
      checkKey(key);
      return open(encryptionKey, tenantId, key, adapter.read(`${tenantId}/${key}`));
    },

    async digest(tenantId, key) {
      checkTenant(tenantId);
      checkKey(key);
      return digest(encryptionKey, tenantId, key, adapter.read(`${tenantId}/${key}`));
    },

    async delete(tenantId, key) {
      checkTenant(tenantId);
      checkKey(key);
      await adapter.remove(`${tenantId}/${key}`);
    },

    async list(tenantId, prefix = '') {
      checkTenant(tenantId);
      checkPrefix(prefix);
      const folder = `${tenantId}/`;
      const names = await adapter.list(folder + prefix);
      return names.filter((n) => n.startsWith(folder)).map((n) => n.slice(folder.length));
    },

    async deleteAll(tenantId) {
      checkTenant(tenantId);
      const held = await adapter.list(`${tenantId}/`);
      await adapter.removeTenant(tenantId);
      return held.length;
    },
  };
}

/** The deployment's files helper from configuration; undefined when FILES_ROOT and FILES_ENCRYPTION_KEY are not set. */
export function filesFromConfig(config: Pick<Config, 'files'>): Files | undefined {
  return config.files
    ? createFiles({ dir: config.files.root, encryptionKey: config.files.encryptionKey })
    : undefined;
}
