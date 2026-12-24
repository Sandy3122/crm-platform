// A clinic moved to another tenant (M12-02a): the source's waiting runs about a visit still to come end here, and the target
// sets the reminders up again (M12-02c). Every workflow about a coming visit, not only those that look like reminders.
// Runs about people, leads, past or cancelled visits are left waiting: the source can never run them, and a cancelled move
// gives them back. Called only by src/platform/restore/moved-source.ts, in its transaction.
//
// M16-08a2: a run that a worker is just looking at may start the next Setup's run when its lock is free; that run is not
// in the first look. So the end is repeated in rounds, as `endWaitingRuns` (records.ts) does, and each run ended here
// also ends its pass (`next_setup_id` emptied): no later Setup starts in the old tenant.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { WORKFLOW_TIMER_KIND } from './engine.ts';
import { END_ROUNDS } from './records.ts';

export const TENANT_MOVED = 'tenant_moved';

export async function endRunsOfComingBookings(tx: TenantTx, clock: Clock): Promise<number> {
  const now = clock.now();
  let ended = 0;
  for (let round = 0; round <= END_ROUNDS; round++) {
    // waits for a timer in progress, then looks at the run again; each round is a new look, so it also sees the run of a
    // later Setup that the timer started meanwhile
    const runs = await sql<{ id: string }>`
      select r.id
        from platform.workflow_run r
        join platform.booking b on b.tenant_id = r.tenant_id and b.id = r.entity_id
       where r.state = 'waiting' and r.entity_type = 'booking' and b.status = 'booked' and b.starts_at > ${now}
       order by r.id
         for update of r`.execute(tx.db);
    const ids = runs.rows.map((r) => r.id);
    if (ids.length === 0) return ended;
    // still some after the last round: the move fails and rolls back, rather than leave a Setup to run in the old tenant
    if (round === END_ROUNDS) break;
    await sql`
      update platform.workflow_run
         set state = 'exited', reason = ${TENANT_MOVED}, updated_at = ${now}, next_setup_id = null
       where id = any(${ids}::uuid[])`.execute(tx.db);
    await sql`
      update platform.work_item
         set state = 'dropped', finished_at = ${now}, lease_until = null, last_error_code = ${TENANT_MOVED}
       where kind = ${WORKFLOW_TIMER_KIND} and state = 'ready' and ref_id = any(${ids}::uuid[])`.execute(
      tx.db,
    );
    ended += ids.length;
  }
  throw new Error('waiting_runs_left');
}

/** The coming bookings whose reminder run a move ended (ids only), for the list staff act on. */
export async function bookingsOfEndedRuns(tx: TenantTx, clock: Clock): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select distinct b.id
      from platform.workflow_run r
      join platform.booking b on b.tenant_id = r.tenant_id and b.id = r.entity_id
     where r.state = 'exited' and r.reason = ${TENANT_MOVED} and r.entity_type = 'booking'
       and b.status = 'booked' and b.starts_at > ${clock.now()}`.execute(tx.db);
  return r.rows.map((x) => x.id);
}
