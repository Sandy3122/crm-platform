// Creating and ending staff sessions (PADR-039). A session is server-side, opaque and bound to one tenant:
// the cookie is "s1.<tenant_id>.<secret>", the database keeps only the hash of the secret. Roles and
// permissions are never stored in it; the Membership is read on every request (see auth.ts).
import { randomBytes } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { TenantTx } from '../db/index.ts';
import { csrfToken, hashSecret, SESSION_COOKIE, SESSION_OVERALL_MS } from './auth.ts';

export interface NewSession {
  cookie: string;
  expiresAt: Date;
  /** sent in the response body for the client to echo in X-CSRF-Token; derived, never stored */
  csrfToken: string;
}

/**
 * Binds a new session to the person's Membership in this tenant. Returns null when they have none that is
 * usable now: no session without a Membership, whatever the code check said.
 */
export async function createSession(
  tx: TenantTx,
  input: { identityId: string; now: Date; correlationId: string; method?: 'email_otp' | 'email_link' },
): Promise<NewSession | null> {
  const m = await tx.db
    .selectFrom('iam.membership')
    .select(['id', 'expires_at'])
    .where('identity_id', '=', input.identityId)
    .where('status', '=', 'active')
    .where('removed_at', 'is', null)
    .executeTakeFirst();
  if (!m || (m.expires_at !== null && new Date(m.expires_at).getTime() <= input.now.getTime())) return null;
  const tenant = await tx.db.selectFrom('platform.tenant').select('state').executeTakeFirst();
  if (tenant?.state !== 'active') return null;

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
