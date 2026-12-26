// Creating and ending staff sessions (PADR-039). A session is server-side, opaque and bound to one tenant:
// the cookie is "s1.<tenant_id>.<secret>", the database keeps only the hash of the secret. Roles and
// permissions are never stored in it; the Membership is read on every request (see auth.ts).
import { randomBytes } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { csrfToken, hashSecret, SESSION_COOKIE, SESSION_OVERALL_MS } from './auth.ts';

export interface NewSession {
  cookie: string;
  expiresAt: Date;
  /** sent in the response body for the client to echo in X-CSRF-Token; derived, never stored */
  csrfToken: string;
}

/**
 * The identity's usable Membership in this tenant (active, not removed, not expired), or null. The one rule for it.
 * M17-15 (PADR-102): a person whose sign-in an operator blocked (iam.identity.sign_in_blocked_at, global) has none in any
 * tenant, so no sign-in path makes a session for them.
 */
export async function activeMembership(
  tx: TenantTx,
  identityId: string,
  now: Date,
): Promise<{ id: string } | null> {
  const m = await tx.db
    .selectFrom('iam.membership as m')
    .innerJoin('iam.identity as i', 'i.id', 'm.identity_id')
    .select(['m.id', 'm.expires_at'])
    .where('m.identity_id', '=', identityId)
    .where('m.status', '=', 'active')
    .where('m.removed_at', 'is', null)
    .where('i.sign_in_blocked_at', 'is', null)
    .executeTakeFirst();
  if (!m || (m.expires_at !== null && new Date(m.expires_at).getTime() <= now.getTime())) return null;
  return { id: m.id };
}

async function tenantIsActive(tx: TenantTx): Promise<boolean> {
  const tenant = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
  return tenant?.state === 'active';
}

/**
 * May this Membership get a session now? An active tenant: yes. A suspended or offboarding one (M11-07, M11-14,
 * PADR-031): only when the caller's rule admits it (the pipeline's `admitsWhileSuspended`: admin-tier only; afterwards
 * read-only, or the export routes only while offboarding). Else no.
 */
async function tenantAdmits(
  tx: TenantTx,
  membershipId: string,
  admitsWhileSuspended: ((tx: TenantTx, membershipId: string) => Promise<boolean>) | undefined,
): Promise<boolean> {
  const tenant = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
  if (tenant?.state === 'active') return true;
  // M11-14: an offboarding tenant's admin signs in the same way, to take the export out (then only the export routes)
  return (tenant?.state === 'suspended' || tenant?.state === 'offboarding') &&
    admitsWhileSuspended !== undefined
    ? admitsWhileSuspended(tx, membershipId)
    : false;
}

/**
 * The tenants to try for this person, in a fixed order. `iam.identity_tenant` is only an index: authority is the
 * Membership under each tenant's own row-level security and the tenant being active, which the caller checks INSIDE that
 * tenant's transaction with `usableMembership` (as at sign-in and on every request). A stale row grants nothing.
 */
export async function tenantsToTry(db: Database, identityId: string): Promise<string[]> {
  const tried = await db.withPlatform(async ({ db: tx }) =>
    tx
      .selectFrom('iam.identity_tenant')
      .select('sign_in_tenant')
      .where('identity_id', '=', identityId)
      .orderBy('sign_in_tenant')
      .execute(),
  );
  return tried.map((r) => r.sign_in_tenant);
}

/** The person's usable Membership in this tenant right now (and the tenant active), or null. One snapshot, one rule. */
export async function usableMembership(
  tx: TenantTx,
  identityId: string,
  now: Date,
): Promise<{ id: string } | null> {
  const m = await activeMembership(tx, identityId, now);
  return m && (await tenantIsActive(tx)) ? m : null;
}

/**
 * Binds a new session to the person's Membership in this tenant. Returns null when they have none that is
 * usable now: no session without a Membership, whatever the code check said.
 */
export async function createSession(
  tx: TenantTx,
  input: {
    identityId: string;
    now: Date;
    correlationId: string;
    method?: 'email_otp' | 'email_link';
    /** M11-07: sign-in passes the pipeline's rule, so a tenant admin can still sign in to a suspended tenant */
    admitsWhileSuspended?: ((tx: TenantTx, membershipId: string) => Promise<boolean>) | undefined;
  },
): Promise<NewSession | null> {
  const m = await activeMembership(tx, input.identityId, input.now);
  if (!m) return null;
  if (!(await tenantAdmits(tx, m.id, input.admitsWhileSuspended))) return null;

  const secret = randomBytes(32).toString('base64url');
  const session = await tx.db
    .insertInto('iam.session')
    .values({
      token_hash: hashSecret(secret),
      membership_id: m.id,
      authenticated_at: input.now,
      last_seen_at: input.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await audit(tx, {
    actorType: 'membership',
    actorId: m.id,
    action: 'auth.session_created',
    entityType: 'session',
    entityId: session.id,
    correlationId: input.correlationId,
    data: { method: input.method ?? 'email_otp' },
  });
  return {
    cookie: `s1.${tx.tenantId}.${secret}`,
    expiresAt: new Date(input.now.getTime() + SESSION_OVERALL_MS),
    csrfToken: csrfToken(secret),
  };
}

export async function endSession(
  tx: TenantTx,
  input: {
    sessionId: string;
    membershipId: string;
    reason: 'logout' | 'switched';
    now: Date;
    correlationId: string;
  },
): Promise<void> {
  await tx.db
    .updateTable('iam.session')
    .set({ ended_at: input.now, end_reason: input.reason })
    .where('id', '=', input.sessionId)
    .where('ended_at', 'is', null)
    .execute();
  await audit(tx, {
    actorType: 'membership',
    actorId: input.membershipId,
    action: input.reason === 'logout' ? 'auth.session_ended' : 'auth.session_switched',
    entityType: 'session',
    entityId: input.sessionId,
    correlationId: input.correlationId,
  });
}

const ATTRS = 'Path=/; HttpOnly; Secure; SameSite=Lax';
export const sessionCookie = (value: string): string =>
  `${SESSION_COOKIE}=${value}; ${ATTRS}; Max-Age=${SESSION_OVERALL_MS / 1000}`;
export const clearedSessionCookie = (): string => `${SESSION_COOKIE}=; ${ATTRS}; Max-Age=0`;
