// Test support: a workflow with one WAITING run about a given record, written as the owner role (bypassing the engine), for
// tests that need "a run is waiting for this record" without a booking or a wait step. Synthetic ids only.
import type pg from 'pg';
import { uuidv7 } from '../../src/platform/ids.ts';

export async function seedWaitingRun(
  owner: pg.Client,
  tenantId: string,
  entityType: string,
  entityId: string,
): Promise<{ runId: string; workflowId: string }> {
  const wf = await owner.query(
    `insert into platform.workflow (tenant_id, name, trigger_event, definition, created_at)
     values ($1, $2, 'seed.event', '{"steps":[]}'::jsonb, now()) returning id`,
    [tenantId, `seed-${uuidv7()}`],
  );
  const workflowId = wf.rows[0].id as string;
  const run = await owner.query(
    `insert into platform.workflow_run (tenant_id, workflow_id, workflow_version, entity_type, entity_id, trigger_event_id,
       trigger_entity_version, origin, chain_depth, state, correlation_id, created_at, updated_at)
     values ($1, $2, 1, $3, $4, $5, 1, 'user', 0, 'waiting', $6, now(), now()) returning id`,
    [tenantId, workflowId, entityType, entityId, uuidv7(), uuidv7()],
  );
  return { runId: run.rows[0].id as string, workflowId };
}

export const runState = async (owner: pg.Client, runId: string): Promise<string> => {
  const r = await owner.query(`select state, reason from platform.workflow_run where id = $1`, [runId]);
  return `${r.rows[0].state}/${r.rows[0].reason}`;
};
