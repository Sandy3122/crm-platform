// M16-11b: what the ad-result module needs of a lead before it writes a result that may be sent (plan 4.3): a shared lock on the
// lead and its result seed. The lock is the same row the erasure locks for update (inquiryErasureHook) before it deletes the seed,
// so a result is written either before the erasure (which then ends it) or after it (and then it sees no seed). Read only.
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';

/** A share lock on the lead until commit; false when the business has no such lead. Takes no lock on the person. */
export async function lockInquiryShared(tx: TenantTx, inquiryId: string): Promise<boolean> {
  if (!isUuid(inquiryId)) return false;
  return !!(await tx.db
    .selectFrom('inquiry.inquiry')
    .select('id')
    .where('id', '=', inquiryId)
    .forShare()
    .executeTakeFirst());
}

/**
 * The lead's result seed: undefined when it has no seed row (its person was erased), `{ seed: null }` for a lead from before
 * result seeds. Never logged, never shown; it only keys the event id.
 */
export async function inquiryResultSeed(
  tx: TenantTx,
  inquiryId: string,
): Promise<{ seed: string | null } | undefined> {
  if (!isUuid(inquiryId)) return undefined;
  const r = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select('result_seed')
    .where('inquiry_id', '=', inquiryId)
    .executeTakeFirst();
  return r ? { seed: r.result_seed ?? null } : undefined;
}
