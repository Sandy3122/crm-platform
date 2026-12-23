// Which export was made for a move, and of what (M12-02d, PADR-100 point 9): one audit row `tenant.move_export_requested`, written with
// the request in its own transaction. It names the stay in maintenance (`mode_changes`) and how many loads had begun in the clinic
// (`restores`). Both are counts that only grow, so "made after this freeze, and nothing was loaded since" compares counts, never the
// clocks of two machines. The time is a second look only: the command writes the later of its clock and the start of the maintenance, so
// it says no only when one of the two rows was changed by hand.
//
// A move copies audit rows: they name the old tenant, so they prove nothing for the new one (`entity_id`).
import { audit } from '../audit/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { restoresBegun } from './restore-marker.ts';

export const MOVE_EXPORT_REQUESTED = 'tenant.move_export_requested';

export interface MoveExportMark {
  modeChanges: number;
  restores: number;
}

/** The stay the caller's tenant is in now. Call it under the lifecycle lock when something is decided by it. */
export async function stayNow(tx: TenantTx): Promise<MoveExportMark> {
  const t = await tx.db.selectFrom('platform.tenant').select('mode_changes').executeTakeFirstOrThrow();
  return { modeChanges: t.mode_changes, restores: await restoresBegun(tx) };
}

export const sameStay = (a: MoveExportMark, b: MoveExportMark): boolean =>
  a.modeChanges === b.modeChanges && a.restores === b.restores;

export async function recordMoveExport(
  tx: TenantTx,
  i: { exportId: string; membershipId: string; operator: string; ticket: string; correlationId: string },
): Promise<void> {
  const now = await stayNow(tx);
  await audit(tx, {
    actorType: 'operator',
    actorId: null,
    action: MOVE_EXPORT_REQUESTED,
    entityType: 'tenant',
    entityId: tx.tenantId,
    correlationId: i.correlationId,
    data: {
      operator: i.operator,
      ticket: i.ticket,
      export_id: i.exportId,
      membership: i.membershipId,
      mode_changes: now.modeChanges,
      restores: now.restores,
    },
  });
}

/** What the export was made of; null: it was not made for a move. */
export async function moveExportMark(tx: TenantTx, exportId: string): Promise<MoveExportMark | null> {
  const r = await sql<MoveExportMark>`
    select (data ->> 'mode_changes')::int as "modeChanges", (data ->> 'restores')::int as restores
      from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${MOVE_EXPORT_REQUESTED}
       and data ->> 'export_id' = ${exportId}
     order by id desc limit 1`.execute(tx.db);
  return r.rows[0] ?? null;
}

/** The newest export made for a move in this stay with nothing loaded since, whatever became of it. */
export async function newestMoveExport(tx: TenantTx): Promise<string | null> {
  const now = await stayNow(tx);
  const r = await sql<{ id: string }>`
    select data ->> 'export_id' as id from platform.audit_log
     where entity_type = 'tenant' and entity_id = ${tx.tenantId} and action = ${MOVE_EXPORT_REQUESTED}
       and data ->> 'mode_changes' = ${String(now.modeChanges)} and data ->> 'restores' = ${String(now.restores)}
     order by id desc limit 1`.execute(tx.db);
  return r.rows[0]?.id ?? null;
}

/** Whether the export holds what the clinic held when it was frozen for this stay, and nothing was loaded into the clinic since. */
export async function madeForThisStay(tx: TenantTx, exportId: string): Promise<boolean> {
  const mark = await moveExportMark(tx, exportId);
  if (!mark || !sameStay(mark, await stayNow(tx))) return false;
  const r = await sql<{ after: boolean }>`
    select x.requested_at >= t.maintenance_since as after
      from platform.tenant_export x cross join platform.tenant t where x.id = ${exportId}::uuid`.execute(
    tx.db,
  );
  return r.rows[0]?.after === true;
}

/** Whether a load into the caller's tenant began after the export was asked for. Both ids are made by the database, in time order. */
export async function loadBegunAfter(tx: TenantTx, exportId: string): Promise<boolean> {
  const r = await sql<{ any: boolean }>`
    select exists (select 1 from platform.audit_log
                    where entity_type = 'tenant' and entity_id = ${tx.tenantId}
                      and action = 'tenant.restore_started' and id > ${exportId}::uuid) as any`.execute(
    tx.db,
  );
  return r.rows[0]?.any === true;
}
