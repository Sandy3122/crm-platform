// M16-11b (plan 6): the ad-result part of an erasure, run inside the erasure's transaction after the Inquiry module's part (which
// deletes the leads' result seeds). A waiting result of the erased person never tried ends `not_sent` / `erased`; one tried before
// (M16-12a), being sent or checked ends
// `unknown` / `erased` (it may have reached the platform; an answer that comes back later writes nothing, because the row is no
// longer `sending`). Every row of the person loses the ids that could link it to them (event id, request id, the platform's code,
// the value sent) and any correction. The rows stay, for counts. What was already sent cannot be taken back here: the hook says
// how many (`ad_results_already_sent`).

import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { ErasureHook } from '../contact/index.ts';
import { listInquiriesOfContact } from '../inquiry/index.ts';

/** Ends and empties the records of these leads; answers how many stopped and how many had already left us. */
export async function eraseAdResultsOfInquiries(
  tx: TenantTx,
  now: Date,
  inquiryIds: readonly string[],
): Promise<{ ad_results_stopped: number; ad_results_already_sent: number }> {
  if (inquiryIds.length === 0) return { ad_results_stopped: 0, ad_results_already_sent: 0 };
  const ids = [...inquiryIds];
  const sent = await sql<{ n: number }>`
    select count(*)::int as n from adresult.ad_result
     where inquiry_id = any(${ids}::uuid[]) and (first_attempt_at is not null or state = 'sending')`.execute(
    tx.db,
  );
  const stopped = await sql<{ id: string }>`
    update adresult.ad_result
       set state = case when state = 'waiting' and attempts = 0 then 'not_sent' else 'unknown' end,
           reason = 'erased', finished_at = ${now}, lease_until = null, next_attempt_at = null,
           first_attempt_at = case when state = 'sending' then coalesce(first_attempt_at, last_attempt_at)
                                   else first_attempt_at end
     where inquiry_id = any(${ids}::uuid[]) and state in ('waiting', 'sending', 'checking')
    returning id`.execute(tx.db);
  await sql`
    update adresult.ad_result
       set event_id = null, request_id = null, provider_code = null, value_sent = null, currency_sent = null, correction = null
     where inquiry_id = any(${ids}::uuid[])
       and (event_id is not null or request_id is not null or provider_code is not null or value_sent is not null
            or currency_sent is not null or correction is not null)`.execute(tx.db);
  return { ad_results_stopped: stopped.rows.length, ad_results_already_sent: sent.rows[0]?.n ?? 0 };
}

/** The erasure hook (wired in src/app/compose.ts after the Inquiry module's hook). */
export const adResultErasureHook: ErasureHook = async (c, e) => {
  const inquiryIds: string[] = [];
  for (const contactId of e.erasedIds)
    for (const i of await listInquiriesOfContact(c.tx, contactId)) inquiryIds.push(i.id);
  return eraseAdResultsOfInquiries(c.tx, c.clock.now(), inquiryIds);
};
