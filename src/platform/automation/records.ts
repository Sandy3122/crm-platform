// When a record stops existing as itself, the workflow runs about it stop with it (PADR-051 `05d` 117: "runs for an erased
// Contact are cancelled"; M6-04). Called by the owning module, inside the same transaction as the erasure or the merge, so
// there is no moment where the record is gone and a run still waits to act on it. A run that is waiting has not acted yet;
// the reason is a code, never the person.
import type { Clock } from '../clock/index.ts';
import type { TenantTx } from '../db/index.ts';

export type RecordGoneReason = 'record_erased' | 'record_merged';

/** Ends every waiting run whose record is `entityType`/`entityId` (this tenant only: the transaction is the tenant's). */
export async function exitRunsOfRecord(
  tx: TenantTx,
  clock: Clock,
  entityType: string,
  entityId: string,
  reason: RecordGoneReason,
): Promise<number> {
  const r = await tx.db
    .updateTable('platform.workflow_run')
    .set({ state: 'exited', reason, updated_at: clock.now() })
    .where('entity_type', '=', entityType)
    .where('entity_id', '=', entityId)
    .where('state', '=', 'waiting')
    .executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0n);
}
