// Where the encrypted bytes live. The files helper (index.ts) validates tenant and key and encrypts; an adapter only
// stores opaque ciphertext under an object name `<tenantId>/<key>` it is given, already validated.
//
// Two places, one interface:
//  * LocalDiskAdapter (here): a folder on the local disk, for development and tests (FILES_ROOT).
//  * The S3 seam (NOT built; infrastructure is the owner's, a go-live item): an `S3Adapter implements FilesAdapter` with
//    the same object names as S3 keys in one private bucket (Mumbai, with server-side encryption on top of ours), write =
//    one PutObject / multipart upload (atomic by nature), read = GetObject body, remove = DeleteObject (idempotent),
//    list = ListObjectsV2 with the prefix, removeTenant = every object version under `<tenantId>/` and every unfinished
//    multipart upload there. Only this folder may talk to it, as only this folder touches the disk.
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type Dirent } from 'node:fs';
import { lstat, mkdir, readdir, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { asFilesError, errnoOf, FilesError } from './errors.ts';

export interface FilesAdapter {
  /** Stores the bytes under the name, atomically: a reader sees the old object or the new one, never a part. */
  write(name: string, body: AsyncIterable<Buffer>): Promise<void>;
  /** The stored bytes; iterating rejects with FilesError('not_found') when there is no such object. */
  read(name: string): AsyncIterable<Buffer>;
  /** Removes the object; removing a missing object is not an error (a retried work item may delete twice). */
  remove(name: string): Promise<void>;
  /** Every object name that starts with `prefix` (the prefix always starts with `<tenantId>/`). */
  list(prefix: string): Promise<string[]>;
  /** Removes everything stored for the tenant, unfinished writes too; nothing stored is not an error. */
  removeTenant(tenantId: string): Promise<void>;
}

const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR']);
const COLLIDES = new Set(['EEXIST', 'EISDIR', 'ENOTDIR', 'ENOTEMPTY']);
const missing = (e: unknown): boolean => MISSING.has(errnoOf(e) ?? '');

/**
 * Development and tests: `<root>/<tenantId>/<key>`, files 0600, folders 0700. Writes go to a dot-named temporary file
 * in the same folder and are renamed into place (a dot name is never a valid key, so `list` and `read` never see one).
 * Before any write, read or removal the object's real folder (links resolved) must be the tenant's real folder or below
 * it, so a link planted in the storage folder can never reach another tenant's files or leave the root.
 * Every disk error other than not-found or a key collision becomes FilesError('storage') with only its error code.
 */
export class LocalDiskAdapter implements FilesAdapter {
  readonly #root: string;

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new Error('the files root must be an absolute path');
    this.#root = path.resolve(root);
  }

  /** The object's path, refused if it would leave the root (the key rules already prevent it; defence in depth). */
  #path(name: string): string {
    const p = path.resolve(this.#root, ...name.split('/'));
    if (!p.startsWith(this.#root + path.sep)) throw new FilesError('invalid_key');
    return p;
  }

  /** Refuses unless the real `dir` is the real `<root>/<tenantId>` or inside it. Throws ENOENT-like errors through. */
  async #contained(name: string, dir: string): Promise<void> {
    const tenant = name.slice(0, name.indexOf('/'));
    const tenantDir = path.join(await realpath(this.#root), tenant);
    const real = await realpath(dir);
    if (real !== tenantDir && !real.startsWith(tenantDir + path.sep)) throw new FilesError('storage');
  }

  async write(name: string, body: AsyncIterable<Buffer>): Promise<void> {
    const target = this.#path(name);
    const dir = path.dirname(target);
    const tmp = path.join(dir, `.tmp-${randomBytes(12).toString('hex')}`);
    let checked = false;
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await this.#contained(name, dir);
      checked = true;
      await pipeline(Readable.from(body), createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
      await rename(tmp, target);
    } catch (e) {
      if (checked) await unlink(tmp).catch(() => undefined);
      if (!(e instanceof FilesError) && COLLIDES.has(errnoOf(e) ?? '')) throw new FilesError('conflict');
      throw asFilesError(e);
    }
  }

  async *read(name: string): AsyncGenerator<Buffer> {
    const p = this.#path(name);
    try {
      await this.#contained(name, path.dirname(p));
      // a regular file only: never follow a link planted in the storage folder
      if (!(await lstat(p)).isFile()) throw new FilesError('not_found');
    } catch (e) {
      if (missing(e)) throw new FilesError('not_found');
      throw asFilesError(e);
    }
    try {
      for await (const chunk of createReadStream(p)) yield chunk as Buffer;
    } catch (e) {
      throw asFilesError(e);
    }
  }

  async remove(name: string): Promise<void> {
    const p = this.#path(name);
    try {
      await this.#contained(name, path.dirname(p));
      if (!(await lstat(p)).isFile()) return;
      await rm(p);
    } catch (e) {
      if (missing(e)) return;
      throw asFilesError(e);
    }
  }

  async removeTenant(tenantId: string): Promise<void> {
    const dir = this.#path(tenantId);
    try {
      // the tenant's own real folder only: a link in its place could lead to another tenant's files
      if (!(await lstat(dir)).isDirectory()) throw new FilesError('storage');
      await this.#contained(`${tenantId}/`, dir);
    } catch (e) {
      if (missing(e)) return;
      throw asFilesError(e);
    }
    try {
      await rm(dir, { recursive: true }); // a link inside is removed itself, never followed
    } catch (e) {
      throw asFilesError(e);
    }
  }

  async list(prefix: string): Promise<string[]> {
    const slash = prefix.lastIndexOf('/');
    const folder = prefix.slice(0, slash); // `<tenantId>` or `<tenantId>/a/b`
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      let entries: Dirent[];
      try {
        entries = await readdir(this.#path(rel), { withFileTypes: true });
      } catch (e) {
        if (missing(e)) return;
        throw asFilesError(e);
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue; // temporary files
        const child = `${rel}/${entry.name}`;
        // links are neither directories nor files here: never followed, never listed
        if (entry.isDirectory()) await walk(child);
        else if (entry.isFile() && child.startsWith(prefix)) out.push(child);
      }
    };
    try {
      await this.#contained(`${folder}/`, this.#path(folder));
    } catch (e) {
      if (missing(e)) return [];
      throw asFilesError(e);
    }
    await walk(folder);
    return out;
  }
}
