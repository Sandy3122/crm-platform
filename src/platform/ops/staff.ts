// M17-15 (PADR-102 points 6 and 8): People in the operator console. Our support finds a staff user of any business by their
// EXACT sign-in address (never a partial search, never a list to browse), sees which businesses they belong to and the
// names of their roles there, and helps them: sign them out everywhere, block or unblock their sign-in (the second-factor
// reset is the command's own function, resetSecondFactor). Each action writes a row in the business's own audit (so the
// business sees what was done to its staff, PADR-102 point 7) and, through the route, a row in our activity log.
//
// The address is looked up as the sign-in does (normalised, keyed hash of iam.identity_email): never stored, logged or
// answered by anything here. The view holds ids, the business's name and state, the Membership's state and role names only.
// A person is reached in every business through `withTenant` (row level security, no BYPASSRLS), the same way the
// second-factor reset does, but only in the person's own businesses: their iam.identity_tenant links (every way a staff
// member is made writes one: an invite and create-tenant's e-mail admin both go through ensureIdentity), kept to
// businesses that are not deleted. No business the person has no link to is opened.
import { audit } from '../audit/index.ts';
import type { Database, TenantTx } from '../db/index.ts';
import {
  endIdentitySessions,
  type IdentityKeys,
  identityIdByEmail,
  normalizeEmail,
  staffSignInEmails,
} from '../identity/index.ts';
import type { ResetResult } from '../identity/second-factor.ts';
import { isUuid } from '../ids.ts';
import type { Mailer } from '../mail/index.ts';
import { existingTenantIds } from '../tenancy/index.ts';
import { OPERATOR_ISSUER } from './operators.ts';

/** A lookup or an action on a staff user was refused before anything changed. `refusalCode` goes to the activity log. */
export class StaffRefused extends Error {
  readonly refusalCode: 'exact_email_required' | 'not_found';
  constructor(code: 'exact_email_required' | 'not_found') {
    super(code);
    this.refusalCode = code;
  }
}

/** Some businesses could not be reached (their transaction failed): the action is not complete; running it again is safe. */
export class StaffActionIncomplete extends Error {
  readonly failedBusinessIds: string[];
  constructor(failed: string[]) {
    super('the action did not reach every business');
    this.failedBusinessIds = failed;
  }
}

// wildcards and other search signs: an address with one of these is a search, not an address (the lookup is an exact keyed
// hash, so a pattern could never match anyway; refusing it says so instead of answering "not found")
const SEARCH_SIGNS = /[*%?\s]|\.\.|^@|@$/;

/**
 * The normalised address when `raw` is one whole address, else null (a partial address, a wildcard, a domain alone, a
 * name).
 */
export function exactAddress(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 254) return null;
  let email: string;
  try {
    email = normalizeEmail(raw);
  } catch {
    return null;
  }
  const at = email.indexOf('@');
  if (at < 1 || email.indexOf('@', at + 1) !== -1) return null;
  const domain = email.slice(at + 1);
  if (!domain.includes('.') || SEARCH_SIGNS.test(email)) return null;
  return email;
}

/**
 * The staff user who signs in with exactly this address: their identity id, or null (unknown). Refuses (StaffRefused
 * exact_email_required) anything that is not one whole address. An operator's own crm-ops identity is never found here
 * (it has no staff sign-in address; Our team manages operators).
 */
export async function findStaffUser(db: Database, keys: IdentityKeys, raw: unknown): Promise<string | null> {
  const email = exactAddress(raw);
  if (email === null) throw new StaffRefused('exact_email_required');
  return identityIdByEmail(db, keys, email);
}

/** How many staff lookups one operator may make in a window (PADR-102 point 8: a lookup is not a way to browse). */
export const LOOKUP_LIMIT = { count: 30, windowMinutes: 10 } as const;

/**
 * The seconds an operator must wait before another staff lookup, or null when one is allowed now. Counted from our own
 * activity log (every lookup writes an 'attempted' row first, this one included), so every API copy sees the same count
 * and nothing new is stored.
 */
export async function lookupWaitSeconds(db: Database, operatorId: string, now: Date): Promise<number | null> {
  const since = new Date(now.getTime() - LOOKUP_LIMIT.windowMinutes * 60_000);
  const rows = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('platform.operator_action')
      .select('at')
      .where('operator_id', '=', operatorId)
      .where('action', '=', 'staff.read')
      .where('result', '=', 'attempted')
      .where('at', '>', since)
      .orderBy('at', 'desc')
      .limit(LOOKUP_LIMIT.count + 1)
      .execute(),
  );
  if (rows.length <= LOOKUP_LIMIT.count) return null;
  // the oldest lookup inside the window leaves it at: its time + the window
  const oldest = rows[LOOKUP_LIMIT.count - 1] ?? rows[rows.length - 1];
  const freeAt = new Date(oldest?.at ?? now).getTime() + LOOKUP_LIMIT.windowMinutes * 60_000;
  return Math.max(1, Math.ceil((freeAt - now.getTime()) / 1000));
}

export interface StaffBusiness {
  businessId: string;
  businessName: string;
  businessState: string;
  /** the person's Membership there: active, removed, or expired (a temporary one past its end) */
  membership: 'active' | 'removed' | 'expired';
  /** the names of the roles the Membership holds there (none when removed) */
  roles: string[];
}

export interface StaffUserView {
  staffUserId: string;
  signInBlocked: boolean;
  businesses: StaffBusiness[];
}

async function staffIdentity(
  db: Database,
  identityId: string,
): Promise<{ blocked: boolean; links: string[] } | null> {
  if (!isUuid(identityId)) return null;
  return db.withPlatform(async ({ db: tx }) => {
    const who = await tx
      .selectFrom('iam.identity')
      .select(['issuer', 'sign_in_blocked_at'])
      .where('id', '=', identityId)
      .executeTakeFirst();
    if (!who || who.issuer === OPERATOR_ISSUER) return null;
    const links = await tx
      .selectFrom('iam.identity_tenant')
      .select('sign_in_tenant')
      .where('identity_id', '=', identityId)
      .execute();
    return { blocked: who.sign_in_blocked_at !== null, links: links.map((l) => l.sign_in_tenant) };
  });
}

/** The person's linked businesses that are not deleted (a deleted business is never opened). */
async function businessesToTry(db: Database, links: readonly string[]): Promise<string[]> {
  if (links.length === 0) return [];
  const existing = new Set(await existingTenantIds(db));
  return [...new Set(links)].filter((id) => existing.has(id)).sort();
}

/** One business could not be reached during an action: its id and a code only (the route logs it). */
export type BusinessFailed = (businessId: string, errorCode: string) => void;
const errorCodeOf = (e: unknown): string => {
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code.toLowerCase() : 'unknown';
};

/** The person's staff Membership in this business (any state), or undefined. */
const staffMembership = (tx: TenantTx, identityId: string) =>
  tx.db
    .selectFrom('iam.membership')
    .select(['id', 'status', 'removed_at', 'expires_at'])
    .where('identity_id', '=', identityId)
    .where('kind', '=', 'staff')
    .executeTakeFirst();

/**
 * What an operator sees of a staff user: the businesses where they have a staff Membership, with the role names, and whether
 * their sign-in is blocked. Null when the id is not a staff user (unknown, or an operator's own identity).
 */
export async function staffUserView(
  db: Database,
  identityId: string,
  now: Date,
): Promise<StaffUserView | null> {
  const who = await staffIdentity(db, identityId);
  if (!who) return null;
  const businesses: StaffBusiness[] = [];
  for (const tenantId of await businessesToTry(db, who.links)) {
    const found = await db.withTenant(tenantId, async (tx) => {
      const m = await staffMembership(tx, identityId);
      if (!m) return null;
      const tenant = await tx.db
        .selectFrom('platform.tenant')
        .select(['name', 'state'])
        .where('id', '=', tenantId)
        .executeTakeFirst();
      const roles = await tx.db
        .selectFrom('iam.role_assignment as a')
        .innerJoin('iam.role as r', 'r.id', 'a.role_id')
        .select('r.name')
        .distinct()
        .where('a.membership_id', '=', m.id)
        .orderBy('r.name')
        .execute();
      const membership: StaffBusiness['membership'] =
        m.status !== 'active' || m.removed_at !== null
          ? 'removed'
          : m.expires_at !== null && new Date(m.expires_at).getTime() <= now.getTime()
            ? 'expired'
            : 'active';
      return {
        businessId: tenantId,
        businessName: tenant?.name ?? '',
        businessState: tenant?.state ?? 'unknown',
        membership,
        roles: roles.map((r) => r.name),
      } satisfies StaffBusiness;
    });
    if (found) businesses.push(found);
  }
  return { staffUserId: identityId, signInBlocked: who.blocked, businesses };
}

export interface StaffActionInput {
  identityId: string;
  /** the operator's crm-ops identity (the businesses' audit rows name it, as the commands do) */
  operatorIdentityId: string;
  ticket: string;
  reason: string;
  now: Date;
  correlationId: string;
}

type StaffAuditAction =
  | 'auth.sessions_ended_by_operator'
  | 'auth.sign_in_blocked_by_operator'
  | 'auth.sign_in_unblocked_by_operator';

/**
 * In every business where the person has a staff Membership: optionally end their live sessions, and write one audit row
 * (operator identity, ticket, reason, sessions ended). One business failing does not stop the others: it is named in
 * StaffActionIncomplete, and a second run is safe.
 */
async function inEveryBusiness(
  db: Database,
  input: StaffActionInput,
  links: readonly string[],
  action: StaffAuditAction,
  endSessions: boolean,
  onFailed?: BusinessFailed,
): Promise<{ businesses: number; sessionsEnded: number }> {
  const failed: string[] = [];
  let businesses = 0;
  let sessionsEnded = 0;
  for (const tenantId of await businessesToTry(db, links)) {
    try {
      const ended = await db.withTenant(tenantId, async (tx) => {
        const m = await staffMembership(tx, input.identityId);
        if (!m) return null;
        const n = endSessions ? await endIdentitySessions(tx, input.identityId, input.now) : 0;
        await audit(tx, {
          actorType: 'operator',
          actorId: input.operatorIdentityId,
          action,
          entityType: 'identity',
          entityId: input.identityId,
          correlationId: input.correlationId,
          data: {
            operator_identity_id: input.operatorIdentityId,
            ticket_code: input.ticket,
            reason_code: input.reason,
            sessions_ended: n,
          },
        });
        return n;
      });
      if (ended === null) continue;
      businesses++;
      sessionsEnded += ended;
    } catch (e) {
      failed.push(tenantId);
      onFailed?.(tenantId, errorCodeOf(e));
    }
  }
  if (failed.length > 0) throw new StaffActionIncomplete(failed);
  return { businesses, sessionsEnded };
}

/** Ends every live session of the staff user in every business (they sign in again). */
export async function signOutStaffEverywhere(
  db: Database,
  input: StaffActionInput,
  onFailed?: BusinessFailed,
): Promise<{ businesses: number; sessionsEnded: number }> {
  const who = await staffIdentity(db, input.identityId);
  if (!who) throw new StaffRefused('not_found');
  return inEveryBusiness(db, input, who.links, 'auth.sessions_ended_by_operator', true, onFailed);
}

/**
 * Blocks (or unblocks) the staff user's sign-in everywhere: iam.identity.sign_in_blocked_at, read by the one session rule,
 * so no sign-in path makes a session while it is set. Blocking also ends every live session. Repeating it changes nothing
 * but writes its rows again. Unblocking does not restore any session: the person signs in again.
 */
export async function setStaffSignInBlocked(
  db: Database,
  input: StaffActionInput & { blocked: boolean },
  onFailed?: BusinessFailed,
): Promise<{ businesses: number; sessionsEnded: number }> {
  const who = await staffIdentity(db, input.identityId);
  if (!who) throw new StaffRefused('not_found');
  await db.withPlatform(({ db: tx }) =>
    tx
      .updateTable('iam.identity')
      .set({ sign_in_blocked_at: input.blocked ? input.now : null })
      .where('id', '=', input.identityId)
      .where('issuer', '!=', OPERATOR_ISSUER)
      .execute(),
  );
  return inEveryBusiness(
    db,
    input,
    who.links,
    input.blocked ? 'auth.sign_in_blocked_by_operator' : 'auth.sign_in_unblocked_by_operator',
    input.blocked,
    onFailed,
  );
}

/** Whether the id names a staff user (not an operator's own identity, not unknown). */
export async function isStaffUser(db: Database, identityId: string): Promise<boolean> {
  return (await staffIdentity(db, identityId)) !== null;
}

/**
 * The notice of tools/ops/reset-second-factor.ts after a reset: their own sign-in address, through the one reviewed reader,
 * to the person once. False when no address or no sender (the operator says so on the ticket). Never logs the address.
 */
export async function noticeSecondFactorReset(
  db: Database,
  keys: IdentityKeys,
  mailer: Mailer,
  result: ResetResult,
): Promise<boolean> {
  for (const t of result.tenants) {
    const to = (await staffSignInEmails(db, keys, t.tenantId, [t.membershipId])).get(t.membershipId);
    if (!to) continue;
    try {
      await mailer.sendSecondFactorChanged({ to, change: 'reset_by_operator' });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
