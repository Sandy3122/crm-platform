// A part of a transaction that may fail without taking the rest with it (M12-13). After a database error PostgreSQL refuses
// every further statement of the transaction until it goes back to a savepoint, so catching the error alone is not enough.
// For src/platform, and for the composition root (src/app) when it reports the fault it caught (M16-03a). A module that needs it
// asks for a platform helper, so nobody uses it to hide an error.
// This is not a nested transaction: nothing is kept unless the caller's own transaction commits.
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.ts';

const openSavepoint = new AsyncLocalStorage<true>();

/** Whether this unit of work is inside `withSavepoint` (M16-08e): `readOnlyFromHere` refuses to start there. */
export const insideSavepoint = (): boolean => openSavepoint.getStore() === true;

/** Runs `part`; when it throws, everything it wrote is undone, the transaction stays usable and the error goes to the caller. */
export async function withSavepoint<T>(tx: { db: Transaction<DB> }, part: () => Promise<T>): Promise<T> {
  await sql`savepoint part`.execute(tx.db);
  try {
    const result = await openSavepoint.run(true, part);
    await sql`release savepoint part`.execute(tx.db);
    return result;
  } catch (e) {
    await sql`rollback to savepoint part`.execute(tx.db);
    await sql`release savepoint part`.execute(tx.db);
    throw e;
  }
}
