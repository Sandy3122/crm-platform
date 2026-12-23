// What a clinic needs before it opens after a move or a restore, for tests that are about something else.

import type { Clock } from '../../src/platform/clock/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { waitingMessages } from '../../src/platform/inbound/old-clinic.ts';
import { GAP_NONE, recordGap } from '../../src/platform/tenancy/connection-gap.ts';
import { moveMarkOf } from '../../src/platform/tenancy/moved-out.ts';
import { recordRemindersSetUp, reminderBasis } from '../../src/platform/tenancy/reminders-gate.ts';

const OPS = { operator: 'ops.handle', ticket: 'OPS-1205' };

/** M12-02e: what `ops:move-connections release-connections` writes when the old clinic has no WhatsApp number and no Page. */
export async function nothingToRelease(db: Database, clock: Clock, target: string): Promise<void> {
  const source = (await moveMarkOf(db, target))?.moveSource;
  if (!source) throw new Error('not the target of a move');
  const i = { ...OPS, at: clock.now(), correlationId: uuidv7(), source };
  await db.withTenant(target, (tx) => recordGap(tx, GAP_NONE, i, {}));
}

/**
 * M12-02c: the row of a finished `set-up-reminders`, for the tenant as it is now, by the step's own function. No reminder is set up
 * (reminders-set-up.test.ts); the messages that wait in the old clinic count as looked at. The whole real way is in reminders-set-up-cli.test.ts.
 */
export async function remindersDone(db: Database, clock: Clock, tenantId: string): Promise<void> {
  const source = (await moveMarkOf(db, tenantId))?.moveSource;
  const waiting = source ? await db.withTenant(source, waitingMessages) : [];
  await db.withTenant(tenantId, async (tx) =>
    recordRemindersSetUp(tx, { ...OPS, at: clock.now(), correlationId: uuidv7() }, await reminderBasis(tx), {
      left_out: [],
      by_hand: [],
      messages_accepted: waiting.map((m) => m.id),
    }),
  );
}
