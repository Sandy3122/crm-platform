// The polls after a restore or a move (M12-02b). A Location that was not compared with Unite before its clinic reopened still
// holds the visits of the export: its first poll would tell the workflows about every difference, and a patient would get a
// second message about a cancellation. So that poll applies QUIETLY: origin `restore`, no business event, and the changes are
// listed for staff. No operator has to remember this, and nothing marks a Location as "quiet": it is quiet until it is proven
// compared, so a crash, a failed read or a paused connection leaves it quiet.
//
// Proof is an audit row written in the transaction that applied the answer, holding how many loads had begun then
// (`restoresBegun`, a count that only grows). A later load makes the count differ, and the proof is no longer valid.
//  * a complete read before the reopening (`unite.restore_read`) covers every window;
//  * a window's own quiet poll (`unite.restore_poll`) covers that window for the range it read. The ranges move on by a day:
//    until a wide window (nightly or sweep) was applied quietly too, a new day's range is applied quietly once more, because
//    its last day may hold a visit no window has compared yet.
// A tenant that nothing was ever loaded into: one count that answers 0, and the poll is as it always was.
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { restoresBegun } from '../tenancy/restore-marker.ts';
import type { WindowKind } from './windows.ts';

export const UNITE_RESTORE_READ = 'unite.restore_read';
export const UNITE_RESTORE_POLL = 'unite.restore_poll';

interface PolledWindow {
  locationId: string;
  window: WindowKind;
  range: { from: string; to: string };
}
const day = (local: string): string => local.slice(0, 10);

/** How many loads began, when this poll must apply quietly; null: an ordinary poll. Call it in the applying transaction. */
export async function quietAfterRestore(tx: TenantTx, w: PolledWindow): Promise<number | null> {
  const restores = await restoresBegun(tx);
  if (restores === 0) return null;
  const r = await sql<{ compared: boolean }>`
    with seen as (
      select action, data from platform.audit_log
       where entity_type = 'location' and entity_id = ${w.locationId}
         and action in (${UNITE_RESTORE_READ}, ${UNITE_RESTORE_POLL})
         and data ->> 'result' = 'complete' and data ->> 'tenant' = ${tx.tenantId}
         and data ->> 'restores' = ${String(restores)}
    )
    select exists (select 1 from seen where action = ${UNITE_RESTORE_READ})
        or (exists (select 1 from seen where action = ${UNITE_RESTORE_POLL} and data ->> 'window' = ${w.window})
            and exists (select 1 from seen
                         where action = ${UNITE_RESTORE_POLL}
                           and (data ->> 'window' in ('nightly', 'sweep')
                                or (data ->> 'window' = ${w.window} and data ->> 'from' = ${day(w.range.from)}
                                    and data ->> 'to' = ${day(w.range.to)})))) as compared`.execute(tx.db);
  return r.rows[0]?.compared === true ? null : restores;
}

/** The proof of a quiet poll, and what the staff list finds its changes by (the correlation id). */
export async function recordQuietPoll(
  tx: TenantTx,
  w: PolledWindow & { restores: number; correlationId: string; askedAt: Date; appointments: number },
): Promise<void> {
  const t = await tx.db.selectFrom('platform.tenant').select('mode_changes').executeTakeFirstOrThrow();
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: UNITE_RESTORE_POLL,
    entityType: 'location',
    entityId: w.locationId,
    correlationId: w.correlationId,
    data: {
      tenant: tx.tenantId,
      mode_changes: t.mode_changes,
      restores: w.restores,
      result: 'complete',
      window: w.window,
      from: day(w.range.from),
      to: day(w.range.to),
      asked_at: w.askedAt.toISOString(),
      n_appointments: w.appointments,
    },
  });
}
