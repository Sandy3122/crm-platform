// Unite EMR simulator (PADR-046, 047; proof A9). Models the Unite API including the contradicted
// vendor behaviours and consume-once Finance semantics. Never calls a live endpoint.
import { createHash, randomUUID } from 'node:crypto';
import type { AuthToken, ConnectionHealth, FaultKind, SimulatorMode, UniteAppointment } from './types.ts';

export class UniteSimulator {
  readonly #clinics = new Map<string, Map<string, UniteAppointment>>();
  readonly #financeConsumed = new Set<string>();
  #mode: SimulatorMode = { cancelledBehaviour: 'cvi', updateBehaviour: 'partial' };
  #nextFault: FaultKind | null = null;
  #tokenValid = true;
  #refreshValid = true;
  #currentToken = `tok-${randomUUID().slice(0, 8)}`;
  #refreshToken = `ref-${randomUUID().slice(0, 8)}`;
  #health: ConnectionHealth = { status: 'healthy', lastRefreshAt: null, consecutiveFailures: 0 };
  #oversizeThreshold = 500;

  setMode(mode: SimulatorMode): void {
    this.#mode = mode;
  }
  get mode(): SimulatorMode {
    return { ...this.#mode };
  }

  injectFault(fault: FaultKind | null): void {
    this.#nextFault = fault;
  }

  setOversizeThreshold(n: number): void {
    this.#oversizeThreshold = n;
  }

  invalidateToken(): void {
    this.#tokenValid = false;
  }
  invalidateRefresh(): void {
    this.#refreshValid = false;
  }
  restoreAuth(): void {
    this.#tokenValid = true;
    this.#refreshValid = true;
    this.#currentToken = `tok-${randomUUID().slice(0, 8)}`;
    this.#refreshToken = `ref-${randomUUID().slice(0, 8)}`;
  }

  authenticate(refreshToken?: string): AuthToken {
    if (refreshToken && refreshToken !== this.#refreshToken) throw new UniteAuthError(401);
    if (refreshToken && !this.#refreshValid) throw new UniteAuthError(401);
    if (!refreshToken && !this.#tokenValid) throw new UniteAuthError(401);
    this.#currentToken = `tok-${randomUUID().slice(0, 8)}`;
    this.#refreshToken = `ref-${randomUUID().slice(0, 8)}`;
    this.#tokenValid = true;
    this.#health = { status: 'healthy', lastRefreshAt: new Date(), consecutiveFailures: 0 };
    return { accessToken: this.#currentToken, expiresIn: 3600, refreshToken: this.#refreshToken };
  }

  get health(): ConnectionHealth {
    return { ...this.#health };
  }

  /** Seed the simulator with appointments for a clinic. */
  seed(clinicId: string, appointments: UniteAppointment[]): void {
    let store = this.#clinics.get(clinicId);
    if (!store) {
      store = new Map();
      this.#clinics.set(clinicId, store);
    }
    for (const a of appointments) store.set(a.AppointmentId, { ...a });
  }

  /** Create an appointment. Returns the new ID, or throws on timeout fault. */
  createAppointment(clinicId: string, appt: Omit<UniteAppointment, 'AppointmentId'>): string {
    const fault = this.#consumeFault();
    if (fault === 'timeout') throw new UniteTimeoutError();
    const id = `U-${randomUUID().slice(0, 8)}`;
    const full: UniteAppointment = { ...appt, AppointmentId: id, ClinicId: clinicId };
    let store = this.#clinics.get(clinicId);
    if (!store) {
      store = new Map();
      this.#clinics.set(clinicId, store);
    }
    store.set(id, full);
    return id;
  }

  /** Update an appointment's status (PADR-047:358). */
  updateAppointmentStatus(appointmentId: string, statusCode: string): void {
    const fault = this.#consumeFault();
    if (fault === 'timeout') throw new UniteTimeoutError();
    const appt = this.#findById(appointmentId);
    if (!appt) throw new UniteNotFoundError(appointmentId);
    appt.StatusCode = statusCode;
  }

  /** Reschedule: change fields on an existing appointment (PADR-047:353-357). */
  rescheduleAppointment(
    appointmentId: string,
    changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
  ): UniteAppointment {
    const fault = this.#consumeFault();
    if (fault === 'timeout') throw new UniteTimeoutError();
    const appt = this.#findById(appointmentId);
    if (!appt) throw new UniteNotFoundError(appointmentId);

    if (this.#mode.updateBehaviour === 'full') {
      // Full update mode: all fields must be present in the update; we just apply the changes.
      if (changes.StartTime) appt.StartTime = changes.StartTime;
      if (changes.EndTime) appt.EndTime = changes.EndTime;
      if (changes.DoctorId) appt.DoctorId = changes.DoctorId;
    } else {
      // Partial update mode: only specified fields change.
      if (changes.StartTime) appt.StartTime = changes.StartTime;
      if (changes.EndTime) appt.EndTime = changes.EndTime;
      if (changes.DoctorId) appt.DoctorId = changes.DoctorId;
    }
    return { ...appt };
  }

  /** Simulate a front-desk edit between the adapter's read and write. */
  editAppointment(appointmentId: string, changes: Partial<UniteAppointment>): void {
    const appt = this.#findById(appointmentId);
    if (!appt) throw new UniteNotFoundError(appointmentId);
    Object.assign(appt, changes);
  }

  /** Delete an appointment entirely (only for simulating the vanish scenario). */
  deleteAppointment(appointmentId: string): void {
    for (const store of this.#clinics.values()) store.delete(appointmentId);
  }

  /** getallappointments — the only read endpoint (PADR-046). */
  getAllAppointments(clinicId: string, from: string, to: string): UniteAppointment[] {
    const fault = this.#consumeFault();
    if (fault === 'timeout') throw new UniteTimeoutError();
    if (fault === 'partial_response') throw new UnitePartialResponseError();
    if (fault === 'shape_error') throw new UniteShapeError();
    if (fault === 'auth_failure') {
      this.#tokenValid = false;
      throw new UniteAuthError(401);
    }
    const store = this.#clinics.get(clinicId);
    if (!store) return [];
    const results: UniteAppointment[] = [];
    for (const appt of store.values()) {
      if (this.#mode.cancelledBehaviour === 'vanish' && appt.StatusCode === 'CVI') continue;
      const raw = appt.StartTime;
      if (raw >= from && raw <= to) {
        if (fault === 'malformed_date') {
          results.push({ ...appt, StartTime: 'NOT-A-DATE' });
        } else if (fault === 'unknown_status') {
          results.push({ ...appt, StatusCode: 'XYZ_UNKNOWN_99' });
        } else {
          results.push({ ...appt });
        }
      }
    }
    if (fault === 'oversized' || results.length > this.#oversizeThreshold) {
      throw new UniteOversizedError(results.length);
    }
    if (fault === 'mass_delete') {
      return results.slice(0, Math.max(1, Math.floor(results.length * 0.3)));
    }
    return results;
  }

  /** Consume-once Finance data (05e §13). Returns records once; subsequent reads return empty. */
  consumeFinanceData(clinicId: string, dateRange: string): { amount: number; date: string }[] {
    const key = `${clinicId}:${dateRange}`;
    if (this.#financeConsumed.has(key)) return [];
    this.#financeConsumed.add(key);
    return [
      { amount: 150_00, date: `${dateRange}-15` },
      { amount: 275_50, date: `${dateRange}-20` },
    ];
  }

  /** Get a single appointment by ID (for re-fetch after write). */
  getAppointment(appointmentId: string): UniteAppointment | undefined {
    const fault = this.#consumeFault();
    if (fault === 'timeout') throw new UniteTimeoutError();
    const appt = this.#findById(appointmentId);
    return appt ? { ...appt } : undefined;
  }

  #findById(id: string): UniteAppointment | undefined {
    for (const store of this.#clinics.values()) {
      const a = store.get(id);
      if (a) return a;
    }
    return undefined;
  }

  #consumeFault(): FaultKind | null {
    const f = this.#nextFault;
    this.#nextFault = null;
    return f;
  }
}

export class UniteAuthError extends Error {
  readonly statusCode: number;
  constructor(code: number) {
    super(`Unite auth error: ${code}`);
    this.statusCode = code;
  }
}

export class UniteTimeoutError extends Error {
  constructor() {
    super('Unite request timed out');
  }
}

export class UnitePartialResponseError extends Error {
  constructor() {
    super('Unite returned a partial/truncated response');
  }
}

export class UniteShapeError extends Error {
  constructor() {
    super('Unite response failed shape validation');
  }
}

export class UniteNotFoundError extends Error {
  constructor(id: string) {
    super(`Appointment ${id} not found in Unite`);
  }
}

export class UniteOversizedError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`Unite response too large: ${count} appointments`);
    this.count = count;
  }
}

/** Fingerprint of an appointment for snapshot comparison (PADR-046:317). */
export function fingerprint(appt: UniteAppointment): string {
  const data = [appt.StartTime, appt.DoctorId, appt.StatusCode, appt.PatientPIN, appt.VisitType].join('|');
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}
