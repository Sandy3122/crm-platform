// The mark "moved out" of a tenant (M12-02a; PADR-021, PADR-031): the source of a move, and the target of a cancelled one.
// A marked tenant can only be offboarded. It cannot leave maintenance, so nothing it holds (reminders, sends, events) runs,
// and a clinic can never send from two tenants.
//
// The provisioning role writes the tenant row (it may read no tenant data), so this is only the mark; ending the source's
// runs and sends is a second transaction, as the tenant, in src/platform/restore/moved-source.ts. The mark goes first:
// alone it is already safe, while the other order would leave an open clinic without its reminders after a crash.
//
// Before the mark, the target is claimed (`claimMoveTarget`): it names its source for good and cannot leave maintenance until
// the whole load has finished (`move_loaded_at`, written with the restore marker). So a half loaded target is never opened,
// and "loaded and opened since" stays true whatever happens to the target later.
//
// The database (tenant_lifecycle_guard) holds each tenant's own half of these rules and counts every change of the mode
// (`mode_changes`): the source remembers the target's count, so "never opened since" compares two counts, never two clocks.
// It cannot see the OTHER tenant of the move (row level security). That half is here: a cancel first marks the target as
// moved back ("sealed", for good), then clears the source, so at every moment at most one of the two can be opened.
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { lifecycleLock, withSecondTry } from './lifecycle-lock.ts';
import type { TenantKind } from './outside.ts';

export interface MoveMark {
  /** M12-19: a sandbox is never moved and never moved into */
  kind: TenantKind;
  state: 'provisioning' | 'active' | 'suspended' | 'offboarding' | 'deleted';
  mode: 'normal' | 'maintenance';
  offboardingStep: number | null;
  /** how often the tenant entered or left maintenance (counted by the database) */
  modeChanges: number;
  movedOutAt: Date | null;
  movedTo: string | null;
  /** the source of a move: the target's `modeChanges` when the move began; null on a target sealed by a cancel */
  movedTargetChanges: number | null;
  /** the target of a move: the tenant whose records are loaded into it */
  moveSource: string | null;
  /** the target of a move: when the whole load finished */
  moveLoadedAt: Date | null;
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
      .select([
        'kind',
        'state',
        'mode',
        'offboarding_step',
        'mode_changes',
        'moved_out_at',
        'moved_to',
        'moved_target_changes',
        'move_source',
        'move_loaded_at',
      ])
      .where('id', '=', tenantId)
      .executeTakeFirst(),
  );
  if (!r) return null;
  return {
    kind: r.kind,
    state: r.state,
    mode: r.mode,
    offboardingStep: r.offboarding_step,
    modeChanges: r.mode_changes,
    movedOutAt: r.moved_out_at,
    movedTo: r.moved_to,
    movedTargetChanges: r.moved_target_changes,
    moveSource: r.move_source,
    moveLoadedAt: r.move_loaded_at,
  };
}

/**
 * Whether tenant `sourceId`, marked as moved to `target`, may lose its records: this move's whole load finished there and
 * the target was opened since. Both stay true for good (the count only grows, the other two are written once).
 */
export const moveFinished = (source: MoveMark, sourceId: string, target: MoveMark | null): boolean =>
  target !== null &&
  source.movedTargetChanges !== null &&
  target.moveSource === sourceId &&
  target.moveLoadedAt !== null &&
  target.modeChanges > source.movedTargetChanges;

/** One write on the tenant row with its audit row, under the exclusive lifecycle lock. False: the row was not as expected. */
async function write(
  db: Database,
  i: MarkInput,
  w: {
    set: ReturnType<typeof sql>;
    where: ReturnType<typeof sql>;
    action: string;
    data?: Record<string, AuditValue>;
  },
): Promise<boolean> {
  return withSecondTry(() =>
    db.withProvisioner(i.tenantId, async (tx) => {
      await lifecycleLock(tx, i.tenantId, 'exclusive');
      const r = await sql<{ mode_changes: number }>`
      update platform.tenant set ${w.set}
       where id = ${i.tenantId} and state = 'active' and mode = 'maintenance' and offboarding_step is null
         and ${w.where}
      returning mode_changes`.execute(tx.db);
      const row = r.rows[0];
      if (!row) return false;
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
          // which stay in maintenance it was (M12-02c: a cancelled move asks for the reminders step in this one)
          mode_changes: row.mode_changes,
          ...w.data,
        },
      });
      return true;
    }),
  );
}

/** `mode_changes` of a tenant that was made, put in maintenance once and never opened again: the only possible target */
export const NEW_IN_MAINTENANCE = 1;

/**
 * Claims the target of a move, before the source is marked. Only a tenant that entered maintenance once and never left it.
 * False when it is already claimed or no longer so (read it again).
 */
export const claimMoveTarget = (db: Database, i: MarkInput): Promise<boolean> =>
  write(db, i, {
    set: sql`move_source = ${i.otherTenantId}::uuid`,
    where: sql`move_source is null and moved_out_at is null and mode_changes = ${NEW_IN_MAINTENANCE}`,
    action: 'tenant.move_target_claimed',
  });

/**
 * Marks the source of a move. False when it is already marked, no longer active in maintenance, or (M12-02d) in another stay in
 * maintenance than `sourceChanges`: opened and closed again since it was checked (read it again).
 */
export const markMovedOut = (
  db: Database,
  i: MarkInput & { targetChanges: number; sourceChanges?: number | undefined },
): Promise<boolean> =>
  write(db, i, {
    set: sql`moved_out_at = ${i.clock.now()}, moved_to = ${i.otherTenantId}::uuid, moved_target_changes = ${i.targetChanges}`,
    where:
      i.sourceChanges === undefined
        ? sql`moved_out_at is null`
        : sql`moved_out_at is null and mode_changes = ${i.sourceChanges}`,
    action: 'tenant.moved_out',
  });

/** Seals the target of a move that is being cancelled: only while its count is exactly the one the source remembers. */
export const sealMoveTarget = (db: Database, i: MarkInput & { targetChanges: number }): Promise<boolean> =>
  write(db, i, {
    set: sql`moved_out_at = ${i.clock.now()}, moved_to = ${i.otherTenantId}::uuid`,
    where: sql`moved_out_at is null and move_source = ${i.otherTenantId}::uuid and mode_changes = ${i.targetChanges}`,
    action: 'tenant.move_cancelled',
    data: { side: 'target' },
  });

/** Clears the mark of the source of a cancelled move, once its target is sealed. */
export const clearMovedOut = (db: Database, i: MarkInput): Promise<boolean> =>
  write(db, i, {
    set: sql`moved_out_at = null, moved_to = null, moved_target_changes = null`,
    where: sql`moved_to = ${i.otherTenantId}::uuid and moved_target_changes is not null`,
    action: 'tenant.move_cancelled',
    data: { side: 'source' },
  });

/** The move that filled this tenant, for the command that runs it again; null when it is not the target of a finished one. */
export const lastMoveInto = (
  db: Database,
  tenantId: string,
): Promise<{ source: string; exportId: string } | null> =>
  db.withTenant(tenantId, async (tx) => {
    const t = await tx.db
      .selectFrom('platform.tenant')
      .select(['move_source', 'last_restore_export'])
      .executeTakeFirst();
    return t?.move_source && t.last_restore_export
      ? { source: t.move_source, exportId: t.last_restore_export }
      : null;
  });

const MAX_MOVES = 100;
/**
 * The tenant a clinic began in: the chain of moves followed back. `move_source` is written once and never cleared, also when the
 * move is cancelled, and a tenant has only one. So two tenants are one clinic exactly when this gives the same id for both. Null
 * when the chain does not end (the database cannot rule out a loop): then nobody may be taken for the same clinic.
 */
export async function firstTenantOf(db: Database, tenantId: string): Promise<string | null> {
  let id = tenantId;
  for (let n = 0; n < MAX_MOVES; n++) {
    const m = await moveMarkOf(db, id);
    if (m === null) return null;
    if (m.moveSource === null) return id;
    id = m.moveSource;
  }
  return null;
}

/** The old clinic, while `tenantId` is the target of its move and was never opened since that move began; null for any other tenant. */
export async function moveBeingOpened(
  db: Database,
  tenantId: string,
): Promise<{ source: string; modeChanges: number } | null> {
  const target = await moveMarkOf(db, tenantId);
  if (!target?.moveSource || target.movedOutAt !== null) return null;
  const source = await moveMarkOf(db, target.moveSource);
  return source?.movedTo === tenantId && source.movedTargetChanges === target.modeChanges
    ? { source: target.moveSource, modeChanges: target.modeChanges }
    : null;
}
