// Cancel a move (M12-02a; PADR-021): the clinic goes back to living in the source. Allowed only while the target has never
// left maintenance since the move began. Two transactions, one tenant each, in this order:
//   C1 the target is sealed (marked as moved back to the source), for good: from now on it can only be offboarded;
//   C2 the source's mark is cleared. It stays in maintenance; reopening it is the operator's next step.
// A stop between them leaves both unable to open, so nobody sends; the same command goes on. The source's offboarding cannot
// begin meanwhile: it needs a target that was opened, and a target that was opened cannot be sealed.
// A move stopped after it claimed its target and before it marked the source is cancelled the same way: C1 only.
// The reminders and queued messages the move ended do not come back by this, but by the reminders step (reminders.ts, M12-02c): the answer lists their bookings.
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { connectionGapIn } from '../tenancy/connection-gap.ts';
import { type EntryLeft, entriesHeld } from '../tenancy/entries-left.ts';
import {
  clearMovedOut,
  type MoveMark,
  moveMarkOf,
  NEW_IN_MAINTENANCE,
  sealMoveTarget,
} from '../tenancy/moved-out.ts';
import { RestoreRefused } from './core.ts';
import { bookingsEndedByMove } from './moved-source.ts';
import { namingWaits } from './waited.ts';

export interface CancelMoveInput {
  fromTenantId: string;
  toTenantId: string;
  /** false: a dry run (checks only) */
  confirm: boolean;
  operator?: string;
  ticket?: string;
  /** M12-05: the operator saw which entries the new tenant holds; they are lost with it */
  acceptWaiting?: boolean;
}

export interface CancelMoveResult {
  dryRun: boolean;
  /** the move was already cancelled and nothing changed */
  repeated: boolean;
  /** a release of the old clinic's number or Page was started for this move: it may be gone or deaf (M12-02e) */
  releaseStarted: boolean;
  /** ids of the source's coming bookings whose reminder or message the move ended */
  bookings: string[];
  /** M12-05: website entries and Meta leads the new tenant received and never processed, by id */
  entriesLeft: EntryLeft[];
}

/** `m` was sealed by the cancel of the move that came from `source` (a move's own source always remembers a count). */
const isSealed = (m: MoveMark, source: string): boolean =>
  m.movedTo === source && m.movedTargetChanges === null && m.moveSource === source;

export const cancelMove = (
  deps: { db: Database; clock: Clock },
  i: CancelMoveInput,
): Promise<CancelMoveResult> => namingWaits(() => cancel(deps, i));

async function cancel(deps: { db: Database; clock: Clock }, i: CancelMoveInput): Promise<CancelMoveResult> {
  const { db, clock } = deps;
  const from = i.fromTenantId;
  const to = i.toTenantId;
  if (from === to) throw new RestoreRefused('same_tenant');
  const source = await moveMarkOf(db, from);
  const target = await moveMarkOf(db, to);
  if (!source || !target) throw new RestoreRefused('unknown_tenant');
  const actor = { operator: i.operator, ticket: i.ticket, correlationId: uuidv7(), clock };
  const done = async (repeated: boolean): Promise<CancelMoveResult> => ({
    dryRun: !i.confirm,
    repeated,
    releaseStarted: (await db.withTenant(to, connectionGapIn)) !== null,
    bookings: await db.withTenant(from, (tx) => bookingsEndedByMove(tx, clock)),
    entriesLeft: await db.withTenant(to, entriesHeld),
  });

  if (source.moveSource === to && (target.movedTo === from || source.movedTo === to))
    throw new RestoreRefused('wrong_way_round');
  const sealed = isSealed(target, from);
  const marked = source.movedTo === to && source.movedTargetChanges !== null;
  if (!marked && sealed) return done(true);
  // claimed, and the source never marked for it: nothing was loaded
  const claimedOnly = !marked && target.moveSource === from && target.moveLoadedAt === null;
  if (!marked && !claimedOnly) throw new RestoreRefused('not_moved');
  if (marked && source.offboardingStep !== null) throw new RestoreRefused('offboarding_started');
  const targetChanges = source.movedTo === to ? (source.movedTargetChanges ?? -1) : NEW_IN_MAINTENANCE;
  const neverOpened =
    target.state === 'active' &&
    target.mode === 'maintenance' &&
    target.movedOutAt === null &&
    target.modeChanges === targetChanges;
  if (!sealed && !neverOpened) throw new RestoreRefused('target_opened');
  if (!i.confirm) return done(false);
  if (!sealed && !i.acceptWaiting && (await db.withTenant(to, entriesHeld)).length > 0)
    throw new RestoreRefused('entries_left_behind');

  if (
    !sealed &&
    !(await sealMoveTarget(db, { ...actor, tenantId: to, otherTenantId: from, targetChanges }))
  ) {
    // another operator's cancel may have sealed it a moment ago
    const now = await moveMarkOf(db, to);
    if (!now || !isSealed(now, from)) throw new RestoreRefused('target_opened');
  }
  // false: another operator's cancel cleared it first, or (claimed only) there was no mark to clear. A move that marked the
  // source after the look above is cleared here too: its target is sealed, so its load can never go on
  const cleared = await clearMovedOut(db, { ...actor, tenantId: from, otherTenantId: to });
  return done(marked && !cleared);
}
