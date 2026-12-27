// The founder look (M17-17, 05f section 49, amendment 1 to PADR-023): an operator with the owner role opens one business
// read-only for a limited time, without the business's approval and hidden from it.
//  * Who: the owner role only (the ops permission point, policy.ts 'founder_look.*').
//  * Start: the authenticator code entered at that moment (the router verifies it; an earlier step-up does not count), a
//    reason code and a ticket; 2 hours by default, 1 to 8 hours. It ends by itself; a longer look is a new start.
//  * How: this row in platform.founder_look and nothing else. A look creates, reactivates or changes NO Membership and writes
//    nothing in the business: its view session (the hand-off) is authorised from this row, with the fixed read-only look
//    template (customers, leads, messages, appointments: 05f section 53) applied at the one permission point, in a read-only
//    transaction.
//  * Hidden: nothing is written in the business at all (audit, members, seats, notices, operator-access list, export). Our
//    records: platform.operator_action (start with the chosen length, end) and platform.operator_look_read (every read).
// The rows of operator_action are written by the route through the one activity helper (start), or here in the platform
// transaction that ends the look (end, expiry).
import type { Clock } from '../clock/index.ts';
import type { Database, PlatformTx } from '../db/index.ts';
import { type IdentityKeys, isPlatformOperator } from '../identity/index.ts';
import { isUuid } from '../ids.ts';
import { listOperatorAccessLocations, locationAllowedBy } from '../security/index.ts';
import { tenantStateOf } from '../tenancy/index.ts';
import { endViewsOf, expireHandoffs, mintHandoff } from './handoff.ts';
import { type OperatorRole, recordOperatorAction } from './operators.ts';

/** 05f section 49 point 3: 2 hours by default, from 1 to 8 hours */
export const LOOK_DEFAULT_MINUTES = 120;
export const LOOK_MIN_MINUTES = 60;
export const LOOK_MAX_MINUTES = 480;
/** the list shows the newest looks of a business up to this many */
export const LOOK_LIST_LIMIT = 50;

export type LookRefusalCode =
  | 'not_found'
  | 'business_not_active'
  | 'look_open'
  | 'location_not_allowed'
  | 'look_ended'
  | 'not_operator';

/** A look could not be started, opened or ended. `code` is a short code (it reaches the activity log). */
export class LookRefused extends Error {
  readonly code: LookRefusalCode;
  constructor(code: LookRefusalCode) {
    super(`founder look refused: ${code}`);
    this.code = code;
  }
  /** the activity helper logs a thrown error with a refusalCode as 'refused' */
  get refusalCode(): string {
    return this.code;
  }
}

export interface FounderLook {
  id: string;
  /** started by the operator looking at the list */
  mine: boolean;
  status: 'open' | 'ended';
  reasonCode: string;
  ticket: string;
  durationMinutes: number;
  startedAt: string;
  expiresAt: string;
  endedAt: string | null;
  endReason: 'ended' | 'expired' | 'operator_disabled' | null;
}

const isOpen = (l: { ended_at: Date | null; expires_at: Date }, now: Date) =>
  l.ended_at === null && new Date(l.expires_at).getTime() > now.getTime();

/**
 * Ends the looks of one business whose time is over or whose owner is no longer active, each with its end row in our
 * activity log (result 'done', code 'expired' or 'operator_disabled'), in the caller's platform transaction. Their view
 * sessions end with them. Run when the looks are listed, started, and by the hourly sweep (sweepOperatorViews).
 */
export async function closeFinishedLooks(
  tx: PlatformTx,
  clock: Clock,
  businessId: string,
  now: Date,
): Promise<void> {
  const due = await tx.db
    .selectFrom('platform.founder_look as l')
    .innerJoin('platform.operator as o', 'o.id', 'l.operator_id')
    .select(['l.id', 'l.operator_id', 'l.expires_at', 'l.duration_minutes', 'o.state', 'o.role'])
    .where('l.business_id', '=', businessId)
    .where('l.ended_at', 'is', null)
    .where((eb) => eb.or([eb('l.expires_at', '<=', now), eb('o.state', '<>', 'active')]))
    .forUpdate('l')
    .skipLocked()
    .execute();
  for (const l of due) {
    const expired = new Date(l.expires_at).getTime() <= now.getTime();
    const reason = expired ? 'expired' : 'operator_disabled';
    await tx.db
      .updateTable('platform.founder_look')
      .set({ ended_at: expired ? l.expires_at : now, end_reason: reason })
      .where('id', '=', l.id)
      .where('ended_at', 'is', null)
      .execute();
    await endViewsOf(tx, { kind: 'look', lookId: l.id }, now);
    await recordOperatorAction(
      tx,
      {
        operatorId: l.operator_id,
        operatorRole: l.role as OperatorRole,
        action: 'founder_look.end',
        businessId,
        result: 'done',
        resultCode: reason,
        // the look's chosen length, as on its start row (05f section 49 point 5)
        durationMinutes: l.duration_minutes,
      },
      clock,
    );
  }
}

/**
 * Starts a look (the route has checked the role, the reason, the ticket and the authenticator code at this moment, and
 * writes the start rows with the chosen length through the activity helper). In this order: the business exists and is
 * active; finished looks are closed; no open look of this owner in any business (one at a time); then, read in the business (nothing written), the
 * identity is an active console operator and the business's allowed operator-access locations admit the declared one
 * (M10-03). Nothing is written in the business. Throws LookRefused.
 */
export async function startLook(
  db: Database,
  clock: Clock,
  input: {
    businessId: string;
    operatorId: string;
    identityId: string;
    minutes: number;
    reasonCode: string;
    ticket: string;
    location?: string | undefined;
  },
): Promise<{ id: string; expiresAt: Date }> {
  const { businessId } = input;
  if (!isUuid(businessId)) throw new LookRefused('not_found');
  const minutes = input.minutes;
  if (!Number.isInteger(minutes) || minutes < LOOK_MIN_MINUTES || minutes > LOOK_MAX_MINUTES)
    throw new RangeError('a look lasts 60 to 480 minutes');
  const state = await tenantStateOf(db, businessId);
  if (state === null) throw new LookRefused('not_found');
  if (state !== 'active') throw new LookRefused('business_not_active');
  const now = clock.now();
  await db.withPlatform(async (tx) => {
    // 05f section 49: one look at a time, in one business. This owner's finished looks are closed first, wherever they are
    const mine = await tx.db
      .selectFrom('platform.founder_look')
      .select('business_id')
      .distinct()
      .where('operator_id', '=', input.operatorId)
      .where('ended_at', 'is', null)
      .execute();
    for (const l of mine) await closeFinishedLooks(tx, clock, l.business_id, now);
    await closeFinishedLooks(tx, clock, businessId, now);
    const open = await tx.db
      .selectFrom('platform.founder_look')
      .select('id')
      .where('operator_id', '=', input.operatorId)
      .where('ended_at', 'is', null)
      .executeTakeFirst();
    if (open) throw new LookRefused('look_open');
  });
  const expiresAt = new Date(now.getTime() + minutes * 60_000);
  await db.withTenant(businessId, async (tx) => {
    // reads only: the location list is the business's own (row level security); nothing is written in the business
    if (!(await isPlatformOperator(tx.db, input.identityId, []))) throw new LookRefused('not_operator');
    if (!locationAllowedBy(await listOperatorAccessLocations(tx.db), input.location))
      throw new LookRefused('location_not_allowed');
  });
  try {
    const row = await db.withPlatform(({ db: tx }) =>
      tx
        .insertInto('platform.founder_look')
        .values({
          operator_id: input.operatorId,
          business_id: businessId,
          reason_code: input.reasonCode,
          ticket: input.ticket,
          duration_minutes: minutes,
          started_at: now,
          expires_at: expiresAt,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    return { id: row.id, expiresAt };
  } catch (e) {
    // a second start at the same moment won the one open look
    if ((e as { code?: string }).code === '23505') throw new LookRefused('look_open');
    throw e;
  }
}

/** The looks of one business, newest first (finished ones are closed first, with their end rows). */
export async function listLooks(
  db: Database,
  clock: Clock,
  input: { businessId: string; operatorId: string },
): Promise<FounderLook[]> {
  const now = clock.now();
  const rows = await db.withPlatform(async (tx) => {
    await closeFinishedLooks(tx, clock, input.businessId, now);
    return tx.db
      .selectFrom('platform.founder_look')
      .select([
        'id',
        'operator_id',
        'reason_code',
        'ticket',
        'duration_minutes',
        'started_at',
        'expires_at',
        'ended_at',
        'end_reason',
      ])
      .where('business_id', '=', input.businessId)
      .orderBy('started_at', 'desc')
      .orderBy('id', 'desc')
      .limit(LOOK_LIST_LIMIT)
      .execute();
  });
  return rows.map((r) => ({
    id: r.id,
    mine: r.operator_id === input.operatorId,
    status: isOpen(r, now) ? 'open' : 'ended',
    reasonCode: r.reason_code,
    ticket: r.ticket,
    durationMinutes: r.duration_minutes,
    startedAt: new Date(r.started_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
    endedAt: r.ended_at === null ? null : new Date(r.ended_at).toISOString(),
    endReason: r.end_reason,
  }));
}

/** Mints a hand-off code for one OPEN look that this owner started. Throws LookRefused. */
export async function openLook(
  db: Database,
  keys: Pick<IdentityKeys, 'hmacKey'>,
  clock: Clock,
  input: { businessId: string; lookId: string; operatorId: string },
): Promise<{ code: string; expiresAt: Date }> {
  if (!isUuid(input.lookId) || !isUuid(input.businessId)) throw new LookRefused('not_found');
  const now = clock.now();
  return db.withPlatform(async (tx) => {
    const look = await tx.db
      .selectFrom('platform.founder_look')
      .select(['id', 'operator_id', 'expires_at', 'ended_at'])
      .where('id', '=', input.lookId)
      .where('business_id', '=', input.businessId)
      .executeTakeFirst();
    if (!look || look.operator_id !== input.operatorId) throw new LookRefused('not_found');
    if (!isOpen(look, now)) throw new LookRefused('look_ended');
    return mintHandoff(tx, keys, {
      operatorId: input.operatorId,
      businessId: input.businessId,
      membershipId: null,
      target: { kind: 'look', lookId: look.id },
      now,
    });
  });
}

/**
 * Ends an open look now (any owner may end any look of the business: a look of a stolen account can be stopped). The look
 * and its view sessions end in one platform transaction with its end row. Nothing is written in the business.
 */
export async function endLook(
  db: Database,
  clock: Clock,
  input: {
    businessId: string;
    lookId: string;
    operatorId: string;
    role: OperatorRole;
    correlationId?: string;
  },
): Promise<void> {
  if (!isUuid(input.lookId) || !isUuid(input.businessId)) throw new LookRefused('not_found');
  const now = clock.now();
  await db.withPlatform(async (tx) => {
    const l = await tx.db
      .selectFrom('platform.founder_look')
      .select(['id', 'expires_at', 'ended_at', 'duration_minutes'])
      .where('id', '=', input.lookId)
      .where('business_id', '=', input.businessId)
      .forUpdate()
      .executeTakeFirst();
    if (!l) throw new LookRefused('not_found');
    if (!isOpen(l, now)) throw new LookRefused('look_ended');
    await tx.db
      .updateTable('platform.founder_look')
      .set({ ended_at: now, end_reason: 'ended' })
      .where('id', '=', l.id)
      .execute();
    await endViewsOf(tx, { kind: 'look', lookId: l.id }, now);
    await recordOperatorAction(
      tx,
      {
        operatorId: input.operatorId,
        operatorRole: input.role,
        action: 'founder_look.end',
        businessId: input.businessId,
        result: 'done',
        resultCode: 'ended',
        durationMinutes: l.duration_minutes,
        correlationId: input.correlationId ?? null,
      },
      clock,
    );
  });
}

/**
 * The hourly sweep (src/app/worker.ts): every business with a look whose time is over, or whose owner is no longer active,
 * gets the look ended with its end row (so our log does not wait for someone to open the list); then unused codes and idle
 * view sessions are ended 'expired'. Answers the counts.
 */
export async function sweepOperatorViews(
  db: Database,
  clock: Clock,
): Promise<{ businesses: number; handoffs: number }> {
  const now = clock.now();
  const due = await db.withPlatform(({ db: tx }) =>
    tx
      .selectFrom('platform.founder_look as l')
      .innerJoin('platform.operator as o', 'o.id', 'l.operator_id')
      .select('l.business_id')
      .distinct()
      .where('l.ended_at', 'is', null)
      .where((eb) => eb.or([eb('l.expires_at', '<=', now), eb('o.state', '<>', 'active')]))
      .execute(),
  );
  for (const { business_id } of due)
    await db.withPlatform((tx) => closeFinishedLooks(tx, clock, business_id, now));
  const handoffs = await db.withPlatform((tx) => expireHandoffs(tx, now));
  return { businesses: due.length, handoffs };
}
