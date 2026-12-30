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
// The wire names below follow the vendor's Appointment Integration API v0.0.5 (docs/unite-conversations, read on
// 2026-11-14; the gap register is docs/status/UNITE-CONTRACT-GAPS.md). They are still UNVERIFIED against the sandbox:
// the document contradicts itself in places (token life, the slots path) and the live proofs of Q-046 B settle it. All
// names are kept in ONE table (`WIRE`) so a correction is one edit. READS and WRITES use different spellings
// (`clinic_id` on a read, `clinicid` on a write) and have separate maps.
import type { Clock } from '../clock/index.ts';
import { countryDashNumber } from '../locale/index.ts';
import type { SecretRef, SecretStore } from '../secrets/index.ts';
import type { UniteApi } from './api.ts';
import {
  UniteAuthError,
  UniteOversizedError,
  UniteRequestError,
  UniteShapeError,
  UniteTimeoutError,
} from './simulator.ts';
import {
  type AuthToken,
  type ListOptions,
  type PatientQuery,
  UNASSIGNED_DOCTOR,
  type UniteAppointment,
  type UniteClinic,
  type UniteDoctor,
  type UnitePatient,
  type UniteSlot,
} from './types.ts';

export const MAX_ROWS = 2_000; // PADR-022: split the window above this
export const MAX_BYTES = 5 * 1024 * 1024; // or above this
export const REQUEST_TIMEOUT_MS = 30_000;
/** Refresh when this share of the token's life has passed (PADR-046: refresh ahead of expires_in). */
const REFRESH_AT = 0.8;

export { UniteRequestError };

/** The one table of vendor names (per the v0.0.5 document; unverified against the sandbox, see the header). */
export const WIRE = {
  paths: {
    authorize: '/gateway/authorize',
    refresh: '/gateway/refreshtoken',
    clinics: '/gateway/getclinics',
    doctors: '/gateway/getdoctors',
    appointments: '/gateway/getallappointments',
    // the document says `available-slots` in the text and `getavailableslots` in its example: the sandbox answers the first
    // (the second is a 404; checked 2026-11-14)
    slots: '/gateway/available-slots',
    // NOT in the v0.0.5 document; read from the vendor's API Explorer reference and checked against the sandbox
    patientSearch: '/gateway/PatientSearch',
    create: '/gateway/createappointment',
    update: '/gateway/updateappointment',
    updateStatus: '/gateway/updateappointmentstatus',
  },
  /** what a READ answer calls things */
  read: {
    clinic: { id: 'clinic_id', name: 'name' },
    doctor: { id: 'doctor_id', name: 'name', clinics: 'clinics' },
    patient: {
      pin: 'patientPin',
      first: 'firstName',
      middle: 'middleName',
      last: 'lastName',
      gender: 'gender',
      mobile: 'mobileNo',
      dob: 'dob',
    },
    appointment: {
      id: 'appointmentid',
      status: 'status',
      start: 'appointmentstarttime',
      end: 'appointmentendtime',
      clinic: 'clinic_id',
      doctor: 'doctor_id',
      pin: 'patientpin',
      name: 'patientfullname',
      mobile: 'patientmobilephone',
    },
  },
  /** what a WRITE request calls things (no PIN, no end time and no status exist on a create) */
  write: {
    id: 'appointmentid',
    firstName: 'firstname',
    middleName: 'middlename',
    lastName: 'lastname',
    gender: 'gender',
    mobile: 'mobileno',
    clinic: 'clinicid',
    doctor: 'doctorid',
    start: 'startdatetime',
    duration: 'duration',
    status: 'appointmentstatus',
  },
} as const;

export { UNASSIGNED_DOCTOR };

/** Slots come in 15-minute steps in the document's sample; the answer carries start times only. */
export const SLOT_MINUTES = 15;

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

/** `2026-06-02 09:00` plus minutes, still a zone-less local string. */
function addMinutes(local: string, minutes: number): string {
  const t = Date.parse(`${local.replace(' ', 'T')}:00Z`) + minutes * 60_000;
  return new Date(t).toISOString().slice(0, 16).replace('T', ' ');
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
  // ids arrive as JSON numbers; one that does not fit exactly (JSON.parse would have rounded it) must never be used
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  throw new UniteShapeError();
};
const optStr = (o: Json, k: string): string | undefined => {
  const v = o[k];
  if (typeof v === 'number') return Number.isSafeInteger(v) ? String(v) : undefined;
  return typeof v === 'string' ? v : undefined;
};
/** An id for a request body: the vendor types ids as integers, and one that is not a safe integer is refused. */
const idNumber = (id: string): number | string => {
  if (!/^\d+$/.test(id)) return id; // not a vendor id (only the simulator makes these): sent as it is
  const n = Number(id);
  if (!Number.isSafeInteger(n)) throw new UniteShapeError(); // digits that do not fit exactly are never sent
  return n;
};

/** The rows of an answer: the envelope's `Data`, or a bare array. A missing or non-array body is a shape error. */
function rowsOf(body: unknown): Json[] {
  const rows = Array.isArray(body) ? body : isObj(body) ? (body.Data ?? body.data) : undefined;
  if (!Array.isArray(rows)) throw new UniteShapeError();
  if (!rows.every(isObj)) throw new UniteShapeError();
  return rows as Json[];
}

function toAppointment(o: Json): UniteAppointment {
  const w = WIRE.read.appointment;
  const rawStart = str(o, w.start);
  const rawEnd = str(o, w.end);
  return {
    AppointmentId: str(o, w.id),
    ClinicId: str(o, w.clinic),
    // a few appointments have no doctor yet (doctor_id is null in the sandbox list): they sit on one "unassigned" doctor
    DoctorId: o[w.doctor] === null ? UNASSIGNED_DOCTOR : str(o, w.doctor),
    PatientPIN: str(o, w.pin),
    PatientName: optStr(o, w.name) ?? '',
    PatientMobile: vendorMobileToE164(optStr(o, w.mobile) ?? ''),
    StartTime: wireToLocal(rawStart),
    EndTime: wireToLocal(rawEnd),
    StatusCode: str(o, w.status),
    // the v0.0.5 list has no visit type (gap A6 in docs/status/UNITE-CONTRACT-GAPS.md): every appointment uses the
    // connection's fallback service until Unite says where a visit type can be read
    VisitType: '',
    RawStartTime: rawStart,
    RawEndTime: rawEnd,
  };
}

/** The vendor writes `Country Code - Mobile Number` (`971-123456788`); the platform keeps E.164 (`+971123456788`). */
function vendorMobileToE164(raw: string): string {
  const m = /^\s*(\d{1,3})\s*-\s*(\d{4,14})\s*$/.exec(raw);
  return m ? `+${m[1]}${m[2]}` : raw.trim();
}

/** `2026-06-02 09:00` → `02-06-2026`: the list takes whole days only. */
function localToWireDate(local: string): string {
  const m = LOCAL_DT.exec(local);
  if (!m) throw new UniteShapeError();
  return `${m[3]}-${m[2]}-${m[1]}`;
}

/** The minutes between two zone-less local strings (the vendor's create and update take a duration, not an end). */
function minutesBetween(startLocal: string, endLocal: string): number {
  const t = (l: string) => Date.parse(`${l.replace(' ', 'T')}:00Z`);
  const m = Math.round((t(endLocal) - t(startLocal)) / 60_000);
  if (!Number.isFinite(m) || m <= 0 || m > 24 * 60) throw new UniteShapeError();
  return m;
}

/** `Ada Test Person` → first `Ada Test`, last `Person`. A single word is refused: both names are mandatory. */
function splitName(full: string): { first: string; last: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) throw new UniteRequestError(null);
  return { first: parts.slice(0, -1).join(' '), last: parts[parts.length - 1] as string };
}

/** The patient part of a create or an update (mandatory in the document): never logged, never stored. */
function patientBody(name: string, mobileE164: string): Json {
  const { first, last } = splitName(name);
  const mobile = countryDashNumber(mobileE164);
  if (mobile === null) throw new UniteRequestError(null);
  const w = WIRE.write;
  // gender is mandatory and the Contact does not hold it: U (unknown) is the document's own value for that
  return { [w.firstName]: first, [w.lastName]: last, [w.gender]: 'U', [w.mobile]: mobile };
}

/**
 * The token names its environment (`TEST` for the sandbox). A sandbox connection accepts only `TEST`; a production
 * connection accepts only a token that names another environment. A token without the claim is refused either way.
 */
function environmentMatches(accessToken: string, expected: 'sandbox' | 'production'): boolean {
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return false;
    const env = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { environment?: unknown })
      .environment;
    if (typeof env !== 'string' || env.trim() === '') return false;
    const isTest = env.trim().toUpperCase() === 'TEST';
    return expected === 'sandbox' ? isTest : !isTest;
  } catch {
    return false;
  }
}

/** The lifetime of an access token: the earlier of `expires_in` (minutes, per the document) and the token's own `exp`. */
function lifetimeMs(accessToken: string, expiresInMinutes: number, nowMs: number): number {
  let ms = expiresInMinutes * 60_000;
  try {
    const payload = accessToken.split('.')[1];
    if (payload) {
      const exp = (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
      if (typeof exp === 'number' && Number.isFinite(exp) && exp * 1000 > nowMs)
        ms = Math.min(ms, exp * 1000 - nowMs);
    }
  } catch {
    // not a JWT: expires_in decides
  }
  return ms;
}

// ---- the client -----------------------------------------------------------------------------------------------

export interface UniteHttpConfig {
  /** e.g. the sandbox host; no trailing path */
  baseUrl: string;
  credentialRef: SecretRef;
  secrets: SecretStore;
  /** the business of the connection: its secret must carry that business's tag (M15) */
  tenantId?: string;
  /** injected: tests give a local fake, production gives the global fetch */
  fetch: typeof fetch;
  clock: Clock;
  timeoutMs?: number;
  /**
   * The environment the connection says it is. The token's own `environment` claim must agree (`TEST` is the sandbox);
   * a token of another environment is refused before any data is read, whatever host was configured.
   */
  expectEnvironment?: 'sandbox' | 'production';
  /** the wait between the calls one update makes (it reads the patient first); 0 in tests */
  interCallGapMs?: number;
}

interface TokenState {
  accessToken: string;
  refreshToken: string;
  issuedAt: number;
  expiresInMs: number;
}

export function createUniteHttpApi(cfg: UniteHttpConfig): UniteApi {
  const timeoutMs = cfg.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const gapMs = cfg.interCallGapMs ?? 0;
  let token: TokenState | null = null;

  async function credentials(): Promise<{ app_id: string; app_key: string; initial_token?: string }> {
    // the ONLY reveal of a Unite credential (test/secrets-boundary.test.ts)
    const raw = await cfg.secrets.reveal(cfg.credentialRef, cfg.tenantId);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new UniteAuthError(401);
    }
    if (!isObj(parsed) || typeof parsed.app_id !== 'string' || typeof parsed.app_key !== 'string')
      throw new UniteAuthError(401);
    // the vendor-issued first token that authorizes the authorize call (document 2.1); optional until the sandbox says
    const initial =
      typeof parsed.initial_token === 'string' && parsed.initial_token.length > 0
        ? parsed.initial_token
        : undefined;
    return { app_id: parsed.app_id, app_key: parsed.app_key, ...(initial ? { initial_token: initial } : {}) };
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
        // M15-S2: a redirect is never followed, so a Unite host can never move the keys (or a token) to another host
        redirect: 'error',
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

  // The vendor says `Failed`, and the sandbox also says `Exception` (a patient search by a PIN it cannot resolve):
  // anything but `Success` in the envelope is a refused request, never data.
  const failed = (body: unknown): boolean =>
    isObj(body) && typeof body.Status === 'string' && body.Status !== 'Success';

  async function authenticate(refreshToken?: string): Promise<AuthToken> {
    const cred = await credentials();
    const useRefresh = refreshToken !== undefined && token !== null;
    const r = useRefresh
      ? await send('POST', WIRE.paths.refresh, {
          bearer: refreshToken as string,
          body: { app_id: cred.app_id, app_key: cred.app_key, token: token?.accessToken ?? '' },
        })
      : await send('GET', WIRE.paths.authorize, {
          query: { app_id: cred.app_id, app_key: cred.app_key },
          ...(cred.initial_token ? { bearer: cred.initial_token } : {}),
        });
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
    if (cfg.expectEnvironment && !environmentMatches(accessToken, cfg.expectEnvironment))
      throw new UniteAuthError(403);
    const issuedAt = cfg.clock.now().getTime();
    const expiresInMs = lifetimeMs(accessToken, expiresIn, issuedAt); // `expires_in` is in MINUTES (document 2.1)
    token = { accessToken, refreshToken: newRefresh, issuedAt, expiresInMs };
    return { accessToken, refreshToken: newRefresh, expiresIn: Math.floor(expiresInMs / 1000) };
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

  const api: UniteApi = {
    authenticate,

    async getClinics(): Promise<UniteClinic[]> {
      const c = WIRE.read.clinic;
      const rows = rowsOf(await call('GET', WIRE.paths.clinics));
      return rows.map((o) => ({ ClinicId: str(o, c.id), Name: optStr(o, c.name) ?? '' }));
    },

    async getDoctors(clinicId: string): Promise<UniteDoctor[]> {
      // the call takes no clinic: each doctor lists the clinics they work at, and the filter is ours
      const d = WIRE.read.doctor;
      const rows = rowsOf(await call('GET', WIRE.paths.doctors));
      return rows
        .filter((o) => Array.isArray(o[d.clinics]) && (o[d.clinics] as unknown[]).includes(clinicId))
        .map((o) => ({ DoctorId: str(o, d.id), ClinicId: clinicId, Name: optStr(o, d.name) ?? '' }));
    },

    async getAllAppointments(
      clinicId: string,
      from: string,
      to: string,
      opts?: ListOptions,
    ): Promise<UniteAppointment[]> {
      // dates only: the window is whole days (a day is the smallest piece that can be asked for)
      const window = { clinic_id: clinicId, from_date: localToWireDate(from), to_date: localToWireDate(to) };
      // ONE list per call. The default list leaves CANCELLED appointments out; `include_cancelled_appointment=true`
      // returns ONLY the cancelled ones (checked against the sandbox, 2026-11-14). A complete snapshot is both lists:
      // the caller makes the two calls (`readBothLists`) so each one is paced, and a failure of either leaves the
      // window unknown.
      const query = opts?.cancelled ? { ...window, include_cancelled_appointment: 'true' } : window;
      // A window with no appointment may be answered `Status: "Success"` with no `Data` (null): that is an empty list.
      // Any other answer without rows is a shape problem. (The sandbox has not shown an empty window yet: register O9.)
      const body = await call('GET', WIRE.paths.appointments, { query });
      const empty =
        isObj(body) && body.Status === 'Success' && (body.Data === null || body.Data === undefined);
      const rows = empty ? [] : limited(rowsOf(body));
      // one row per appointment id, whatever the answer holds: a repeated id must not become two bookings
      const byId = new Map<string, UniteAppointment>();
      for (const o of rows) {
        const a = toAppointment(o);
        byId.set(a.AppointmentId, a);
      }
      return [...byId.values()];
    },

    async getAvailableSlots(clinicId: string, doctorId: string, fromDate: string): Promise<UniteSlot[]> {
      const asDate = /^\d{4}-\d{2}-\d{2}/.test(fromDate)
        ? localToWireDate(`${fromDate.slice(0, 10)} 00:00`)
        : fromDate;
      const body = await call('GET', WIRE.paths.slots, {
        query: { clinic_id: clinicId, doctor_id: doctorId, date: asDate },
      });
      // `Data` is an object: { "YYYY-MM-DD": ["07:00 AM", ...] } for seven days; start times only
      const data = isObj(body) ? body.Data : undefined;
      if (!isObj(data)) throw new UniteShapeError();
      const out: UniteSlot[] = [];
      for (const [day, times] of Object.entries(data)) {
        if (!Array.isArray(times)) throw new UniteShapeError();
        for (const t of times) {
          if (typeof t !== 'string') throw new UniteShapeError();
          const start = slotToLocal(day, t);
          out.push({ DoctorId: doctorId, StartTime: start, EndTime: addMinutes(start, SLOT_MINUTES) });
        }
      }
      return out;
    },

    async patientSearch(query: PatientQuery): Promise<UnitePatient[]> {
      // ONE clinic only: the clinic id is always sent (PADR-015: a PIN is unique within its clinic)
      const q: Record<string, string> = { clinic_id: query.clinicId };
      if ('pin' in query) q.pam_pin = query.pin;
      else {
        if (query.searchString.trim().length === 0) return [];
        q.searchString = query.searchString;
      }
      const p = WIRE.read.patient;
      const rows = rowsOf(await call('GET', WIRE.paths.patientSearch, { query: q }));
      return rows
        .map((o) => {
          const first = optStr(o, p.first) ?? '';
          const middle = optStr(o, p.middle) ?? '';
          const last = optStr(o, p.last) ?? '';
          const dob = optStr(o, p.dob);
          const gender = (optStr(o, p.gender) ?? '').trim().toUpperCase();
          return {
            PIN: str(o, p.pin),
            ClinicId: query.clinicId,
            Name: [first, middle, last].filter((x) => x.trim() !== '').join(' '),
            Mobile: vendorMobileToE164(optStr(o, p.mobile) ?? ''),
            DateOfBirth: dob && /^\d{4}-\d{2}-\d{2}/.test(dob) ? dob.slice(0, 10) : null,
            FirstName: first,
            MiddleName: middle,
            LastName: last,
            Gender: gender === 'M' || gender === 'F' ? gender : 'U',
          };
        })
        .filter((x) => !('pin' in query) || x.PIN === query.pin);
    },

    async createAppointment(
      clinicId: string,
      appt: Omit<UniteAppointment, 'AppointmentId'>,
    ): Promise<string> {
      // Unite finds the patient by name and mobile (or creates one): there is no PIN, no end time and no status here
      const w = WIRE.write;
      const body = await call('POST', WIRE.paths.create, {
        body: {
          ...patientBody(appt.PatientName, appt.PatientMobile),
          [w.clinic]: clinicId,
          [w.doctor]: appt.DoctorId,
          [w.start]: localToWire(appt.StartTime),
          [w.duration]: String(minutesBetween(appt.StartTime, appt.EndTime)),
        },
      });
      const o = isObj(body) && isObj(body.Data) ? body.Data : body;
      if (!isObj(o)) throw new UniteShapeError();
      return str(o, w.id); // the answer carries the id and a status only, never the PIN (the next poll learns it)
    },

    async rescheduleAppointment(
      appointmentId: string,
      changes: Partial<Pick<UniteAppointment, 'StartTime' | 'EndTime' | 'DoctorId'>>,
      current?: UniteAppointment,
    ): Promise<void> {
      // The vendor's update needs the patient, clinic, doctor and start together (document 7.2). The patient part is the
      // EMR's OWN record of the patient (read by PIN, in this clinic), sent back unchanged: an update never rewrites the
      // patient's name, gender or mobile with anything the CRM holds. Without the record nothing is sent.
      if (!current) throw new UniteShapeError();
      if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      const patient = (await api.patientSearch({ clinicId: current.ClinicId, pin: current.PatientPIN }))[0];
      if (!patient?.FirstName) throw new UniteRequestError(null);
      const mobile = countryDashNumber(patient.Mobile);
      if (mobile === null) throw new UniteRequestError(null);
      const w = WIRE.write;
      const start = changes.StartTime ?? current.StartTime;
      const end = changes.EndTime ?? current.EndTime;
      if (gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
      await call('POST', WIRE.paths.update, {
        body: {
          [w.id]: idNumber(appointmentId),
          [w.firstName]: patient.FirstName,
          ...(patient.MiddleName ? { [w.middleName]: patient.MiddleName } : {}),
          [w.lastName]: patient.LastName ?? '',
          [w.gender]: patient.Gender ?? 'U',
          [w.mobile]: mobile,
          [w.clinic]: current.ClinicId,
          [w.doctor]: changes.DoctorId ?? current.DoctorId,
          [w.start]: localToWire(start),
          [w.duration]: String(minutesBetween(start, end)),
        },
      });
    },

    async updateAppointmentStatus(appointmentId: string, statusCode: string): Promise<void> {
      const w = WIRE.write;
      await call('POST', WIRE.paths.updateStatus, {
        body: { [w.id]: idNumber(appointmentId), [w.status]: statusCode },
      });
    },
  };
  return api;
}
