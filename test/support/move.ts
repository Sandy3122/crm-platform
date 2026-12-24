// What a clinic needs before it opens after a move or a restore, for tests that are about something else.

import { clearErasedContact } from '../../src/modules/contact/index.ts';
import type { Clock } from '../../src/platform/clock/index.ts';
import { type Database, sql } from '../../src/platform/db/index.ts';
import { readExport } from '../../src/platform/export/index.ts';
import { uuidv7 } from '../../src/platform/ids.ts';
import { waitingMessages } from '../../src/platform/inbound/old-clinic.ts';
import { moveTenant } from '../../src/platform/restore/index.ts';
import { GAP_NONE, recordGap } from '../../src/platform/tenancy/connection-gap.ts';
import { madeForThisStay, recordMoveExport } from '../../src/platform/tenancy/move-export-mark.ts';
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

/**
 * M12-02d: `moveTenant` for tests about what a move does with an export, which take the export first and close the clinic after it. The
 * move accepts only an export made in this maintenance (PADR-100), so this writes a proof that only the command `export-for-move` may write, with
 * the maintenance begun at the request of the export. It also ends the deletion jobs of the clinic's erasures (
 * `deletionsDone`), which a move refuses otherwise (M12-02f). Nothing else differs, and every other check of the move is the real one. The real
 * order is tested in move-export.test.ts, export-move-cli.test.ts and reminders-set-up-cli.test.ts. That a move refuses an export without the
 * proof, in the dry run too, is in move-export.test.ts.
 */
export const moveEarlierExport: typeof moveTenant = async (deps, input) => {
  await proofOfEarlierExport(deps.db, input.fromTenantId, input.exportId);
  return moveTenant(deps, input);
};

/**
 * M12-02f: the deletion jobs of the clinic's erasures, run to their end as the worker would have before the clinic closed. A move is refused
 * without that (`erasure_unfinished`, tested with the real `moveTenant` in move-erasures.test.ts).
 */
async function deletionsDone(db: Database, tenantId: string): Promise<void> {
  const open = await db.withTenant(tenantId, (tx) =>
    tx.db
      .selectFrom('platform.work_item')
      .select(['id', 'ref_id'])
      .where('kind', '=', 'contact.erasure')
      .where('state', '=', 'ready')
      .execute(),
  );
  for (const { id, ref_id } of open) {
    await clearErasedContact(db, tenantId, ref_id as string);
    await db.withTenant(tenantId, (tx) =>
      tx.db.updateTable('platform.work_item').set({ state: 'done' }).where('id', '=', id).execute(),
    );
  }
}

/** That proof alone, for a test that compares the old clinic before and after a refused move: call it before the first look. */
export async function proofOfEarlierExport(db: Database, from: string, exportId: string): Promise<void> {
  if ((await moveMarkOf(db, from))?.mode !== 'maintenance') return;
  await deletionsDone(db, from);
  const at = await db.withTenant(from, async (tx) => {
    const x = await readExport(tx, exportId);
    if (!x || (await madeForThisStay(tx, exportId))) return null;
    const id = uuidv7();
    await recordMoveExport(tx, { ...OPS, exportId, membershipId: id, correlationId: id });
    return x.requested_at;
  });
  if (at === null) return;
  await db.withProvisioner(from, (tx) =>
    sql`update platform.tenant set maintenance_since = ${new Date(at)} where id = ${from}`.execute(tx.db),
  );
}
