// A Setup id that comes back (M16-08d B4, amendment 2 point 5). Runs, their history and the run report count per Setup id,
// and a run of a Setup blocks a second chase of the same Setup for its record (`workflow_run_one_active_setup`). So an id a
// later published version dropped must not come back meaning something else while runs of it are kept: they would be
// counted with, and stand in the way of, a Setup that is not theirs. The builder gives every new Setup a new id (its
// `usedIds`), so a normal click never meets this refusal: a Setup removed, published and added again gets a new id.
// Going back to an earlier version stays possible: the id comes back with the same conditions and steps, and that is
// allowed. Codes and ids only: never a Setup's title or a value of its steps.
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import { OLD_FORM_SETUP_ID, type Setup, setupsOf } from './setups.ts';

/** What a Setup does: its mode, its conditions and its steps. The title may change freely. */
const contentOf = (s: Setup): { mode: unknown; conditions: unknown; steps: unknown } => ({
  mode: s.mode,
  conditions: s.conditions,
  steps: s.steps,
});

/**
 * The first Setup of `definition` whose id a later published version of the workflow dropped, that comes back with other
 * conditions or steps than it had in the last version that had it, while the workflow still has runs of it. Null when
 * there is none (always for a workflow never published). Read in the publish's own transaction.
 */
export async function reusedSetupId(
  tx: TenantTx,
  workflowId: string,
  definition: unknown,
): Promise<string | null> {
  const mine = setupsOf(definition);
  if (mine.length === 0) return null;
  const versions = await tx.db
    .selectFrom('platform.workflow_version')
    .select(['version', 'definition'])
    .where('workflow_id', '=', workflowId)
    .orderBy('version', 'desc')
    .execute();
  const [latest, ...older] = versions;
  if (!latest) return null;
  const live = new Set(setupsOf(latest.definition).map((s) => s.id));
  for (const s of mine) {
    if (live.has(s.id)) continue; // kept by the live version: an ordinary edit
    const before = older
      .map((v) => setupsOf(v.definition).find((x) => x.id === s.id))
      .find((x) => x !== undefined);
    if (!before) continue; // never published: a new Setup
    // jsonb equality: the same content whatever the order of its keys (a version back is allowed)
    const same = await sql<{ same: boolean }>`
      select ${JSON.stringify(contentOf(s))}::jsonb = ${JSON.stringify(contentOf(before))}::jsonb as same`.execute(
      tx.db,
    );
    if (same.rows[0]?.same === true) continue;
    const run = await tx.db
      .selectFrom('platform.workflow_run')
      .select('id')
      .where('workflow_id', '=', workflowId)
      .where(sql`coalesce(setup_id, ${OLD_FORM_SETUP_ID})`, '=', s.id)
      .limit(1)
      .executeTakeFirst();
    if (run) return s.id;
  }
  return null;
}

/** The refusal of `reusedSetupId`: 400 `setups.id` `reused`. The builder's words say to add it as a new Setup. */
export async function assertSetupIdsNotReused(
  tx: TenantTx,
  workflowId: string,
  definition: unknown,
): Promise<void> {
  if ((await reusedSetupId(tx, workflowId, definition)) !== null)
    throw new ProblemError('bad_request', { errors: [{ field: 'setups.id', code: 'reused' }] });
}
