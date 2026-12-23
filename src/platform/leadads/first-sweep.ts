// The first lead sweep after a moved clinic opened (M12-02c; PADR-045). The opening told the operator which leads of the old clinic
// "come by themselves": those made in the 48 hours before the OPENING. A worker that was down, a read that failed or a storing that
// failed makes that sweep late, and counted from its own run it would miss the oldest of them. So until one sweep of the Page has
// succeeded, each asks from 48 hours before the opening; `createSweepStart` still leaves out the time another clinic had the Page.
// Only for a Page connected before the opening: the older leads of any other were listed "by hand".
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import type { FirstSweep } from '../inbound/sweep.ts';
import { OPENING } from '../tenancy/connection-gap.ts';

const FIRST_SWEEP_DONE = 'lead_ads.first_sweep_done';

/** The first opening of a move target: when, and the old clinic. An opening that stopped was tried again: the latest try counts. */
export async function moveOpening(tx: TenantTx): Promise<{ at: Date; source: string } | null> {
  const r = await sql<{ at: string; source: string }>`
    select data ->> 'at' as at, data ->> 'other_tenant' as source from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${OPENING}
     order by 1 desc limit 1`.execute(tx.db);
  const row = r.rows[0];
  return row ? { at: new Date(row.at), source: row.source } : null;
}

/** The Pages of the transaction's tenant that were connected before this opening, and whether a sweep of each succeeded since. */
export async function firstSweeps(
  tx: TenantTx,
  opening: Date,
): Promise<{ routeId: string; pageId: string; done: boolean }[]> {
  const r = await sql<{ routeId: string; pageId: string; done: boolean }>`
    select p.route_id as "routeId", p.page_id as "pageId",
           exists (select 1 from platform.audit_log a
                    where a.entity_type = 'inbound_route' and a.entity_id = p.route_id and a.action = ${FIRST_SWEEP_DONE}
                      and a.data ->> 'opening' = ${opening.toISOString()}) as done
      from inbound.meta_page_connection p
     where p.status in ('active', 'paused') and p.connected_at <= ${opening}
     order by p.page_id`.execute(tx.db);
  return r.rows;
}

export const firstSweep: FirstSweep = {
  async openingOf(tx, routeId) {
    const opening = await moveOpening(tx);
    if (!opening) return null;
    const page = (await firstSweeps(tx, opening.at)).find((p) => p.routeId === routeId);
    return page && !page.done ? opening.at : null;
  },
  succeeded: (tx, routeId, opening, correlationId) =>
    audit(tx, {
      actorType: 'system',
      actorId: null,
      action: FIRST_SWEEP_DONE,
      entityType: 'inbound_route',
      entityId: routeId,
      correlationId,
      data: { opening: opening.toISOString() },
    }),
};
