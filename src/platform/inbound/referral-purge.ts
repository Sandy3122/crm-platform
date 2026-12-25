// The WhatsApp click id inside a sender's first referral (M16-06; PADR-101 point 9). `inbound.whatsapp_conversation`
// keeps the referral of a sender's first message; its `ctwa_clid` is taken out 90 days after that message was sent
// (first_touch_at; older rows: when the row was made), the rest of the
// referral stays (it describes the ad and goes with the person). The thread's own copy is in conversation_identifier; the
// conversation module's 90-day deletion (src/modules/conversation/click-id-purge.ts) calls this in the same run.
// The database lets an update of the referral only take that key out (trigger of migration 000090).
import { sql, type TenantTx } from '../db/index.ts';

/**
 * The due sender rows, in two arms that never overlap, each served by a partial index on plain columns (an expression index is
 * not searched under row level security): by the time the first message was sent (index whatsapp_conversation_referral_click_sent),
 * and rows without one, older rows and older exports, by when the row was made (index whatsapp_conversation_referral_click_untimed).
 */
const ARMS = (cutoff: Date) => [
  sql<boolean>`w.first_touch_referral ? 'ctwa_clid' and w.first_touch_at is not null and w.first_touch_at <= ${cutoff}`,
  sql<boolean>`w.first_touch_referral ? 'ctwa_clid' and w.first_touch_at is null and w.created_at <= ${cutoff}`,
];
/** only an object loses a key (a referral is always one; the check keeps `-` from failing on anything else) */
const OBJECT = sql<boolean>`jsonb_typeof(w.first_touch_referral) = 'object'`;

/** Whether a sender row of the caller's tenant is due. */
export async function referralClickIdsDue(tx: TenantTx, cutoff: Date): Promise<boolean> {
  for (const arm of ARMS(cutoff)) {
    const r = await sql<{ due: boolean }>`
      select exists (select 1 from inbound.whatsapp_conversation w where ${arm} and ${OBJECT}) as due`.execute(
      tx.db,
    );
    if (r.rows[0]?.due === true) return true;
  }
  return false;
}

/**
 * Take the click id out of at most `limit` due referrals, each arm in a statement of its own. A sender row another transaction
 * holds (a message being processed, an erasure) is skipped, never waited for; the caller comes back for it. `for no key update`:
 * a message sent to this sender (whose attempt names the row by a foreign key) never waits for it. Answers how many.
 */
export async function purgeReferralClickIds(tx: TenantTx, cutoff: Date, limit: number): Promise<number> {
  let done = 0;
  for (const arm of ARMS(cutoff)) {
    if (done >= limit) break;
    const r = await sql<{ n: number }>`
      with due as (
        select w.tenant_id, w.id from inbound.whatsapp_conversation w
         where ${arm} and ${OBJECT}
         limit ${limit - done} for no key update of w skip locked
      ), gone as (
        update inbound.whatsapp_conversation t
           set first_touch_referral = t.first_touch_referral - 'ctwa_clid'
          from due
         where t.tenant_id = due.tenant_id and t.id = due.id
        returning 1
      ) select count(*)::int as n from gone`.execute(tx.db);
    done += r.rows[0]?.n ?? 0;
  }
  return done;
}

/**
 * An erasure (M16-06a): the referral of the first message and its time are emptied, in the erasure's own transaction, on the
 * sender rows linked to these (the erased person's) threads, also when another Contact still uses the number: the referral is
 * the erased thread's ad data, and the other Contact's thread has its own copy. The row itself stays; a row linked to another
 * thread is not touched. Nothing is waited for: a row a message holds right now answers `busy`, and the erasure is asked again.
 * Answers how many.
 */
export async function emptyReferralsOfThreads(
  tx: TenantTx,
  conversationIds: readonly string[],
): Promise<number | 'busy'> {
  if (conversationIds.length === 0) return 0;
  const r = await sql<{ held: number; wanted: number; n: number }>`
    with wanted as (
      select w.tenant_id, w.id from inbound.whatsapp_conversation w
       where w.conversation_id = any(${[...conversationIds]}::uuid[])
         and (w.first_touch_referral is not null or w.first_touch_at is not null)
    ), held as (
      select w.tenant_id, w.id from inbound.whatsapp_conversation w
       where (w.tenant_id, w.id) in (select tenant_id, id from wanted)
         for no key update of w skip locked
    ), gone as (
      update inbound.whatsapp_conversation t set first_touch_referral = null, first_touch_at = null
        from held where t.tenant_id = held.tenant_id and t.id = held.id
         and (select count(*) from held) = (select count(*) from wanted)
      returning 1
    ) select (select count(*)::int from held) as held, (select count(*)::int from wanted) as wanted,
             (select count(*)::int from gone) as n`.execute(tx.db);
  const row = r.rows[0];
  if (row && row.held < row.wanted) return 'busy';
  return row?.n ?? 0;
}
