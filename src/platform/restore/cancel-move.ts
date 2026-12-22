// Cancel a move (M12-02a; PADR-021): the clinic goes back to living in the source. Allowed only while the target has never
// left maintenance since the move began. Two transactions, one tenant each, in this order:
//   C1 the target is sealed (marked as moved back to the source): from now on it can only be offboarded;
//   C2 the source's mark is cleared. It stays in maintenance; reopening it is the operator's next step.
// A stop between them leaves both unable to open, so nobody sends; the same command goes on. If the source's offboarding
// began meanwhile, C2 is refused for good, and the seal is taken off again: otherwise the clinic could live in neither.
// The reminders and queued messages the move ended do not come back by this (M12-02c; until then the call list).
import type { Clock } from '../clock/index.ts';
import type { Database } from '../db/index.ts';
import { uuidv7 } from '../ids.ts';
import { clearMovedOut, type MoveMark, moveMarkOf, sealMoveTarget } from '../tenancy/moved-out.ts';
import { RestoreRefused } from './core.ts';

export interface CancelMoveInput {
  fromTenantId: string;
  toTenantId: string;
  /** false: a dry run (checks only) */
  confirm: boolean;
  operator?: string;
  ticket?: string;
}

const neverOpened = (target: MoveMark, markedAt: Date): boolean =>
  target.state === 'active' &&
  target.mode === 'maintenance' &&
  target.offboardingStep === null &&
  target.movedOutAt === null &&
  target.maintenanceSince !== null &&
  target.maintenanceSince.getTime() <= markedAt.getTime();

/** `repeated`: the move was already cancelled and nothing changed. */
export async function cancelMove(
  deps: { db: Database; clock: Clock },
  i: CancelMoveInput,
): Promise<{ dryRun: boolean; repeated: boolean }> {
  const { db, clock } = deps;
  const from = i.fromTenantId;
  const to = i.toTenantId;
  if (from === to) throw new RestoreRefused('same_tenant');
  const source = await moveMarkOf(db, from);
  const target = await moveMarkOf(db, to);
  if (!source || !target) throw new RestoreRefused('unknown_tenant');
  const actor = { operator: i.operator, ticket: i.ticket, correlationId: uuidv7(), clock };
  const sealed = target.movedTo === from;
  const unseal = () => clearMovedOut(db, { ...actor, tenantId: to, otherTenantId: from }, 'target');

  if (source.movedTo === null && sealed) return { dryRun: !i.confirm, repeated: true };
  if (source.movedTo !== to || source.movedOutAt === null) throw new RestoreRefused('not_moved');
  if (source.offboardingStep !== null) {
    if (sealed && i.confirm) await unseal();
    throw new RestoreRefused('offboarding_started');
  }
  if (!sealed && !neverOpened(target, source.movedOutAt)) throw new RestoreRefused('target_opened');
  if (!i.confirm) return { dryRun: true, repeated: false };

  if (
    !sealed &&
    !(await sealMoveTarget(db, {
      ...actor,
      tenantId: to,
      otherTenantId: from,
      sourceMarkedAt: source.movedOutAt,
    })) &&
    // another operator's cancel may have sealed it a moment ago
    (await moveMarkOf(db, to))?.movedTo !== from
  )
    throw new RestoreRefused('target_opened');
  if (!(await clearMovedOut(db, { ...actor, tenantId: from, otherTenantId: to }, 'source'))) {
    const now = await moveMarkOf(db, from);
    if (now?.movedTo === to) {
      await unseal();
      throw new RestoreRefused('offboarding_started');
    }
    return { dryRun: false, repeated: true }; // the other operator's cancel finished first
  }
  return { dryRun: false, repeated: false };
}
