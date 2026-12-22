// Errors of the files helper. The message is a fixed code: never a key, a tenant id, a path or file content. A storage
// error keeps only the system error code (such as EACCES), never the original message, path or cause.
export type FilesErrorCode =
  | 'not_found'
  | 'invalid_key'
  | 'invalid_tenant'
  | 'integrity'
  | 'conflict'
  | 'storage';

const MESSAGES: Record<FilesErrorCode, string> = {
  not_found: 'files: not found',
  invalid_key: 'files: invalid key',
  invalid_tenant: 'files: invalid tenant',
  integrity: 'files: integrity check failed',
  conflict: 'files: the key collides with another key',
  storage: 'files: storage error',
};

const ERRNO = /^E[A-Z0-9]{1,30}$/;

export class FilesError extends Error {
  readonly code: FilesErrorCode;
  /** storage errors only: the system error code (EACCES, ENOSPC, ...), when there was one */
  readonly errno: string | undefined;
  constructor(code: FilesErrorCode, errno?: string) {
    super(MESSAGES[code]);
    this.name = 'FilesError';
    this.code = code;
    this.errno = errno !== undefined && ERRNO.test(errno) ? errno : undefined;
  }
}

/** The system error code of a thrown error, if it has one. */
export function errnoOf(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Passes a FilesError on; anything else becomes FilesError('storage') with the error code only (no message or cause). */
export function asFilesError(e: unknown): FilesError {
  return e instanceof FilesError ? e : new FilesError('storage', errnoOf(e));
}
