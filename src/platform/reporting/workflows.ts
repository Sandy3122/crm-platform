// Workflow run analytics (M7-11; PADR-052 "workflow analytics", 051): runs by workflow and version, state, reason, who
// started them (origin) and chain depth, per month, read from the published run-fact view `platform.rv_workflow_run_fact`
// (ids, codes and times only; PADR-034). A workflow has no Location, so the report is the tenant's: it needs
// `reports.view` and `workflows.view` tenant-wide. It is read live on the primary under a 10 s limit and is not a stored
// rollup, so its "data as of" is the moment of the read. Run facts are kept for 13 months (owner decision 2026-11-29;
// the pruner is M6-11's), so the answer says from which month the facts are kept: `retainedFrom`. The per-step history
// is pruned at 90 days and is not part of this report.
// Counted per Setup (M16-08a2; amendment 2 to PADR-101): each Setup of an automation has a run of its own, so one event
// counts once for each Setup that started, and a Setup whose conditions were not true counts as `exited` /
// `setup_not_matched`. An automation with one Setup counts exactly as before. The API description says so.

import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { deletionReady } from '../deletion/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access } from '../policy/index.ts';

/** More groups than this are cut and the answer says so. */
export const WORKFLOW_REPORT_MAX_ROWS = 1000;
/** How long run facts are kept (owner decision 2026-11-29: 13 months for runs and the view over them). */
export const RUN_FACT_MONTHS = 13;
const STATEMENT_LIMIT = '10s';

export interface WorkflowRunRow {
  period: string;
  workflowId: string;
  workflowName: string | null;
  workflowVersion: number;
  state: string;
  reason: string | null;
  origin: string;
  chainDepth: number;
  runs: number;
}
export interface WorkflowRunReport {
  dataAsOf: Date;
  truncated: boolean;
  /** the first month run facts are kept for (13 months back); earlier months are or will be pruned */
  retainedFrom: string;
  rows: WorkflowRunRow[];
}

const monthStart = (iso: string) => new Date(`${iso}T00:00:00Z`);
const nextMonth = (iso: string) => {
  const d = monthStart(iso);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
};

/** The viewer needs `reports.view` and `workflows.view` for the whole tenant (a workflow has no Location). */
export async function readWorkflowRuns(
  tx: TenantTx,
  access: Access,
  deps: { clock: Clock },
  q: { from: string; to: string },
): Promise<WorkflowRunReport> {
  if (!(await access.can('reports.view')) || !(await access.can('workflows.view')))
    throw new ProblemError('forbidden');
  const now = deps.clock.now();
  // the 10 s limit holds for this transaction only; a slow statement is cancelled, not left running
  await sql`select pg_catalog.set_config('statement_timeout', ${STATEMENT_LIMIT}, true)`.execute(tx.db);
  // M15-DEL1 (PADR-107): a deleted automation's runs keep its name (schema 110; before it the view has no such column)
  const name = (await deletionReady(tx)) ? sql`coalesce(w.name, f.workflow_name)` : sql`w.name`;
  const r = await sql<{
    period: string;
    workflow_id: string | null;
    workflow_name: string | null;
    workflow_version: number;
    state: string;
    reason: string | null;
    origin: string;
    chain_depth: number;
    runs: number;
  }>`
    select to_char(date_trunc('month', f.created_at at time zone 'UTC'), 'YYYY-MM-DD') as period,
           f.workflow_id, ${name} as workflow_name, f.workflow_version, f.state, f.reason, f.origin, f.chain_depth,
           count(*)::int as runs
    from platform.rv_workflow_run_fact f
    left join platform.workflow w on w.tenant_id = f.tenant_id and w.id = f.workflow_id
    where f.created_at >= ${monthStart(q.from)} and f.created_at < ${nextMonth(q.to)}
    group by 1, f.workflow_id, ${name}, f.workflow_version, f.state, f.reason, f.origin, f.chain_depth
    order by 1, f.workflow_id, f.workflow_version, f.state, f.reason nulls first, f.origin, f.chain_depth
    limit ${WORKFLOW_REPORT_MAX_ROWS + 1}`.execute(tx.db);
  const kept = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - RUN_FACT_MONTHS, 1));
  return {
    dataAsOf: now,
    truncated: r.rows.length > WORKFLOW_REPORT_MAX_ROWS,
    retainedFrom: kept.toISOString().slice(0, 10),
    rows: r.rows.slice(0, WORKFLOW_REPORT_MAX_ROWS).map((x) => ({
      period: x.period,
      // M15-DEL1 (PADR-107): a deleted automation's runs keep its name; their id is gone, answered as ''
      workflowId: x.workflow_id ?? '',
      workflowName: x.workflow_name,
      workflowVersion: x.workflow_version,
      state: x.state,
      reason: x.reason,
      origin: x.origin,
      chainDepth: x.chain_depth,
      runs: x.runs,
    })),
  };
}
