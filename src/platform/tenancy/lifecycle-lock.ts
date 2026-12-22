// The lifecycle lock in its own small file, so code the lifecycle commands themselves depend on can take it too.
import { sql, type TenantTx } from '../db/index.ts';

/**
 * The per-tenant lifecycle lock, held to the end of the caller's transaction (M11-12). A lifecycle command takes it
 * exclusive before it changes the state or mode; the restore tool takes it shared in every batch and in its marker
 * transaction, then re-reads state and mode. So maintenance cannot end (nor the tenant be suspended) while a restore batch
 * writes, and a batch never writes after a change it did not see.
 */
export async function lifecycleLock(
  tx: TenantTx,
  tenantId: string,
  mode: 'exclusive' | 'shared',
): Promise<void> {
  const key = sql`hashtextextended(${`tenant-lifecycle:${tenantId}`}, 0)`;
  await (mode === 'exclusive'
    ? sql`select pg_advisory_xact_lock(${key})`
    : sql`select pg_advisory_xact_lock_shared(${key})`
  ).execute(tx.db);
}
