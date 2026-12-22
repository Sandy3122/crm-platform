// The e-mail one-time code machinery shared by sign-in (index.ts) and self-serve signup (signup.ts), so there is one
// scheme, not two (M11-15 plan amendment 1): the code, its keyed hashes, the iam.login_attempt counters, the housekeeping
// and the check of a presented code against the newest challenge of its purpose. Platform-internal: the identity
// component's own files import it; nothing outside src/platform/identity does.
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import type { TenantTx } from '../db/index.ts';

/** the transaction-scoped query builder of a platform transaction */
export type PlatformDb = TenantTx['db'];

export const CODE_TTL_MS = 10 * 60_000;
export const MAX_WRONG_ATTEMPTS = 5;
export const LIMIT_WINDOW_MS = 15 * 60_000;
/** how long attempts and challenges are kept; longer than any window or code lifetime */
export const RETENTION_MS = 24 * 3_600_000;
/**
 * M11-15: a signup challenge that made a tenant is kept two days, not one: the daily signup cap counts those rows for
 * the whole UTC day, and a code claimed just after midnight may have been issued just before it.
 */
export const SIGNUP_MADE_RETENTION_MS = 48 * 3_600_000;
export const LIMITS = {
  requestPerAccount: 5,
  requestPerSource: 20,
  verifyFailedPerAccount: 10,
  verifyFailedPerSource: 30,
} as const;

export type CodePurpose = 'sign_in' | 'signup';

export interface HmacKeys {
  hmacKey: Buffer;
}

export const mac = (keys: HmacKeys, label: string, value: string): Buffer =>
  createHmac('sha256', keys.hmacKey).update(`${label}:${value}`).digest();

/** the stored lookup hash of a (normalised) address: the same for every purpose, so one index serves both */
export const emailHash = (keys: HmacKeys, email: string) => mac(keys, 'email', email);
export const codeHash = (keys: HmacKeys, emailH: Buffer, code: string) =>
  mac(keys, 'code', `${emailH.toString('hex')}:${code}`);

/**
 * The iam.login_attempt keys of an address and a client address for one purpose. Sign-in keeps its original HMAC domains
 * (rows already counted stay counted); signup has its own, so a person's sign-in tries and signup tries never mix.
 */
export function attemptKeys(
  keys: HmacKeys,
  purpose: CodePurpose,
  email: string,
  source: string,
): { account: Buffer; source: Buffer } {
  const prefix = purpose === 'sign_in' ? '' : 'signup_';
  return { account: mac(keys, `${prefix}email`, email), source: mac(keys, `${prefix}source`, source) };
}

/** 6 digits from a CSPRNG */
export const newCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');

type AttemptKind = 'request' | 'verify_failed';

/** How many attempts of a kind a key has inside the window, and the oldest of them (for Retry-After). */
export async function recent(
  tx: PlatformDb,
  kind: AttemptKind,
  scope: 'account' | 'source',
  key: Buffer,
  since: Date,
): Promise<{ n: number; oldest: Date | null }> {
  const r = await tx
    .selectFrom('iam.login_attempt')
    .select((eb) => [eb.fn.countAll<string>().as('n'), eb.fn.min('at').as('oldest')])
    .where('kind', '=', kind)
    .where('scope', '=', scope)
    .where('key_hash', '=', key)
    .where('at', '>', since)
    .executeTakeFirstOrThrow();
  return { n: Number(r.n), oldest: r.oldest === null ? null : new Date(r.oldest) };
}

/**
 * When the account or source key has reached its limit for this kind inside the window: the seconds until the oldest
 * counted attempt leaves the window (at least 1). Null when neither has.
 */
export async function limitedFor(
  tx: PlatformDb,
  kind: AttemptKind,
  key: { account: Buffer; source: Buffer },
  now: Date,
): Promise<number | null> {
  const since = new Date(now.getTime() - LIMIT_WINDOW_MS);
  const [perAccount, perSource] =
    kind === 'request'
      ? [LIMITS.requestPerAccount, LIMITS.requestPerSource]
      : [LIMITS.verifyFailedPerAccount, LIMITS.verifyFailedPerSource];
  const acct = await recent(tx, kind, 'account', key.account, since);
  const src = await recent(tx, kind, 'source', key.source, since);
  const blocked = (acct.n >= perAccount ? acct.oldest : null) ?? (src.n >= perSource ? src.oldest : null);
  if (!blocked) return null;
  const free = blocked.getTime() + LIMIT_WINDOW_MS;
  return Math.max(1, Math.ceil((free - now.getTime()) / 1000));
}

/** One attempt counted against both keys. */
export async function recordAttempt(
  tx: PlatformDb,
  kind: AttemptKind,
  key: { account: Buffer; source: Buffer },
  now: Date,
): Promise<void> {
  await tx
    .insertInto('iam.login_attempt')
    .values([
      { kind, scope: 'account', key_hash: key.account, at: now },
      { kind, scope: 'source', key_hash: key.source, at: now },
    ])
    .execute();
}

/**
 * Bounded housekeeping on the way through: attempts and challenges older than a day are of no use to any rule, except a
 * signup challenge that made a tenant (kept two days for the daily cap). 200 rows of each per call.
 */
export async function sweepStale(tx: PlatformDb, now: Date): Promise<void> {
  const stale = new Date(now.getTime() - RETENTION_MS);
  const madeStale = new Date(now.getTime() - SIGNUP_MADE_RETENTION_MS);
  await tx
    .deleteFrom('iam.login_attempt')
    .where('id', 'in', tx.selectFrom('iam.login_attempt').select('id').where('at', '<', stale).limit(200))
    .execute();
  await tx
    .deleteFrom('iam.login_challenge')
    .where(
      'id',
      'in',
      tx
        .selectFrom('iam.login_challenge')
        .select('id')
        .where('created_at', '<', stale)
        .where((eb) => eb.or([eb('signup_tenant_id', 'is', null), eb('created_at', '<', madeStale)]))
        .limit(200),
    )
    .execute();
}

export interface CheckedChallenge {
  id: string;
  identityId: string | null;
}

const ZERO = Buffer.alloc(32);

/**
 * Checks a presented code against the NEWEST challenge of its purpose for the address (a newer code voids the older
 * ones), locking that row so concurrent checks queue. Live = not used, not expired, fewer than 5 wrong tries; the compare
 * is constant-time and runs even when there is no challenge. A wrong code is counted on the challenge (only when it is
 * still unused) and every refusal as a verify_failed attempt. Returns the challenge when the code is right and live; the
 * caller then uses it up in the same transaction (`consumed_at is null` in its update), so only one caller ever wins.
 */
export async function checkCode(
  tx: PlatformDb,
  input: {
    purpose: CodePurpose;
    emailH: Buffer;
    supplied: Buffer;
    attempts: { account: Buffer; source: Buffer };
    now: Date;
  },
): Promise<CheckedChallenge | null> {
  const { now } = input;
  const challenge = await tx
    .selectFrom('iam.login_challenge')
    .select(['id', 'identity_id', 'code_hash', 'consumed_at', 'expires_at', 'wrong_attempts'])
    .where('email_hash', '=', input.emailH)
    .where('purpose', '=', input.purpose)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst();
  const live =
    challenge !== undefined &&
    challenge.consumed_at === null &&
    new Date(challenge.expires_at).getTime() > now.getTime() &&
    challenge.wrong_attempts < MAX_WRONG_ATTEMPTS;
  const equal = timingSafeEqual(input.supplied, challenge?.code_hash ?? ZERO);
  if (live && equal) return { id: challenge.id, identityId: challenge.identity_id };
  await refuseCode(tx, { challenge, equal, attempts: input.attempts, now });
  return null;
}

/** The bookkeeping of a refused code (see checkCode); also used when a later check refuses a right code. */
export async function refuseCode(
  tx: PlatformDb,
  input: {
    challenge: { id: string; consumed_at: unknown } | undefined;
    equal: boolean;
    attempts: { account: Buffer; source: Buffer };
    now: Date;
  },
): Promise<void> {
  const { challenge } = input;
  if (challenge && challenge.consumed_at === null && !input.equal) {
    await tx
      .updateTable('iam.login_challenge')
      .set((eb) => ({ wrong_attempts: eb('wrong_attempts', '+', 1) }))
      .where('id', '=', challenge.id)
      .execute();
  }
  await recordAttempt(tx, 'verify_failed', input.attempts, input.now);
}
