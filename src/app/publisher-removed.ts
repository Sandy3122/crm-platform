// M6-08's open half: when a Membership is removed, the automations that person published KEEP RUNNING (the engine
// acts as the system, not as them), but the tenant's administrators have to be told. Without this, a clinic learns
// only when someone tries to resume a paused workflow and the publish escalation rule refuses it, because the
// publisher who held the permissions is gone.
//
// It lives in the composition root because it joins two sides the platform may not join itself: the automation
// module's own read (`liveWorkflowsPublishedBy`) and the Task module's admin alert
// (`.dependency-cruiser.cjs` platform-does-not-import-modules). The member route takes it as one optional port.
import { createTask, type TaskCtx } from '../modules/task/index.ts';
import { audit } from '../platform/audit/index.ts';
import { liveWorkflowsPublishedBy } from '../platform/automation/reads.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import type { WorkRegistry } from '../platform/work/index.ts';

/** The fixed code the Task is titled with: no name of the person, no name of the workflow (PADR-053). */
export const PUBLISHER_REMOVED_CODE = 'automation.publisher_removed';

/** What the member route calls, in the removal's own transaction. */
export type PublisherRemoved = (
  tx: TenantTx,
  a: { membershipId: string; correlationId: string },
) => Promise<void>;

export function publisherRemovedNotices(deps: { clock: Clock; registry: WorkRegistry }): PublisherRemoved {
  return async (tx, a) => {
    const workflowIds = await liveWorkflowsPublishedBy(tx, a.membershipId);
    for (const workflowId of workflowIds) {
      await createTask(
        {
          tx,
          clock: deps.clock,
          registry: deps.registry,
          actor: { actorType: 'automation', actorId: workflowId, correlationId: a.correlationId },
          origin: 'automation',
        } satisfies TaskCtx,
        {
          typeCode: 'admin_alert',
          title: PUBLISHER_REMOVED_CODE,
          // the tenant's administrators own it, not a Location
          locationId: null,
          // one Task per workflow per removed Membership: a second removal of the same person finds it already made
          executionKey: `wf_publisher_gone:${workflowId}:${a.membershipId}`,
        },
      );
      // WHICH automation, on the record an administrator can follow. The Task itself carries a fixed code and no
      // name (PADR-053), and `task.task` has no column for a workflow - only for a workflow RUN, and this notice is
      // about the workflow, not a run of it. So the reference goes in the audit trail, where the publish, pause and
      // resume of the same workflow already are: an administrator reading "the publisher of this automation is gone"
      // can see it next to the publish it answers. A workflow id and a Membership id are ids, not personal data.
      // Giving `task.task` its own workflow column needs a migration slot and is the owner's decision (isolation
      // audit of M6, 2026-12-04, finding L3).
      await audit(tx, {
        actorType: 'system',
        actorId: null,
        action: 'automation.publisher_removed',
        entityType: 'workflow',
        entityId: workflowId,
        correlationId: a.correlationId,
        data: { membership_id: a.membershipId },
      });
    }
  };
}
