// The mark "moved out" of a tenant (M12-02a; PADR-021, PADR-031): the source of a move, and the target of a cancelled one.
// A marked tenant can only be offboarded. It cannot leave maintenance, so nothing it holds (reminders, sends, events) runs,
// and a clinic can never send from two tenants.
//
// The provisioning role writes the tenant row (it may read no tenant data), so this is only the mark; ending the source's
// runs and sends is a second transaction, as the tenant, in src/platform/restore/moved-source.ts. The mark goes first:
// alone it is already safe, while the other order would leave an open clinic without its reminders after a crash.
//
// The database (tenant_lifecycle_guard) lets the mark be set or cleared only on an active tenant in maintenance that stays
// so, with no offboarding step. It cannot see the OTHER tenant of the move (row level security). That half is here: a
// cancel first marks the target as moved back ("sealed"), then clears the source, so at every moment at most one of the two
// can be opened.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { lifecycleLock } from './lifecycle.ts';

export interface MoveMark {
  state: 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';
  mode: 'normal' | 'maintenance';
  offboardingStep: number | null;
  /** when the current maintenance began; null when not in maintenance */
  maintenanceSince: Date | null;
  movedOutAt: Date | null;
  movedTo: string | null;
}

export interface MarkInput {
  /** the tenant whose row is written */
  tenantId: string;
  /** the other tenant of the move */
  otherTenantId: string;
  operator?: string | undefined;
  ticket?: string | undefined;
  correlationId: string;
  clock: Clock;
}

/** The tenant's lifecycle and mark, read as the provisioning role (its own row only); null when no such tenant exists. */
export async function moveMarkOf(db: Database, tenantId: string): Promise<MoveMark | null> {
  if (!isUuid(tenantId)) return null;
  const r = await db.withProvisioner(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.tenant')
      .select(['state', 'mode', 'offboarding_step', 'maintenance_since', 'moved_out_at', 'moved_to'])
      .where('id', '=', tenantId)
      .executeTakeFirst(),
  );
  if (!r) return null;
  return {
    state: r.state,
    mode: r.mode,
    offboardingStep: r.offboarding_step,
    maintenanceSince: r.maintenance_since,
    movedOutAt: r.moved_out_at,
    movedTo: r.moved_to,
  };
}

/** One write of the mark with its audit row, under the exclusive lifecycle lock. False: the row was not as expected. */
async function write(
  db: Database,
  i: MarkInput,
  w: { to: string | null; where: ReturnType<typeof sql>; action: string; data?: Record<string, AuditValue> },
): Promise<boolean> {
  return db.withProvisioner(i.tenantId, async (tx) => {
    await lifecycleLock(tx, i.tenantId, 'exclusive');
    const r = await sql`
      update platform.tenant
         set moved_out_at = ${w.to === null ? null : i.clock.now()}::timestamptz, moved_to = ${w.to}::uuid
       where id = ${i.tenantId} and state = 'active' and mode = 'maintenance' and offboarding_step is null
         and ${w.where}
      returning id`.execute(tx.db);
    if (r.rows.length !== 1) return false;
    await audit(tx, {
      actorType: 'operator',
      actorId: null,
      action: w.action,
      entityType: 'tenant',
      entityId: i.tenantId,
      correlationId: i.correlationId,
      data: {
        ...(i.operator !== undefined ? { operator: i.operator } : {}),
        ...(i.ticket !== undefined ? { ticket: i.ticket } : {}),
        other_tenant: i.otherTenantId,
        ...w.data,
      },
    });
    return true;
  });
}

/** Marks the source of a move. False when it is already marked, or no longer active in maintenance (read it again). */
export const markMovedOut = (db: Database, i: MarkInput): Promise<boolean> =>
  write(db, i, { to: i.otherTenantId, where: sql`moved_out_at is null`, action: 'tenant.moved_out' });

/**
 * Seals the target of a move that is being cancelled. Only while it has never left maintenance since the source was marked:
 * leaving clears maintenance_since and entering again writes a later one.
 */
export const sealMoveTarget = (db: Database, i: MarkInput & { sourceMarkedAt: Date }): Promise<boolean> =>
  write(db, i, {
    to: i.otherTenantId,
    where: sql`moved_out_at is null and maintenance_since <= ${i.sourceMarkedAt}`,
    action: 'tenant.move_cancelled',
    data: { side: 'target' },
  });

/** Clears the mark that names `otherTenantId`: the source of a cancelled move, or a target sealed by a cancel that failed. */
export const clearMovedOut = (db: Database, i: MarkInput, side: 'source' | 'target'): Promise<boolean> =>
  write(db, i, {
    to: null,
    where: sql`moved_to = ${i.otherTenantId}::uuid`,
    action: side === 'source' ? 'tenant.move_cancelled' : 'tenant.move_cancel_undone',
    data: { side },
  });
