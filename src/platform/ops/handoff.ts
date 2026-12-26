// The hand-off (M17-16/17, PADR-102 point 11): the ONLY way an operator reaches /v1. For one approved support-access grant
// (PADR-023) or one founder look (05f section 49), /ops/v1 mints a one-time code: random, single use, valid 60 seconds,
// bound to that grant or look, stored only as an HMAC (platform.operator_handoff). The operator's browser exchanges it on
// the CRM address (POST /v1/auth/handoff) for a tenant-bound, read-only session: the cookie `__Host-crm_session` holds
// `h1.<business id>.<secret>`, and the SAME row keeps the HMAC of that secret. A support view carries the grant's temporary
// operator Membership (PADR-023); a founder look touches NO Membership and nothing else in the business: its session is
// authorised from the look row itself, with the fixed read-only template applied at the one permission point
// (policy/grants.ts). Either ends when the grant or look ends (checked on every request, here and in the pipeline).
//
// Every request of such a session is admitted here BEFORE the business's transaction opens: the live view session is found,
// its operator must still be active, a look must still be open, and the read is written FIRST to platform.operator_look_read
// in its own platform transaction (no nested transactions). When that write fails the request is refused (fail closed).
// Ids, codes, route templates and times only; never a value the request carried other than path uuids.
import { randomBytes } from 'node:crypto';
import { audit } from '../audit/index.ts';
import { type Database, type PlatformTx, sql } from '../db/index.ts';
import { mac } from '../identity/codes.ts';
import type { IdentityKeys } from '../identity/index.ts';
import { isMembershipActive } from '../identity/index.ts';
import { isUuid } from '../ids.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';

/**
 * M17-23: the roles that may hold each kind of view NOW (a founder look is owner-only). The same lists as the policy table's
 * founder_look.open and support_access.open (src/platform/ops/policy.ts; not imported, it would close an import circle):
 * test/ops-view-ends-with-role.test.ts holds them equal.
 */
export const VIEW_ROLES = { look: ['owner'], support: ['owner', 'support'] } as const;
const viewAllowedFor = (role: string, lookId: string | null): boolean =>
  (VIEW_ROLES[lookId !== null ? 'look' : 'support'] as readonly string[]).includes(role);

/** the code is good for about 60 seconds (PADR-102 point 11); the table caps it at 2 minutes */
export const HANDOFF_CODE_TTL_MS = 60_000;
/** a view session ends after 30 minutes without a request (the operator console's own idle rule), or with its grant or look */
export const VIEW_IDLE_MS = 30 * 60_000;
/** last_seen_at is written at most once a minute */
const TOUCH_AFTER_MS = 60_000;
/** at most this many path ids go into one read row (the table checks the same) */
const MAX_PATH_IDS = 8;

const CODE = /^[A-Za-z0-9_-]{43}$/;
const SECRET = /^[A-Za-z0-9_-]{43}$/;
/** the session cookie value of a view session: `h1.<business id>.<secret>` */
export const VIEW_COOKIE_VALUE = /^h1\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

type HmacKeys = Pick<IdentityKeys, 'hmacKey'>;
const codeHashOf = (keys: HmacKeys, code: string): Buffer => mac(keys, 'ops_handoff_code', code);
const viewTokenHash = (keys: HmacKeys, secret: string): Buffer => mac(keys, 'ops_view_session', secret);

export type ViewKind = 'support' | 'look';

/** What a hand-off code is bound to: one approved support-access grant, or one founder look. */
export type HandoffTarget = { kind: 'support'; grantId: string } | { kind: 'look'; lookId: string };

/**
 * Mints one code inside the caller's platform transaction (the caller has checked that the grant is approved and live, or
 * the look is open, and that it belongs to this operator). Answers the code; only its HMAC is stored.
 */
export async function mintHandoff(
  tx: PlatformTx,
  keys: HmacKeys,
  input: {
    operatorId: string;
    businessId: string;
    /** the grant's operator Membership; null for a look */
    membershipId: string | null;
    target: HandoffTarget;
    now: Date;
  },
): Promise<{ code: string; expiresAt: Date }> {
  const code = randomBytes(32).toString('base64url');
  const expiresAt = new Date(input.now.getTime() + HANDOFF_CODE_TTL_MS);
  await tx.db
    .insertInto('platform.operator_handoff')
    .values({
      code_hash: codeHashOf(keys, code),
      operator_id: input.operatorId,
      business_id: input.businessId,
      membership_id: input.target.kind === 'support' ? input.membershipId : null,
      look_id: input.target.kind === 'look' ? input.target.lookId : null,
      grant_id: input.target.kind === 'support' ? input.target.grantId : null,
      created_at: input.now,
      code_expires_at: expiresAt,
    })
    .execute();
  return { code, expiresAt };
}

export interface ExchangedView {
  /** the cookie value `h1.<business id>.<secret>`; travels only in the Set-Cookie header */
  cookie: string;
  businessId: string;
  kind: ViewKind;
  /** when the grant or look ends (the session ends then too) */
  endsAt: Date;
  /** sent in the answer for the client's X-CSRF-Token (derived from the secret like every staff session's token) */
  secret: string;
}

/**
 * Exchanges a code for a view session (POST /v1/auth/handoff). Single use: the code is spent in the same statement that
 * finds it, so of two exchanges at once exactly one wins. Refused (null, one answer for every reason): an unknown, used or
 * expired code; an operator who is no longer active; a look that has ended; a grant that is no longer approved and live, or
 * a Membership that has ended. A spent code that is then refused ends its row ('refused'); a used code presented again ends
 * the session it made (a copied code is a stolen code). A support view writes one row in the business's own audit (support
 * access is visible to the business, PADR-023); a founder look never opens the business's transaction at all.
 */
export async function exchangeHandoff(
  db: Database,
  keys: HmacKeys,
  input: { code: string; now: Date; correlationId: string },
): Promise<ExchangedView | null> {
  if (!CODE.test(input.code)) return null;
  const { now } = input;
  const secret = randomBytes(32).toString('base64url');
  const spent = await db.withPlatform(async ({ db: tx }) => {
    const row = await tx
      .selectFrom('platform.operator_handoff as h')
      .innerJoin('platform.operator as o', 'o.id', 'h.operator_id')
      .leftJoin('platform.founder_look as l', 'l.id', 'h.look_id')
      .select([
        'h.id',
        'h.operator_id',
        'h.business_id',
        'h.membership_id',
        'h.look_id',
        'h.grant_id',
        'h.used_at',
        'h.ended_at',
        'h.code_expires_at',
        'o.state as operator_state',
        'o.role as operator_role',
        'o.identity_id',
        'l.expires_at as look_expires_at',
        'l.ended_at as look_ended_at',
        'l.operator_id as look_operator_id',
      ])
      .where('h.code_hash', '=', codeHashOf(keys, input.code))
      .forUpdate('h')
      .executeTakeFirst();
    if (!row || row.ended_at !== null) return null;
    if (row.used_at !== null) {
      // replayed: the session this code made ends now
      await tx
        .updateTable('platform.operator_handoff')
        .set({ ended_at: now, end_reason: 'refused' })
        .where('id', '=', row.id)
        .where('ended_at', 'is', null)
        .execute();
      return null;
    }
    if (new Date(row.code_expires_at).getTime() <= now.getTime()) return null;
    const lookOpen =
      row.look_id === null ||
      (row.look_ended_at === null &&
        row.look_operator_id === row.operator_id &&
        row.look_expires_at !== null &&
        new Date(row.look_expires_at).getTime() > now.getTime());
    const usable =
      row.operator_state === 'active' && lookOpen && viewAllowedFor(row.operator_role, row.look_id);
    await tx
      .updateTable('platform.operator_handoff')
      .set(
        usable
          ? { used_at: now, session_token_hash: viewTokenHash(keys, secret), last_seen_at: now }
          : { used_at: now, ended_at: now, end_reason: 'refused' },
      )
      .where('id', '=', row.id)
      .execute();
    return usable ? row : null;
  });
  if (!spent) return null;

  const businessId = spent.business_id;
  // a founder look: its window is the look row's, checked above in the platform transaction; nothing in the business is read
  // or written
  const lookEndsAt = spent.look_id !== null ? new Date(spent.look_expires_at as Date) : null;
  const endsAt =
    lookEndsAt ??
    (await db.withTenant(businessId, async (tx) => {
      const membershipId = spent.membership_id;
      if (membershipId === null || spent.grant_id === null) return null;
      if (!(await isMembershipActive(tx, membershipId, now))) return null;
      const m = await tx.db
        .selectFrom('iam.membership')
        .select(['kind', 'expires_at', 'identity_id'])
        .where('id', '=', membershipId)
        .executeTakeFirst();
      if (!m || m.kind !== 'operator' || m.expires_at === null || m.identity_id !== spent.identity_id)
        return null;
      {
        const grant = await tx.db
          .selectFrom('iam.operator_access_request')
          .select(['status', 'expires_at', 'membership_id'])
          .where('id', '=', spent.grant_id)
          .executeTakeFirst();
        if (
          !grant ||
          grant.status !== 'approved' ||
          grant.membership_id !== membershipId ||
          grant.expires_at === null ||
          new Date(grant.expires_at).getTime() <= now.getTime()
        )
          return null;
        // M12-02d: a write to the business holds its lifecycle lock (shared), as every write request does
        await lifecycleLock(tx, businessId, 'shared');
        await audit(tx, {
          actorType: 'operator',
          actorId: spent.identity_id,
          action: 'operator_access.opened',
          entityType: 'operator_access_request',
          entityId: spent.grant_id,
          correlationId: input.correlationId,
        });
        return new Date(Math.min(new Date(grant.expires_at).getTime(), new Date(m.expires_at).getTime()));
      }
    }));
  if (!endsAt) {
    await db.withPlatform(({ db: tx }) =>
      tx
        .updateTable('platform.operator_handoff')
        .set({ ended_at: now, end_reason: 'refused' })
        .where('id', '=', spent.id)
        .where('ended_at', 'is', null)
        .execute(),
    );
    return null;
  }
  return {
    cookie: `h1.${businessId}.${secret}`,
    businessId,
    kind: spent.look_id !== null ? 'look' : 'support',
    endsAt,
    secret,
  };
}

/** One request of a view session, admitted and logged: what the pipeline needs to re-check inside the business. */
export interface ViewAdmission {
  handoffId: string;
  operatorId: string;
  /** the grant's operator Membership; null for a look */
  membershipId: string | null;
  kind: ViewKind;
  lookId: string | null;
  grantId: string | null;
  /** the look's end (a look) or null (a grant: its end is read in the business) */
  lookEndsAt: Date | null;
  createdAt: Date;
}

/** The read row could not be written: the request is refused (05f section 49 point 6, fail closed). */
export class ViewLogUnavailable extends Error {
  constructor() {
    super('the read log could not be written; the read did not run');
  }
}

/**
 * Admits one request of a view session BEFORE the business's transaction: the live session of this secret in THIS business,
 * an active operator, an open look, not idle for 30 minutes. Then the read row is written first, in this platform transaction;
 * if that write fails the whole admission fails (ViewLogUnavailable) and the request does not run. Null: no such session
 * (the caller answers the plain 401).
 */
export async function admitView(
  db: Database,
  keys: HmacKeys,
  input: {
    businessId: string;
    secret: string;
    method: string;
    route: string;
    params: unknown;
    now: Date;
  },
): Promise<ViewAdmission | null> {
  if (!SECRET.test(input.secret) || !isUuid(input.businessId)) return null;
  const { now } = input;
  const found = await db.withPlatform(async ({ db: tx }) =>
    tx
      .selectFrom('platform.operator_handoff as h')
      .innerJoin('platform.operator as o', 'o.id', 'h.operator_id')
      .leftJoin('platform.founder_look as l', 'l.id', 'h.look_id')
      .select([
        'h.id',
        'h.operator_id',
        'h.membership_id',
        'h.look_id',
        'h.grant_id',
        'h.used_at',
        'h.last_seen_at',
        'o.state as operator_state',
        'o.role as operator_role',
        'l.expires_at as look_expires_at',
        'l.ended_at as look_ended_at',
      ])
      .where('h.session_token_hash', '=', viewTokenHash(keys, input.secret))
      .where('h.business_id', '=', input.businessId)
      .where('h.ended_at', 'is', null)
      .executeTakeFirst(),
  );
  if (!found || found.used_at === null || found.last_seen_at === null) return null;
  const t = now.getTime();
  if (found.operator_state !== 'active') return null;
  // M17-23: the operator's role NOW must still allow this kind of view (a look is owner-only), whatever it was at the start;
  // a role change also ends the views (changeOperatorRole), this holds even if that end was missed
  if (!viewAllowedFor(found.operator_role, found.look_id)) return null;
  if (t - new Date(found.last_seen_at).getTime() > VIEW_IDLE_MS) return null;
  if (
    found.look_id !== null &&
    (found.look_ended_at !== null ||
      found.look_expires_at === null ||
      new Date(found.look_expires_at).getTime() <= t)
  )
    return null;
  const method = input.method === 'HEAD' || input.method === 'POST' ? input.method : 'GET';
  const pathIds = Object.values((input.params ?? {}) as Record<string, unknown>)
    .filter((v): v is string => typeof v === 'string' && isUuid(v))
    .slice(0, MAX_PATH_IDS);
  try {
    await db.withPlatform(async ({ db: tx }) => {
      await tx
        .insertInto('platform.operator_look_read')
        .values({
          at: now,
          handoff_id: found.id,
          look_id: found.look_id,
          grant_id: found.grant_id,
          operator_id: found.operator_id,
          business_id: input.businessId,
          method,
          route: input.route,
          path_ids: pathIds,
        })
        .execute();
      if (t - new Date(found.last_seen_at as Date).getTime() > TOUCH_AFTER_MS)
        await tx
          .updateTable('platform.operator_handoff')
          .set({ last_seen_at: now })
          .where('id', '=', found.id)
          .where('ended_at', 'is', null)
          .execute();
    });
  } catch {
    throw new ViewLogUnavailable();
  }
  return {
    handoffId: found.id,
    operatorId: found.operator_id,
    membershipId: found.membership_id,
    kind: found.look_id !== null ? 'look' : 'support',
    lookId: found.look_id,
    grantId: found.grant_id,
    lookEndsAt: found.look_expires_at === null ? null : new Date(found.look_expires_at),
    createdAt: new Date(found.used_at),
  };
}

/** Ends one view session (its own sign-out in the CRM window). Nothing is written in the business. */
export async function endView(db: Database, handoffId: string, now: Date): Promise<void> {
  if (!isUuid(handoffId)) return;
  await db.withPlatform(({ db: tx }) =>
    tx
      .updateTable('platform.operator_handoff')
      .set({ ended_at: now, end_reason: 'logout' })
      .where('id', '=', handoffId)
      .where('ended_at', 'is', null)
      .execute(),
  );
}

/** Ends every view session of one look or grant, in the caller's platform transaction (the look ends, the grant is closed). */
export async function endViewsOf(tx: PlatformTx, target: HandoffTarget, now: Date): Promise<void> {
  let q = tx.db
    .updateTable('platform.operator_handoff')
    .set({ ended_at: now, end_reason: 'ended' })
    .where('ended_at', 'is', null);
  q =
    target.kind === 'look'
      ? q.where('look_id', '=', target.lookId)
      : q.where('grant_id', '=', target.grantId);
  await q.execute();
}

/** Ends every view session of one operator (their console sign-out, or the operator is disabled), in the caller's transaction. */
export async function endViewsOfOperator(tx: PlatformTx, operatorId: string, now: Date): Promise<void> {
  await tx.db
    .updateTable('platform.operator_handoff')
    .set({ ended_at: now, end_reason: 'ended' })
    .where('operator_id', '=', operatorId)
    .where('ended_at', 'is', null)
    .execute();
}

/**
 * The hourly sweep: a code never exchanged once it expired, and a view session idle for 30 minutes, are ended 'expired' (no
 * row is deleted: the read log names them). Answers how many.
 */
export async function expireHandoffs(tx: PlatformTx, now: Date): Promise<number> {
  const idleSince = new Date(now.getTime() - VIEW_IDLE_MS);
  const r = await tx.db
    .updateTable('platform.operator_handoff')
    .set({ ended_at: now, end_reason: 'expired' })
    .where('ended_at', 'is', null)
    .where((eb) =>
      eb.or([
        eb.and([eb('used_at', 'is', null), eb('code_expires_at', '<=', now)]),
        eb.and([eb('used_at', 'is not', null), eb('last_seen_at', '<=', idleSince)]),
      ]),
    )
    .executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0n);
}

/**
 * M11-14 offboarding (the step 'operator_views'): the business is being deleted (step 5). Its live hand-off rows end, and its
 * read rows lose their record ids (the trigger allows exactly this, and only now). Who looked, when, why and which route
 * stay in our logs (add-only, like platform.operator_action). Safe to run again. Answers how many sessions ended.
 */
export async function forgetOperatorViewsOf(db: Database, businessId: string, now: Date): Promise<number> {
  if (!isUuid(businessId)) return 0;
  const ended = await db.withPlatform(async ({ db: tx }) => {
    const r = await tx
      .updateTable('platform.operator_handoff')
      .set({ ended_at: now, end_reason: 'ended' })
      .where('business_id', '=', businessId)
      .where('ended_at', 'is', null)
      .executeTakeFirst();
    return Number(r.numUpdatedRows ?? 0n);
  });
  // in the business's own context: the trigger reads its tenant row (offboarding, step 5)
  await db.withTenant(businessId, ({ db: tx }) =>
    tx
      .updateTable('platform.operator_look_read')
      .set({ path_ids: [] })
      .where('business_id', '=', businessId)
      .where(sql<boolean>`cardinality(path_ids) > 0`)
      .execute(),
  );
  return ended;
}
