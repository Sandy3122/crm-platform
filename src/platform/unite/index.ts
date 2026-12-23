// Unite EMR adapter — public interface (PADR-046, 047, 006).

export {
  buildFingerprints,
  diffSnapshot,
  FinanceConsumeTracker,
  GRACE_HOLD_MS,
  graceHoldElapsed,
  handleAuthRefresh,
  massAbsenceGuard,
  matchRebook,
  parseZonedTime,
  reconcileCreate,
  splitOversized,
} from './adapter.ts';
export { quietWithoutWatch } from './after-restore.ts';
export type { UniteApi } from './api.ts';
export { readBothLists } from './api.ts';
export { comparableMobile } from './erased-mobile.ts';
export {
  createUniteHttpApi,
  localToWire,
  MAX_BYTES,
  MAX_ROWS,
  REQUEST_TIMEOUT_MS,
  slotToLocal,
  UNASSIGNED_DOCTOR,
  type UniteHttpConfig,
  UniteRequestError,
  WIRE,
  wireToLocal,
} from './http.ts';
export type { OperationRecord, WriteApi } from './operations.ts';
export { OperationRunner } from './operations.ts';
export type {
  GraceHoldEntry,
  HeldReminder,
  MissingAction,
  PipelineAlert,
  PipelineConfig,
  SyncResult,
} from './pipeline.ts';
export {
  confirmMissing,
  isAutomationAllowed,
  runSyncCycle,
} from './pipeline.ts';
export type {
  ApplyInput,
  SnapshotChange,
  StoredLink,
  SyncApplier,
  UniteAlerts,
  UniteConnectionRef,
  UniteDeps,
} from './poll.ts';
export {
  diffAgainstLinks,
  enqueueWindowPoll,
  PacerBusy,
  pollOrderingKey,
  UNITE_POLL_KIND,
  UniteNotConfigured,
  unitePollKind,
} from './poll.ts';
export type { ExternalSlot, QueryDeps } from './query.ts';
export { listExternalSlots, searchExternalPatients, withPacedCall } from './query.ts';
export type { ScheduleRefusal, SyncMode, SyncSchedule } from './schedule.ts';
export {
  ALL_DAYS,
  isoWeekday,
  longestGapMs,
  MANUAL_PARK_MS,
  MANUAL_SYNC_MIN_GAP_MS,
  MAX_SYNC_TIMES,
  nextDueUnder,
  nextScheduledRun,
  normaliseSchedule,
  SCHEDULE_ALERT_GRACE_MS,
  SYNC_MODES,
  silenceLimitMs,
} from './schedule.ts';
export { simulatedUniteApi } from './simulated-api.ts';
export {
  fingerprint,
  UniteAuthError,
  UniteNotFoundError,
  UniteOversizedError,
  UnitePartialResponseError,
  UniteShapeError,
  UniteSimulator,
  UniteTimeoutError,
} from './simulator.ts';
export type {
  AttendeeStatus,
  BookingStatus,
  MappedStatus,
  StatusMapping,
  UniteStatusCode,
} from './status.ts';
export { isKnownStatusCode, mapUniteStatus, UNITE_STATUS_CODES } from './status.ts';
export type {
  AppointmentFingerprint,
  AuthToken,
  ConnectionHealth,
  FaultKind,
  OperationState,
  PatientQuery,
  RebookMatch,
  SimulatorMode,
  SnapshotDiff,
  UniteAppointment,
  UniteClinic,
  UniteDoctor,
  UnitePatient,
  UniteSlot,
} from './types.ts';
export type { WatchAlerts, WatchDeps } from './watch.ts';
export {
  ABSENCE_AFTER_MS,
  CONTRACT_CHECK_EVERY_MS,
  createUniteAlerts,
  enqueueWatch,
  ensureUniteWatches,
  UNITE_WATCH_KIND,
  uniteWatchKind,
  WATCH_EVERY_MS,
} from './watch.ts';
export type { WindowKind } from './windows.ts';
export {
  firstDueAt,
  jitterMs,
  nextDueAt,
  splitWindow,
  WINDOW_KINDS,
  WINDOWS,
  windowRange,
} from './windows.ts';
export type { ExternalWriteKind, PatientRef, WriteAttention, WriteChange, WriteDeps } from './write.ts';
export {
  hasOpenWrite,
  matchesCreated,
  OperationInFlight,
  requestExternalWrite,
  UNITE_WRITE_KIND,
  uniteWriteKind,
  writeOrderingKey,
} from './write.ts';
