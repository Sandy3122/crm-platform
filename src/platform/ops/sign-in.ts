// Operator console sign-in (M17-03; PADR-102 point 4, section 50 of 05f): issuer crm-ops behind the identity seam
// (PADR-071). Two factors, always: the e-mail one-time code, then the authenticator code (TOTP). No session exists before
// both are right. An operator without an authenticator enrols one right after the e-mail code (confirm before it counts),
// and only then; once one is active, enrolling here is refused.
//
// Reused, not rebuilt: the e-mail code machinery of src/platform/identity/codes.ts (6 digits from a CSPRNG, stored as an
// HMAC, single use, 10 minutes, 5 wrong tries per code, a newer code voids older ones, constant-time compare), with the
// operator's own address hash (label 'operator_email', so an operator challenge can never meet a staff one) and its own
// attempt-counter domains ('ops_email', 'ops_source'); and the authenticator of src/platform/identity/second-factor.ts
// (iam.identity_credential of the operator's crm-ops identity, one-time acceptance, 10 wrong codes per 15 minutes per
// identity), plus a count per internet address. "Request a code" does the same work whether or not the address belongs to
// an operator who may sign in, and mails only after the answer is decided. The address is never logged or stored in plain
// text; a refusal is RETURNED, never thrown, so the counters it wrote commit.
import type { Clock } from '../clock/index.ts';
import type { Database, PlatformTx } from '../db/index.ts';
import { sql } from '../db/index.ts';
import {
  CODE_TTL_MS,
  checkCode,
  codeHash,
  LIMIT_WINDOW_MS,
  LIMITS,
  limitedFor,
  mac,
  newCode,
  recent,
  recordAttempt,
  refuseCode,
  sweepStale,
} from '../identity/codes.ts';
import { type IdentityKeys, normalizeEmail, secondFactorAttemptKey } from '../identity/index.ts';
import {
  acceptStep,
  blockedFor,
  CREDENTIAL_COLUMNS,
  type Credential,
  countFailure,
  matchStep,
  newTotpCredential,
  PENDING_CREDENTIAL_TTL_MS,
  type SecondFactorKeys,
} from '../identity/second-factor.ts';
import { type Mailer, mailErrorCode } from '../mail/index.ts';
import {
  maySignIn,
  type OperatorRole,
  openOperatorEmail,
  operatorEmailHash,
  recordOperatorAction,
} from './operators.ts';
import {
  createOperatorSession,
  knownDeviceFor,
  type NewOperatorSession,
  type OperatorPrincipal,
  type PreAuth,
  stampStepUp,
} from './sessions.ts';

export interface OpsKeys {
  identity: IdentityKeys;
  secondFactor: SecondFactorKeys;
}

export interface OpsSignInDeps {
  db: Database;
  clock: Clock;
  mailer: Mailer;
  keys: OpsKeys;
  /** called with which mail and the sender's error code (mailErrorCode) when a mail could not be sent; never the address */
  onMailFailure?: (what: 'operator_code' | 'operator_sign_in', mailCode: string) => void;
}

export type Refused = { status: 'refused' };
export type RateLimited = { status: 'rate_limited'; retryAfterSeconds: number };
/** the pre-auth cookie no longer leads anywhere: its operator may not sign in now, or it was used already */
export type Expired = { status: 'expired' };

/**
 * The attempt-counter keys (their own HMAC domains). The per-address limits (5 requests, 10 wrong codes in 15 minutes) count
 * per address AND internet address, so somebody elsewhere cannot lock an operator out; a much higher ceiling per address alone
 * (`OPS_CEILING`) still stops guessing spread over many internet addresses; and each internet address has its own limit.
 */
const attemptKeys = (keys: IdentityKeys, email: string, source: string) => ({
  account: mac(keys, 'ops_email_source', `${email}\n${source}`),
  source: mac(keys, 'ops_source', source),
  ceiling: mac(keys, 'ops_email', email),
});
type AttemptKeys = ReturnType<typeof attemptKeys>;
export const OPS_CEILING = { request: 50, verify_failed: 100 } as const;

/** Seconds until the caller may try again, or null: the pair and internet-address limits, then the address ceiling. */
async function opsLimitedFor(
  tx: PlatformTx['db'],
  kind: 'request' | 'verify_failed',
  k: AttemptKeys,
  now: Date,
  knownDevice: boolean,
): Promise<number | null> {
  const first = await limitedFor(tx, kind, k, now);
  if (first !== null) return first;
  if (knownDevice) return null; // a browser this operator signed in from is not held by the address ceiling
  const c = await recent(tx, kind, 'account', k.ceiling, new Date(now.getTime() - LIMIT_WINDOW_MS));
  if (c.n < OPS_CEILING[kind] || c.oldest === null) return null;
  return Math.max(1, Math.ceil((c.oldest.getTime() + LIMIT_WINDOW_MS - now.getTime()) / 1000));
}

/** One more attempt against the address ceiling (the pair and the internet address are counted by codes.ts). */
async function countCeiling(
  tx: PlatformTx['db'],
  kind: 'request' | 'verify_failed',
  k: AttemptKeys,
  now: Date,
): Promise<void> {
  await tx
    .insertInto('iam.login_attempt')
    .values({ kind, scope: 'account', key_hash: k.ceiling, at: now })
    .execute();
}
/** The count of wrong authenticator codes from one internet address (the identity has its own, shared with staff code). */
const totpSourceKey = (keys: IdentityKeys, source: string) => mac(keys, 'ops_totp_source', source);

// Who may take the sign-in steps: an active operator, or an invited one enrolling for the first time whose invite has not
// run out (7 days, M17-18): `maySignIn` in operators.ts, asked at every step.

/**
 * Step 1: asks for a code. Answers `accepted` whether or not the address belongs to an operator, and does the same database
 * work either way (the counters, a challenge row); a code is mailed only to an operator who may sign in, and only after the
 * answer is decided. Over the request limit (5 per address, 20 per internet address in 15 minutes) it answers
 * `rate_limited`, the same for every address. Throws InvalidEmail for something that is not an address.
 */
export async function requestOperatorCode(
  deps: OpsSignInDeps,
  input: { email: string; source: string; known?: string | undefined },
): Promise<{ status: 'accepted' } | RateLimited> {
  const { db, clock, keys } = deps;
  const email = normalizeEmail(input.email);
  const emailH = operatorEmailHash(keys.identity, email);
  const attempts = attemptKeys(keys.identity, email, input.source);
  const code = newCode();
  const now = clock.now();
  const outcome = await db.withPlatform(async ({ db: tx }) => {
    const op = await tx
      .selectFrom('platform.operator')
      .select(['id', 'identity_id', 'state', 'created_at', 'invited_at'])
      .where('email_hash', '=', emailH)
      .executeTakeFirst();
    const known = op !== undefined && knownDeviceFor(keys.identity, input.known, op.id, now);
    const retryAfterSeconds = await opsLimitedFor(tx, 'request', attempts, now, known);
    // while blocked nothing is recorded and no challenge is written, so the newest code stays usable
    if (retryAfterSeconds !== null) return { retryAfterSeconds, send: false };
    await recordAttempt(tx, 'request', attempts, now);
    await countCeiling(tx, 'request', attempts, now);
    await sweepStale(tx, now);
    const allowed = op !== undefined && maySignIn(op, now);
    await tx
      .insertInto('iam.login_challenge')
      .values({
        email_hash: emailH,
        identity_id: allowed ? op.identity_id : null,
        code_hash: codeHash(keys.identity, emailH, code),
        created_at: now,
        expires_at: new Date(now.getTime() + CODE_TTL_MS),
      })
      .execute();
    return { retryAfterSeconds: null, send: allowed };
  });
  // after the answer is decided: mail latency must not tell a known address from an unknown one
  if (outcome.send)
    void deps.mailer
      .sendOperatorCode({ to: email, code })
      .catch((e) => deps.onMailFailure?.('operator_code', mailErrorCode(e)));
  if (outcome.retryAfterSeconds !== null)
    return { status: 'rate_limited', retryAfterSeconds: outcome.retryAfterSeconds };
  return { status: 'accepted' };
}

/**
 * Step 2: checks the e-mail code. Right and live, for an operator who may sign in: the challenge is used up and the answer
 * names the next step (`totp_enrol` when the operator has no active authenticator, else `totp`). Anything else is one
 * `refused` (counted); over the limit (10 wrong per address, 30 per internet address in 15 minutes) `rate_limited`.
 */
export async function verifyOperatorCode(
  deps: OpsSignInDeps,
  input: { email: string; code: string; source: string; known?: string | undefined },
): Promise<{ status: 'verified'; operatorId: string; next: 'totp' | 'totp_enrol' } | Refused | RateLimited> {
  const { db, clock, keys } = deps;
  let email: string;
  try {
    email = normalizeEmail(input.email);
  } catch {
    return { status: 'refused' };
  }
  const emailH = operatorEmailHash(keys.identity, email);
  const attempts = attemptKeys(keys.identity, email, input.source);
  const supplied = codeHash(keys.identity, emailH, input.code);
  const now = clock.now();
  return db.withPlatform(async ({ db: tx }) => {
    const holder = await tx
      .selectFrom('platform.operator')
      .select('id')
      .where('email_hash', '=', emailH)
      .executeTakeFirst();
    const known = holder !== undefined && knownDeviceFor(keys.identity, input.known, holder.id, now);
    const retryAfterSeconds = await opsLimitedFor(tx, 'verify_failed', attempts, now, known);
    if (retryAfterSeconds !== null) return { status: 'rate_limited', retryAfterSeconds } as const;
    const challenge = await checkCode(tx, { purpose: 'sign_in', emailH, supplied, attempts, now });
    if (!challenge) {
      await countCeiling(tx, 'verify_failed', attempts, now);
      return { status: 'refused' } as const;
    }
    const op = challenge.identityId
      ? await tx
          .selectFrom('platform.operator')
          .select(['id', 'identity_id', 'state', 'created_at', 'invited_at'])
          .where('identity_id', '=', challenge.identityId)
          .where('email_hash', '=', emailH)
          .executeTakeFirst()
      : undefined;
    if (!op || !maySignIn(op, now)) {
      // the right code for an address that is not (or no longer) an operator who may sign in: refused like a wrong one
      await refuseCode(tx, {
        challenge: { id: challenge.id, consumed_at: null },
        equal: true,
        attempts,
        now,
      });
      await countCeiling(tx, 'verify_failed', attempts, now);
      return { status: 'refused' } as const;
    }
    const used = await tx
      .updateTable('iam.login_challenge')
      .set({ consumed_at: now })
      .where('id', '=', challenge.id)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (used.numUpdatedRows !== 1n) return { status: 'refused' } as const;
    const active = await activeCount(tx, op.identity_id);
    return {
      status: 'verified',
      operatorId: op.id,
      next: active > 0 ? 'totp' : 'totp_enrol',
    } as const;
  });
}

const activeCount = async (tx: PlatformTx['db'], identityId: string): Promise<number> => {
  const r = await tx
    .selectFrom('iam.identity_credential')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('identity_id', '=', identityId)
    .where('kind', '=', 'totp')
    .where('status', '=', 'active')
    .executeTakeFirstOrThrow();
  return Number(r.n);
};

interface SigningOperator {
  id: string;
  identityId: string;
  role: OperatorRole;
  state: string;
  emailCiphertext: Buffer;
}

/**
 * The operator a pre-auth cookie names, locked for this sign-in step (two steps of one operator take turns), when it may
 * still sign in and the cookie was not used yet. A pre-auth cookie makes at most one session: once the operator has a
 * session that began after the cookie was issued, the cookie is spent.
 */
async function signingOperator(tx: PlatformTx, pre: PreAuth, now: Date): Promise<SigningOperator | null> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`ops:sign-in:${pre.operatorId}`}, 0))`.execute(
    tx.db,
  );
  const op = await tx.db
    .selectFrom('platform.operator')
    .select(['id', 'identity_id', 'role', 'state', 'email_ciphertext', 'created_at', 'invited_at'])
    .where('id', '=', pre.operatorId)
    .executeTakeFirst();
  if (!op || !maySignIn(op, now)) return null;
  const spent = await tx.db
    .selectFrom('platform.operator_session')
    .select('id')
    .where('operator_id', '=', op.id)
    .where('created_at', '>=', pre.issuedAt)
    .limit(1)
    .executeTakeFirst();
  if (spent) return null;
  return {
    id: op.id,
    identityId: op.identity_id,
    role: op.role,
    state: op.state,
    emailCiphertext: Buffer.from(op.email_ciphertext),
  };
}

/** Whether the internet address has 30 wrong authenticator codes in the window: the seconds to wait, else null. */
async function sourceBlocked(tx: PlatformTx['db'], key: Buffer, now: Date): Promise<number | null> {
  const r = await recent(tx, 'verify_failed', 'source', key, new Date(now.getTime() - LIMIT_WINDOW_MS));
  if (r.n < LIMITS.verifyFailedPerSource || !r.oldest) return null;
  return Math.max(1, Math.ceil((r.oldest.getTime() + LIMIT_WINDOW_MS - now.getTime()) / 1000));
}

/** A wrong authenticator code: counted against the identity and the internet address. */
async function countWrongTotp(
  tx: PlatformTx['db'],
  keys: OpsKeys,
  identityId: string,
  source: string,
  now: Date,
) {
  await countFailure(tx, secondFactorAttemptKey(keys.secondFactor.attemptKey, identityId), now);
  await tx
    .insertInto('iam.login_attempt')
    .values({
      kind: 'verify_failed',
      scope: 'source',
      key_hash: totpSourceKey(keys.identity, source),
      at: now,
    })
    .execute();
}

async function totpBlocked(
  tx: PlatformTx['db'],
  keys: OpsKeys,
  identityId: string,
  source: string,
  now: Date,
) {
  return (
    (await blockedFor(tx, secondFactorAttemptKey(keys.secondFactor.attemptKey, identityId), now)) ??
    (await sourceBlocked(tx, totpSourceKey(keys.identity, source), now))
  );
}

export type EnrolStartResult =
  | { status: 'begun'; otpauthUri: string; manualKey: string }
  | { status: 'already_enrolled' }
  | Expired;

/**
 * The first authenticator of an operator (forced at the first sign-in): a pending credential whose secret is answered once.
 * Refused once the operator has an active authenticator (a stolen e-mail code must never add a second one).
 */
export async function beginOperatorEnrolment(deps: OpsSignInDeps, pre: PreAuth): Promise<EnrolStartResult> {
  const { db, clock, keys } = deps;
  const now = clock.now();
  return db.withPlatform(async (tx) => {
    const op = await signingOperator(tx, pre, now);
    if (!op) return { status: 'expired' } as const;
    if ((await activeCount(tx.db, op.identityId)) > 0) return { status: 'already_enrolled' } as const;
    // only the newest enrolment can be confirmed: older pending ones are voided (never a pile of live secrets)
    await tx.db
      .updateTable('iam.identity_credential')
      .set({ status: 'revoked', revoked_at: now, revoked_reason: 'replaced_by_new_enrolment' })
      .where('identity_id', '=', op.identityId)
      .where('status', '=', 'pending')
      .execute();
    const made = await newTotpCredential(tx.db, keys.secondFactor, op.identityId, now);
    return { status: 'begun', otpauthUri: made.otpauthUri, manualKey: made.secret } as const;
  });
}

export type SignedIn = { status: 'signed_in'; session: NewOperatorSession };

/**
 * Confirms the first authenticator with its first code and signs in: the credential becomes active, an invited operator
 * becomes active, and the session starts (its step-up stamped: a code was just entered), with one activity-log entry, in
 * one transaction. Wrong code: counted and `refused`; already enrolled: `refused`.
 */
export async function confirmOperatorEnrolment(
  deps: OpsSignInDeps,
  pre: PreAuth,
  input: { code: string; source: string },
): Promise<SignedIn | Refused | RateLimited | Expired> {
  const { db, clock, keys } = deps;
  const now = clock.now();
  const out = await db.withPlatform(async (tx) => {
    const op = await signingOperator(tx, pre, now);
    if (!op) return { status: 'expired' } as const;
    const rows = (await tx.db
      .selectFrom('iam.identity_credential')
      .select(CREDENTIAL_COLUMNS)
      .where('identity_id', '=', op.identityId)
      .where('status', 'in', ['pending', 'active'])
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .forUpdate()
      .execute()) as Credential[];
    if (rows.some((r) => r.status === 'active')) return { status: 'refused' } as const;
    const who = { operatorId: op.id, role: op.role };
    const blocked = await totpBlocked(tx.db, keys, op.identityId, input.source, now);
    if (blocked !== null) {
      await logRefusedTotp(tx, clock, who, 'session.sign_in', 'rate_limited');
      return { status: 'rate_limited', retryAfterSeconds: blocked } as const;
    }
    const target = rows.find(
      (r) =>
        r.status === 'pending' &&
        new Date(r.created_at).getTime() + PENDING_CREDENTIAL_TTL_MS > now.getTime(),
    );
    const step = target ? matchStep(keys.secondFactor, target, input.code, now) : null;
    if (!target || step === null) {
      await countWrongTotp(tx.db, keys, op.identityId, input.source, now);
      await logRefusedTotp(tx, clock, who, 'session.sign_in', 'totp_invalid');
      return { status: 'refused' } as const;
    }
    await tx.db
      .updateTable('iam.identity_credential')
      .set({ status: 'active', confirmed_at: now, last_accepted_step: step })
      .where('id', '=', target.id)
      .where('identity_id', '=', op.identityId)
      .where('status', '=', 'pending')
      .execute();
    await recordOperatorAction(
      tx,
      { operatorId: op.id, operatorRole: op.role, action: 'operator.second_factor_enrolled', result: 'done' },
      clock,
    );
    return startSession(tx, deps, op, now);
  });
  return afterSignIn(deps, out, now);
}

/** The sign-in's authenticator step for an operator who has one: a right code (accepted once) starts the session. */
export async function verifyOperatorTotp(
  deps: OpsSignInDeps,
  pre: PreAuth,
  input: { code: string; source: string },
): Promise<SignedIn | Refused | RateLimited | Expired> {
  const { db, clock, keys } = deps;
  const now = clock.now();
  const out = await db.withPlatform(async (tx) => {
    const op = await signingOperator(tx, pre, now);
    if (!op) return { status: 'expired' } as const;
    const who = { operatorId: op.id, role: op.role };
    const blocked = await totpBlocked(tx.db, keys, op.identityId, input.source, now);
    if (blocked !== null) {
      await logRefusedTotp(tx, clock, who, 'session.sign_in', 'rate_limited');
      return { status: 'rate_limited', retryAfterSeconds: blocked } as const;
    }
    if (!(await acceptTotp(tx, keys, op.identityId, input.code, now))) {
      await countWrongTotp(tx.db, keys, op.identityId, input.source, now);
      await logRefusedTotp(tx, clock, who, 'session.sign_in', 'totp_invalid');
      return { status: 'refused' } as const;
    }
    return startSession(tx, deps, op, now);
  });
  return afterSignIn(deps, out, now);
}

/**
 * A refused authenticator code (wrong, replayed or over the limit) at sign-in or step-up: one activity-log row, result
 * refused, in the same transaction as the counters (codes and ids only).
 */
async function logRefusedTotp(
  tx: PlatformTx,
  clock: Clock,
  who: { operatorId: string; role: OperatorRole },
  action: 'session.sign_in' | 'session.step_up',
  code: 'totp_invalid' | 'rate_limited',
): Promise<void> {
  // a blocked operator retrying does not flood the log: one rate_limited row per operator and action per limit window
  if (code === 'rate_limited') {
    const since = new Date(clock.now().getTime() - LIMIT_WINDOW_MS);
    const already = await tx.db
      .selectFrom('platform.operator_action')
      .select('id')
      .where('operator_id', '=', who.operatorId)
      .where('action', '=', action)
      .where('result', '=', 'refused')
      .where('result_code', '=', 'rate_limited')
      .where('at', '>', since)
      .limit(1)
      .executeTakeFirst();
    if (already) return;
  }
  await recordOperatorAction(
    tx,
    { operatorId: who.operatorId, operatorRole: who.role, action, result: 'refused', resultCode: code },
    clock,
  );
}

/** Checks a code against the identity's active authenticators and accepts it once; false for a wrong code or a replay. */
async function acceptTotp(tx: PlatformTx, keys: OpsKeys, identityId: string, code: string, now: Date) {
  const active = (await tx.db
    .selectFrom('iam.identity_credential')
    .select(CREDENTIAL_COLUMNS)
    .where('identity_id', '=', identityId)
    .where('kind', '=', 'totp')
    .where('status', '=', 'active')
    .orderBy('id')
    .execute()) as Credential[];
  for (const c of active) {
    const step = matchStep(keys.secondFactor, c, code, now);
    if (step === null) continue;
    return acceptStep(tx.db, identityId, c.id, step); // false: the step was taken already (a replay)
  }
  return false;
}

type Started = SignedIn & { notify: string | null };

async function startSession(
  tx: PlatformTx,
  deps: OpsSignInDeps,
  op: SigningOperator,
  now: Date,
): Promise<Started> {
  // an invited operator becomes active with the first sign-in (the authenticator was just confirmed)
  if (op.state === 'invited')
    await tx.db
      .updateTable('platform.operator')
      .set({ state: 'active' })
      .where('id', '=', op.id)
      .where('state', '=', 'invited')
      .execute();
  const session = await createOperatorSession(tx, deps.keys.identity, {
    operatorId: op.id,
    identityId: op.identityId,
    role: op.role,
    now,
    stepUp: true,
  });
  await recordOperatorAction(
    tx,
    { operatorId: op.id, operatorRole: op.role, action: 'session.signed_in', result: 'done' },
    deps.clock,
  );
  let notify: string | null = null;
  try {
    notify = openOperatorEmail(deps.keys.identity, op.id, op.emailCiphertext);
  } catch {
    notify = null; // a stored address the key cannot open: no notice, nothing logged about it
  }
  return { status: 'signed_in', session, notify };
}

/** After the commit: the "new sign-in" notice to the operator (time only), never awaited by the answer. */
function afterSignIn(deps: OpsSignInDeps, out: Started | Refused | RateLimited | Expired, now: Date) {
  if (out.status !== 'signed_in') return out;
  if (out.notify)
    void deps.mailer
      .sendOperatorSignIn({ to: out.notify, at: now })
      .catch((e) => deps.onMailFailure?.('operator_sign_in', mailErrorCode(e)));
  return { status: 'signed_in', session: out.session } as const;
}

/**
 * Step-up (PADR-102 point 5, section 50: always the authenticator code, never an e-mail code): a right code stamps THIS
 * session, so sensitive actions are allowed for the next 10 minutes.
 */
export async function stepUpOperator(
  deps: OpsSignInDeps,
  principal: OperatorPrincipal,
  input: { code: string; source: string },
): Promise<{ status: 'stepped_up'; at: Date } | Refused | RateLimited> {
  const { db, clock, keys } = deps;
  const now = clock.now();
  return db.withPlatform(async (tx) => {
    const who = { operatorId: principal.operatorId, role: principal.role };
    const blocked = await totpBlocked(tx.db, keys, principal.identityId, input.source, now);
    if (blocked !== null) {
      await logRefusedTotp(tx, clock, who, 'session.step_up', 'rate_limited');
      return { status: 'rate_limited', retryAfterSeconds: blocked } as const;
    }
    if (!(await acceptTotp(tx, keys, principal.identityId, input.code, now))) {
      await countWrongTotp(tx.db, keys, principal.identityId, input.source, now);
      await logRefusedTotp(tx, clock, who, 'session.step_up', 'totp_invalid');
      return { status: 'refused' } as const;
    }
    await stampStepUp(tx, principal.sessionId, now);
    await recordOperatorAction(
      tx,
      {
        operatorId: principal.operatorId,
        operatorRole: principal.role,
        action: 'session.stepped_up',
        result: 'done',
      },
      clock,
    );
    return { status: 'stepped_up', at: now } as const;
  });
}
