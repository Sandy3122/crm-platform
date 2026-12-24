// `ops:restore-tenant -- export-for-move` (M12-02d, PADR-100): the export a move needs, asked for while the clinic is in maintenance, so
// that it holds everything staff saved until then. It is the one export that runs in maintenance. The same command again says how far it
// is; it asks for another one only when the last one failed, is damaged, or was made in another stay.
//
// Nothing is written without `confirm`. The worker writes the files; whether the clinic changed meanwhile is asked there
// (src/platform/export/kind.ts). The move asks for the audit row of this request (tenancy/move-export-mark.ts).
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { countWaiting, type ExportRecord, readExport, type WaitingMessages } from '../export/core.ts';
import { exportRequestLock, requestExportForMove } from '../export/request.ts';
import { exportIsWhole } from '../export/verify.ts';
import type { Files } from '../files/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import type { PermissionCatalogue } from '../policy/index.ts';
import { erasureUnfinished } from '../retention/index.ts';
import { mayReceiveExport } from '../tenancy/export-admin.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { newestMoveExport, recordMoveExport } from '../tenancy/move-export-mark.ts';
import { moveMarkOf } from '../tenancy/moved-out.ts';
import { restoreUnfinished } from '../tenancy/restore-marker.ts';
import { heldWorkInHands, type WorkRegistry } from '../work/index.ts';
import { RestoreRefused } from './core.ts';

const CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export interface ExportForMoveReport {
  dryRun: boolean;
  /** the export of this stay; null: none was asked for yet (dry run) */
  exportId: string | null;
  state: ExportRecord['state'] | null;
  /** why it failed, or what it waits for (`work_in_flight`, `restore_unfinished`) */
  errorCode: string | null;
  /** it is done, but a file of it is missing or changed */
  damaged: boolean;
  /** this run asked for it */
  requested: boolean;
  /** a worker still holds work of the clinic: the export waits until it has ended */
  workInFlight: boolean;
  /** what waits unprocessed now and will not be in the export */
  waiting: WaitingMessages;
}

export async function exportForMove(
  deps: {
    db: Database;
    clock: Clock;
    registry: WorkRegistry;
    files: Files | undefined;
    permissions: PermissionCatalogue;
  },
  i: { tenantId: string; membershipId: string; operator: string; ticket: string; confirm: boolean },
): Promise<ExportForMoveReport> {
  const { db, clock, registry, files, permissions } = deps;
  if (!CODE.test(i.operator) || !CODE.test(i.ticket))
    throw new Error('operator and ticket must be short codes (letters, digits, . _ : -)');
  const m = isUuid(i.tenantId) ? await moveMarkOf(db, i.tenantId) : null;
  if (!m) throw new RestoreRefused('unknown_tenant');
  if (m.state === 'deleted') throw new RestoreRefused('tenant_deleted');
  if (m.kind !== 'standard') throw new RestoreRefused('sandbox_tenant');
  if (m.movedTo) throw new RestoreRefused('moved_out');
  if (m.offboardingStep !== null) throw new RestoreRefused('offboarding_started');
  if (m.state === 'suspended') throw new RestoreRefused('source_suspended');
  if (m.state !== 'active' || m.mode !== 'maintenance') throw new RestoreRefused('not_in_maintenance');
  if (m.moveSource && !m.moveLoadedAt) throw new RestoreRefused('move_unfinished');
  if (!files) throw new RestoreRefused('files_unavailable');

  const refuseUnfit = async (tx: TenantTx): Promise<void> => {
    if (await restoreUnfinished(tx)) throw new RestoreRefused('restore_unfinished');
    // in a worker's hands it ends by itself: the export waits for it, as for all held work
    if (!(await heldWorkInHands(tx, clock.now())) && (await erasureUnfinished(tx)))
      throw new RestoreRefused('erasure_unfinished');
    if (!(await mayReceiveExport(tx, { membershipId: i.membershipId, permissions, clock })))
      throw new RestoreRefused('not_export_admin');
  };
  const newest = async (tx: TenantTx): Promise<ExportRecord | undefined> => {
    const id = await newestMoveExport(tx);
    return id === null ? undefined : readExport(tx, id);
  };

  const seen = await db.withTenant(i.tenantId, async (tx) => {
    await refuseUnfit(tx);
    return newest(tx);
  });
  // the files are read outside a transaction: it can take minutes
  const damaged =
    seen?.state === 'done' &&
    !(seen.manifest && (await exportIsWhole(files, i.tenantId, seen.id, seen.manifest)));

  return db.withTenant(i.tenantId, async (tx) => {
    const report = async (
      of: ExportRecord | undefined,
      requested: boolean,
    ): Promise<ExportForMoveReport> => ({
      dryRun: !i.confirm,
      exportId: of?.id ?? null,
      state: of?.state ?? null,
      errorCode: of?.error_code ?? null,
      damaged: damaged && of?.id === seen?.id,
      requested,
      workInFlight: await heldWorkInHands(tx, clock.now()),
      waiting: await countWaiting(tx),
    });
    if (!i.confirm) return report(seen, false);

    await lifecycleLock(tx, i.tenantId, 'shared');
    const now = await tx.db
      .selectFrom('platform.tenant')
      .select(['state', 'mode', 'maintenance_since', 'moved_to', 'offboarding_step'])
      .executeTakeFirstOrThrow();
    if (now.moved_to) throw new RestoreRefused('moved_out');
    if (now.offboarding_step !== null) throw new RestoreRefused('offboarding_started');
    if (now.state !== 'active' || now.mode !== 'maintenance' || !now.maintenance_since)
      throw new RestoreRefused('not_in_maintenance');
    await exportRequestLock(tx);
    await refuseUnfit(tx);
    const last = await newest(tx);
    if (last && last.state !== 'failed' && !(damaged && last.id === seen?.id)) return report(last, false);

    // a clock behind the one that started the maintenance must not make a good export look older than it
    const since = new Date(now.maintenance_since);
    const requestedAt = new Date(Math.max(clock.now().getTime(), since.getTime()));
    const correlationId = uuidv7();
    const { id } = await requestExportForMove(
      tx,
      { registry, clock },
      { membershipId: i.membershipId, correlationId, requestedAt },
    );
    await recordMoveExport(tx, { ...i, exportId: id, correlationId });
    return report(await readExport(tx, id), true);
  });
}
