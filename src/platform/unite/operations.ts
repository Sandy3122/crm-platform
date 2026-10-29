// Unite external-write operation runner (PADR-047).
// In-memory operation record and execution logic. One operation at a time per record.
// Production will persist to the database (M3); the decision logic stays.

import { reconcileCreate } from './adapter.ts';
import { fingerprint, UniteAuthError, UniteTimeoutError } from './simulator.ts';
import type { OperationState, UniteAppointment } from './types.ts';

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

export interface WriteApi {
  createAppointment(clinicId: string, appt: Omit<UniteAppointment, 'AppointmentId'>): string;
  rescheduleAppointment(
    id: string,
    changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
  ): UniteAppointment;
  updateAppointmentStatus(id: string, statusCode: string): void;
  getAppointment(id: string): UniteAppointment | undefined;
  getAllAppointments(clinicId: string, from: string, to: string): UniteAppointment[];
}

/**
 * Manages one operation at a time per appointment (PADR-047:351).
 * Enforces the fresh-read, write, re-fetch-and-compare protocol.
 */
export class OperationRunner {
  readonly #records = new Map<string, OperationRecord>();
  readonly #api: WriteApi;
  #idCounter = 0;

  constructor(api: WriteApi) {
    this.#api = api;
  }

  get records(): OperationRecord[] {
    return [...this.#records.values()];
  }

  getRecord(id: string): OperationRecord | undefined {
    return this.#records.get(id);
  }

  hasActiveOperation(appointmentId: string): boolean {
    for (const r of this.#records.values()) {
      if (r.appointmentId === appointmentId && (r.state === 'pending' || r.state === 'submitting')) {
        return true;
      }
    }
    return false;
  }

  /**
   * Execute a create operation with reconciliation on timeout (PADR-047:352).
   * Never retries blindly — on timeout, polls twice then gives up.
   */
  executeCreate(clinicId: string, appt: Omit<UniteAppointment, 'AppointmentId'>): OperationRecord {
    const rec = this.#newRecord('new', 'create');

    rec.state = 'submitting';
    rec.lastAttemptAt = new Date();
    rec.attempts++;

    try {
      const id = this.#api.createAppointment(clinicId, appt);
      rec.appointmentId = id;
      rec.state = 'applied';
      return rec;
    } catch (e) {
      if (e instanceof UniteTimeoutError) {
        rec.state = 'outcome_unknown';
        // Reconcile: poll twice looking for the record (PADR-047:352)
        for (let poll = 0; poll < 2; poll++) {
          const all = this.#api.getAllAppointments(clinicId, '2000-01-01 00:00', '2099-12-31 23:59');
          const found = reconcileCreate(
            all,
            clinicId,
            appt.DoctorId,
            appt.StartTime,
            appt.PatientPIN,
            appt.PatientMobile,
            appt.PatientName,
          );
          if (found) {
            rec.appointmentId = found.AppointmentId;
            rec.state = 'applied';
            return rec;
          }
        }
        rec.state = 'needs_attention';
        rec.error = 'Create timed out and reconciliation failed after 2 polls';
        return rec;
      }
      rec.state = 'needs_attention';
      rec.error = e instanceof Error ? e.message : String(e);
      return rec;
    }
  }

  /**
   * Execute a reschedule with fresh read and three-outcome check (PADR-047:353-357).
   */
  executeReschedule(
    appointmentId: string,
    changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
  ): OperationRecord {
    if (this.hasActiveOperation(appointmentId)) {
      throw new Error('Operation already active for this appointment (PADR-047:351)');
    }
    const rec = this.#newRecord(appointmentId, 'reschedule');

    // Fresh read before write (PADR-047:353)
    const beforeAppt = this.#api.getAppointment(appointmentId);
    if (!beforeAppt) {
      rec.state = 'needs_attention';
      rec.error = 'Appointment not found on fresh read';
      return rec;
    }
    const fpBefore = fingerprint(beforeAppt);

    rec.state = 'submitting';
    rec.lastAttemptAt = new Date();
    rec.attempts++;

    try {
      this.#api.rescheduleAppointment(appointmentId, changes);
    } catch (e) {
      if (e instanceof UniteTimeoutError) {
        rec.state = 'outcome_unknown';
        // Re-fetch and check three outcomes (PADR-047:355-357)
        const afterAppt = this.#api.getAppointment(appointmentId);
        if (!afterAppt) {
          rec.state = 'needs_attention';
          rec.error = 'Appointment disappeared after reschedule timeout';
          return rec;
        }
        return this.#classifyRescheduleOutcome(rec, beforeAppt, afterAppt, changes);
      }
      rec.state = 'needs_attention';
      rec.error = e instanceof Error ? e.message : String(e);
      return rec;
    }

    // Re-fetch and compare (PADR-047:359)
    const afterAppt = this.#api.getAppointment(appointmentId);
    if (!afterAppt) {
      rec.state = 'needs_attention';
      rec.error = 'Appointment disappeared after reschedule';
      return rec;
    }

    const fpAfter = fingerprint(afterAppt);
    if (fpBefore === fpAfter) {
      rec.state = 'needs_attention';
      rec.error = 'Reschedule submitted but fingerprint unchanged';
      return rec;
    }

    // Verify the change landed as expected
    const landed =
      (!changes.StartTime || afterAppt.StartTime === changes.StartTime) &&
      (!changes.EndTime || afterAppt.EndTime === changes.EndTime) &&
      (!changes.DoctorId || afterAppt.DoctorId === changes.DoctorId);

    if (landed) {
      rec.state = 'applied';
    } else {
      rec.state = 'needs_attention';
      rec.error = 'Reschedule applied but result differs from request — possible concurrent edit';
    }
    return rec;
  }

  /**
   * Execute a cancel with APH/gone guard (PADR-047:358).
   */
  executeCancel(appointmentId: string): OperationRecord {
    if (this.hasActiveOperation(appointmentId)) {
      throw new Error('Operation already active for this appointment (PADR-047:351)');
    }
    const rec = this.#newRecord(appointmentId, 'cancel');

    // Fresh read (PADR-047:358)
    const appt = this.#api.getAppointment(appointmentId);
    if (!appt) {
      rec.state = 'needs_attention';
      rec.error = 'Appointment not found — cancel not sent';
      return rec;
    }

    // APH or gone → cancel not sent (PADR-047:358)
    if (appt.StatusCode === 'APH') {
      rec.state = 'needs_attention';
      rec.error = 'Cancel not sent: appointment already attended (APH)';
      return rec;
    }

    rec.state = 'submitting';
    rec.lastAttemptAt = new Date();
    rec.attempts++;

    try {
      this.#api.updateAppointmentStatus(appointmentId, 'CVI');
    } catch (e) {
      if (e instanceof UniteTimeoutError) {
        rec.state = 'outcome_unknown';
        // Re-fetch to check
        const after = this.#api.getAppointment(appointmentId);
        if (!after) {
          rec.state = 'needs_attention';
          rec.error = 'Appointment gone after cancel timeout';
          return rec;
        }
        if (after.StatusCode === 'CVI') {
          rec.state = 'applied';
        } else {
          rec.state = 'needs_attention';
          rec.error = 'Cancel timed out and re-read shows non-CVI status';
        }
        return rec;
      }
      rec.state = 'needs_attention';
      rec.error = e instanceof Error ? e.message : String(e);
      return rec;
    }

    // Re-fetch confirms (PADR-047:359)
    const after = this.#api.getAppointment(appointmentId);
    if (after && after.StatusCode === 'CVI') {
      rec.state = 'applied';
    } else {
      rec.state = 'needs_attention';
      rec.error = 'Cancel sent but re-read shows unexpected status';
    }
    return rec;
  }

  #classifyRescheduleOutcome(
    rec: OperationRecord,
    before: UniteAppointment,
    after: UniteAppointment,
    changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
  ): OperationRecord {
    // Outcome 1: change landed
    const landed =
      (!changes.StartTime || after.StartTime === changes.StartTime) &&
      (!changes.EndTime || after.EndTime === changes.EndTime) &&
      (!changes.DoctorId || after.DoctorId === changes.DoctorId);
    if (landed) {
      rec.state = 'applied';
      return rec;
    }

    // Outcome 2: old values — not applied, can resend
    const unchanged =
      after.StartTime === before.StartTime &&
      after.EndTime === before.EndTime &&
      after.DoctorId === before.DoctorId;
    if (unchanged) {
      rec.state = 'pending';
      rec.error = 'Reschedule timed out but not applied — can retry';
      return rec;
    }

    // Outcome 3: something else changed
    rec.state = 'needs_attention';
    rec.error = 'Reschedule timed out and appointment was modified by someone else';
    return rec;
  }

  #newRecord(appointmentId: string, type: OperationRecord['type']): OperationRecord {
    const id = `op-${++this.#idCounter}`;
    const rec: OperationRecord = {
      id,
      appointmentId,
      type,
      state: 'pending',
      attempts: 0,
      createdAt: new Date(),
      lastAttemptAt: null,
      error: null,
    };
    this.#records.set(id, rec);
    return rec;
  }
}
