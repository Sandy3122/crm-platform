// Referrer names for the referral report (M7-CLOSE owner item 7). A Referrer is a Contact or a Company; the report
// carries Referrer ids. A name is given only for an ACTIVE Contact Referrer, and only when the Contact module's own
// check says this viewer may read that Contact (readableContactNames: Location scope or treating, no held Contact for
// anyone, active Contacts only). A Company Referrer, a retired Referrer, an unknown id and a Contact the viewer may not
// read are absent from the answer, so the report omits the field. Nothing is logged, cached or stored.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { readableContactNames } from '../contact/index.ts';

/** Referrer id -> the name of its Contact, for the ids this viewer may see a name for. */
export async function readableReferrerNames(
  tx: TenantTx,
  clock: Clock,
  grants: Grants,
  principal: { kind: 'membership' | 'service_client'; id: string },
  referrerIds: readonly string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = [...new Set(referrerIds)].filter(isUuid);
  if (wanted.length === 0) return out;
  // RLS keeps this to the session's tenant: another tenant's Referrer id finds no row
  const rows = await tx.db
    .selectFrom('inquiry.referrer')
    .select(['id', 'contact_id'])
    .where('id', 'in', wanted)
    .where('status', '=', 'active')
    .where('contact_id', 'is not', null)
    .execute();
  const names = await readableContactNames(
    tx,
    clock,
    grants,
    principal,
    rows.map((r) => r.contact_id as string),
  );
  for (const r of rows) {
    const name = r.contact_id === null ? undefined : names.get(r.contact_id);
    if (name !== undefined) out.set(r.id, name);
  }
  return out;
}
