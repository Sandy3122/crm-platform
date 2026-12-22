// The tenant side of the restore tool (M11-12; PADR-021, PADR-030): the tenant's state and mode for the tool's checks,
// and the restore marker. Both use the platform roles, so they live here (the provisioning and dispatcher transactions
// open only in src/platform/tenancy and src/platform/work).
//
// The marker is written by the provisioning role (column grant on last_restore_at and last_restore_export, migration
// 000069), with ONE audit row `tenant.restored` in the same transaction: ids, codes and counts only.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { lifecycleLock } from './lifecycle.ts';

export type TenantStateName = 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';

/** The tenant's state and mode, read as the dispatcher (id, state and mode only); null when no such tenant exists. */
export async function tenantStateAndMode(
  db: Database,
  tenantId: string,
): Promise<{ state: TenantStateName; mode: 'normal' | 'maintenance' } | null> {
  if (!isUuid(tenantId)) return null;
  const row = await db.withDispatcher(({ db: d }) =>
    d.selectFrom('platform.tenant').select(['state', 'mode']).where('id', '=', tenantId).executeTakeFirst(),
  );
  return row ? { state: row.state, mode: row.mode } : null;
}

export interface RestoreMarkerInput {
  /** the tenant the export was loaded into */
  tenantId: string;
  /** the export that was loaded (an id) */
  exportId: string;
  /** the tenant the export came from (the same id for a restore, the source for a move) */
  sourceTenantId: string;
  mode: 'restore' | 'move';
  /** the operator's handle and the ticket (short codes), when the operator tool gives them */
  operator?: string;
  ticket?: string;
  /** rows written per entity code, and the other counts of the run: numbers only */
  counts: Record<string, number>;
  clock: Clock;
}

/**
 * Writes the restore marker on the tenant and ONE audit row, in one provisioning transaction. Answers false when the row
 * could not be written (the tenant is no longer active in maintenance, or its move was cancelled): the caller refuses.
 * For a move it also records that the whole load finished (M12-02a), which is what lets the target be opened.
 */
export async function markRestored(db: Database, input: RestoreMarkerInput): Promise<boolean> {
  const now = input.clock.now();
  return db.withProvisioner(input.tenantId, async (tx) => {
    await lifecycleLock(tx, input.tenantId, 'shared');
    const r = await sql`
      update platform.tenant set last_restore_at = ${now}, last_restore_export = ${input.exportId}::uuid
             ${input.mode === 'move' ? sql`, move_loaded_at = coalesce(move_loaded_at, ${now})` : sql``}
       where id = ${input.tenantId} and state = 'active' and mode = 'maintenance' and moved_out_at is null
         ${input.mode === 'move' ? sql`and move_source = ${input.sourceTenantId}::uuid` : sql``}
      returning id`.execute(tx.db);
    if (r.rows.length !== 1) return false;
    const data: Record<string, AuditValue> = {
      ...(input.operator !== undefined ? { operator: input.operator } : {}),
      ...(input.ticket !== undefined ? { ticket: input.ticket } : {}),
      mode: input.mode,
      export_id: input.exportId,
      source_tenant: input.sourceTenantId,
    };
    for (const [k, v] of Object.entries(input.counts)) data[`n_${k}`.slice(0, 64)] = v;
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: 'tenant.restored',
      entityType: 'tenant',
      entityId: input.tenantId,
      correlationId: uuidv7(),
      data,
    });
    return true;
  });
}
