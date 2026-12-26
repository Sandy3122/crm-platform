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

/** How many older versions are read at a time while a dropped id is looked for. */
const VERSIONS_PER_READ = 20;

/** What a Setup does: its mode, its conditions and its steps. The title may change freely. */
const contentOf = (s: Setup): { mode: unknown; conditions: unknown; steps: unknown } => ({
  mode: s.mode,
  conditions: s.conditions,
  steps: s.steps,
});

/**
 * The same JSON value whatever the order of an object's keys, as jsonb equality judges it (a stored definition comes back
 * from jsonb with its keys reordered). Arrays keep their order.
 */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => sameJson(x, b[i]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const x = a as Record<string, unknown>;
    const y = b as Record<string, unknown>;
    const keys = Object.keys(x).filter((k) => x[k] !== undefined);
    if (keys.length !== Object.keys(y).filter((k) => y[k] !== undefined).length) return false;
    return keys.every((k) => Object.hasOwn(y, k) && sameJson(x[k], y[k]));
  }
  return a === b;
}

/**
 * The first Setup of `definition` whose id a later published version of the workflow dropped, that comes back with other
 * conditions or steps than it had in the last version that had it, while the workflow still has runs of it. Null when
 * there is none (always for a workflow never published). Read in the publish's own transaction: the live version, then,
 * only when it dropped one of the ids, the older versions back to the one that last had it.
 */
export async function reusedSetupId(
  tx: TenantTx,
  workflowId: string,
  definition: unknown,
): Promise<string | null> {
  const mine = setupsOf(definition);
  if (mine.length === 0) return null;
  const latest = await tx.db
    .selectFrom('platform.workflow_version')
    .select(['version', 'definition'])
    .where('workflow_id', '=', workflowId)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!latest) return null;
  const live = new Set(setupsOf(latest.definition).map((s) => s.id));
  // kept by the live version: an ordinary edit
  const back = mine.filter((s) => !live.has(s.id));
  if (back.length === 0) return null;
  // the last older version of each of them, newest first and only as far back as needed. `setupsOf` is the one reader of a
  // stored definition (an older-form `{steps}` is the Setup `setup_1`), so the versions are looked through here, not in SQL
  const lastSeen = new Map<string, Setup>();
  let below = latest.version;
  while (lastSeen.size < back.length) {
    const page = await tx.db
      .selectFrom('platform.workflow_version')
      .select(['version', 'definition'])
      .where('workflow_id', '=', workflowId)
      .where('version', '<', below)
      .orderBy('version', 'desc')
      .limit(VERSIONS_PER_READ)
      .execute();
    for (const v of page) {
      below = v.version;
      const setups = setupsOf(v.definition);
      for (const s of back) {
        const then = lastSeen.has(s.id) ? undefined : setups.find((x) => x.id === s.id);
        if (then) lastSeen.set(s.id, then);
      }
    }
    if (page.length < VERSIONS_PER_READ) break; // the first version was in it: what is not found was never published
  }
  for (const s of back) {
    const before = lastSeen.get(s.id);
    if (!before) continue; // never published: a new Setup
    if (sameJson(contentOf(s), contentOf(before))) continue; // the same content: a version back is allowed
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
