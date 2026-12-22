// The source of a move, before anything is written in the target (M12-02a; PADR-021, PADR-058 D 4). Two transactions of the
// source, in this order, each safe to stop after and to run again:
//   S1 the mark (tenancy/moved-out.ts, provisioning role): the source can never be opened again, so what it holds never runs;
//   S2 here, as the tenant: the waiting runs and the unsent messages of its coming bookings are ended, because the target
//      sets those reminders up again (M12-02c). Everything else the source holds stays as it is and never runs.
// Lock order of S2: the lifecycle lock (shared), the runs, their timer items, the send items, the attempts, the outbox: the
// order of the timer (run, then item) and of the send worker (item, then attempt). S2 takes no sender lock (M12-21): an
// erasure locks sender, Contact, attempts, outbox, and never a booking's run or a work item.
// Work a worker still holds is waited for by refusing (`work_in_flight`): a send may be with the provider, and an event or
// a timer could still start a run or hand over a send after S2 looked. A lease is at most a few minutes.
import { audit } from '../audit/index.ts';
import { endRunsOfComingBookings } from '../automation/moved-out.ts';
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { endSendsOfComingBookings } from '../messaging/moved-out.ts';
import { lifecycleLock } from '../tenancy/lifecycle.ts';
import { type MarkInput, markMovedOut, moveMarkOf } from '../tenancy/moved-out.ts';
import { pausedWorkInProgress } from '../work/index.ts';
import { RestoreRefused } from './core.ts';

/** Deletes the queued recipient and text of these attempts (the outbox table is the composition root's). */
export type DiscardOutbox = (tx: TenantTx, attemptIds: readonly string[]) => Promise<void>;

/** What a confirmed move ended in the source (counts only). A second run of the same move finds nothing left. */
export interface SourceEnded {
  runs: number;
  /** messages never handed to the provider: they will not be sent */
  sends: number;
  /** messages handed over whose result is not known (the worker died): never sent again */
  unknownSends: number;
}

/** Refuses while a worker holds work of the tenant that maintenance pauses. Writes nothing. */
export async function refuseWorkInFlight(tx: TenantTx, clock: Clock): Promise<void> {
  if (await pausedWorkInProgress(tx, clock.now())) throw new RestoreRefused('work_in_flight');
}

export async function closeMoveSource(
  db: Database,
  i: Omit<MarkInput, 'tenantId' | 'otherTenantId'> & {
    source: string;
    target: string;
    discardOutbox: DiscardOutbox;
  },
): Promise<SourceEnded> {
  const { source, target, discardOutbox, ...actor } = i;
  // S1
  if (!(await markMovedOut(db, { ...actor, tenantId: source, otherTenantId: target }))) {
    const now = await moveMarkOf(db, source);
    if (now?.movedTo && now.movedTo !== target) throw new RestoreRefused('source_moved');
    if (!now?.movedTo) throw new RestoreRefused('source_live'); // reopened since the first check
  }
  // S2
  return db.withTenant(source, async (tx) => {
    await lifecycleLock(tx, source, 'shared');
    const mark = await tx.db.selectFrom('platform.tenant').select('moved_to').executeTakeFirst();
    if (mark?.moved_to !== target) throw new RestoreRefused('move_cancelled');
    const runs = await endRunsOfComingBookings(tx, i.clock);
    // after the runs are locked: a timer that was in progress has committed, and what it handed over is seen here
    await refuseWorkInFlight(tx, i.clock);
    const sends = await endSendsOfComingBookings(tx, i.clock, discardOutbox);
    const ended: SourceEnded = { runs, sends: sends.stopped, unknownSends: sends.unknown };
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
