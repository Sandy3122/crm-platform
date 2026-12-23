// A database refusal of a restore, as a named code (M11-12, M12-02h): the SQLSTATE only, never the database's own text.
import { RestoreRefused } from './core.ts';

/** A database error's SQLSTATE (five characters), or undefined for anything else. */
export const sqlstateOf = (e: unknown): string | undefined => {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' && /^[0-9A-Z]{5}$/.test(c) ? c : undefined;
};

/** The statement limit (57014) and the lock limit (55P03). The database does not say whether a lock or a slow statement was the cause. */
const WAITED: ReadonlySet<string> = new Set(['57014', '55P03']);

/** What the database refused while rows of `entity` were written. */
export async function loading<T>(entity: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    const state = sqlstateOf(e);
    if (state) throw new RestoreRefused(WAITED.has(state) ? 'waited_too_long' : 'load_failed', entity, state);
    throw e;
  }
}

/** Around a whole command: a wait that ran out anywhere (a lock of another command, the claim, the marker) is a named refusal. */
export async function namingWaits<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    const state = sqlstateOf(e);
    if (state && WAITED.has(state)) throw new RestoreRefused('waited_too_long', undefined, state);
    throw e;
  }
}
