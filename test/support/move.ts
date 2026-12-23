// The record that the target of a move needs before it can be opened (M12-02e), for tests that are about something else: what
// `ops:move-connections release-connections` writes when the old clinic has no WhatsApp number and no Page.
import type { Clock } from '../../src/platform/clock/index.ts';
import type { Database } from '../../src/platform/db/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { GAP_NONE, moveSourceIn, recordGap } from '../../src/platform/tenancy/connection-gap.ts';

export const nothingToRelease = (db: Database, clock: Clock, target: string): Promise<void> =>
  db.withTenant(target, async (tx) => {
    const source = await moveSourceIn(tx);
    if (source === null) throw new Error('not the target of a move');
    const i = {
      operator: 'ops.handle',
      ticket: 'OPS-1205',
      at: clock.now(),
      correlationId: uuidv7(),
      source,
    };
    await recordGap(tx, GAP_NONE, i, {});
  });
