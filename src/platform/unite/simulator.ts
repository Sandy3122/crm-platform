// Unite EMR simulator (PADR-046, 047; proof A9). Models the Unite API including the contradicted
// vendor behaviours and consume-once Finance semantics. Never calls a live endpoint.
import { createHash, randomUUID } from 'node:crypto';
import type {
  AuthToken,
  ConnectionHealth,
  FaultKind,
  ListOptions,
  PatientQuery,
  SimulatorMode,
  UniteAppointment,
  UniteClinic,
  UniteDoctor,
  UnitePatient,
  UniteSlot,
} from './types.ts';

export class UniteSimulator {
  readonly #clinics = new Map<string, Map<string, UniteAppointment>>();
  readonly #financeConsumed = new Set<string>();
  readonly #clinicList = new Map<string, UniteClinic>();
  readonly #doctors = new Map<string, UniteDoctor>();
  readonly #patients = new Map<string, UnitePatient>();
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

  /** Every write the simulator received, in order, including ones that timed out (a blind retry shows up here). */
  readonly writes: string[] = [];
  #nextEffect: (() => void) | null = null;
  #faultScope: 'any' | 'write' | 'cancelled_list' = 'any';

  /**
   * The next API call hits this fault, once. `effect` runs when it fires, while the caller waits: a front-desk edit
   * that lands during an outage, for example.
   */
  injectFault(
    fault: FaultKind | null,
    effect?: () => void,
    scope: 'any' | 'write' | 'cancelled_list' | boolean = 'any',
  ): void {
    this.#nextFault = fault;
    this.#nextEffect = effect ?? null;
    this.#faultScope = scope === true ? 'write' : scope === false ? 'any' : scope;
  }

  /** The next read of the CANCELLED list meets the fault (the live list read before it is fine): a half-read window. */
  injectCancelledListFault(fault: FaultKind): void {
    this.injectFault(fault, undefined, 'cancelled_list');
  }

  /** Like injectFault, but reads pass untouched: only the next reschedule write meets the fault. */
  injectWriteFault(fault: FaultKind, effect?: () => void): void {
    this.injectFault(fault, effect, 'write');
  }

  #fireEffect(): void {
    const e = this.#nextEffect;
    this.#nextEffect = null;
    e?.();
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

  /** Seed the clinics, doctors and patients of the facility (synthetic data only). */
  seedClinics(clinics: UniteClinic[]): void {
    for (const c of clinics) this.#clinicList.set(c.ClinicId, { ...c });
  }
  seedDoctors(doctors: UniteDoctor[]): void {
    for (const d of doctors) this.#doctors.set(`${d.ClinicId}:${d.DoctorId}`, { ...d });
  }
  seedPatients(patients: UnitePatient[]): void {
    for (const p of patients) this.#patients.set(`${p.ClinicId}:${p.PIN}`, { ...p });
  }

  /** getclinics. */
  getClinics(): UniteClinic[] {
    this.#throwForReadFault();
    return [...this.#clinicList.values()].map((c) => ({ ...c }));
  }

  /** getdoctors: the doctors of one clinic. */
  getDoctors(clinicId: string): UniteDoctor[] {
    this.#throwForReadFault();
    return [...this.#doctors.values()].filter((d) => d.ClinicId === clinicId).map((d) => ({ ...d }));
  }

  /**
   * Available slots for one doctor: every full hour from 09:00 to 17:00 on the seven days from `fromDate`
   * (YYYY-MM-DD), minus the hours an appointment of that doctor starts in. Deterministic; the shape is what matters.
   */
  getAvailableSlots(clinicId: string, doctorId: string, fromDate: string): UniteSlot[] {
    this.#throwForReadFault();
    const taken = new Set<string>();
    for (const a of this.#clinics.get(clinicId)?.values() ?? [])
      if (a.DoctorId === doctorId && a.StatusCode !== 'CVI') taken.add(a.StartTime.slice(0, 13));
    const slots: UniteSlot[] = [];
    const start = new Date(`${fromDate}T00:00:00Z`);
    for (let d = 0; d < 7; d++) {
      const day = new Date(start.getTime() + d * 86_400_000).toISOString().slice(0, 10);
      for (let h = 9; h < 17; h++) {
        const hh = String(h).padStart(2, '0');
        if (taken.has(`${day} ${hh}`)) continue;
        slots.push({
          DoctorId: doctorId,
          StartTime: `${day} ${hh}:00`,
          EndTime: `${day} ${String(h + 1).padStart(2, '0')}:00`,
        });
      }
    }
    return slots;
  }

  /** PatientSearch: ONE clinic only; the same PIN at another clinic is another patient (PADR-015). */
  patientSearch(query: PatientQuery): UnitePatient[] {
    this.#throwForReadFault();
    // a patient with an appointment at this clinic is a patient of the clinic, seeded or not (the EMR holds both)
    const known = new Map<string, UnitePatient>();
    for (const a of this.#clinics.get(query.clinicId)?.values() ?? [])
      if (a.PatientPIN && !known.has(a.PatientPIN))
        known.set(a.PatientPIN, {
          PIN: a.PatientPIN,
          ClinicId: query.clinicId,
          Name: a.PatientName,
          Mobile: a.PatientMobile,
          DateOfBirth: null,
        });
    for (const p of this.#patients.values()) if (p.ClinicId === query.clinicId) known.set(p.PIN, p);
    const inClinic = [...known.values()];
    if ('pin' in query) return inClinic.filter((p) => p.PIN === query.pin).map((p) => ({ ...p }));
    const needle = query.searchString.trim().toLowerCase();
    if (needle.length === 0) return [];
    return inClinic
      .filter((p) => p.Name.toLowerCase().includes(needle) || p.Mobile.includes(needle))
      .map((p) => ({ ...p }));
  }

  /** Create an appointment. Returns the new ID, or throws on timeout fault. */
  createAppointment(clinicId: string, appt: Omit<UniteAppointment, 'AppointmentId'>): string {
    this.writes.push(`create:${clinicId}`);
    const fault = this.#consumeFault(true);
    if (fault === 'auth_failure') {
      this.#tokenValid = false;
      throw new UniteAuthError(401);
    }
    if (fault === 'timeout') {
      this.#fireEffect();
      throw new UniteTimeoutError();
    }
    if (fault === 'request_refused') throw new UniteRequestError(null);
    const id = `U-${randomUUID().slice(0, 8)}`;
    // The real create carries no PIN (document 7.1): the EMR finds the patient by name AND mobile, or makes a new one.
    // An empty PIN means "as the real contract": a second create for the same person-by-another-spelling is a duplicate.
    const pin =
      appt.PatientPIN === ''
        ? this.#patientPinFor(clinicId, appt.PatientName, appt.PatientMobile)
        : appt.PatientPIN;
    const full: UniteAppointment = { ...appt, PatientPIN: pin, AppointmentId: id, ClinicId: clinicId };
    let store = this.#clinics.get(clinicId);
    if (!store) {
      store = new Map();
      this.#clinics.set(clinicId, store);
    }
    store.set(id, full);
    // the vendor applied the create, then the answer was lost: the caller sees the same timeout (PADR-047)
    if (fault === 'timeout_after_apply') {
      this.#fireEffect();
      throw new UniteTimeoutError();
    }
    return id;
  }

  #nextNewPin = 9_000_001;

  /** The patient of this clinic with this name AND mobile, or a new one (so a spelling change makes a duplicate patient). */
  #patientPinFor(clinicId: string, name: string, mobile: string): string {
    const norm = (n: string) => n.trim().replace(/\s+/g, ' ').toLowerCase();
    const digits = (m: string) => m.replace(/\D/g, '');
    const same = (n: string, m: string) => norm(n) === norm(name) && digits(m) === digits(mobile);
    for (const p of this.#patients.values())
      if (p.ClinicId === clinicId && same(p.Name, p.Mobile)) return p.PIN;
    for (const a of this.#clinics.get(clinicId)?.values() ?? [])
      if (a.PatientPIN && same(a.PatientName, a.PatientMobile)) return a.PatientPIN;
    const pin = String(this.#nextNewPin++);
    this.#patients.set(`${clinicId}:${pin}`, {
      PIN: pin,
      ClinicId: clinicId,
      Name: name,
      Mobile: mobile,
      DateOfBirth: null,
    });
    return pin;
  }

  /** Update an appointment's status (PADR-047:358). */
  updateAppointmentStatus(appointmentId: string, statusCode: string): void {
    this.writes.push(`status:${appointmentId}:${statusCode}`);
    const fault = this.#consumeFault(true);
    if (fault === 'auth_failure') {
      this.#tokenValid = false;
      throw new UniteAuthError(401);
    }
    if (fault === 'timeout') {
      this.#fireEffect();
      throw new UniteTimeoutError();
    }
    if (fault === 'request_refused') throw new UniteRequestError(null);
    const appt = this.#findById(appointmentId);
    if (!appt) throw new UniteNotFoundError(appointmentId);
    appt.StatusCode = statusCode;
    if (fault === 'timeout_after_apply') {
      this.#fireEffect();
      throw new UniteTimeoutError();
    }
  }

  /** Reschedule: change fields on an existing appointment (PADR-047:353-357). */
  rescheduleAppointment(
    appointmentId: string,
    changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
  ): UniteAppointment {
    this.writes.push(`reschedule:${appointmentId}`);
    const fault = this.#consumeFault(true);
    if (fault === 'auth_failure') {
      this.#tokenValid = false;
      throw new UniteAuthError(401);
    }
    if (fault === 'timeout') {
      this.#fireEffect();
      throw new UniteTimeoutError();
    }
    if (fault === 'request_refused') throw new UniteRequestError(null);
    const appt = this.#findById(appointmentId);
    if (!appt) throw new UniteNotFoundError(appointmentId);

    if (this.#mode.updateBehaviour === 'full') {
      // Full update mode: the entire record is replaced — omitted fields revert to empty.
      appt.StartTime = changes.StartTime ?? '';
      appt.EndTime = changes.EndTime ?? '';
      appt.DoctorId = changes.DoctorId ?? '';
    } else {
      // Partial update mode: only specified fields change; omitted fields keep their value.
      if (changes.StartTime) appt.StartTime = changes.StartTime;
      if (changes.EndTime) appt.EndTime = changes.EndTime;
      if (changes.DoctorId) appt.DoctorId = changes.DoctorId;
    }
    if (fault === 'timeout_after_apply') {
      this.#fireEffect();
      throw new UniteTimeoutError();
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

  /**
   * getallappointments — the only list endpoint (PADR-046). With `opts` it answers like the vendor: the live list
   * leaves cancelled appointments out, `{ cancelled: true }` returns ONLY the cancelled ones. Without `opts` it is the
   * EMR's whole view (inspection and the in-memory decision logic); in `vanish` mode a cancelled appointment is in
   * neither list.
   */
  getAllAppointments(clinicId: string, from: string, to: string, opts?: ListOptions): UniteAppointment[] {
    const fault = this.#consumeFault(false, opts?.cancelled === true);
    if (fault === 'request_refused') throw new UniteRequestError(null);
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
      const cancelled = appt.StatusCode === 'CVI';
      if (this.#mode.cancelledBehaviour === 'vanish' && cancelled) continue;
      if (opts !== undefined && cancelled !== (opts.cancelled === true)) continue;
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

  /** The faults every plain read meets: a timeout, a lost token or a changed shape. */
  #throwForReadFault(): void {
    const fault = this.#consumeFault();
    if (fault === 'timeout') throw new UniteTimeoutError();
    if (fault === 'shape_error') throw new UniteShapeError();
    if (fault === 'request_refused') throw new UniteRequestError(null);
    if (fault === 'auth_failure') {
      this.#tokenValid = false;
      throw new UniteAuthError(401);
    }
  }

  /** A persistent outage: every call times out until it is switched off (a network or vendor outage, not one lost call). */
  setOutage(on: boolean): void {
    this.#outage = on;
  }
  #outage = false;

  #consumeFault(isWrite = false, cancelledList = false): FaultKind | null {
    if (this.#outage) return 'timeout';
    if (this.#faultScope === 'write' && !isWrite) return null; // a read leaves a write-only fault for the write
    if (this.#faultScope === 'cancelled_list' && !cancelledList) return null; // the live list leaves it for the other
    const f = this.#nextFault;
    this.#nextFault = null;
    this.#faultScope = 'any';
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

/** The vendor said `Status: "Failed"` or `"Exception"` (HTTP 200) or an HTTP error other than 401. Carries no vendor text. */
export class UniteRequestError extends Error {
  readonly httpStatus: number | null;
  constructor(httpStatus: number | null) {
    super(httpStatus === null ? 'unite request failed' : `unite request failed (${httpStatus})`);
    this.name = 'UniteRequestError';
    this.httpStatus = httpStatus;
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
