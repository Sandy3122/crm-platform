// The restore and the move of a tenant export (M11-12, M11-13; PADR-021, PADR-030). core.ts: the sinks (one per
// exported entity type, built from its export source), the rebuild seam and the refusals; run.ts: restoreTenant and
// moveTenant; sinks.ts: the platform's own sinks; migrate.ts: the migration-origin writer (data steps for an export of an
// older schema). Each module declares its sinks next to its export sources; the composition root
// (src/app/tenant-export.ts) hands them all over with useRestoreSinks, and the derived-data rebuilds with
// useRestoreRebuilds.

export { callListLines } from './call-list.ts';
export { type CancelMoveInput, type CancelMoveResult, cancelMove } from './cancel-move.ts';
// M15-IX: a module's sink that keeps out what the business deleted since the export (quick replies)
export { changedSince, ROLE_RESTORED_ACTION } from './changed-since.ts';
export { checkLines, screenOnlyLines } from './check-list.ts';
export * from './core.ts';
export { keepingOut } from './keep-out.ts';
export { refuseUnfitKeys } from './key-fit.ts';
export {
  applyDataMigration,
  type DataMigrationDeps,
  type DataMigrationStep,
  dataMigrationsFor,
  useDataMigrations,
} from './migrate.ts';
export { type ExportForMoveReport, exportForMove } from './move-export.ts';
export { closeMoveSource, type DiscardOutbox, type SourceEnded } from './moved-source.ts';
export { type ErasedSenders, type OwnersOf, type Sender, senderId, useErasedSenders } from './owners.ts';
export { reminderLines } from './reminder-lines.ts';
export {
  type CallReason,
  type ReminderLine,
  type ReminderPorts,
  remindNewVisits,
  type SetUpRemindersDeps,
  type SetUpRemindersInput,
  type SetUpRemindersReport,
  setUpReminders,
} from './reminders.ts';
export {
  moveTenant,
  RESTORE_BATCH_SIZE,
  RESTORE_MAX_BYTES,
  RESTORE_MAX_ROWS,
  type RestoreDeps,
  type RestoreReport,
  restoreTenant,
  useExportTables,
  useNotRestored,
  useOutboxDiscard,
  useRestoreRebuilds,
  useRestoreSinks,
} from './run.ts';
export { type ParameterLimits, useParameterLimits } from './settings-sinks.ts';
export { platformNotRestored, platformRestoreSinks } from './sinks.ts';
export {
  abandonRestore,
  readUniteBeforeReopen,
  type UniteLocationResult,
  type UniteNotDone,
  type UniteReadChange,
  type UniteReadDeps,
  type UniteReadReport,
  unfinishedRestores,
  uniteChangesSinceRestore,
  uniteReadState,
} from './unite-read.ts';
