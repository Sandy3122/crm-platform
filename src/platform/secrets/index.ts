// The secret-store seam (PADR-079 decision 10, PADR-041). Credentials of integrations (the Unite app id and key
// today) are never stored in the database, work items, logs or URLs: the database keeps only an opaque reference,
// and the one place that needs the value asks for it here.
//
//  * `put` stores a value and returns its reference; `rotate` replaces the value behind a reference; `remove`
//    deletes it. `reveal` returns the value. It has its own unusual name on purpose: a test
//    (test/secrets-boundary.test.ts) fails if any file outside this folder and the Unite HTTP client calls it.
//  * Two implementations ship in M3: in memory (tests) and a local file (development only; refused in production).
//    The AWS Secrets Manager implementation is deferred (infra is the owner's); it is a go-live item.
//  * A SecretError message never contains the value or the reference's purpose text.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

declare const refBrand: unique symbol;
/** An opaque reference to a stored secret. Safe to keep in the database; reveals nothing. */
export type SecretRef = string & { readonly [refBrand]: true };

export class SecretError extends Error {
  readonly code: 'not_found' | 'invalid' | 'refused';
  constructor(code: 'not_found' | 'invalid' | 'refused') {
    super(`secret store: ${code}`);
    this.name = 'SecretError';
    this.code = code;
  }
}

export interface SecretStore {
  /** `purpose` is a short code like `unite_connection` (letters, digits, dot, underscore): it names the use, not the value. */
  put(purpose: string, value: string): Promise<SecretRef>;
  /**
   * Stores a value under a reference made before by `newSecretRef`. The caller commits the reference to the database first,
   * so a crash can never leave a secret that no row names. A reference that already holds a value is refused (`invalid`).
   */
  putAt(ref: SecretRef, value: string): Promise<void>;
  /** Only the Unite HTTP client calls this. */
  reveal(ref: SecretRef): Promise<string>;
  rotate(ref: SecretRef, value: string): Promise<void>;
  remove(ref: SecretRef): Promise<void>;
}

/**
 * Whether the store holds a value behind this reference, for code that must know it and may not see it. The value stays in here.
 * Any other failure of the store is thrown: "I could not look" is never "it is not there".
 */
export async function isStored(store: SecretStore, ref: SecretRef): Promise<boolean> {
  try {
    await store.reveal(ref);
    return true;
  } catch (e) {
    if (e instanceof SecretError && e.code === 'not_found') return false;
    throw e;
  }
}

const PURPOSE = /^[a-z][a-z0-9._]{0,59}$/;
const REF = /^sec_[a-z][a-z0-9._]{0,59}_[0-9a-f]{32}$/;

/** A new, unused reference. Nothing is stored yet. */
export function newSecretRef(purpose: string): SecretRef {
  if (!PURPOSE.test(purpose)) throw new SecretError('invalid');
  return `sec_${purpose}_${randomBytes(16).toString('hex')}` as SecretRef;
}

function checkValue(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > 10_000)
    throw new SecretError('invalid');
}

function checkRef(ref: string): void {
  if (!REF.test(ref)) throw new SecretError('not_found'); // a malformed reference answers like an unknown one
}

export class InMemorySecretStore implements SecretStore {
  readonly #values = new Map<string, string>();

  async put(purpose: string, value: string): Promise<SecretRef> {
    checkValue(value);
    const ref = newSecretRef(purpose);
    this.#values.set(ref, value);
    return ref;
  }

  async putAt(ref: SecretRef, value: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    if (this.#values.has(ref)) throw new SecretError('invalid');
    this.#values.set(ref, value);
  }

  async reveal(ref: SecretRef): Promise<string> {
    checkRef(ref);
    const v = this.#values.get(ref);
    if (v === undefined) throw new SecretError('not_found');
    return v;
  }

  async rotate(ref: SecretRef, value: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    if (!this.#values.has(ref)) throw new SecretError('not_found');
    this.#values.set(ref, value);
  }

  async remove(ref: SecretRef): Promise<void> {
    checkRef(ref);
    if (!this.#values.delete(ref)) throw new SecretError('not_found');
  }

  /** Test helper: how many secrets are held (never the values). */
  get size(): number {
    return this.#values.size;
  }
}

/**
 * Development only: one JSON file in a git-ignored folder (mode 0600). Refused when NODE_ENV is production: a
 * production deployment must use a real secret manager. Writes are atomic (temp file, then rename); calls are
 * serialised so two puts never lose each other.
 */
export class LocalFileSecretStore implements SecretStore {
  readonly #file: string;
  #queue: Promise<unknown> = Promise.resolve();

  /** `env` is passed in by the composition root (config), never read from the process here. */
  constructor(dir: string, env: { NODE_ENV?: string | undefined }) {
    if (env.NODE_ENV === 'production') throw new SecretError('refused');
    this.#file = path.join(dir, 'secrets.local.json');
  }

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #load(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(this.#file, 'utf8')) as Record<string, string>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
  }

  async #save(all: Record<string, string>): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const tmp = `${this.#file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(all), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.#file);
  }

  async put(purpose: string, value: string): Promise<SecretRef> {
    checkValue(value);
    const ref = newSecretRef(purpose);
    return this.#exclusive(async () => {
      const all = await this.#load();
      all[ref] = value;
      await this.#save(all);
      return ref;
    });
  }

  async putAt(ref: SecretRef, value: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    return this.#exclusive(async () => {
      const all = await this.#load();
      if (all[ref] !== undefined) throw new SecretError('invalid');
      all[ref] = value;
      await this.#save(all);
    });
  }

  async reveal(ref: SecretRef): Promise<string> {
    checkRef(ref);
    return this.#exclusive(async () => {
      const v = (await this.#load())[ref];
      if (v === undefined) throw new SecretError('not_found');
      return v;
    });
  }

  async rotate(ref: SecretRef, value: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    return this.#exclusive(async () => {
      const all = await this.#load();
      if (all[ref] === undefined) throw new SecretError('not_found');
      all[ref] = value;
      await this.#save(all);
    });
  }

  async remove(ref: SecretRef): Promise<void> {
    checkRef(ref);
    return this.#exclusive(async () => {
      const all = await this.#load();
      if (all[ref] === undefined) throw new SecretError('not_found');
      delete all[ref];
      await this.#save(all);
    });
  }
}
