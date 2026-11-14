// The Unite HTTP client behind the one `UniteApi` interface (PADR-046 auth bullet, PADR-079 decision 10; M3-04).
//
// What it does: authorise and refresh tokens, call the documented endpoints, convert the vendor's zone-less
// `dd-MM-yyyy HH:mm` strings to the platform's `YYYY-MM-DD HH:mm` (keeping the raw string), turn the vendor's
// `Status: "Failed"` bodies and bad shapes into typed errors, and stop an oversized answer. It does NOT pace calls
// (the per-connection pacer is in the database, M3-06), log anything, or touch the Finance endpoint (05e §13).
//
// Never leaked: the credential (read from the secret store only here), the URL (it carries app_id and app_key on
// authorize) and the vendor's free-text message (it may name a patient). Errors carry a fixed code only.
//
// !! The wire field names below are the best reading of docs/knowledge/07_CRM_RESEARCH.md R-001 (the vendor's
// document 0.0.5 is not in the repository). They are UNVERIFIED until the daily contract check (M3-10) and the live
// proofs of Q-046 B run against the sandbox; they are kept in ONE table (`WIRE`) so a correction is one edit.
import type { Clock } from '../clock/index.ts';
import type { SecretRef, SecretStore } from '../secrets/index.ts';
import type { UniteApi } from './api.ts';
import { UniteAuthError, UniteOversizedError, UniteShapeError, UniteTimeoutError } from './simulator.ts';
import type {
  AuthToken,
  PatientQuery,
  UniteAppointment,
  UniteClinic,
  UniteDoctor,
  UnitePatient,
  UniteSlot,
} from './types.ts';

export const MAX_ROWS = 2_000; // PADR-022: split the window above this
export const MAX_BYTES = 5 * 1024 * 1024; // or above this
export const REQUEST_TIMEOUT_MS = 30_000;
/** Refresh when this share of the token's life has passed (PADR-046: refresh ahead of expires_in). */
const REFRESH_AT = 0.8;

/** The vendor said `Status: "Failed"` (or an HTTP error other than 401). Carries no vendor text. */
export class UniteRequestError extends Error {
  readonly httpStatus: number | null;
  constructor(httpStatus: number | null) {
    super(httpStatus === null ? 'unite request failed' : `unite request failed (${httpStatus})`);
    this.name = 'UniteRequestError';
    this.httpStatus = httpStatus;
  }
}

/** The one table of vendor names (UNVERIFIED, see the header). */
export const WIRE = {
  paths: {
    authorize: '/gateway/authorize',
    refresh: '/gateway/refreshtoken',
    clinics: '/gateway/getclinics',
    doctors: '/gateway/getdoctors',
    appointments: '/gateway/getallappointments',
    // the vendor document is inconsistent between "available-slots" and "getavailableslots"
    slots: '/gateway/getavailableslots',
    patientSearch: '/gateway/PatientSearch',
    create: '/gateway/createappointment',
    update: '/gateway/updateappointment',
    updateStatus: '/gateway/updateappointmentstatus',
  },
  appointment: {
    id: 'appointmentid',
    clinic: 'clinicid',
    doctor: 'doctorid',
    pin: 'patientpin',
    name: 'patientname',
    mobile: 'patientmobile',
    start: 'starttime',
    end: 'endtime',
    status: 'status',
    visitType: 'visittype',
  },
} as const;

type Json = Record<string, unknown>;

// ---- date conversion (no zone anywhere: these are the clinic's local wall-clock strings) ------------------------

const WIRE_DT = /^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})$/;
const LOCAL_DT = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/;
const SLOT_TIME = /^(\d{1,2}):(\d{2}) (AM|PM)$/i;

/** `02-06-2026 09:00` → `2026-06-02 09:00`; anything else is a shape problem (the caller flags the window). */
export function wireToLocal(raw: string): string {
  const m = WIRE_DT.exec(raw);
  if (!m) throw new UniteShapeError();
  return `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}`;
}

/** `2026-06-02 09:00` → `02-06-2026 09:00` */
export function localToWire(local: string): string {
  const m = LOCAL_DT.exec(local);
  if (!m) throw new UniteShapeError();
  return `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}`;
}

/** Slot: day `YYYY-MM-DD` and `hh:mm AM/PM` → `YYYY-MM-DD HH:mm`. */
export function slotToLocal(day: string, time: string): string {
  const m = SLOT_TIME.exec(time.trim());
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new UniteShapeError();
  let h = Number(m[1]) % 12;
  if (m[3]?.toUpperCase() === 'PM') h += 12;
  return `${day} ${String(h).padStart(2, '0')}:${m[2]}`;
}

// ---- shape checks ----------------------------------------------------------------------------------------------

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (o: Json, k: string): string => {
  const v = o[k];
  if (typeof v === 'string' && v.length > 0) return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v); // ids up to 15 digits arrive as numbers sometimes
  throw new UniteShapeError();
};
const optStr = (o: Json, k: string): string | undefined => {
  const v = o[k];
  return typeof v === 'string' || typeof v === 'number' ? String(v) : undefined;
};

/** The rows of an answer: the envelope's `Data`, or a bare array. A missing or non-array body is a shape error. */
function rowsOf(body: unknown): Json[] {
  const rows = Array.isArray(body) ? body : isObj(body) ? (body.Data ?? body.data) : undefined;
  if (!Array.isArray(rows)) throw new UniteShapeError();
  if (!rows.every(isObj)) throw new UniteShapeError();
  return rows as Json[];
}

function toAppointment(o: Json): UniteAppointment {
  const w = WIRE.appointment;
  const rawStart = str(o, w.start);
  const rawEnd = str(o, w.end);
  return {
    AppointmentId: str(o, w.id),
    ClinicId: str(o, w.clinic),
    DoctorId: str(o, w.doctor),
    PatientPIN: str(o, w.pin),
    PatientName: optStr(o, w.name) ?? '',
    PatientMobile: optStr(o, w.mobile) ?? '',
    StartTime: wireToLocal(rawStart),
    EndTime: wireToLocal(rawEnd),
    StatusCode: str(o, w.status),
    VisitType: optStr(o, w.visitType) ?? '',
    RawStartTime: rawStart,
    RawEndTime: rawEnd,
  };
}

// ---- the client -----------------------------------------------------------------------------------------------

export interface UniteHttpConfig {
  /** e.g. the sandbox host; no trailing path */
  baseUrl: string;
  credentialRef: SecretRef;
  secrets: SecretStore;
  /** injected: tests give a local fake, production gives the global fetch */
  fetch: typeof fetch;
  clock: Clock;
  timeoutMs?: number;
}

interface TokenState {
  accessToken: string;
  refreshToken: string;
  issuedAt: number;
  expiresInMs: number;
}

export function createUniteHttpApi(cfg: UniteHttpConfig): UniteApi {
  const timeoutMs = cfg.timeoutMs ?? REQUEST_TIMEOUT_MS;
  let token: TokenState | null = null;

  async function credentials(): Promise<{ app_id: string; app_key: string }> {
    // the ONLY reveal of a Unite credential (test/secrets-boundary.test.ts)
    const raw = await cfg.secrets.reveal(cfg.credentialRef);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UniteAuthError(401);
    }
    if (!isObj(parsed) || typeof parsed.app_id !== 'string' || typeof parsed.app_key !== 'string')
      throw new UniteAuthError(401);
    return { app_id: parsed.app_id, app_key: parsed.app_key };
  }

  async function send(
    method: 'GET' | 'POST',
    path: string,
    opts: { query?: Record<string, string>; bearer?: string; body?: Json },
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL(path, cfg.baseUrl);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    let res: Response;
    try {
      res = await cfg.fetch(url, {
        method,
        headers: {
          accept: 'application/json',
          ...(opts.body ? { 'content-type': 'application/json' } : {}),
          ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
        },
        ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // a timeout or a dropped connection: the outcome of a write is unknown to the caller (PADR-047)
      if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))
        throw new UniteTimeoutError();
      throw new UniteTimeoutError();
    }
    const text = await res.text();
    if (text.length > MAX_BYTES) throw new UniteOversizedError(0);
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        if (res.status === 401) return { status: 401, body: null };
        throw new UniteShapeError();
      }
    }
    return { status: res.status, body };
  }

  const failed = (body: unknown): boolean => isObj(body) && body.Status === 'Failed';

  async function authenticate(refreshToken?: string): Promise<AuthToken> {
    const cred = await credentials();
    const useRefresh = refreshToken !== undefined && token !== null;
    const r = useRefresh
      ? await send('POST', WIRE.paths.refresh, {
          bearer: refreshToken as string,
          body: { app_id: cred.app_id, app_key: cred.app_key, token: token?.accessToken ?? '' },
        })
      : await send('GET', WIRE.paths.authorize, { query: { app_id: cred.app_id, app_key: cred.app_key } });
    if (r.status === 401 || r.status === 403) throw new UniteAuthError(401);
    if (r.status >= 400 || failed(r.body)) throw new UniteAuthError(401);
    const o = isObj(r.body) && isObj(r.body.Data) ? r.body.Data : r.body;
    if (!isObj(o)) throw new UniteShapeError();
    const accessToken = o.access_token;
    const newRefresh = o.refresh_token;
    const expiresIn = o.expires_in;
    if (
      typeof accessToken !== 'string' ||
      typeof newRefresh !== 'string' ||
      typeof expiresIn !== 'number' ||
      expiresIn <= 0
    )
      throw new UniteShapeError();
    token = {
      accessToken,
      refreshToken: newRefresh,
      issuedAt: cfg.clock.now().getTime(),
      expiresInMs: expiresIn * 1000,
    };
    return { accessToken, refreshToken: newRefresh, expiresIn };
  }

  async function ensureToken(): Promise<string> {
    if (token === null) {
      await authenticate();
    } else if (cfg.clock.now().getTime() - token.issuedAt >= token.expiresInMs * REFRESH_AT) {
      try {
        await authenticate(token.refreshToken);
      } catch (e) {
        if (!(e instanceof UniteAuthError)) throw e;
        token = null; // the refresh was refused: one fresh authorise, then give up
        await authenticate();
      }
    }
    return (token as TokenState).accessToken;
  }

  /** One call with the bearer; on 401: one refresh, then the call once more; a second 401 is the caller's problem. */
  async function call(
    method: 'GET' | 'POST',
    path: string,
    opts: { query?: Record<string, string>; body?: Json } = {},
  ): Promise<unknown> {
    let bearer = await ensureToken();
    let r = await send(method, path, { ...opts, bearer });
    if (r.status === 401) {
      const rt = token?.refreshToken;
      try {
        await authenticate(rt);
      } catch (e) {
        token = null;
        throw e instanceof UniteAuthError ? e : new UniteAuthError(401);
      }
      bearer = (token as TokenState).accessToken;
      r = await send(method, path, { ...opts, bearer });
      if (r.status === 401) {
        token = null;
        throw new UniteAuthError(401);
      }
    }
    if (r.status >= 400 || failed(r.body)) throw new UniteRequestError(r.status >= 400 ? r.status : null);
    return r.body;
  }

  const limited = <T>(rows: T[]): T[] => {
    if (rows.length > MAX_ROWS) throw new UniteOversizedError(rows.length);
    return rows;
  };

  return {
    authenticate,

    async getClinics(): Promise<UniteClinic[]> {
      const rows = rowsOf(await call('GET', WIRE.paths.clinics));
      return rows.map((o) => ({ ClinicId: str(o, 'clinicid'), Name: optStr(o, 'clinicname') ?? '' }));
    },

    async getDoctors(clinicId: string): Promise<UniteDoctor[]> {
      const rows = rowsOf(await call('GET', WIRE.paths.doctors, { query: { clinic_id: clinicId } }));
      return rows.map((o) => ({
        DoctorId: str(o, 'doctorid'),
        ClinicId: clinicId,
        Name: optStr(o, 'doctorname') ?? '',
      }));
    },

    async getAllAppointments(clinicId: string, from: string, to: string): Promise<UniteAppointment[]> {
      const rows = limited(
        rowsOf(
          await call('GET', WIRE.paths.appointments, {
            query: { clinic_id: clinicId, from_date: localToWire(from), to_date: localToWire(to) },
          }),
        ),
      );
      return rows.map(toAppointment);
    },

    async getAvailableSlots(clinicId: string, doctorId: string, fromDate: string): Promise<UniteSlot[]> {
      const rows = rowsOf(
        await call('GET', WIRE.paths.slots, {
          query: { clinic_id: clinicId, doctor_id: doctorId, date: fromDate },
        }),
      );
      return rows.map((o) => {
        const day = str(o, 'date');
        return {
          DoctorId: doctorId,
          StartTime: slotToLocal(day, str(o, 'starttime')),
          EndTime: slotToLocal(day, str(o, 'endtime')),
        };
      });
    },

    async patientSearch(query: PatientQuery): Promise<UnitePatient[]> {
      // ONE clinic only: the clinic id is always sent (PADR-015: a PIN is unique within its clinic)
      const q: Record<string, string> = { clinic_id: query.clinicId };
      if ('pin' in query) q.pam_pin = query.pin;
      else {
        if (query.searchString.trim().length === 0) return [];
        q.searchString = query.searchString;
      }
      const rows = rowsOf(await call('GET', WIRE.paths.patientSearch, { query: q }));
      return rows
        .map((o) => ({
          PIN: str(o, 'pam_pin'),
          ClinicId: query.clinicId,
          Name: optStr(o, 'patientname') ?? '',
          Mobile: optStr(o, 'mobile') ?? '',
          DateOfBirth: optStr(o, 'dateofbirth') ?? null,
        }))
        .filter((p) => !('pin' in query) || p.PIN === query.pin);
    },

    async createAppointment(
      clinicId: string,
      appt: Omit<UniteAppointment, 'AppointmentId'>,
    ): Promise<string> {
      const w = WIRE.appointment;
      const body = await call('POST', WIRE.paths.create, {
        body: {
          [w.clinic]: clinicId,
          [w.doctor]: appt.DoctorId,
          [w.pin]: appt.PatientPIN,
          [w.name]: appt.PatientName,
          [w.mobile]: appt.PatientMobile,
          [w.start]: localToWire(appt.StartTime),
          [w.end]: localToWire(appt.EndTime),
          [w.status]: appt.StatusCode,
          [w.visitType]: appt.VisitType,
        },
      });
      const o = isObj(body) && isObj(body.Data) ? body.Data : body;
      if (!isObj(o)) throw new UniteShapeError();
      return str(o, w.id); // the answer carries the id and a status only, never the PIN (the next poll learns it)
    },

    async rescheduleAppointment(
      appointmentId: string,
      changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
    ): Promise<void> {
      const w = WIRE.appointment;
      await call('POST', WIRE.paths.update, {
        body: {
          [w.id]: appointmentId,
          ...(changes.StartTime ? { [w.start]: localToWire(changes.StartTime) } : {}),
          ...(changes.EndTime ? { [w.end]: localToWire(changes.EndTime) } : {}),
          ...(changes.DoctorId ? { [w.doctor]: changes.DoctorId } : {}),
        },
      });
    },

    async updateAppointmentStatus(appointmentId: string, statusCode: string): Promise<void> {
      const w = WIRE.appointment;
      await call('POST', WIRE.paths.updateStatus, {
        body: { [w.id]: appointmentId, [w.status]: statusCode },
      });
    },
  };
}
