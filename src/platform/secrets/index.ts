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
//  * The store knows which tenant a secret belongs to, so an offboarding can remove one that no row names any more (M12-06c).
//    The tenant is kept beside the reference, not in it: `platform.webhook_key` checks the form of its references (000077).
//    A secret stored before M12-06c has no tenant: it works as always and goes through the row that names it.
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isUuid } from '../ids.ts';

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
  /**
   * `tenantId` is the tenant the secret belongs to. `purpose` is a short code like `unite_connection` (letters, digits, dot,
   * underscore): it names the use, not the value.
   */
  put(tenantId: string, purpose: string, value: string): Promise<SecretRef>;
  /**
   * Stores a value under a reference made before by `newSecretRef`. The caller commits the reference to the database first,
   * so a crash can never leave a secret that no row names. A reference that already holds a value is refused (`invalid`).
   */
  putAt(tenantId: string, ref: SecretRef, value: string): Promise<void>;
  /** Only the Unite HTTP client calls this. */
  reveal(ref: SecretRef): Promise<string>;
  /** The secret stays the tenant's it was stored for. */
  rotate(ref: SecretRef, value: string): Promise<void>;
  remove(ref: SecretRef): Promise<void>;
  /**
   * Removes every secret stored for this tenant and answers how many. Only the deletion of a tenant calls this
   * (tenancy/offboarding.ts). Safe to repeat: none left answers 0. Any failure throws, also half way: "I could not look" is
   * never "there is nothing".
   *
   * For the AWS store (go-live): the reference is the name and the tenant a tag, set in the same create call. List by the tag,
   * every page, and compare the WHOLE tag (key and value) before each delete, because the filter matches the start of a value [1].
   * A secret that is already gone is fine; a page that fails is an error. A list "might not reflect changes from the last five
   * minutes" [2], so the operator's "run delete again" matters there. By default the list leaves out secrets that wait for
   * their deletion (IncludePlannedDeletion) [2]. Read on 2026-12-24, not tried against AWS:
   * [1] https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_Filter.html
   * [2] https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_ListSecrets.html
   */
  removeAllOf(tenantId: string): Promise<number>;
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

/** The same rule for both stores: a whole tenant id, so an empty or shortened one can never stand for more than one tenant. */
function checkTenant(tenantId: string): void {
  if (!isUuid(tenantId)) throw new SecretError('invalid');
}

export class InMemorySecretStore implements SecretStore {
  readonly #values = new Map<string, { tenant: string; value: string }>();

  async put(tenantId: string, purpose: string, value: string): Promise<SecretRef> {
    checkTenant(tenantId);
    checkValue(value);
    const ref = newSecretRef(purpose);
    this.#values.set(ref, { tenant: tenantId, value });
    return ref;
  }

  async putAt(tenantId: string, ref: SecretRef, value: string): Promise<void> {
    checkTenant(tenantId);
    checkRef(ref);
    checkValue(value);
    if (this.#values.has(ref)) throw new SecretError('invalid');
    this.#values.set(ref, { tenant: tenantId, value });
  }

  async reveal(ref: SecretRef): Promise<string> {
    checkRef(ref);
    const v = this.#values.get(ref);
    if (v === undefined) throw new SecretError('not_found');
    return v.value;
  }

  async rotate(ref: SecretRef, value: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    const v = this.#values.get(ref);
    if (v === undefined) throw new SecretError('not_found');
    this.#values.set(ref, { ...v, value });
  }

  async remove(ref: SecretRef): Promise<void> {
    checkRef(ref);
    if (!this.#values.delete(ref)) throw new SecretError('not_found');
  }

  async removeAllOf(tenantId: string): Promise<number> {
    checkTenant(tenantId);
    const refs = this.refs(tenantId);
    for (const ref of refs) this.#values.delete(ref);
    return refs.length;
  }

  /** Test helper: how many secrets are held (never the values). */
  get size(): number {
    return this.#values.size;
  }

  /** Test helper: the references held, of one tenant or of all (never the values). */
  refs(tenantId?: string): string[] {
    return [...this.#values]
      .filter(([, v]) => tenantId === undefined || v.tenant === tenantId)
      .map(([r]) => r);
  }
}

/** An entry of the file: with its tenant, or only the value (stored before M12-06c: whose it is, nobody can say). */
type FileEntry = string | { tenant: string; value: string };

// The file can be edited by hand, so an entry can be anything. A wrong one belongs to nobody, like an old one: it must not stop
// the deletion of every tenant. Reading its value is an error, never "not there".
function entryTenant(v: unknown): string | undefined {
  const tenant = (v as { tenant?: unknown } | null)?.tenant;
  return typeof tenant === 'string' ? tenant : undefined;
}
function entryValue(v: unknown): string {
  const value = typeof v === 'string' ? v : (v as { value?: unknown } | null)?.value;
  if (typeof value !== 'string') throw new SecretError('invalid');
  return value;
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

  async #load(): Promise<Record<string, FileEntry>> {
    try {
      return JSON.parse(await readFile(this.#file, 'utf8')) as Record<string, FileEntry>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
  }

  async #save(all: Record<string, FileEntry>): Promise<void> {
    await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const tmp = `${this.#file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(all), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.#file);
  }

  async put(tenantId: string, purpose: string, value: string): Promise<SecretRef> {
    checkTenant(tenantId);
    checkValue(value);
    const ref = newSecretRef(purpose);
    return this.#exclusive(async () => {
      const all = await this.#load();
      all[ref] = { tenant: tenantId, value };
      await this.#save(all);
      return ref;
    });
  }

  async putAt(tenantId: string, ref: SecretRef, value: string): Promise<void> {
    checkTenant(tenantId);
    checkRef(ref);
    checkValue(value);
    return this.#exclusive(async () => {
      const all = await this.#load();
      if (all[ref] !== undefined) throw new SecretError('invalid');
      all[ref] = { tenant: tenantId, value };
      await this.#save(all);
    });
  }

  async reveal(ref: SecretRef): Promise<string> {
    checkRef(ref);
    return this.#exclusive(async () => {
      const v = (await this.#load())[ref];
      if (v === undefined) throw new SecretError('not_found');
      return entryValue(v);
    });
  }

  async rotate(ref: SecretRef, value: string): Promise<void> {
    checkRef(ref);
    checkValue(value);
    return this.#exclusive(async () => {
      const all = await this.#load();
      const old = all[ref];
      if (old === undefined) throw new SecretError('not_found');
      const tenant = entryTenant(old);
      all[ref] = tenant === undefined ? value : { tenant, value };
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

  async removeAllOf(tenantId: string): Promise<number> {
    checkTenant(tenantId);
    return this.#exclusive(async () => {
      const all = await this.#load();
      const kept = Object.entries(all).filter(([, v]) => entryTenant(v) !== tenantId);
      const gone = Object.keys(all).length - kept.length;
      if (gone > 0) await this.#save(Object.fromEntries(kept));
      return gone;
    });
  }
}

export {
  SECRET_CACHE_MAX,
  SECRET_CACHE_TTL_MS,
  SECRET_NOT_FOUND_TTL_MS,
  type SecretCheck,
  SecretCheckCache,
} from './cache.ts';
