// Operator console sessions (M17-03, PADR-102 point 5): server-side, opaque, platform-wide (no tenant), kept in
// platform.operator_session. The cookie __Host-crm_ops_session holds `o1.<secret>`; only an HMAC of the secret is stored
// (label 'ops_session' under the identity HMAC key). A session ends after 30 minutes without a request or 8 hours after it
// began, whichever comes first, and at once when its operator is disabled. A sensitive action wants the authenticator code
// again within 10 minutes (step-up): `step_up_at` is stamped by every authenticator code entered in THIS session.
//
// Before a session exists two short-lived tokens carry the sign-in: the start token (GET /ops/v1/auth/start, a signed
// time, the CSRF token of the code routes) and the pre-auth cookie __Host-crm_ops_pre (after a right e-mail code, sealed,
// 10 minutes). Neither is stored. Never personal data in any of them: an operator id and times only.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { PlatformTx } from '../db/index.ts';
import { mac } from '../identity/codes.ts';
import type { IdentityKeys } from '../identity/index.ts';
import { isUuid } from '../ids.ts';
import { open, seal } from '../security/seal.ts';
import type { OperatorRole } from './operators.ts';

export const OPS_SESSION_COOKIE = '__Host-crm_ops_session';
export const OPS_PRE_COOKIE = '__Host-crm_ops_pre';
/** the header every non-GET ops request carries (contract: X-Ops-CSRF) */
export const OPS_CSRF_HEADER = 'x-ops-csrf';
/** PADR-102 point 5 (owner point 6): 30 minutes idle, 8 hours at most, step-up within 10 minutes. Fixed on purpose. */
export const OPS_SESSION_IDLE_MS = 30 * 60_000;
export const OPS_SESSION_OVERALL_MS = 8 * 3_600_000;
export const OPS_STEP_UP_MS = 10 * 60_000;
/** how long the pre-auth cookie (after the e-mail code) lets the authenticator step be done */
export const OPS_PRE_TTL_MS = 10 * 60_000;
/** how long a start token is accepted */
export const OPS_START_TTL_MS = 3_600_000;
/** last_seen_at is written at most once a minute (the idle end moves in one-minute steps) */
const TOUCH_AFTER_MS = 60_000;
/** a time more than a minute ahead of the clock is not trusted */
const SKEW_MS = 60_000;

const SESSION_VALUE = /^o1\.([A-Za-z0-9_-]{43})$/;
const PRE_VALUE = /^p1\.([A-Za-z0-9_-]{40,200})$/;
const START_VALUE = /^([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

type Keys = Pick<IdentityKeys, 'hmacKey' | 'encryptionKey'>;

const b64 = (b: Buffer) => b.toString('base64url');
const sameText = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The stored form of a session secret. */
export const sessionTokenHash = (keys: Pick<IdentityKeys, 'hmacKey'>, secret: string): Buffer =>
  mac(keys, 'ops_session', secret);

/** The CSRF token bound to a cookie value (pre-auth or session): derived, never stored, unknowable without the key. */
export const csrfFor = (keys: Pick<IdentityKeys, 'hmacKey'>, cookieValue: string): string =>
  b64(mac(keys, 'ops_csrf', cookieValue));

/** Whether a sent CSRF token is the one of this cookie value (constant time). */
export const csrfMatches = (
  keys: Pick<IdentityKeys, 'hmacKey'>,
  cookieValue: string,
  sent: string | undefined,
): boolean => sent !== undefined && sameText(csrfFor(keys, cookieValue), sent);

/** The start token: the issue time (seconds) and its HMAC. */
export function startToken(keys: Pick<IdentityKeys, 'hmacKey'>, now: Date): string {
  const t = String(Math.floor(now.getTime() / 1000));
  return `${t}.${b64(mac(keys, 'ops_start', t))}`;
}

/** Whether a start token is ours and younger than an hour. */
export function startTokenValid(
  keys: Pick<IdentityKeys, 'hmacKey'>,
  sent: string | undefined,
  now: Date,
): boolean {
  const m = sent ? START_VALUE.exec(sent) : null;
  if (!m?.[1] || !m[2]) return false;
  if (!sameText(b64(mac(keys, 'ops_start', m[1])), m[2])) return false;
  const age = now.getTime() - Number(m[1]) * 1000;
  return age <= OPS_START_TTL_MS && age >= -SKEW_MS;
}

/**
 * The known-device cookie `__Host-crm_ops_known` (M17-03 review): set at each successful sign-in, valid 30 days, an HMAC of
 * the operator id and its issue time (no address, nothing readable). A code request or check for THAT operator carrying it
 * is exempt from the per-address ceiling, so an attack spread over many internet addresses cannot lock the operator out of
 * a browser they signed in from (the pair and internet-address limits still apply). Not a credential: it skips no step.
 */
export const OPS_KNOWN_COOKIE = '__Host-crm_ops_known';
export const OPS_KNOWN_TTL_MS = 30 * 24 * 3_600_000;
const KNOWN_VALUE = /^k1\.([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

export function knownDeviceCookie(
  keys: Pick<IdentityKeys, 'hmacKey'>,
  operatorId: string,
  now: Date,
): string {
  const t = String(Math.floor(now.getTime() / 1000));
  return `k1.${t}.${b64(mac(keys, 'ops_known', `${operatorId}.${t}`))}`;
}

/** Whether a known-device cookie was issued to this operator less than 30 days ago. */
export function knownDeviceFor(
  keys: Pick<IdentityKeys, 'hmacKey'>,
  sent: string | undefined,
  operatorId: string,
  now: Date,
): boolean {
  const m = sent ? KNOWN_VALUE.exec(sent) : null;
  if (!m?.[1] || !m[2]) return false;
  if (!sameText(b64(mac(keys, 'ops_known', `${operatorId}.${m[1]}`)), m[2])) return false;
  const age = now.getTime() - Number(m[1]) * 1000;
  return age <= OPS_KNOWN_TTL_MS && age >= -SKEW_MS;
}

export interface PreAuth {
  operatorId: string;
  issuedAt: Date;
}

/** The pre-auth cookie value after a right e-mail code: sealed {operator, time}, bound to its purpose. */
export function preCookie(keys: Keys, operatorId: string, now: Date): string {
  const body = JSON.stringify({ o: operatorId, t: now.getTime(), n: b64(randomBytes(9)) });
  return `p1.${b64(seal(keys.encryptionKey, body, 'ops_pre'))}`;
}

/** Opens a pre-auth cookie value; null when it is not ours, malformed or older than 10 minutes. */
export function openPreCookie(keys: Keys, value: string | undefined, now: Date): PreAuth | null {
  const m = value ? PRE_VALUE.exec(value) : null;
  if (!m?.[1]) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(open(keys.encryptionKey, Buffer.from(m[1], 'base64url'), 'ops_pre').toString('utf8'));
  } catch {
    return null;
  }
  const { o, t } = (parsed ?? {}) as { o?: unknown; t?: unknown };
  if (typeof o !== 'string' || !isUuid(o) || typeof t !== 'number' || !Number.isFinite(t)) return null;
  const age = now.getTime() - t;
  if (age > OPS_PRE_TTL_MS || age < -SKEW_MS) return null;
  return { operatorId: o, issuedAt: new Date(t) };
}

/** Who is signed in, read from the session and its operator on every request. */
export interface OperatorPrincipal {
  sessionId: string;
  operatorId: string;
  identityId: string;
  role: OperatorRole;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  stepUpAt: Date | null;
}

export interface NewOperatorSession {
  /** the cookie value `o1.<secret>`; travels only in the Set-Cookie header */
  cookie: string;
  csrfToken: string;
  principal: OperatorPrincipal;
}

/**
 * Starts a session for an operator who just passed both factors. `stepUp`: the authenticator code entered to sign in
 * counts as a fresh one (it was entered seconds ago). The caller has checked the operator and holds the transaction.
 */
export async function createOperatorSession(
  tx: PlatformTx,
  keys: Pick<IdentityKeys, 'hmacKey'>,
  input: { operatorId: string; identityId: string; role: OperatorRole; now: Date; stepUp: boolean },
): Promise<NewOperatorSession> {
  const secret = b64(randomBytes(32));
  const { now } = input;
  const expiresAt = new Date(now.getTime() + OPS_SESSION_OVERALL_MS);
  const row = await tx.db
    .insertInto('platform.operator_session')
    .values({
      token_hash: sessionTokenHash(keys, secret),
      operator_id: input.operatorId,
      created_at: now,
      last_seen_at: now,
      expires_at: expiresAt,
      step_up_at: input.stepUp ? now : null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const cookie = `o1.${secret}`;
  return {
    cookie,
    csrfToken: csrfFor(keys, cookie),
    principal: {
      sessionId: row.id,
      operatorId: input.operatorId,
      identityId: input.identityId,
      role: input.role,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      stepUpAt: input.stepUp ? now : null,
    },
  };
}

export type SessionEndReason =
  | 'logout'
  | 'idle'
  | 'overall'
  | 'disabled'
  | 'revoked'
  | 'role_changed'
  | 'factor_reset';

/** Ends one session (an ended one stays ended: the update only touches a live row). */
export async function endOperatorSession(
  tx: PlatformTx,
  sessionId: string,
  reason: SessionEndReason,
  now: Date,
): Promise<void> {
  await tx.db
    .updateTable('platform.operator_session')
    .set({ ended_at: now, end_reason: reason })
    .where('id', '=', sessionId)
    .where('ended_at', 'is', null)
    .execute();
}

/** Ends every live session of an operator (disabled, role changed, authenticator reset); returns how many. */
export async function endOperatorSessions(
  tx: PlatformTx,
  operatorId: string,
  reason: SessionEndReason,
  now: Date,
): Promise<number> {
  const r = await tx.db
    .updateTable('platform.operator_session')
    .set({ ended_at: now, end_reason: reason })
    .where('operator_id', '=', operatorId)
    .where('ended_at', 'is', null)
    .executeTakeFirst();
  return Number(r.numUpdatedRows);
}

/**
 * The live session behind a cookie value, or null. A session past its idle or overall end, or whose operator is no longer
 * active, is ended here (with its reason) and answers null; the caller lets this transaction commit so the end is kept.
 * Touches last_seen_at (at most once a minute).
 */
export async function authenticateOperatorSession(
  tx: PlatformTx,
  keys: Pick<IdentityKeys, 'hmacKey'>,
  cookie: string | undefined,
  now: Date,
): Promise<OperatorPrincipal | null> {
  const m = cookie ? SESSION_VALUE.exec(cookie) : null;
  if (!m?.[1]) return null;
  const row = await tx.db
    .selectFrom('platform.operator_session as s')
    .innerJoin('platform.operator as o', 'o.id', 's.operator_id')
    .select([
      's.id as session_id',
      's.created_at',
      's.last_seen_at',
      's.expires_at',
      's.step_up_at',
      'o.id as operator_id',
      'o.identity_id',
      'o.role',
      'o.state',
    ])
    .where('s.token_hash', '=', sessionTokenHash(keys, m[1]))
    .where('s.ended_at', 'is', null)
    .executeTakeFirst();
  if (!row) return null;
  const t = now.getTime();
  const ended: SessionEndReason | null =
    row.state !== 'active'
      ? 'disabled'
      : t >= new Date(row.expires_at).getTime()
        ? 'overall'
        : t - new Date(row.last_seen_at).getTime() > OPS_SESSION_IDLE_MS
          ? 'idle'
          : null;
  if (ended) {
    await endOperatorSession(tx, row.session_id, ended, now);
    return null;
  }
  let lastSeenAt = new Date(row.last_seen_at);
  if (t - lastSeenAt.getTime() > TOUCH_AFTER_MS) {
    await tx.db
      .updateTable('platform.operator_session')
      .set({ last_seen_at: now })
      .where('id', '=', row.session_id)
      .where('ended_at', 'is', null)
      .execute();
    lastSeenAt = now;
  }
  return {
    sessionId: row.session_id,
    operatorId: row.operator_id,
    identityId: row.identity_id,
    role: row.role,
    createdAt: new Date(row.created_at),
    lastSeenAt,
    expiresAt: new Date(row.expires_at),
    stepUpAt: row.step_up_at ? new Date(row.step_up_at) : null,
  };
}

/** Stamps THIS session: an authenticator code was entered now. */
export async function stampStepUp(tx: PlatformTx, sessionId: string, now: Date): Promise<void> {
  await tx.db
    .updateTable('platform.operator_session')
    .set({ step_up_at: now })
    .where('id', '=', sessionId)
    .where('ended_at', 'is', null)
    .execute();
}

/** When the last authenticator code of this session stops counting as fresh; null when none was entered or it is over. */
export function stepUpValidUntil(principal: Pick<OperatorPrincipal, 'stepUpAt'>, now: Date): Date | null {
  if (!principal.stepUpAt) return null;
  const at = principal.stepUpAt.getTime();
  if (at - now.getTime() > SKEW_MS) return null;
  const until = at + OPS_STEP_UP_MS;
  return until > now.getTime() ? new Date(until) : null;
}

/** The contract's `Me`: ids, the role and times only (never an address or a name). */
export interface OperatorMe {
  operatorId: string;
  role: OperatorRole;
  sessionExpiresAt: string;
  idleExpiresAt: string;
  stepUpValidUntil: string | null;
  csrfToken: string;
}

export function operatorMe(principal: OperatorPrincipal, csrfToken: string, now: Date): OperatorMe {
  const idle = Math.min(principal.lastSeenAt.getTime() + OPS_SESSION_IDLE_MS, principal.expiresAt.getTime());
  const stepUp = stepUpValidUntil(principal, now);
  return {
    operatorId: principal.operatorId,
    role: principal.role,
    sessionExpiresAt: principal.expiresAt.toISOString(),
    idleExpiresAt: new Date(idle).toISOString(),
    stepUpValidUntil: stepUp ? stepUp.toISOString() : null,
    csrfToken,
  };
}
