// Self-serve signup codes (M11-15; PADR-021 "a new entry point to the same provisioning command", PADR-071). The code
// half only: one e-mailed 6-digit code proves control of the address, with the sign-in code's rules (codes.ts: HMAC only,
// single use, 10 minutes, 5 wrong tries, a newer code voids the older one, counters in PostgreSQL), under its own purpose
// and its own counter domain. Nothing personal is stored: no clinic name (the verify request carries it again), the
// address only as its keyed hash. The provisioning half is the composition's (src/app/signup.ts), behind SignupService.
import type { Clock } from '../clock/index.ts';
import { type Database, sql } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { type Mailer, mailErrorCode } from '../mail/index.ts';
import { effectiveSignupDailyCap } from '../settings/index.ts';
import {
  attemptKeys,
  CODE_TTL_MS,
  checkCode,
  codeHash,
  emailHash,
  type HmacKeys,
  limitedFor,
  mac,
  newCode,
  type PlatformDb,
  recent,
  recordAttempt,
  sweepStale,
} from './codes.ts';

/** What the public signup routes need (implemented by the composition root, which owns provisioning). */
export interface SignupService {
  /** the countries a clinic may sign up in (ISO 3166 alpha-2) and the country the data is hosted in (PADR-060) */
  options(): { countries: string[]; hostingCountry: string };
  start(input: { email: string; clinicName: string; country: string; source: string }): Promise<SignupStart>;
  verify(input: {
    email: string;
    code: string;
    clinicName: string;
    country: string;
    source: string;
    correlationId: string;
  }): Promise<SignupVerify>;
}

export type SignupStart =
  | { status: 'accepted' }
  | { status: 'not_offered' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

export type SignupVerify =
  | { status: 'verified'; tenantId: string; identityId: string }
  | { status: 'refused' }
  | { status: 'not_offered' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

export interface SignupCodeDeps {
  db: Database;
  clock: Clock;
  mailer: Mailer;
  keys: HmacKeys;
  /** called with the sender's error code (mailErrorCode) when a mail could not be sent; never the address */
  onMailFailure?: (mailCode: string) => void;
  /** called when a signup limit below refused a signup (M11-18): which one only, never who asked */
  onCapReached?: (cap: SignupCap) => void;
}

/**
 * The limits an operator must hear about: clinics made per UTC day and code mails per hour (both platform-wide), and
 * clinics made from one client address per day (with a wrong proxy-hop setting every caller looks like one address, and
 * this limit would lock out the whole platform).
 */
export type SignupCap = 'daily_cap' | 'mail_cap' | 'address_cap';

/** A clinic name the request schema let through but that is not a name: blank after trimming, or a control character. */
export class InvalidClinicName extends Error {
  constructor() {
    super('not a clinic name');
  }
}

const CONTROL = /\p{Cc}/u;

export function cleanClinicName(raw: string): string {
  const name = raw.normalize('NFC').trim();
  if (name.length < 1 || name.length > 120 || CONTROL.test(name)) throw new InvalidClinicName();
  return name;
}

/** One transaction-scoped lock key for the daily cap (any constant; only signup takes it). */
const CAP_LOCK = 0x5167_6e75; // "Sgnu"

const startOfUtcDay = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/** Seconds until the next UTC midnight (at least 1): when the daily cap opens again. */
export const secondsToNextUtcDay = (now: Date): number =>
  Math.max(1, Math.ceil((startOfUtcDay(now).getTime() + 86_400_000 - now.getTime()) / 1000));

/** Tenants made by signup since the start of today (UTC): signup challenges that were used to make one. */
async function madeToday(tx: PlatformDb, now: Date): Promise<number> {
  const r = await tx
    .selectFrom('iam.login_challenge')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('signup_tenant_id', 'is not', null)
    .where('consumed_at', '>=', startOfUtcDay(now))
    .executeTakeFirstOrThrow();
  return Number(r.n);
}

/**
 * M11-18: clinics one client address may make in 24 hours, so one person with many mail addresses cannot use up the
 * platform's day. Ten leaves room for clinics behind one shared address. Counted in iam.login_attempt (kept 24 hours)
 * under its own keyed hash; a claim adds one row.
 */
export const SIGNUPS_PER_SOURCE_PER_DAY = 10;
const DAY_MS = 86_400_000;
const madeKey = (keys: HmacKeys, source: string): Buffer => mac(keys, 'signup_made_source', source);

/** Seconds until this client address may make a clinic again, or null when it may now. */
async function sourceCapped(tx: PlatformDb, key: Buffer, now: Date): Promise<number | null> {
  const made = await recent(tx, 'request', 'source', key, new Date(now.getTime() - DAY_MS));
  if (made.n < SIGNUPS_PER_SOURCE_PER_DAY || made.oldest === null) return null;
  return Math.max(1, Math.ceil((made.oldest.getTime() + DAY_MS - now.getTime()) / 1000));
}

/**
 * M11-15 review L2: the platform-wide hourly cap on signup code mails: when the codes issued in the last hour reached
 * it, the seconds until the oldest of them leaves the hour (at least 1); else null. Counts challenge rows (kept 24 h).
 */
async function mailsCapped(tx: PlatformDb, now: Date, perHour: number): Promise<number | null> {
  const r = await tx
    .selectFrom('iam.login_challenge')
    .select((eb) => [eb.fn.countAll<string>().as('n'), eb.fn.min('created_at').as('oldest')])
    .where('purpose', '=', 'signup')
    .where('created_at', '>', new Date(now.getTime() - HOUR_MS))
    .executeTakeFirstOrThrow();
  if (Number(r.n) < perHour) return null;
  const oldest = r.oldest === null ? now.getTime() : new Date(r.oldest).getTime();
  return Math.max(1, Math.ceil((oldest + HOUR_MS - now.getTime()) / 1000));
}

const HOUR_MS = 3_600_000;

/**
 * POST /v1/signup/start, the code half: refuses when today's cap of made tenants is reached or the platform's hourly
 * cap of signup mails is (both platform-wide answers, the same for every caller), when the client address
 * made its clinics of the day (SIGNUPS_PER_SOURCE_PER_DAY; these three are reported to onCapReached), or when the address or the client
 * address asked too often; otherwise stores a signup challenge and mails the code (its own fixed text). Known and unknown addresses get the same work and the same answer (a signup makes a NEW
 * clinic, so a person who already works somewhere gets a code too). `email` must already be normalised.
 */
export async function beginSignupCode(
  deps: SignupCodeDeps,
  input: { email: string; source: string; dailyCap: number; mailsPerHour: number },
): Promise<SignupStart> {
  const { db, clock, keys } = deps;
  const emailH = emailHash(keys, input.email);
  const attempts = attemptKeys(keys, 'signup', input.email, input.source);
  const madeBySource = madeKey(keys, input.source);
  const code = newCode();
  const now = clock.now();
  let cap: SignupCap | null = null;

  const out = await db.withPlatform(async ({ db: tx }): Promise<SignupStart> => {
    // M17-20: an owner's value from the operator console wins over the deployment setting
    const dailyCap = await effectiveSignupDailyCap(tx, input.dailyCap);
    if ((await madeToday(tx, now)) >= dailyCap) {
      cap = 'daily_cap';
      return { status: 'rate_limited', retryAfterSeconds: secondsToNextUtcDay(now) };
    }
    const mailsWait = await mailsCapped(tx, now, input.mailsPerHour);
    if (mailsWait !== null) {
      cap = 'mail_cap';
      return { status: 'rate_limited', retryAfterSeconds: mailsWait };
    }
    const sourceWait = await sourceCapped(tx, madeBySource, now);
    if (sourceWait !== null) {
      cap = 'address_cap';
      return { status: 'rate_limited', retryAfterSeconds: sourceWait };
    }
    const retryAfterSeconds = await limitedFor(tx, 'request', attempts, now);
    await recordAttempt(tx, 'request', attempts, now);
    await sweepStale(tx, now);
    if (retryAfterSeconds !== null) return { status: 'rate_limited', retryAfterSeconds };
    await tx
      .insertInto('iam.login_challenge')
      .values({
        purpose: 'signup',
        email_hash: emailH,
        identity_id: null,
        code_hash: codeHash(keys, emailH, code),
        created_at: now,
        expires_at: new Date(now.getTime() + CODE_TTL_MS),
      })
      .execute();
    return { status: 'accepted' };
  });
  if (cap !== null) deps.onCapReached?.(cap);
  if (out.status === 'accepted')
    void deps.mailer
      .sendSignupCode({ to: input.email, code })
      .catch((e) => deps.onMailFailure?.(mailErrorCode(e)));
  return out;
}

export type SignupClaim =
  | { status: 'claimed'; tenantId: string; challengeId: string }
  | { status: 'refused' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/**
 * POST /v1/signup/verify, the code half, in ONE platform transaction: the failure counters, the daily cap (first
 * without a lock, so a full day answers 429 whether or not the code is right), the code check against the
 * newest signup challenge (row locked), the daily cap again under a transaction advisory lock (so two verifies cannot
 * both take the last place), then the code is used up and a NEW tenant id stored on it in one update guarded by
 * `consumed_at is null`. Concurrent verifies with one code queue on the row lock: exactly one gets the tenant id, the
 * others find the code used and are refused. A cap reached at verify leaves the code unused. `email` must be normalised.
 */
export async function claimSignupCode(
  deps: Pick<SignupCodeDeps, 'db' | 'clock' | 'keys' | 'onCapReached'>,
  input: { email: string; code: string; source: string; dailyCap: number },
): Promise<SignupClaim> {
  const { db, clock, keys } = deps;
  const emailH = emailHash(keys, input.email);
  const attempts = attemptKeys(keys, 'signup', input.email, input.source);
  const supplied = codeHash(keys, emailH, input.code);
  const madeBySource = madeKey(keys, input.source);
  const now = clock.now();
  let cap: SignupCap | null = null;

  const out = await db.withPlatform(async ({ db: tx }): Promise<SignupClaim> => {
    const retryAfterSeconds = await limitedFor(tx, 'verify_failed', attempts, now);
    if (retryAfterSeconds !== null) return { status: 'rate_limited', retryAfterSeconds };
    const dailyCap = await effectiveSignupDailyCap(tx, input.dailyCap); // M17-20, as in beginSignupCode
    // review L1: a full day answers the same 429 for a right and a wrong code (and counts no failed try)
    if ((await madeToday(tx, now)) >= dailyCap) {
      cap = 'daily_cap';
      return { status: 'rate_limited', retryAfterSeconds: secondsToNextUtcDay(now) };
    }
    // the client address's own day, also before the code is looked at
    const sourceWait = await sourceCapped(tx, madeBySource, now);
    if (sourceWait !== null) {
      cap = 'address_cap';
      return { status: 'rate_limited', retryAfterSeconds: sourceWait };
    }
    const challenge = await checkCode(tx, { purpose: 'signup', emailH, supplied, attempts, now });
    if (!challenge) return { status: 'refused' };

    await sql`select pg_advisory_xact_lock(${CAP_LOCK})`.execute(tx);
    if ((await madeToday(tx, now)) >= dailyCap) {
      cap = 'daily_cap';
      return { status: 'rate_limited', retryAfterSeconds: secondsToNextUtcDay(now) };
    }
    const sourceFull = await sourceCapped(tx, madeBySource, now);
    if (sourceFull !== null) {
      cap = 'address_cap';
      return { status: 'rate_limited', retryAfterSeconds: sourceFull };
    }

    const tenantId = uuidv7();
    const used = await tx
      .updateTable('iam.login_challenge')
      .set({ consumed_at: now, signup_tenant_id: tenantId })
      .where('id', '=', challenge.id)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (used.numUpdatedRows !== 1n) return { status: 'refused' };
    await tx
      .insertInto('iam.login_attempt')
      .values({ kind: 'request', scope: 'source', key_hash: madeBySource, at: now })
      .execute();
    return { status: 'claimed', tenantId, challengeId: challenge.id };
  });
  if (cap !== null) deps.onCapReached?.(cap);
  return out;
}
