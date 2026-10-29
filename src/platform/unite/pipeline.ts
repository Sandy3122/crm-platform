// Unite sync pipeline (PADR-046, 047, 063).
// In-memory orchestration that composes the adapter's pure functions into the
// sync decision sequence. Production will add persistence (M3); the logic stays.

import {
  diffSnapshot,
  GRACE_HOLD_MS,
  graceHoldElapsed,
  massAbsenceGuard,
  matchRebook,
  splitOversized,
} from './adapter.ts';
import type { OperationState, RebookMatch, SnapshotDiff, UniteAppointment } from './types.ts';

/** Booking status set on a missing appointment (PADR-046:320). */
export type MissingAction =
  | { kind: 'missing_in_external'; appointmentId: string }
  | { kind: 'rebooked'; appointmentId: string; match: RebookMatch }
  | { kind: 'rebook_queued'; appointmentId: string; match: RebookMatch }
  | { kind: 'needs_attention'; appointmentId: string; reason: string };

/** Alert raised by the pipeline. */
export interface PipelineAlert {
  type: 'mass_disappearance' | 'needs_attention' | 'staff_task';
  message: string;
  appointmentIds: string[];
}

/** A held reminder that must be reviewed by a staff member before the reminder fires. */
export interface HeldReminder {
  appointmentId: string;
  reason: 'missing_in_external';
  staffTaskDue: Date;
  reminderTime: Date;
}

/** Operation record for a single external write (PADR-047:350). */
export interface OperationRecord {
  id: string;
  appointmentId: string;
  type: 'create' | 'reschedule' | 'cancel' | 'status_update';
  state: OperationState;
  attempts: number;
  createdAt: Date;
  lastAttemptAt: Date | null;
  error: string | null;
}

/** Grace-hold entry: automation triggers are blocked during this period. */
export interface GraceHoldEntry {
  appointmentId: string;
  detectedAt: Date;
  reason: 'sync_cancellation';
}

export interface SyncResult {
  diff: SnapshotDiff;
  actions: MissingAction[];
  alerts: PipelineAlert[];
  heldReminders: HeldReminder[];
  graceHolds: GraceHoldEntry[];
  notDiffed: boolean;
  splitChunks: number;
}

export interface PipelineConfig {
  clinicId: string;
  timezone: string;
  oversizeThreshold: number;
  now: Date;
  reminderLeadMs: number;
}

/**
 * Run one sync cycle: fetch snapshot, diff, classify missing appointments,
 * raise alerts, hold reminders, apply grace holds.
 *
 * Takes the previous and current snapshots (already fetched) so the pipeline
 * logic is testable without an actual endpoint call.
 */
export function runSyncCycle(
  previous: UniteAppointment[],
  current: UniteAppointment[],
  addedSinceLastSync: UniteAppointment[],
  config: PipelineConfig,
): SyncResult {
  const alerts: PipelineAlert[] = [];
  const heldReminders: HeldReminder[] = [];
  const graceHolds: GraceHoldEntry[] = [];
  const actions: MissingAction[] = [];

  // Oversized check and splitting (PADR-046:320)
  let splitChunks = 0;
  if (current.length > config.oversizeThreshold) {
    const chunks = splitOversized(current, config.oversizeThreshold);
    splitChunks = chunks.length;
  }

  // Mass-absence guard (PADR-046:321): if triggered, don't diff — flag and retry
  if (massAbsenceGuard(previous.length, previous.length - current.length)) {
    const missingCount = previous.length - current.length;
    alerts.push({
      type: 'mass_disappearance',
      message: `${missingCount} of ${previous.length} appointments missing — snapshot suspect`,
      appointmentIds: [],
    });
    return {
      diff: { added: [], changed: [], missing: [], unchanged: [] },
      actions,
      alerts,
      heldReminders,
      graceHolds,
      notDiffed: true,
      splitChunks,
    };
  }

  // Diff (PADR-046:317-318): only complete snapshots
  const diff = diffSnapshot(previous, current);

  // Process missing appointments (PADR-046:320)
  for (const missing of diff.missing) {
    // Try rebook matching first (PADR-046:322)
    const rebookMatch = matchRebook(missing, addedSinceLastSync);
    if (rebookMatch) {
      if (rebookMatch.strength === 'strong') {
        actions.push({ kind: 'rebooked', appointmentId: missing.AppointmentId, match: rebookMatch });
      } else {
        actions.push({ kind: 'rebook_queued', appointmentId: missing.AppointmentId, match: rebookMatch });
      }
      // Grace hold on sync-origin cancellation (PADR-046:323, :343)
      graceHolds.push({
        appointmentId: missing.AppointmentId,
        detectedAt: config.now,
        reason: 'sync_cancellation',
      });
      continue;
    }

    // No rebook — mark missing_in_external (PADR-046:320)
    actions.push({ kind: 'missing_in_external', appointmentId: missing.AppointmentId });

    // Hold reminder with staff task (PADR-046:320)
    const reminderTime = new Date(config.now.getTime() + config.reminderLeadMs);
    heldReminders.push({
      appointmentId: missing.AppointmentId,
      reason: 'missing_in_external',
      staffTaskDue: new Date(reminderTime.getTime() - 30 * 60 * 1000),
      reminderTime,
    });

    // Grace hold for this cancellation too
    graceHolds.push({
      appointmentId: missing.AppointmentId,
      detectedAt: config.now,
      reason: 'sync_cancellation',
    });
  }

  return { diff, actions, alerts, heldReminders, graceHolds, notDiffed: false, splitChunks };
}

/**
 * Check if an automation trigger is allowed given active grace holds.
 * Returns false (blocked) during the grace period (PADR-046:323, :343).
 */
export function isAutomationAllowed(appointmentId: string, graceHolds: GraceHoldEntry[], now: Date): boolean {
  const hold = graceHolds.find((h) => h.appointmentId === appointmentId);
  if (!hold) return true;
  return graceHoldElapsed(hold.detectedAt, now);
}

/**
 * Confirm a missing appointment after the next complete snapshot (PADR-046:320).
 * If still missing → needs_attention. If found elsewhere → ordinary change.
 */
export function confirmMissing(
  appointmentId: string,
  confirmationSnapshot: UniteAppointment[],
): { found: boolean; appointment?: UniteAppointment } {
  const found = confirmationSnapshot.find((a) => a.AppointmentId === appointmentId);
  return found ? { found: true, appointment: found } : { found: false };
}
