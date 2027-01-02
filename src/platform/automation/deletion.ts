// Deleting an automation (M15-DEL1; PADR-107), through the one deletion helper (src/platform/deletion). A draft or an archived
// one is erased at once; a published (active or paused) one is first archived through the lifecycle path in the same
// transaction, its waiting runs ended with reason `workflow_deleted`. A built-in automation (a notification type's) is never
// deleted (409 `built_in`), and one a notification type points at blocks. Runs are history: they keep the automation's name
// and lose its id. Its published versions belong to it and go with it (crm_app may delete them, never rewrite them:
// platform.workflow_version is NO_UPDATE in tools/checks/db-catalog.ts, owner approval 2026-12-31).
import { sql } from '../db/index.ts';
import { type DeletableKind, type DeletionCtx, defineDeletable, deleteIfUnused } from '../deletion/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access, Actor } from '../policy/index.ts';
import { archiveWorkflow } from './lifecycle.ts';
import { assertNotOperator } from './publish-check.ts';
import { endWaitingRuns } from './records.ts';
import { STARTER_WORKFLOWS } from './starters.ts';

export const WORKFLOW_DELETED_REASON = 'workflow_deleted';

function workflowDeletable(deps: { access: Access; actor: Actor }): DeletableKind {
  return defineDeletable({
    name: 'workflow',
    table: 'platform.workflow',
    nameColumn: 'name',
    refs: [
      {
        kind: 'notification_types',
        table: 'platform.notification_type',
        column: 'workflow_id',
        role: 'block',
      },
      {
        kind: 'runs',
        table: 'platform.workflow_run',
        column: 'workflow_id',
        role: 'history',
        label: 'workflow_name',
      },
    ],
    beforeDelete: async (c, id) => {
      const w = await sql<{ system_type: string | null }>`
        select system_type from platform.workflow where id = ${id}`.execute(c.tx.db);
      if (w.rows[0]?.system_type) throw new ProblemError('built_in');
    },
    beforeErase: async (c, id) => {
      const w = await sql<{ status: string }>`select status from platform.workflow where id = ${id}`.execute(
        c.tx.db,
      );
      // the waiting runs end as "deleted", then a published one is archived the usual way (its own audit row)
      const ended = await endWaitingRuns(c.tx, { workflowId: id }, WORKFLOW_DELETED_REASON, c.clock.now());
      const status = w.rows[0]?.status;
      if (status === 'active' || status === 'paused')
        await archiveWorkflow(
          c.tx,
          { clock: c.clock, access: deps.access, actor: deps.actor, correlationId: c.correlationId },
          id,
        );
      // its versions go with it (they belong to it, as a Location's hours do)
      await sql`delete from platform.workflow_version where workflow_id = ${id}`.execute(c.tx.db);
      return { ended_runs: ended };
    },
  });
}

/**
 * DELETE /v1/workflows/{id}. `workflows.manage`; archiving a published one also needs `workflows.publish` (the lifecycle
 * path checks it). A deleted starter is remembered (its template code in the audit row), so seeding again never brings it back.
 */
export async function deleteWorkflow(
  c: DeletionCtx,
  deps: { access: Access; actor: Actor },
  workflowId: string,
): Promise<{ endedRuns: number }> {
  await deps.access.require('workflows.manage');
  await assertNotOperator(c.tx, deps.actor);
  const named = await sql<{
    name: string;
  }>`select name from platform.workflow where id = ${workflowId}`.execute(c.tx.db);
  const starter = STARTER_WORKFLOWS.find((s) => s.name === named.rows[0]?.name);
  const out = await deleteIfUnused(
    c,
    workflowDeletable(deps),
    workflowId,
    starter ? { starter_template: starter.template } : {},
  );
  return { endedRuns: out.ended.ended_runs ?? 0 };
}
