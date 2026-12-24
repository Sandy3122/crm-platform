// A move brings the erasures of the old clinic along (M12-02f; PADR-029, 031, 042). Without them a later Unite poll or lead would
// make an erased person a patient again. The rows are written by src/platform/retention/copied.ts; here is who is asked, when.
//
// Only the source of THIS move is read, and only while its own mark names this tenant: each tenant in its own transaction. After the
// move nobody looks into the old tenant again.
import { type Database, sql, type TenantTx } from '../db/index.ts';
import {
  addErasureCopies,
  type ErasureCopy,
  erasuresMissing,
  erasuresOf,
  pagesOf,
} from '../retention/copied.ts';
import type { FingerprintKeys } from '../retention/index.ts';
import { RestoreRefused } from './core.ts';
import { refuseUnfitKeys } from './key-fit.ts';

interface Pair {
  source: string;
  target: string;
}

/** The source is read only while its own mark names this tenant as the target (the target's claim alone is not enough). */
export async function refuseOtherSource(tx: TenantTx, target: string): Promise<void> {
  await sql`set transaction read only`.execute(tx.db); // from here on this transaction can only look
  const t = await tx.db.selectFrom('platform.tenant').select('moved_to').executeTakeFirst();
  if (t?.moved_to !== target) throw new RestoreRefused('not_the_source');
}

/** The key is asked again here: with one that does not fit, the copied rows would recognise nobody. */
export const erasuresOfSource = (
  db: Database,
  { source, target }: Pair,
  keys: FingerprintKeys | undefined,
): Promise<ErasureCopy[]> =>
  db.withTenant(source, async (tx) => {
    await refuseOtherSource(tx, target);
    await refuseUnfitKeys(tx, keys);
    return erasuresOf(tx);
  });

/** `hold`: the locks and the maintenance check of a batch, for each transaction that writes. */
export async function copyErasures(
  db: Database,
  { target }: Pair,
  keys: FingerprintKeys | undefined,
  all: readonly ErasureCopy[],
  hold: (tx: TenantTx) => Promise<void>,
): Promise<{ entries: number; prints: number }> {
  const done = { entries: 0, prints: 0 };
  for (const page of pagesOf(all)) {
    const added = await db.withTenant(target, async (tx) => {
      await hold(tx);
      return addErasureCopies(tx, keys, page);
    });
    done.entries += added.entries;
    done.prints += added.prints;
  }
  return done;
}

/** Refuses while the old clinic knows an erasure that is not here (ids of records only are ever read out). */
export async function refuseErasuresLeft(db: Database, { source, target }: Pair): Promise<void> {
  const all = await db.withTenant(source, async (tx) => {
    await refuseOtherSource(tx, target);
    return erasuresOf(tx);
  });
  if ((await db.withTenant(target, (tx) => erasuresMissing(tx, all))).length > 0)
    throw new RestoreRefused('erasures_not_copied');
}
