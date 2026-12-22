// A clinic moved to another tenant (M12-02a): the source's unsent messages about a visit still to come end here, with no
// staff Task and no alert (nobody works in the source any more). Called only by src/platform/restore/moved-source.ts, in its
// transaction and after its check that no worker holds a send with a live lease. So a claimed item here is a dead or
// stuck worker's: it finds its claim gone (`stillClaimedIn`) and never calls the provider. An attempt already `pending`
// may have reached the patient: its outcome is unknown and it is never sent again, as in the send sweep.
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { RECIPIENT_ERASED } from './send.ts';

export async function endSendsOfComingBookings(
  tx: TenantTx,
  clock: Clock,
  discardOutbox: (tx: TenantTx, attemptIds: readonly string[]) => Promise<void>,
): Promise<{ stopped: number; unknown: number }> {
  const now = clock.now();
  const COMING = sql`
      join platform.booking b on b.tenant_id = a.tenant_id and b.id = a.booking_id
     where a.status in ('queued', 'pending') and b.status = 'booked' and b.starts_at > ${now}`;
  // the items first, then the attempts: the order of the send worker
  const items = await sql<{ id: string }>`
    select w.id from platform.work_item w
     where w.state in ('ready', 'claimed')
       and w.id in (select a.work_item_id from inbound.message_attempt a ${COMING})
     order by w.id
       for update`.execute(tx.db);
  const open = await sql<{ id: string; status: 'queued' | 'pending' }>`
    select a.id, a.status from inbound.message_attempt a ${COMING}
     order by a.id
       for update of a`.execute(tx.db);
  if (open.rows.length === 0) return { stopped: 0, unknown: 0 };
  const idsIn = (status: string) => open.rows.filter((a) => a.status === status).map((a) => a.id);
  const queued = idsIn('queued');
  const pending = idsIn('pending');
  await sql`
    update inbound.message_attempt set status = 'failed', error_code = 'tenant_moved', updated_at = ${now}
     where id = any(${queued}::uuid[])`.execute(tx.db);
  await sql`
    update inbound.message_attempt
       set status = 'outcome_unknown', updated_at = ${now},
           error_code = case when error_code = ${RECIPIENT_ERASED} then error_code else 'send_outcome_unknown' end
     where id = any(${pending}::uuid[])`.execute(tx.db);
  await discardOutbox(
    tx,
    open.rows.map((a) => a.id),
  );
  await sql`
    update platform.work_item
       set state = 'dropped', finished_at = ${now}, lease_until = null, last_error_code = 'tenant_moved'
     where id = any(${items.rows.map((w) => w.id)}::uuid[])`.execute(tx.db);
  return { stopped: queued.length, unknown: pending.length };
}

/** The coming bookings with a message a move ended, or one whose outcome is unknown (ids only). */
export async function bookingsOfEndedSends(tx: TenantTx, clock: Clock): Promise<string[]> {
  const r = await sql<{ id: string }>`
    select distinct b.id
      from inbound.message_attempt a
      join platform.booking b on b.tenant_id = a.tenant_id and b.id = a.booking_id
     where (a.error_code = 'tenant_moved' or a.status = 'outcome_unknown')
       and b.status = 'booked' and b.starts_at > ${clock.now()}`.execute(tx.db);
  return r.rows.map((x) => x.id);
}
