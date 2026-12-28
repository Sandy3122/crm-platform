// Second factor (M10-04, PADR-091): the authenticator app (TOTP) of a global identity, used today at ONE place, the
// approval of operator access. Credentials live in the platform-scoped iam.identity_credential (no tenant_id, no row
// level security, like iam.identity_email): every query here filters on identity_id, which is the only guard, so a
// credential id of another person answers exactly like an unknown one. The freshness stamp lives on the tenant-scoped
// iam.session, so one tenant's (or one session's) verification never satisfies another.
//
// Rules (PADR-091 points 3-6): a secret is 20 random bytes sealed with AES-256-GCM under its own key, the credential id as
// additional data; it is answered once, at enrolment, and never logged, audited or stored in the idempotency record. A
// credential is usable only after its first code is confirmed (within 10 minutes). At most 2 active credentials. Adding
// a credential when one is already active, confirming one in that state, and removing any credential need a fresh
// verification (< 10 minutes) on THIS session; only the very first enrolment rests on the e-mail-only session (the one
// accepted risk). A code is accepted once (the stored step must be lower) and wrong codes count in iam.login_attempt (the
// e-mail code's table and window, its own HMAC domain); a refusal is RETURNED, never thrown, so the count commits. Audit
// rows carry ids and codes only.
//
// Passkeys (M10-04c): a WebAuthn credential is one more kind in the same table, under the same rules (the 2-active cap
// across kinds, a fresh factor to add a second or to remove any, the same wrong-attempt counter). A registration is active
// at once (the attestation is the proof). The challenge between `options` and `verify` lives in iam.webauthn_challenge,
// bound to the identity and THIS session, and is consumed by one guarded update at the platform clock, so it is used at
// most once and never after it expired. A signature counter may stay equal (synced passkeys report 0) but never go down.
// No challenge, key, signature or credential id bytes go into an audit row (the row's own uuid names the credential).
import { audit } from '../audit/index.ts';
import { operatorIssuers } from '../config/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { open, seal } from '../security/seal.ts';
import {
  base32Encode,
  generateSecret,
  TOTP_DIGITS,
  TOTP_PERIOD_SECONDS,
  type TotpAlgorithm,
  verifyCode,
} from '../security/totp.ts';
import {
  authenticationOptions,
  challengeOf,
  credentialIdOf,
  newChallenge,
  registrationOptions,
  verifyAssertion,
  verifyRegistration,
  WEBAUTHN_TIMEOUT_MS,
  type WebAuthnSite,
} from '../security/webauthn.ts';
import { existingTenantIds } from '../tenancy/index.ts';
import {
  endIdentitySessions,
  isPlatformOperator,
  LIMIT_WINDOW_MS,
  LIMITS,
  secondFactorAttemptKey,
} from './index.ts';

/** How recent a verification must be for a step-up action (the approval gate). Fixed on purpose (PADR-091). */
export const SECOND_FACTOR_FRESH_MINUTES = 10;
/** How long a begun enrolment can be confirmed. */
export const PENDING_CREDENTIAL_TTL_MS = 10 * 60_000;
/** "Two registered factors" (05f §7.2): the cap on active credentials of one identity. */
export const MAX_ACTIVE_CREDENTIALS = 2;
/** the name an authenticator app shows for the account; never a tenant, a person or an address */
const OTPAUTH_ISSUER = 'CRM';

const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const TICKET = /^[A-Z]{2,10}-[0-9]{1,10}$/;

export interface SecondFactorKeys {
  /** 32-byte AES-256-GCM key for TOTP secrets: its own key (PADR-041), never the address key */
  sealKey: Buffer;
  /** HMAC key of the wrong-attempt counter (the identity HMAC key in production) */
  attemptKey: Buffer;
}

/** who acts, for the audit row: the signed-in Membership of the request */
export interface SecondFactorActor {
  membershipId: string;
  correlationId: string;
}

type Tx = TenantTx['db'];

/** M17-03: a stored credential's verifiable columns (the operator sign-in reads the same rows in a platform transaction) */
export type Credential = {
  id: string;
  status: 'pending' | 'active' | 'revoked';
  secret_ciphertext: Buffer | null;
  algorithm: TotpAlgorithm;
  digits: number;
  period_seconds: number;
  last_accepted_step: string;
  created_at: Date;
};

export const CREDENTIAL_COLUMNS = [
  'id',
  'status',
  'secret_ciphertext',
  'algorithm',
  'digits',
  'period_seconds',
  'last_accepted_step',
  'created_at',
] as const;

/** The identity behind a Membership of this tenant (row level security), or null. */
export async function identityOfMembership(tx: TenantTx, membershipId: string): Promise<string | null> {
  const row = await tx.db
    .selectFrom('iam.membership')
    .select('identity_id')
    .where('id', '=', membershipId)
    .executeTakeFirst();
  return row?.identity_id ?? null;
}

/** Whether a stamp is recent enough: at most `maxAgeMinutes` old (and not more than a minute ahead of the clock). */
export function isFreshStamp(
  verifiedAt: Date | null | undefined,
  now: Date,
  maxAgeMinutes = SECOND_FACTOR_FRESH_MINUTES,
): boolean {
  if (verifiedAt === null || verifiedAt === undefined) return false;
  const age = now.getTime() - new Date(verifiedAt).getTime();
  return age <= maxAgeMinutes * 60_000 && age >= -60_000;
}

/** What the person may see of their own credential: never the secret or its internals. */
export interface CredentialSummary {
  id: string;
  kind: SecondFactorKind;
  status: 'active';
  createdAt: Date;
  confirmedAt: Date;
}

/**
 * The identity's own active (confirmed) credentials of one kind (the authenticator apps by default; M10-04c: the
 * passkeys), oldest first (id breaks a tie: uuidv7 is time-ordered). Pending and revoked rows are left out; only the
 * listed columns are read, so no secret or key material (credential id, public key, counter) ever leaves this function.
 */
export async function listActiveCredentials(
  tx: TenantTx,
  identityId: string,
  kind: SecondFactorKind = 'totp',
): Promise<CredentialSummary[]> {
  const rows = await tx.db
    .selectFrom('iam.identity_credential')
    .select(['id', 'created_at', 'confirmed_at'])
    .where('identity_id', '=', identityId)
    .where('kind', '=', kind)
    .where('status', '=', 'active')
    .where('confirmed_at', 'is not', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    kind,
    status: 'active' as const,
    createdAt: new Date(r.created_at),
    confirmedAt: new Date(r.confirmed_at as Date),
  }));
}

const activeCount = async (db: Tx, identityId: string): Promise<number> => {
  const r = await db
    .selectFrom('iam.identity_credential')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('identity_id', '=', identityId)
    .where('status', '=', 'active')
    .executeTakeFirstOrThrow();
  return Number(r.n);
};

/**
 * The reusable step-up check (PADR-091 "Five layers"; later reused by PADR-071 Decision 4's other actions): true only
 * when the identity has an active credential AND this session (read under the tenant's row level security, so another
 * tenant's session is never found) passed a verification within `maxAgeMinutes`. It answers; the caller refuses (by
 * returning, so any audit row it writes commits). It does not know why the caller asks.
 */
export async function requireFreshSecondFactor(
  tx: TenantTx,
  input: { identityId: string; sessionId: string; now: Date; maxAgeMinutes?: number },
): Promise<boolean> {
  const session = await tx.db
    .selectFrom('iam.session')
    .select('second_factor_verified_at')
    .where('id', '=', input.sessionId)
    .where('ended_at', 'is', null)
    .executeTakeFirst();
  if (!isFreshStamp(session?.second_factor_verified_at, input.now, input.maxAgeMinutes)) return false;
  return (await activeCount(tx.db, input.identityId)) > 0;
}

// ---------- the wrong-attempt counter (iam.login_attempt, PADR-039's 10 per 15 minutes) ----------

/** Seconds until the counter lets go, or null when the person is not blocked. */
export async function blockedFor(db: Tx, key: Buffer, now: Date): Promise<number | null> {
  const r = await db
    .selectFrom('iam.login_attempt')
    .select((eb) => [eb.fn.countAll<string>().as('n'), eb.fn.min('at').as('oldest')])
    .where('kind', '=', 'verify_failed')
    .where('scope', '=', 'account')
    .where('key_hash', '=', key)
    .where('at', '>', new Date(now.getTime() - LIMIT_WINDOW_MS))
    .executeTakeFirstOrThrow();
  if (Number(r.n) < LIMITS.verifyFailedPerAccount || !r.oldest) return null;
  const free = new Date(r.oldest).getTime() + LIMIT_WINDOW_MS;
  return Math.max(1, Math.ceil((free - now.getTime()) / 1000));
}

export const countFailure = (db: Tx, key: Buffer, now: Date) =>
  db
    .insertInto('iam.login_attempt')
    .values({ kind: 'verify_failed', scope: 'account', key_hash: key, at: now })
    .execute();

/** Opens a credential's secret; null when it does not open (another row's bytes, a changed byte, another key). */
function secretOf(keys: SecondFactorKeys, c: Pick<Credential, 'id' | 'secret_ciphertext'>): Buffer | null {
  if (!c.secret_ciphertext) return null; // a passkey row has no secret
  try {
    return open(keys.sealKey, c.secret_ciphertext, c.id);
  } catch {
    return null;
  }
}

/** The step the code matched for this credential, or null. */
export function matchStep(keys: SecondFactorKeys, c: Credential, code: string, now: Date): number | null {
  const secret = secretOf(keys, c);
  if (!secret) return null;
  return verifyCode(secret, code, Number(c.last_accepted_step), now, {
    digits: c.digits,
    periodSeconds: c.period_seconds,
    algorithm: c.algorithm,
  });
}

/** Moves the one-time-acceptance mark; false when another request already took this step (or a later one). */
export async function acceptStep(
  db: Tx,
  identityId: string,
  credentialId: string,
  step: number,
): Promise<boolean> {
  const r = await db
    .updateTable('iam.identity_credential')
    .set({ last_accepted_step: step })
    .where('id', '=', credentialId)
    .where('identity_id', '=', identityId)
    .where('status', '=', 'active')
    .where('last_accepted_step', '<', String(step))
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}

const auditMfa = (
  tx: TenantTx,
  actor: SecondFactorActor,
  action: string,
  entity: { type: 'identity_credential' | 'identity'; id: string },
  data: Record<string, string | number> = {},
) =>
  audit(tx, {
    actorType: 'membership',
    actorId: actor.membershipId,
    action,
    entityType: entity.type,
    entityId: entity.id,
    correlationId: actor.correlationId,
    data,
  });

// ---------- enrolment ----------

export type BeginResult =
  | { status: 'begun'; id: string; otpauthUri: string; secret: string; expiresAt: Date }
  | { status: 'second_factor_required' }
  | { status: 'limit_reached' };

/**
 * Begins an enrolment: a pending credential with a new secret, answered ONCE as an otpauth:// URI and Base32. With an
 * active credential already, this session must have a fresh verification (else a stolen e-mail-only session could add its
 * own app); at the cap it is refused. The identity's active rows are locked so two begins cannot both pass the cap check.
 */
export async function beginTotpEnrollment(
  tx: TenantTx,
  keys: SecondFactorKeys,
  input: { identityId: string; sessionId: string; now: Date; actor: SecondFactorActor },
): Promise<BeginResult> {
  const { identityId, now } = input;
  const active = await tx.db
    .selectFrom('iam.identity_credential')
    .select('id')
    .where('identity_id', '=', identityId)
    .where('status', '=', 'active')
    .forUpdate()
    .execute();
  if (
    active.length > 0 &&
    !(await requireFreshSecondFactor(tx, { identityId, sessionId: input.sessionId, now }))
  )
    return { status: 'second_factor_required' };
  if (active.length >= MAX_ACTIVE_CREDENTIALS) return { status: 'limit_reached' };

  const made = await newTotpCredential(tx.db, keys, identityId, now);
  await auditMfa(
    tx,
    input.actor,
    'second_factor.enrollment_begun',
    { type: 'identity_credential', id: made.id },
    {
      kind: 'totp',
    },
  );
  return { status: 'begun', ...made };
}

/**
 * The pending TOTP credential itself (a new secret sealed under its own id) and its one-time answer, an otpauth:// URI and
 * Base32. No check and no audit: the caller decides who may enrol (staff: beginTotpEnrollment; operators: M17-03's sign-in,
 * in a platform transaction). Shared so both make the credential the same way.
 */
export async function newTotpCredential(
  db: Tx,
  keys: SecondFactorKeys,
  identityId: string,
  now: Date,
): Promise<{ id: string; otpauthUri: string; secret: string; expiresAt: Date }> {
  const id = uuidv7();
  const secret = generateSecret();
  await db
    .insertInto('iam.identity_credential')
    .values({
      id,
      identity_id: identityId,
      kind: 'totp',
      status: 'pending',
      secret_ciphertext: seal(keys.sealKey, secret, id),
      algorithm: 'sha1',
      digits: TOTP_DIGITS,
      period_seconds: TOTP_PERIOD_SECONDS,
      created_at: now,
    })
    .execute();
  const b32 = base32Encode(secret);
  const label = encodeURIComponent(`${OTPAUTH_ISSUER}:account`);
  const otpauthUri =
    `otpauth://totp/${label}?secret=${b32}&issuer=${encodeURIComponent(OTPAUTH_ISSUER)}` +
    `&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
  return { id, otpauthUri, secret: b32, expiresAt: new Date(now.getTime() + PENDING_CREDENTIAL_TTL_MS) };
}

export type ConfirmResult =
  | { status: 'confirmed' }
  | { status: 'not_found' }
  | { status: 'expired' }
  | { status: 'refused' }
  | { status: 'second_factor_required' }
  | { status: 'limit_reached' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/**
 * Confirms a pending credential with its first code: then (and only then) it is active. Another person's, an unknown,
 * an active or a revoked id answers `not_found`. A wrong code counts against the person and is RETURNED as `refused`.
 * With an active credential already, the confirming session also needs a fresh verification: a pending credential begun
 * while there was none must not become a second factor on an e-mail-only session later.
 */
export async function confirmTotpEnrollment(
  tx: TenantTx,
  keys: SecondFactorKeys,
  input: {
    identityId: string;
    sessionId: string;
    credentialId: string;
    code: string;
    now: Date;
    actor: SecondFactorActor;
  },
): Promise<ConfirmResult> {
  const { identityId, credentialId, now } = input;
  if (!isUuid(credentialId)) return { status: 'not_found' };
  // the person's live credentials, locked: two confirms (or a confirm and a begin) of one person take turns. This keeps
  // the 2-active cap safe under concurrency: the loser waits here, and FOR UPDATE then reads the winner's committed row
  // (now 'active'), so its count below sees it. Only confirm makes a credential active, and every pending one is locked.
  const rows = (await tx.db
    .selectFrom('iam.identity_credential')
    .select(CREDENTIAL_COLUMNS)
    .where('identity_id', '=', identityId)
    .where('status', 'in', ['pending', 'active'])
    .orderBy('id')
    .forUpdate()
    .execute()) as Credential[];
  const target = rows.find((r) => r.id === credentialId && r.status === 'pending');
  if (!target) return { status: 'not_found' };
  const attemptKey = secondFactorAttemptKey(keys.attemptKey, identityId);
  const blocked = await blockedFor(tx.db, attemptKey, now);
  if (blocked !== null) return { status: 'rate_limited', retryAfterSeconds: blocked };
  if (new Date(target.created_at).getTime() + PENDING_CREDENTIAL_TTL_MS <= now.getTime())
    return { status: 'expired' };
  // counted by a NEW statement after the lock: a passkey registration (M10-04c) adds an active row by INSERT, which the
  // locking read above (its snapshot taken before it waited) cannot see; this read can
  const active = await activeCount(tx.db, identityId);
  if (active > 0 && !(await requireFreshSecondFactor(tx, { identityId, sessionId: input.sessionId, now })))
    return { status: 'second_factor_required' };
  if (active >= MAX_ACTIVE_CREDENTIALS) return { status: 'limit_reached' };

  const step = matchStep(keys, target, input.code, now);
  if (step === null) {
    await countFailure(tx.db, attemptKey, now);
    await auditMfa(tx, input.actor, 'second_factor.enrollment_refused', {
      type: 'identity_credential',
      id: credentialId,
    });
    return { status: 'refused' };
  }
  await tx.db
    .updateTable('iam.identity_credential')
    .set({ status: 'active', confirmed_at: now, last_accepted_step: step })
    .where('id', '=', credentialId)
    .where('identity_id', '=', identityId)
    .where('status', '=', 'pending')
    .execute();
  await auditMfa(tx, input.actor, 'second_factor.enrollment_confirmed', {
    type: 'identity_credential',
    id: credentialId,
  });
  return { status: 'confirmed' };
}

export type RemoveResult =
  | { status: 'removed' }
  | { status: 'not_found' }
  | { status: 'second_factor_required' };

export type SecondFactorKind = 'totp' | 'passkey';

/**
 * Revokes one of the person's own credentials of `kind` (never deleted). ALWAYS needs a fresh verification (of either
 * kind) on this session, even for the only credential: removing it and enrolling again would otherwise bypass the
 * first-enrolment rule. A credential of the other kind, of another person or unknown answers `not_found`.
 */
export async function removeCredential(
  tx: TenantTx,
  input: {
    identityId: string;
    sessionId: string;
    credentialId: string;
    kind: SecondFactorKind;
    now: Date;
    actor: SecondFactorActor;
  },
): Promise<RemoveResult> {
  const { identityId, credentialId, now } = input;
  if (!isUuid(credentialId)) return { status: 'not_found' };
  const row = await tx.db
    .selectFrom('iam.identity_credential')
    .select('id')
    .where('id', '=', credentialId)
    .where('identity_id', '=', identityId)
    .where('kind', '=', input.kind)
    .where('status', 'in', ['pending', 'active'])
    .forUpdate()
    .executeTakeFirst();
  if (!row) return { status: 'not_found' };
  if (!(await requireFreshSecondFactor(tx, { identityId, sessionId: input.sessionId, now })))
    return { status: 'second_factor_required' };
  await tx.db
    .updateTable('iam.identity_credential')
    .set({ status: 'revoked', revoked_at: now, revoked_reason: 'removed_by_user' })
    .where('id', '=', credentialId)
    .where('identity_id', '=', identityId)
    .execute();
  await auditMfa(
    tx,
    input.actor,
    'second_factor.removed',
    { type: 'identity_credential', id: credentialId },
    { kind: input.kind },
  );
  return { status: 'removed' };
}

/** The authenticator-app credential of the person (the M10-04 route); see removeCredential. */
export const removeTotpCredential = (
  tx: TenantTx,
  input: { identityId: string; sessionId: string; credentialId: string; now: Date; actor: SecondFactorActor },
): Promise<RemoveResult> => removeCredential(tx, { ...input, kind: 'totp' });

// ---------- verification ----------

export type VerifyResult =
  | { status: 'verified' }
  | { status: 'refused' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/** What a verification proves: a six-digit code, or a passkey assertion (the browser's answer, as sent) at this site. */
export type VerifyProof = { code: string } | { passkey: { response: unknown; site: WebAuthnSite } };

/**
 * The one verification path (PADR-091; also sign-in, M10-04b, and the other step-up actions): checks a code against the
 * person's ACTIVE authenticator apps, or a passkey assertion against the challenge THIS session opened and the person's
 * ACTIVE passkey (M10-04c); accepts it once (a guarded update: of two requests with one code or one challenge exactly
 * one wins) and stamps THIS session with the kind. It does not know why the caller asks. Blocked after 10 wrong attempts
 * in 15 minutes (codes and passkeys share the counter), before the proof is even looked at. A wrong proof is counted and
 * audited and RETURNED as `refused`.
 */
export async function verifySecondFactor(
  tx: TenantTx,
  keys: SecondFactorKeys,
  input: { identityId: string; sessionId: string; now: Date; actor: SecondFactorActor } & VerifyProof,
): Promise<VerifyResult> {
  const { identityId, now } = input;
  const attemptKey = secondFactorAttemptKey(keys.attemptKey, identityId);
  const blocked = await blockedFor(tx.db, attemptKey, now);
  if (blocked !== null) return { status: 'rate_limited', retryAfterSeconds: blocked };
  if ('passkey' in input) {
    const credentialId = await acceptPasskey(tx, input.passkey.site, input.passkey.response, input);
    if (credentialId !== null) {
      await stamp(tx, input.sessionId, now, 'passkey');
      await auditMfa(
        tx,
        input.actor,
        'second_factor.verified',
        { type: 'identity_credential', id: credentialId },
        { kind: 'passkey' },
      );
      return { status: 'verified' };
    }
    await countFailure(tx.db, attemptKey, now);
    await auditMfa(
      tx,
      input.actor,
      'second_factor.verify_failed',
      { type: 'identity', id: identityId },
      { kind: 'passkey' },
    );
    return { status: 'refused' };
  }

  const active = (await tx.db
    .selectFrom('iam.identity_credential')
    .select(CREDENTIAL_COLUMNS)
    .where('identity_id', '=', identityId)
    .where('status', '=', 'active')
    .orderBy('id')
    .execute()) as Credential[];
  for (const c of active) {
    const step = matchStep(keys, c, input.code, now);
    if (step === null) continue;
    if (!(await acceptStep(tx.db, identityId, c.id, step))) break; // the step was taken: a replay
    await stamp(tx, input.sessionId, now, 'totp');
    await auditMfa(tx, input.actor, 'second_factor.verified', { type: 'identity_credential', id: c.id });
    return { status: 'verified' };
  }
  await countFailure(tx.db, attemptKey, now);
  await auditMfa(tx, input.actor, 'second_factor.verify_failed', { type: 'identity', id: identityId });
  return { status: 'refused' };
}

/** Stamps THIS session as verified now, with the kind (read under the tenant's row level security). */
const stamp = (tx: TenantTx, sessionId: string, now: Date, kind: SecondFactorKind) =>
  tx.db
    .updateTable('iam.session')
    .set({ second_factor_verified_at: now, second_factor_kind: kind })
    .where('id', '=', sessionId)
    .where('ended_at', 'is', null)
    .execute();

// ---------- passkeys (M10-04c) ----------

/** How long a passkey challenge can be answered (the migration's CHECK caps it at 10 minutes). */
export const WEBAUTHN_CHALLENGE_TTL_MS = WEBAUTHN_TIMEOUT_MS;

type Purpose = 'register' | 'authenticate';

/** the uuid of an identity as the 16 bytes a WebAuthn user handle carries (opaque; never a name or an address) */
const userHandle = (identityId: string): Buffer => Buffer.from(identityId.replace(/-/g, ''), 'hex');

async function storeChallenge(
  tx: TenantTx,
  input: { identityId: string; sessionId: string; purpose: Purpose; now: Date },
): Promise<Buffer> {
  const challenge = newChallenge();
  await tx.db
    .insertInto('iam.webauthn_challenge')
    .values({
      id: uuidv7(),
      identity_id: input.identityId,
      session_id: input.sessionId,
      challenge,
      purpose: input.purpose,
      created_at: input.now,
      expires_at: new Date(input.now.getTime() + WEBAUTHN_CHALLENGE_TTL_MS),
    })
    .execute();
  return challenge;
}

/**
 * Consumes the challenge the browser signed, if it is THIS identity's and THIS session's, of this purpose, unused and
 * not expired at the platform clock: ONE guarded update, so of two concurrent verifies exactly one gets it (the other
 * waits on the row lock, then finds used_at set). Answers the challenge bytes, or null. An expired row is left unused.
 */
async function consumeChallenge(
  tx: TenantTx,
  input: { identityId: string; sessionId: string; purpose: Purpose; response: unknown; now: Date },
): Promise<Buffer | null> {
  const challenge = challengeOf(input.response);
  if (!challenge) return null;
  const row = await tx.db
    .updateTable('iam.webauthn_challenge')
    .set({ used_at: input.now })
    .where('identity_id', '=', input.identityId)
    .where('session_id', '=', input.sessionId)
    .where('purpose', '=', input.purpose)
    .where('challenge', '=', challenge)
    .where('used_at', 'is', null)
    .where('expires_at', '>', input.now)
    .returning('challenge')
    .executeTakeFirst();
  return row ? row.challenge : null;
}

const activePasskeys = (db: Tx, identityId: string) =>
  db
    .selectFrom('iam.identity_credential')
    .select(['id', 'credential_id', 'public_key', 'sign_count', 'transports'])
    .where('identity_id', '=', identityId)
    .where('kind', '=', 'passkey')
    .where('status', '=', 'active')
    .orderBy('id')
    .execute();

const descriptors = (rows: { credential_id: Buffer | null; transports: string[] | null }[]) =>
  rows
    .filter((r): r is typeof r & { credential_id: Buffer } => r.credential_id !== null)
    .map((r) => ({ id: r.credential_id, transports: r.transports ?? [] }));

export type PasskeyOptionsResult<T> =
  | { status: 'options'; options: T }
  | { status: 'second_factor_required' }
  | { status: 'limit_reached' }
  | { status: 'no_passkey' };

/**
 * The options for adding a passkey, with a new challenge bound to this session. The same gate as a TOTP enrolment: with
 * an active credential already (of either kind) this session needs a fresh verification; at the cap it is refused. The
 * verify step checks both again under a lock.
 */
export async function beginPasskeyRegistration(
  tx: TenantTx,
  site: WebAuthnSite,
  input: { identityId: string; sessionId: string; now: Date },
): Promise<PasskeyOptionsResult<Awaited<ReturnType<typeof registrationOptions>>>> {
  const { identityId, now } = input;
  const active = await activeCount(tx.db, identityId);
  if (active > 0 && !(await requireFreshSecondFactor(tx, { identityId, sessionId: input.sessionId, now })))
    return { status: 'second_factor_required' };
  if (active >= MAX_ACTIVE_CREDENTIALS) return { status: 'limit_reached' };
  const challenge = await storeChallenge(tx, { ...input, purpose: 'register' });
  const options = await registrationOptions(site, {
    challenge,
    userId: userHandle(identityId),
    exclude: descriptors(await activePasskeys(tx.db, identityId)),
  });
  return { status: 'options', options };
}

export type PasskeyRegisterResult =
  | { status: 'registered'; id: string }
  | { status: 'refused' }
  | { status: 'second_factor_required' }
  | { status: 'limit_reached' };

/**
 * Finishes adding a passkey: consumes this session's register challenge (once, unexpired), verifies the attestation at
 * this site, then, holding the person's active credentials locked and counting again with a new statement (so two
 * registrations racing for the last place take turns and the second sees the first), applies the freshness and cap
 * rules and stores the passkey ACTIVE. A credential id already on file (this person's or anyone's) is refused, never
 * moved. A refusal is RETURNED, so the consumed challenge stays consumed. Not counted as a wrong attempt: an attestation
 * proves no secret, so there is nothing to guess.
 */
export async function finishPasskeyRegistration(
  tx: TenantTx,
  site: WebAuthnSite,
  input: { identityId: string; sessionId: string; response: unknown; now: Date; actor: SecondFactorActor },
): Promise<PasskeyRegisterResult> {
  const { identityId, now } = input;
  const challenge = await consumeChallenge(tx, { ...input, purpose: 'register' });
  if (!challenge) return { status: 'refused' };
  const passkey = await verifyRegistration(site, input.response, challenge);
  if (!passkey) return { status: 'refused' };

  await tx.db
    .selectFrom('iam.identity_credential')
    .select('id')
    .where('identity_id', '=', identityId)
    .where('status', 'in', ['pending', 'active'])
    .orderBy('id')
    .forUpdate()
    .execute();
  const active = await activeCount(tx.db, identityId);
  if (active > 0 && !(await requireFreshSecondFactor(tx, { identityId, sessionId: input.sessionId, now })))
    return { status: 'second_factor_required' };
  if (active >= MAX_ACTIVE_CREDENTIALS) return { status: 'limit_reached' };

  const id = uuidv7();
  const stored = await tx.db
    .insertInto('iam.identity_credential')
    .values({
      id,
      identity_id: identityId,
      kind: 'passkey',
      status: 'active',
      secret_ciphertext: null,
      credential_id: passkey.credentialId,
      public_key: passkey.publicKey,
      sign_count: passkey.signCount,
      transports: passkey.transports,
      aaguid: passkey.aaguid,
      created_at: now,
      confirmed_at: now,
    })
    .onConflict((oc) => oc.column('credential_id').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!stored) return { status: 'refused' };
  await auditMfa(
    tx,
    input.actor,
    'second_factor.enrollment_confirmed',
    { type: 'identity_credential', id },
    { kind: 'passkey' },
  );
  return { status: 'registered', id };
}

/** The options for a passkey verification, with a new challenge bound to this session; `no_passkey` without one. */
export async function beginPasskeyAuthentication(
  tx: TenantTx,
  site: WebAuthnSite,
  input: { identityId: string; sessionId: string; now: Date },
): Promise<PasskeyOptionsResult<Awaited<ReturnType<typeof authenticationOptions>>>> {
  const allow = descriptors(await activePasskeys(tx.db, input.identityId));
  if (allow.length === 0) return { status: 'no_passkey' };
  const challenge = await storeChallenge(tx, { ...input, purpose: 'authenticate' });
  return { status: 'options', options: await authenticationOptions(site, { challenge, allow }) };
}

/**
 * The passkey half of verifySecondFactor: consumes this session's authenticate challenge, finds the person's ACTIVE
 * passkey by the answered credential id, checks the signature at this site, and moves the stored counter (refused only
 * when the new count is LOWER; a guarded update, so a concurrent higher count or a revocation in between refuses). The
 * credential's row id when accepted, else null.
 */
async function acceptPasskey(
  tx: TenantTx,
  site: WebAuthnSite,
  response: unknown,
  input: { identityId: string; sessionId: string; now: Date },
): Promise<string | null> {
  const { identityId } = input;
  const challenge = await consumeChallenge(tx, { ...input, purpose: 'authenticate', response });
  if (!challenge) return null;
  const credentialId = credentialIdOf(response);
  if (!credentialId) return null;
  const c = await tx.db
    .selectFrom('iam.identity_credential')
    .select(['id', 'public_key', 'sign_count'])
    .where('identity_id', '=', identityId)
    .where('kind', '=', 'passkey')
    .where('status', '=', 'active')
    .where('credential_id', '=', credentialId)
    .executeTakeFirst();
  if (!c?.public_key || c.sign_count === null) return null;
  const out = await verifyAssertion(site, response, challenge, { id: credentialId, publicKey: c.public_key });
  if (!out || out.signCount < Number(c.sign_count)) return null;
  const moved = await tx.db
    .updateTable('iam.identity_credential')
    .set({ sign_count: out.signCount })
    .where('id', '=', c.id)
    .where('identity_id', '=', identityId)
    .where('status', '=', 'active')
    .where('sign_count', '<=', String(out.signCount))
    .executeTakeFirst();
  return moved.numUpdatedRows === 1n ? c.id : null;
}

// ---------- operator reset (PADR-091 point 6) ----------

/** The reset was refused before anything changed. The message names the rule, never a person. */
export class SecondFactorResetRefused extends Error {}

export interface ResetResult {
  credentialsRevoked: number;
  /** every tenant where the person has a Membership: sessions ended and one audit row written */
  tenants: { tenantId: string; membershipId: string; sessionsEnded: number }[];
  /**
   * tenants whose transaction failed: the person may still have live (e-mail-only) sessions there, which could enrol a
   * new "first" factor. The tool exits non-zero and names them; running it again is safe and finishes them.
   */
  failedTenantIds: string[];
}

/**
 * The operator's recovery for a lost second factor (tools/ops/reset-second-factor.ts): revokes EVERY credential of the
 * target (reason `reset_by_operator`, never deleted), then ends the target's live sessions in every tenant it belongs
 * to and writes one audit row there (operator id, ticket, reason). The tenants are the union of iam.identity_tenant and
 * every tenant not deleted (any state, so a provisioning or offboarding tenant is not skipped). Every production path
 * writes the link (invites and create-tenant's e-mail admin go through ensureIdentity); the scan also reaches an older
 * issuer/subject first admin (provisionTenant's `firstAdmin`, used by tests), which has no link. Each is
 * entered with withTenant (no BYPASSRLS) and skipped when the person has no Membership there. Refuses (throws, nothing
 * changed) an empty operator-issuer list (CRM_OPERATOR_ISSUERS not set; checked first), an operator that is not on the
 * allow-list, a self-reset, and malformed input. Opens its own
 * transactions: call it outside any other.
 */
export async function resetSecondFactor(
  db: Database,
  input: {
    targetIdentityId: string;
    operatorIdentityId: string;
    ticketCode: string;
    reasonCode: string;
    now: Date;
    correlationId?: string;
    operatorIssuers?: readonly string[];
  },
): Promise<ResetResult> {
  const { targetIdentityId: target, operatorIdentityId: operator, now } = input;
  const allowed = input.operatorIssuers ?? operatorIssuers();
  if (!isUuid(target)) throw new SecondFactorResetRefused('--target must be an identity uuid');
  if (!isUuid(operator)) throw new SecondFactorResetRefused('--operator must be an identity uuid');
  if (!TICKET.test(input.ticketCode))
    throw new SecondFactorResetRefused('the ticket must look like OPS-1234');
  if (!REASON.test(input.reasonCode))
    throw new SecondFactorResetRefused('the reason must be a short lower-case code');
  if (target === operator)
    throw new SecondFactorResetRefused('an operator cannot reset their own second factor');
  const correlationId = input.correlationId ?? uuidv7();

  const { revoked, linked } = await db.withPlatform(async ({ db: tx }) => {
    const people = await tx
      .selectFrom('iam.identity')
      .select(['id', 'issuer'])
      .where('id', 'in', [target, operator])
      .execute();
    // an https-listed issuer, or an active console operator (crm-ops, M17-03, PADR-102 point 12)
    if (!(await isPlatformOperator(tx, operator, allowed)))
      throw new SecondFactorResetRefused(
        allowed.length === 0
          ? 'CRM_OPERATOR_ISSUERS is not set and the operator is not an active console operator'
          : 'the operator is not a platform operator',
      );
    if (!people.some((p) => p.id === target)) throw new SecondFactorResetRefused('no such target identity');
    const r = await tx
      .updateTable('iam.identity_credential')
      .set({ status: 'revoked', revoked_at: now, revoked_reason: 'reset_by_operator' })
      .where('identity_id', '=', target)
      .where('status', 'in', ['pending', 'active'])
      .executeTakeFirst();
    // M17-03 (PADR-102 point 5): a reset authenticator ends that operator's console sessions at once (a crm-ops identity has
    // its operator row; any other identity matches none)
    await tx
      .updateTable('platform.operator_session')
      .set({ ended_at: now, end_reason: 'factor_reset' })
      .where(
        'operator_id',
        'in',
        tx.selectFrom('platform.operator').select('id').where('identity_id', '=', target),
      )
      .where('ended_at', 'is', null)
      .execute();
    const links = await tx
      .selectFrom('iam.identity_tenant')
      .select('sign_in_tenant')
      .where('identity_id', '=', target)
      .execute();
    return { revoked: Number(r.numUpdatedRows), linked: links.map((l) => l.sign_in_tenant) };
  });

  // every tenant but a deleted one: a provisioning or offboarding tenant can still hold a live session of the person
  const tenantIds = [...new Set([...linked, ...(await existingTenantIds(db))])].sort();
  const tenants: ResetResult['tenants'] = [];
  const failedTenantIds: string[] = [];
  for (const tenantId of tenantIds) {
    // one tenant failing does not stop the others; the caller reports it and a re-run is safe (revoking is already
    // done, ending sessions and the audit row are written again only where the person still has live sessions)
    let done: ResetResult['tenants'][number] | null;
    try {
      done = await db.withTenant(tenantId, async (tx) => {
        const m = await tx.db
          .selectFrom('iam.membership')
          .select('id')
          .where('identity_id', '=', target)
          .executeTakeFirst();
        if (!m) return null;
        const sessionsEnded = await endIdentitySessions(tx, target, now);
        await audit(tx, {
          actorType: 'operator',
          actorId: operator,
          action: 'second_factor.reset_by_operator',
          entityType: 'identity',
          entityId: target,
          correlationId,
          data: {
            operator_identity_id: operator,
            ticket_code: input.ticketCode,
            reason_code: input.reasonCode,
            credentials_revoked: revoked,
            sessions_ended: sessionsEnded,
          },
        });
        return { tenantId, membershipId: m.id, sessionsEnded };
      });
    } catch {
      failedTenantIds.push(tenantId);
      continue;
    }
    if (done) tenants.push(done);
  }
  return { credentialsRevoked: revoked, tenants, failedTenantIds };
}
