// What a move asks about Meta leads and their Inquiries (M12-02e): ids only, both read under the caller's tenant.
import type { TenantTx } from '../../platform/db/index.ts';

/** Provider lead id -> the Inquiry made from it. A lead whose person was erased has none: the erasure deletes the pair. */
export async function inquiriesOfLeads(
  tx: TenantTx,
  leadIds: readonly string[],
): Promise<Map<string, string>> {
  if (leadIds.length === 0) return new Map();
  const rows = await tx.db
    .selectFrom('inquiry.first_touch_identifier')
    .select(['meta_lead_id', 'inquiry_id'])
    .where('meta_lead_id', 'in', [...leadIds])
    .execute();
  return new Map(rows.map((r) => [r.meta_lead_id as string, r.inquiry_id]));
}

/** Which of these Inquiries this tenant has. */
export async function existingInquiries(tx: TenantTx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.db
    .selectFrom('inquiry.inquiry')
    .select('id')
    .where('id', 'in', [...ids])
    .execute();
  return new Set(rows.map((r) => r.id));
}
