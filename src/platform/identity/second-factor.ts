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
import { existingTenantIds } from '../tenancy/index.ts';
import { endIdentitySessions, LIMIT_WINDOW_MS, LIMITS, secondFactorAttemptKey } from './index.ts';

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

type Credential = {
  id: string;
  status: 'pending' | 'active' | 'revoked';
  secret_ciphertext: Buffer;
  algorithm: TotpAlgorithm;
  digits: number;
  period_seconds: number;
  last_accepted_step: string;
  created_at: Date;
};

const CREDENTIAL_COLUMNS = [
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
  kind: 'totp';
  status: 'active';
  createdAt: Date;
  confirmedAt: Date;
}

/**
 * The identity's own active (confirmed) credentials, oldest first (id breaks a tie: uuidv7 is time-ordered). Pending and
 * revoked rows are left out; only the listed columns are read, so no secret material ever leaves this function.
 */
export async function listActiveCredentials(tx: TenantTx, identityId: string): Promise<CredentialSummary[]> {
  const rows = await tx.db
    .selectFrom('iam.identity_credential')
    .select(['id', 'created_at', 'confirmed_at'])
    .where('identity_id', '=', identityId)
    .where('kind', '=', 'totp')
    .where('status', '=', 'active')
    .where('confirmed_at', 'is not', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows.map((r) => ({
    id: r.id,
    kind: 'totp' as const,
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
async function blockedFor(db: Tx, key: Buffer, now: Date): Promise<number | null> {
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

const countFailure = (db: Tx, key: Buffer, now: Date) =>
  db
    .insertInto('iam.login_attempt')
    .values({ kind: 'verify_failed', scope: 'account', key_hash: key, at: now })
    .execute();

/** Opens a credential's secret; null when it does not open (another row's bytes, a changed byte, another key). */
function secretOf(keys: SecondFactorKeys, c: Pick<Credential, 'id' | 'secret_ciphertext'>): Buffer | null {
  try {
    return open(keys.sealKey, c.secret_ciphertext, c.id);
  } catch {
    return null;
  }
}

/** The step the code matched for this credential, or null. */
function matchStep(keys: SecondFactorKeys, c: Credential, code: string, now: Date): number | null {
  const secret = secretOf(keys, c);
  if (!secret) return null;
  return verifyCode(secret, code, Number(c.last_accepted_step), now, {
    digits: c.digits,
    periodSeconds: c.period_seconds,
    algorithm: c.algorithm,
  });
}

/** Moves the one-time-acceptance mark; false when another request already took this step (or a later one). */
async function acceptStep(db: Tx, identityId: string, credentialId: string, step: number): Promise<boolean> {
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

  const id = uuidv7();
  const secret = generateSecret();
  await tx.db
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
  await auditMfa(
    tx,
    input.actor,
    'second_factor.enrollment_begun',
    { type: 'identity_credential', id },
    {
      kind: 'totp',
    },
  );
  const b32 = base32Encode(secret);
  const label = encodeURIComponent(`${OTPAUTH_ISSUER}:account`);
  const otpauthUri =
    `otpauth://totp/${label}?secret=${b32}&issuer=${encodeURIComponent(OTPAUTH_ISSUER)}` +
    `&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`;
  return {
    status: 'begun',
    id,
    otpauthUri,
    secret: b32,
    expiresAt: new Date(now.getTime() + PENDING_CREDENTIAL_TTL_MS),
  };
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
  const active = rows.filter((r) => r.status === 'active').length;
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

/**
 * Revokes one of the person's own credentials (never deleted). ALWAYS needs a fresh verification on this session, even
 * for the only credential: removing it and enrolling again would otherwise bypass the first-enrolment rule.
 */
export async function removeTotpCredential(
  tx: TenantTx,
  input: { identityId: string; sessionId: string; credentialId: string; now: Date; actor: SecondFactorActor },
): Promise<RemoveResult> {
  const { identityId, credentialId, now } = input;
  if (!isUuid(credentialId)) return { status: 'not_found' };
  const row = await tx.db
    .selectFrom('iam.identity_credential')
    .select('id')
    .where('id', '=', credentialId)
    .where('identity_id', '=', identityId)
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
  await auditMfa(tx, input.actor, 'second_factor.removed', { type: 'identity_credential', id: credentialId });
  return { status: 'removed' };
}

// ---------- verification ----------

export type VerifyResult =
  | { status: 'verified' }
  | { status: 'refused' }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/**
 * The one verification path (PADR-091; later also sign-in, M10-04b, and the other step-up actions): checks the code
 * against the person's ACTIVE credentials, takes its step once (a guarded update, so of two requests with one code
 * exactly one wins) and stamps THIS session. It does not know why the caller asks. Blocked after 10 wrong codes in 15
 * minutes, before the code is even looked at. A wrong code is counted and audited and RETURNED as `refused`.
 */
export async function verifySecondFactor(
  tx: TenantTx,
  keys: SecondFactorKeys,
  input: { identityId: string; sessionId: string; code: string; now: Date; actor: SecondFactorActor },
): Promise<VerifyResult> {
  const { identityId, now } = input;
  const attemptKey = secondFactorAttemptKey(keys.attemptKey, identityId);
  const blocked = await blockedFor(tx.db, attemptKey, now);
  if (blocked !== null) return { status: 'rate_limited', retryAfterSeconds: blocked };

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
    await tx.db
      .updateTable('iam.session')
      .set({ second_factor_verified_at: now, second_factor_kind: 'totp' })
      .where('id', '=', input.sessionId)
      .where('ended_at', 'is', null)
      .execute();
    await auditMfa(tx, input.actor, 'second_factor.verified', { type: 'identity_credential', id: c.id });
    return { status: 'verified' };
  }
  await countFailure(tx.db, attemptKey, now);
  await auditMfa(tx, input.actor, 'second_factor.verify_failed', { type: 'identity', id: identityId });
  return { status: 'refused' };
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
 * every tenant not deleted (any state, so a provisioning or offboarding tenant is not skipped), because a tenant's first admin made by createTenant has no iam.identity_tenant row; each is
 * entered with withTenant (no BYPASSRLS) and skipped when the person has no Membership there. Refuses (throws, nothing
 * changed) an operator that is not on the operator-issuer allow-list, a self-reset, and malformed input. Opens its own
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
  if (!isUuid(target)) throw new SecondFactorResetRefused('--target must be an identity uuid');
  if (!isUuid(operator)) throw new SecondFactorResetRefused('--operator must be an identity uuid');
  if (!TICKET.test(input.ticketCode))
    throw new SecondFactorResetRefused('the ticket must look like OPS-1234');
  if (!REASON.test(input.reasonCode))
    throw new SecondFactorResetRefused('the reason must be a short lower-case code');
  if (target === operator)
    throw new SecondFactorResetRefused('an operator cannot reset their own second factor');
  const allowed = input.operatorIssuers ?? operatorIssuers();
  const correlationId = input.correlationId ?? uuidv7();

  const { revoked, linked } = await db.withPlatform(async ({ db: tx }) => {
    const people = await tx
      .selectFrom('iam.identity')
      .select(['id', 'issuer'])
      .where('id', 'in', [target, operator])
      .execute();
    const op = people.find((p) => p.id === operator);
    if (!op || !allowed.includes(op.issuer))
      throw new SecondFactorResetRefused('the operator is not a platform operator');
    if (!people.some((p) => p.id === target)) throw new SecondFactorResetRefused('no such target identity');
    const r = await tx
      .updateTable('iam.identity_credential')
      .set({ status: 'revoked', revoked_at: now, revoked_reason: 'reset_by_operator' })
      .where('identity_id', '=', target)
      .where('status', 'in', ['pending', 'active'])
      .executeTakeFirst();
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
