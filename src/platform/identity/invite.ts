// Staff invites (PADR-039, 071; M1-16, closes A2 C3). An admin invites a person by e-mail: the platform creates
// (or reuses) the global identity and the Membership, and mails a single-use link. Opening the link signs the
// person in. The link is "i1.<tenant_id>.<secret>" and travels in the URL fragment, so it never reaches a server
// log; it holds no e-mail address. Only a SHA-256 hash of the secret is stored, as for sessions; the 256-bit random secret needs no key.
//
// Link rules: single use, expires after INVITE_TTL_MS, a new invite for the same Membership voids the earlier
// one, and redeeming re-checks the Membership with the same check background jobs use (isMembershipActive), so a
// link used after the Membership was removed is refused. Every refusal looks the same to the caller.
import { createHash, randomBytes } from 'node:crypto';
import { audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import { isUuid } from '../ids.ts';
import { type Mailer, mailErrorCode } from '../mail/index.ts';
import { TENANT_ADMIN_ROLE } from '../policy/admin-role.ts';
import {
  ensureIdentity,
  type IdentityKeys,
  isMembershipActive,
  joinTenant,
  normalizeEmail,
  staffSignInEmails,
} from './index.ts';
import { takeStaffSeat } from './seats.ts';

export const INVITE_TTL_MS = 7 * 24 * 3_600_000;
const LINK = /^i1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

const hash = (secret: string): Buffer => createHash('sha256').update(`invite:${secret}`).digest();

export interface InviteDeps {
  db: Database;
  clock: Clock;
  mailer: Mailer;
  keys: IdentityKeys;
  /** where the staff client runs, e.g. https://app.example.com; the link is `${appOrigin}/invite#<token>` */
  appOrigin: string;
  /** called with the sender's error code (mailErrorCode) when an invite mail could not be sent; never the address */
  onMailFailure?: (mailCode: string) => void;
}

export interface InviteService {
  /**
   * Invites a person into the tenant. The answer is the same whether or not the address already has an
   * identity (in this or another tenant): only the tenant's own Membership id comes back.
   */
  invite(input: {
    tenantId: string;
    email: string;
    /** the inviting staff Membership; null when our team sends it from the operator console (M17-07): see `operator` */
    invitedBy: string | null;
    /** M17-07: the operator console's sender (operator id and ticket, short codes) for the audit row of an invite with no Membership */
    operator?: { operator: string; ticket: string };
    correlationId: string;
  }): Promise<{ membershipId: string }>;
  /**
   * The sign-in address of each given staff Membership of the tenant (null when none is on file), read with the
   * same keys the invites were written with. For a response body only; see staffSignInEmails.
   */
  signInEmails(tenantId: string, membershipIds: readonly string[]): Promise<Map<string, string | null>>;
}

export function createInviteService(deps: InviteDeps): InviteService {
  const { db, clock, mailer, keys } = deps;
  const origin = new URL(deps.appOrigin).origin;
  return {
    signInEmails: (tenantId, membershipIds) => staffSignInEmails(db, keys, tenantId, membershipIds),
    async invite({ tenantId, email: raw, invitedBy, operator, correlationId }) {
      const email = normalizeEmail(raw);
      const identityId = await ensureIdentity(db, keys, { tenantId, email });
      const secret = randomBytes(32).toString('base64url');
      const now = clock.now();
      // One tenant transaction: the Membership, the link and the audit row commit together. joinTenant holds
      // the Membership row lock, so two invites at once run one after the other and only the newest link works.
      const membershipId = await db.withTenant(tenantId, async (tx) => {
        const { membershipId, outcome } = await joinTenant(tx, identityId);
        // PADR-097: a new or reactivated Membership takes a seat; inviting someone who already has one does not
        if (outcome !== 'existing') await takeStaffSeat(tx, now, membershipId);
        await tx.db
          .updateTable('iam.membership_invite')
          .set({ voided_at: now })
          .where('membership_id', '=', membershipId)
          .where('used_at', 'is', null)
          .where('voided_at', 'is', null)
          .execute();
        const row = await tx.db
          .insertInto('iam.membership_invite')
          .values({
            membership_id: membershipId,
            token_hash: hash(secret),
            invited_by: invitedBy,
            created_at: now,
            expires_at: new Date(now.getTime() + INVITE_TTL_MS),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await audit(tx, {
          actorType: invitedBy ? 'membership' : 'operator',
          actorId: invitedBy ?? operator?.operator ?? null,
          action: 'membership.invited',
          entityType: 'membership',
          entityId: membershipId,
          correlationId,
          data: {
            invite_id: row.id,
            outcome,
            ...(invitedBy ? {} : { operator: operator?.operator ?? null, ticket: operator?.ticket ?? null }),
          },
        });
        return membershipId;
      });
      // After the commit: a slow or failing mail server must not hold the transaction or change the answer.
      const link = `${origin}/invite#i1.${tenantId}.${secret}`;
      // Promise.resolve().then: a mailer that throws at once is caught the same as one that rejects.
      void Promise.resolve()
        .then(() => mailer.sendInvite({ to: email, link, businessId: tenantId }))
        .catch((e) => deps.onMailFailure?.(mailErrorCode(e)));
      return { membershipId };
    },
  };
}

/**
 * The business's first admin, for the operator console's "send a new invite" (M17-07): the oldest active staff Membership
 * holding the system "Tenant admin" role, and whether an invite of theirs was ever used (then their own team invites from
 * here on). Read in the business's own tenant transaction. Ids only.
 */
export async function firstTenantAdmin(
  db: Database,
  tenantId: string,
): Promise<{ membershipId: string; accepted: boolean } | null> {
  return db.withTenant(tenantId, async (tx) => {
    const row = await tx.db
      .selectFrom('iam.role_assignment as a')
      .innerJoin('iam.role as r', 'r.id', 'a.role_id')
      .innerJoin('iam.membership as m', 'm.id', 'a.membership_id')
      .select(['m.id'])
      .where('r.name', '=', TENANT_ADMIN_ROLE)
      .where('r.is_system', '=', true)
      .where('m.status', '=', 'active')
      .where('m.kind', '=', 'staff')
      .orderBy('m.created_at')
      .orderBy('m.id')
      .limit(1)
      .executeTakeFirst();
    if (!row) return null;
    const used = await tx.db
      .selectFrom('iam.membership_invite')
      .select('id')
      .where('membership_id', '=', row.id)
      .where('used_at', 'is not', null)
      .executeTakeFirst();
    return { membershipId: row.id, accepted: used !== undefined };
  });
}

/** The tenant a link points at, or null for anything that is not an invite link (checked before any query). */
export function inviteTenant(token: string): string | null {
  const m = LINK.exec(token);
  return m?.[1] && isUuid(m[1]) ? m[1] : null;
}

/**
 * Uses a link inside the tenant transaction its tenant part selects. Returns the identity to sign in, or null
 * when the link is unknown, used, voided, expired or its Membership is no longer active. Marks it used.
 */
export async function redeemInvite(
  tx: TenantTx,
  input: { token: string; now: Date; correlationId: string },
): Promise<{ identityId: string; membershipId: string } | null> {
  const m = LINK.exec(input.token);
  if (!m?.[2] || m[1] !== tx.tenantId) return null;
  const invite = await tx.db
    .selectFrom('iam.membership_invite')
    .select(['id', 'membership_id', 'expires_at', 'used_at', 'voided_at'])
    .where('token_hash', '=', hash(m[2]))
    .forUpdate()
    .executeTakeFirst();
  if (
    !invite ||
    invite.used_at !== null ||
    invite.voided_at !== null ||
    new Date(invite.expires_at).getTime() <= input.now.getTime() ||
    !(await isMembershipActive(tx, invite.membership_id, input.now))
  )
    return null;
  const used = await tx.db
    .updateTable('iam.membership_invite')
    .set({ used_at: input.now })
    .where('id', '=', invite.id)
    .where('used_at', 'is', null)
    .executeTakeFirst();
  if (used.numUpdatedRows !== 1n) return null;
  const member = await tx.db
    .selectFrom('iam.membership')
    .select('identity_id')
    .where('id', '=', invite.membership_id)
    .executeTakeFirstOrThrow();
  await audit(tx, {
    actorType: 'membership',
    actorId: invite.membership_id,
    action: 'membership.invite_accepted',
    entityType: 'membership',
    entityId: invite.membership_id,
    correlationId: input.correlationId,
    data: { invite_id: invite.id },
  });
  return { identityId: member.identity_id, membershipId: invite.membership_id };
}
