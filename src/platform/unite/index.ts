// Unite EMR adapter — public interface (PADR-046, 047, 006).

export {
  buildFingerprints,
  diffSnapshot,
  FinanceConsumeTracker,
  GRACE_HOLD_MS,
  graceHoldElapsed,
  handleAuthRefresh,
  isKnownStatusCode,
  massAbsenceGuard,
  matchRebook,
  parseZonedTime,
  reconcileCreate,
  splitOversized,
} from './adapter.ts';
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
  AppointmentFingerprint,
  AuthToken,
  ConnectionHealth,
  FaultKind,
  OperationState,
  RebookMatch,
  SimulatorMode,
  SnapshotDiff,
  UniteAppointment,
} from './types.ts';
