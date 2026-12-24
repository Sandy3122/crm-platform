// When a record stops existing as itself, the workflow runs about it stop with it (PADR-051 `05d` 117: "runs for an erased
// Contact are cancelled"; M6-04). Called by the owning module, inside the same transaction as the erasure or the merge, so
// there is no moment where the record is gone and a run still waits to act on it. A run that is waiting has not acted yet;
// the reason is a code, never the person.
//
// M16-08a2: one event can have a run per Setup, and a run that a worker is just looking at may start the next Setup's run
// in its own transaction. `endWaitingRuns` is the one way to end waiting runs from outside (erasure, merge, cancel at
// publish, archive): it ends them, ends their passes (no later Setup starts), and looks again until none is left.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';

export type RecordGoneReason = 'record_erased' | 'record_merged';

/** Which waiting runs to end: every filter given must hold (this tenant only: the transaction is the tenant's). */
export interface WaitingRuns {
  workflowId?: string;
  entityType?: string;
  entityId?: string;
  /** only runs pinned to a version below this one */
  versionBelow?: number;
}

/**
 * One round more than an automation has Setups (10): each round ends what is waiting now; a run being looked at by a
 * worker in that moment is ended when its lock is free, and the run it started for the next Setup in the next round.
 */
export const END_ROUNDS = 11;

/**
 * Ends every waiting run that matches, with `reason`, and the pass of each (`next_setup_id` emptied, so no later Setup
 * starts). Repeats while any is still waiting; throws when some are still waiting after the last round, so the caller's
 * transaction rolls back instead of leaving a Setup to run after an erasure or an archive.
 */
export async function endWaitingRuns(
  tx: TenantTx,
  which: WaitingRuns,
  reason: string,
  now: Date,
): Promise<number> {
  const where = sql.join(
    [
      sql`state = 'waiting'`,
      ...(which.workflowId !== undefined ? [sql`workflow_id = ${which.workflowId}`] : []),
      ...(which.entityType !== undefined ? [sql`entity_type = ${which.entityType}`] : []),
      ...(which.entityId !== undefined ? [sql`entity_id = ${which.entityId}`] : []),
      ...(which.versionBelow !== undefined ? [sql`workflow_version < ${which.versionBelow}`] : []),
    ],
    sql` and `,
  );
  let ended = 0;
  for (let round = 0; round < END_ROUNDS; round++) {
    const r = await sql`
      update platform.workflow_run set state = 'exited', reason = ${reason}, updated_at = ${now}, next_setup_id = null
       where ${where}`.execute(tx.db);
    ended += Number(r.numAffectedRows ?? 0n);
    const left = await sql`select 1 from platform.workflow_run where ${where} limit 1`.execute(tx.db);
    if (left.rows.length === 0) return ended;
  }
  throw new Error('waiting_runs_left');
}

/** Ends every waiting run whose record is `entityType`/`entityId`, and the passes they belong to. */
export async function exitRunsOfRecord(
  tx: TenantTx,
  clock: Clock,
  entityType: string,
  entityId: string,
  reason: RecordGoneReason,
): Promise<number> {
  return endWaitingRuns(tx, { entityType, entityId }, reason, clock.now());
}
