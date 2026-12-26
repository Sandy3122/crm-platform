// Support access with the business's approval, from the operator console (M17-16, PADR-023 for the support role, PADR-102).
// The request is the SAME function the command calls (requestOperatorAccess, tools/ops/request-operator-access.ts): one
// pending request in the business and one row in the business's own audit log. The business's admin approves, denies or
// revokes it in the CRM as before. Once approved and live, "Open" mints a hand-off code for that grant (handoff.ts); nothing
// opens without the approval, and the access ends by itself at the grant's end (or at a revoke).
import type { Database } from '../db/index.ts';
import type { IdentityKeys } from '../identity/index.ts';
import { isUuid } from '../ids.ts';
import { type HandoffTarget, mintHandoff } from './handoff.ts';

/** how a request looks on the operator's side: codes, ids and times; `ended` = approved and past its end */
export type SupportGrantStatus = 'pending' | 'approved' | 'denied' | 'revoked' | 'ended';

export interface SupportGrant {
  id: string;
  status: SupportGrantStatus;
  /** asked by the operator looking at the list */
  mine: boolean;
  requestedMinutes: number;
  reasonCode: string;
  ticket: string;
  createdAt: string;
  decidedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** the list shows the newest requests up to this many */
export const SUPPORT_LIST_LIMIT = 100;

const iso = (d: Date | null) => (d === null ? null : new Date(d).toISOString());

/** The business's operator access requests, newest first, read under its row level security. */
export async function listSupportAccess(
  db: Database,
  input: { businessId: string; identityId: string; now: Date },
): Promise<SupportGrant[]> {
  const rows = await db.withTenant(input.businessId, (tx) =>
    tx.db
      .selectFrom('iam.operator_access_request')
      .select([
        'id',
        'status',
        'requested_by',
        'requested_minutes',
        'reason_code',
        'ticket_code',
        'created_at',
        'decided_at',
        'expires_at',
        'revoked_at',
      ])
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SUPPORT_LIST_LIMIT)
      .execute(),
  );
  const t = input.now.getTime();
  return rows.map((r) => ({
    id: r.id,
    status:
      r.status === 'approved' && r.expires_at !== null && new Date(r.expires_at).getTime() <= t
        ? 'ended'
        : r.status,
    mine: r.requested_by === input.identityId,
    requestedMinutes: r.requested_minutes,
    reasonCode: r.reason_code,
    ticket: r.ticket_code,
    createdAt: new Date(r.created_at).toISOString(),
    decidedAt: iso(r.decided_at),
    expiresAt: iso(r.expires_at),
    revokedAt: iso(r.revoked_at),
  }));
}

/** Why an Open was refused: no such request of mine in this business, or it is not approved and live. */
export class SupportOpenRefused extends Error {
  readonly code: 'not_found' | 'not_approved';
  constructor(code: 'not_found' | 'not_approved') {
    super(`support access cannot be opened: ${code}`);
    this.code = code;
  }
  /** the activity helper logs a thrown error with a refusalCode as 'refused' */
  get refusalCode(): string {
    return this.code;
  }
}

/**
 * Mints a hand-off code for one APPROVED, live grant that this operator asked for. The grant is read in the business (row
 * level security), the code is stored in a platform transaction after it; the exchange checks the grant again, so a revoke in
 * between still wins. Throws SupportOpenRefused; answers the code (60 seconds, single use).
 */
export async function openSupportAccess(
  db: Database,
  keys: Pick<IdentityKeys, 'hmacKey'>,
  input: { businessId: string; grantId: string; operatorId: string; identityId: string; now: Date },
): Promise<{ code: string; expiresAt: Date }> {
  if (!isUuid(input.grantId) || !isUuid(input.businessId)) throw new SupportOpenRefused('not_found');
  const grant = await db.withTenant(input.businessId, (tx) =>
    tx.db
      .selectFrom('iam.operator_access_request')
      .select(['status', 'requested_by', 'expires_at', 'membership_id'])
      .where('id', '=', input.grantId)
      .executeTakeFirst(),
  );
  if (!grant || grant.requested_by !== input.identityId) throw new SupportOpenRefused('not_found');
  if (
    grant.status !== 'approved' ||
    grant.membership_id === null ||
    grant.expires_at === null ||
    new Date(grant.expires_at).getTime() <= input.now.getTime()
  )
    throw new SupportOpenRefused('not_approved');
  const target: HandoffTarget = { kind: 'support', grantId: input.grantId };
  const membershipId = grant.membership_id;
  return db.withPlatform((tx) =>
    mintHandoff(tx, keys, {
      operatorId: input.operatorId,
      businessId: input.businessId,
      membershipId,
      target,
      now: input.now,
    }),
  );
}
