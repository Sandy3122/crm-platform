// The Company's search row and its search result (M8-09; PADR-053, 05d:285). The row is derived data written in the
// SAME transaction as every Company change (create, rename, archive, restore). One row, normal tier: the name only.
// A Company is tenant-wide, so the row has no Location and a viewer reaches it through `companies.view` in any scope,
// exactly as the Company list does. Archived Companies have no row (the list leaves them out by default). There is no
// Company merge and no retention hold on a Company.
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import type { Grants } from '../../platform/policy/index.ts';
import { deleteSearchRows, tenantWideViewer, writeSearchRow } from '../../platform/search/index.ts';
import type { SearchEntity, SearchHit } from '../contact/index.ts';

export const COMPANY_ENTITY = 'company';
const VIEW = 'companies.view';

/** Write (or remove) the Company's search row from the row as it is now in this transaction. */
export async function indexCompany(tx: TenantTx, clock: Clock, companyId: string): Promise<void> {
  const co = await tx.db
    .selectFrom('company.company')
    .select(['id', 'name', 'status'])
    .where('id', '=', companyId)
    // FOR SHARE: a rebuild waits for a concurrent archive, so it never writes back the row the archive removed
    .forShare()
    .executeTakeFirst();
  if (co?.status !== 'active') {
    await deleteSearchRows(tx, COMPANY_ENTITY, companyId);
    return;
  }
  await writeSearchRow(tx, clock, {
    entityType: COMPANY_ENTITY,
    recordId: co.id,
    tier: 'normal',
    nameKeys: [co.name],
  });
}

/**
 * Companies in POST /v1/search: the same door as GET /v1/companies (`companies.view` in any scope, else 403), and each
 * candidate re-checked against the Company itself, so a stale row never shows an archived or unknown one.
 */
export const companySearchEntity: SearchEntity = {
  entityType: COMPANY_ENTITY,
  mayView: (grants: Grants) => grants.hasAny(VIEW),
  viewer: (grants: Grants) => tenantWideViewer(grants, VIEW),
  present: async (tx: TenantTx, _grants: Grants, ids: string[]): Promise<SearchHit[]> => {
    const wanted = ids.filter(isUuid);
    if (wanted.length === 0) return [];
    const rows = await tx.db
      .selectFrom('company.company')
      .select(['id', 'name', 'status'])
      .where('id', 'in', wanted)
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const out: SearchHit[] = [];
    for (const id of wanted) {
      const r = byId.get(id);
      if (r?.status !== 'active') continue;
      out.push({
        id: r.id,
        name: r.name,
        location_id: null,
        date_of_birth: null,
        phone_last4: null,
        entity_type: COMPANY_ENTITY,
      });
    }
    return out;
  },
};
