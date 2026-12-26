// The runtime of an operator tool (restore-tenant, tenant-lifecycle): the one place a tool builds it (M16-08a2, isolation
// review of part 2). A tool's engine starts the later Setups of an automation (`Engine.handOn`, at a restore's reminders
// step and at an opening), and follows a visit's times after a read of Unite. Both need the workflow triggers the worker
// registers: without them a later Setup's deadline would not be the trigger's own. Its notices reach the tenant's
// administrators as in the worker (an `admin_alert` Task), its log lines go to the tool's output, and the notices that
// later Setups did not start are kept for the tool to print. The actions themselves run in the worker, never here.
import { engineNoticeTasks } from '../modules/task/index.ts';
import { type EngineNotice, SETUPS_NOT_STARTED } from '../platform/automation/engine.ts';
import { listRunSteps } from '../platform/automation/reads.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { Database, TenantTx } from '../platform/db/index.ts';
import { createLogger } from '../platform/log/index.ts';
import { buildRuntime, type Runtime } from '../platform/runtime/index.ts';
import { registerWorkflowTriggers } from './workflow-triggers.ts';

/** A later Setup that did not start: ids and a reason code only. */
export interface SetupNotStarted {
  workflowId: string;
  runId: string;
  reason: string;
}

export interface ToolRuntime {
  runtime: Runtime;
  /** what this tool's engine could not start, once per notice key; a dry run prints it on its check list */
  setupsNotStarted: SetupNotStarted[];
  /**
   * Those of `setupsNotStarted` whose line on the run's history is in the database: what the transaction that committed
   * wrote, with the administrators' Task beside it. A try that was undone leaves no line, so its entry is not printed as
   * done (a second try that started the Setup after all said nothing). Read after the tool's step returned, never inside it.
   */
  committedSetupsNotStarted(db: Database, tenantId: string): Promise<SetupNotStarted[]>;
}

/**
 * `tenantId`: the business the tool works on (its `--tenant`), so that the engine's log lines name that business and not
 * `platform`. Left out only by a test that reads no log line.
 */
export function buildToolRuntime(clock: Clock, tool: string, tenantId = 'platform'): ToolRuntime {
  const log = createLogger({ clock }).with({ tenantId, correlationId: tool });
  const runtime = buildRuntime(clock, log);
  registerWorkflowTriggers(runtime.automation);
  const tasks = engineNoticeTasks({ clock, registry: runtime.registry });
  const setupsNotStarted: SetupNotStarted[] = [];
  const seen = new Set<string>();
  let current: TenantTx | null = null;
  runtime.notices.notify = async (tx, notice: EngineNotice) => {
    await tasks(tx, notice);
    // the list belongs to one transaction: a second try (withSecondTry) starts it again, so a rolled-back try lists nothing
    if (tx !== current) {
      current = tx;
      setupsNotStarted.length = 0;
      seen.clear();
    }
    if (notice.code !== SETUPS_NOT_STARTED || seen.has(`${notice.key}|${notice.runId}`)) return;
    seen.add(`${notice.key}|${notice.runId}`);
    setupsNotStarted.push({
      workflowId: notice.workflowId,
      runId: notice.runId,
      reason: String(notice.data.reason ?? ''),
    });
  };
  const committedSetupsNotStarted = async (db: Database, tenantId: string): Promise<SetupNotStarted[]> => {
    if (setupsNotStarted.length === 0) return [];
    const list = [...setupsNotStarted];
    return db.withTenant(tenantId, async (tx) => {
      const kept: SetupNotStarted[] = [];
      for (const x of list)
        if ((await listRunSteps(tx, x.runId)).some((l) => l.outcomeCode === x.reason)) kept.push(x);
      return kept;
    });
  };
  return { runtime, setupsNotStarted, committedSetupsNotStarted };
}

/** The tool's lines for them; none when every later Setup started. A dry run wrote nothing: it says what would happen. */
export const setupsNotStartedLines = (list: readonly SetupNotStarted[], dryRun = false): string[] =>
  list.length === 0
    ? []
    : [
        dryRun
          ? `CHECK later Setups of an automation that would NOT start: ${list.length}. Automation, run, reason:`
          : `CHECK later Setups of an automation that did NOT start: ${list.length}. The administrators have a Task for each. Automation, run, reason:`,
        ...list.map((x) => `  ${x.workflowId}  ${x.runId}  ${x.reason}`),
      ];
