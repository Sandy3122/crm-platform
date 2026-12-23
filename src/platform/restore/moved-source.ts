// The start of a move, before anything is written in the target (M12-02a; PADR-021, PADR-058 D 4). First the target is
// claimed (tenancy/moved-out.ts): from then on it cannot be opened until the whole load has finished. Then two transactions
// of the source, in this order. Each of the three is safe to stop after and to run again:
//   S1 the mark (tenancy/moved-out.ts, provisioning role): the source can never be opened again, so what it holds never runs;
//   S2 here, as the tenant: the waiting runs and the unsent messages of its coming bookings are ended, because the target
//      sets those reminders up again (M12-02c). Everything else the source holds stays as it is and never runs.
// Lock order of S2: the lifecycle lock (shared), the runs, their timer items, the send items, the attempts, the outbox: the
// order of the timer (run, then item) and of the send worker (item, then attempt). S2 takes no sender lock (M12-21): an
// erasure locks sender, Contact, attempts, outbox, and never a booking's run or a work item.
// Work a worker still holds is waited for by refusing (`work_in_flight`): a send may be with the provider, and an event or
// a timer could still start a run or hand over a send after S2 looked. A dead worker's work is waited for a little longer
// than its lease (LEASE_MARGIN_MS).
import { audit } from '../audit/index.ts';
import { bookingsOfEndedRuns, endRunsOfComingBookings } from '../automation/moved-out.ts';
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { bookingsOfEndedSends, endSendsOfComingBookings } from '../messaging/moved-out.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { madeForThisStay } from '../tenancy/move-export-mark.ts';
import {
  claimMoveTarget,
  clearMovedOut,
  type MarkInput,
  markMovedOut,
  moveMarkOf,
} from '../tenancy/moved-out.ts';
import { pausedWorkInProgress } from '../work/index.ts';
import { RestoreRefused } from './core.ts';

/** Deletes the queued recipient and text of these attempts (the outbox table is the composition root's). */
export type DiscardOutbox = (tx: TenantTx, attemptIds: readonly string[]) => Promise<void>;

/** What a confirmed move ended in the source. A second run of the same move ends nothing more; its list is whole again. */
export interface SourceEnded {
  runs: number;
  /** messages never handed to the provider: they will not be sent */
  sends: number;
  /** messages handed over whose result is not known (the worker died): never sent again */
  unknownSends: number;
  /** ids of the coming bookings whose reminder or message was ended by a move of this clinic: staff must act on each */
  bookings: string[];
}

/**
 * The coming bookings of the tenant whose reminder run or message a move ended (ids only, sorted). Read from the rows a move
 * leaves, so the list can be printed again, and after a cancel. A message of unknown outcome is listed too.
 */
export async function bookingsEndedByMove(tx: TenantTx, clock: Clock): Promise<string[]> {
  const ids = [...(await bookingsOfEndedRuns(tx, clock)), ...(await bookingsOfEndedSends(tx, clock))];
  return [...new Set(ids)].sort();
}

/** Refuses while a worker holds work of the tenant that maintenance pauses. Writes nothing. */
export async function refuseWorkInFlight(tx: TenantTx, clock: Clock): Promise<void> {
  if (await pausedWorkInProgress(tx, clock.now())) throw new RestoreRefused('work_in_flight');
}

/** The target is sealed: whether the cancel has freed the source too, or stopped before that. */
const cancelledOrHalf = async (db: Database, source: string, target: string) =>
  (await moveMarkOf(db, source))?.movedTo === target ? 'cancel_unfinished' : 'move_cancelled';

export async function closeMoveSource(
  db: Database,
  i: Omit<MarkInput, 'tenantId' | 'otherTenantId'> & {
    source: string;
    target: string;
    /** the target's count of maintenance changes, as checked */
    targetChanges: number;
    /** M12-02d: the source's own count, as checked, and the export that is loaded */
    sourceChanges?: number;
    exportId?: string;
    discardOutbox: DiscardOutbox;
  },
): Promise<SourceEnded> {
  const { source, target, targetChanges, sourceChanges, exportId, discardOutbox, ...actor } = i;
  // the claim; it stays when S1 is refused below: that target can then only go on with this move or be cancelled
  if (!(await claimMoveTarget(db, { ...actor, tenantId: target, otherTenantId: source }))) {
    const now = await moveMarkOf(db, target);
    if (now?.movedTo) throw new RestoreRefused(await cancelledOrHalf(db, source, target));
    if (now?.moveSource !== source) throw new RestoreRefused('target_not_new');
    if (now.modeChanges !== targetChanges) throw new RestoreRefused('target_opened');
  }
  // S1
  const marked = { ...actor, tenantId: source, otherTenantId: target, targetChanges, sourceChanges };
  if (!(await markMovedOut(db, marked))) {
    const now = await moveMarkOf(db, source);
    if (now?.movedTo && now.movedTo !== target) throw new RestoreRefused('source_moved');
    // reopened since the first check, or (M12-02d) its offboarding was requested, or it was opened and closed again: the export
    // is then older than this maintenance
    if (
      !now?.movedTo &&
      now?.offboardingStep === null &&
      now.state === 'active' &&
      now.mode === 'maintenance'
    )
      throw new RestoreRefused('export_before_maintenance');
    if (!now?.movedTo)
      throw new RestoreRefused(now && now.offboardingStep !== null ? 'offboarding_started' : 'source_live');
  }
  // a cancel may have sealed the target between the claim and S1, and found no mark to clear: take ours off again
  if ((await moveMarkOf(db, target))?.movedTo === source) {
    await clearMovedOut(db, { ...actor, tenantId: source, otherTenantId: target });
    throw new RestoreRefused('move_cancelled');
  }
  // S2
  return db.withTenant(source, async (tx) => {
    await lifecycleLock(tx, source, 'shared');
    const mark = await tx.db.selectFrom('platform.tenant').select('moved_to').executeTakeFirst();
    if (mark?.moved_to !== target) throw new RestoreRefused('move_cancelled');
    // something was loaded into the old clinic between the check and the mark: nothing has ended yet, the move can be cancelled
    if (exportId !== undefined && !(await madeForThisStay(tx, exportId)))
      throw new RestoreRefused('export_before_maintenance');
    const runs = await endRunsOfComingBookings(tx, i.clock);
    // after the runs are locked: a timer that was in progress has committed, and what it handed over is seen here
    await refuseWorkInFlight(tx, i.clock);
    const sends = await endSendsOfComingBookings(tx, i.clock, discardOutbox);
    const ended: SourceEnded = {
      runs,
      sends: sends.stopped,
      unknownSends: sends.unknown,
      bookings: await bookingsEndedByMove(tx, i.clock),
    };
    if (runs + sends.stopped + sends.unknown > 0)
      await audit(tx, {
        actorType: 'operator',
        actorId: null,
        action: 'tenant.moved_out_work_ended',
        entityType: 'tenant',
        entityId: source,
        correlationId: i.correlationId,
        data: {
          ...(i.operator !== undefined ? { operator: i.operator } : {}),
          ...(i.ticket !== undefined ? { ticket: i.ticket } : {}),
          other_tenant: target,
          n_runs: ended.runs,
          n_sends: ended.sends,
          n_unknown_sends: ended.unknownSends,
        },
      });
    return ended;
  });
}
