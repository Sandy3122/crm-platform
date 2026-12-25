// Workflow draft and publish lifecycle (PADR-051 `05d` 81-83, 89, 134-138; M6-03). A workflow row is the live,
// currently-running copy; the `draft_*` columns hold an edit in progress that no run ever reads. Publishing snapshots
// the draft into an immutable `platform.workflow_version` row (select+insert grant only — no update, no delete) and
// copies it onto the live columns, so every in-flight run keeps reading the version it was pinned to at run creation
// (see the single read site in `engine.ts`'s workflow-timer handler) even after a later publish changes the live copy.
// Pause, resume and archive here are plain state changes only: what pause does to already-waiting runs, re-publish's
// "cancel in-flight" option, and the version-compare on a late event are M6-05, not this file.
import { createHash } from 'node:crypto';
import { type AuditValue, audit } from '../audit/index.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx } from '../db/index.ts';
import { ProblemError } from '../http/problems.ts';
import type { Access, Actor } from '../policy/index.ts';
import { enqueue, type WorkRegistry } from '../work/index.ts';
import {
  assertNameAllowed,
  assertNoChainCycle,
  type StoredDefinition,
  validateDefinition,
  WORKFLOW_TIMER_KIND,
} from './engine.ts';
import {
  assertActionDraftAllowed,
  assertNotOperator,
  assertPublisherMayPublish,
  assertTypedTextAllowed,
} from './publish-check.ts';
import { endWaitingRuns } from './records.ts';
import type { AutomationRegistry } from './registry.ts';
import { assertDefinitionReadable, assertSetupsPublishable, stepCountOf } from './setups.ts';

export interface LifecycleDeps {
  clock: Clock;
  access: Access;
  automation: AutomationRegistry;
  actor: Actor;
  correlationId: string;
}

async function auditWorkflow(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'actor' | 'correlationId'>,
  action: string,
  workflowId: string,
  data: Record<string, AuditValue | AuditValue[]>,
): Promise<void> {
  // Every publish, pause and archive is audited (PADR-051 `05d` 138): IDs and codes only.
  await audit(tx, {
    actorType: deps.actor.kind,
    actorId: deps.actor.id,
    action,
    entityType: 'workflow',
    entityId: workflowId,
    correlationId: deps.correlationId,
    data,
  });
}

/**
 * A protected system workflow (M6-12) is not editable through the ordinary workflow routes: it IS a notification
 * type, and its wording, timing and Locations are changed on the notification-type routes, which keep the type's
 * row and the workflow's definition in step. Refusing here is what makes "a tenant never edits the trigger" true.
 */
async function assertNotSystem(tx: TenantTx, workflowId: string): Promise<void> {
  const r = await tx.db
    .selectFrom('platform.workflow')
    .select('system_type')
    .where('id', '=', workflowId)
    .executeTakeFirst();
  if (r?.system_type)
    throw new ProblemError('bad_request', { errors: [{ field: 'status', code: 'system_workflow' }] });
}

/** A brand-new workflow, in `draft`, with no live definition and no pinned version yet: it can never run until
 *  `publishDraft` is called. `version` starts at 0 (not the column default 1) so the first publish becomes
 *  version 1, the same numbering a republish produces for version 2 and onward. */
export async function createDraft(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'automation'>,
  clock: Clock,
  input: { name: string; triggerEvent: string; definition: StoredDefinition; allowChained?: boolean },
): Promise<{ id: string }> {
  await deps.access.require('workflows.manage');
  assertNameAllowed(input.name);
  // Validated at draft time too, not only at publish (isolation-auditor, 2026-11-28): a draft is still
  // tenant data under RLS, but 000008's rule — step parameters are catalogue codes, never free text or
  // personal data — must hold for every definition this table stores, draft or published.
  validateDefinition(input.definition, input.triggerEvent, deps.automation);
  // M16-08b: a typed value only where it is allowed (ordinary text), already in a draft
  await assertTypedTextAllowed(tx, deps.access, input.definition, deps.automation);
  await assertActionDraftAllowed(tx, deps.access, input.definition, deps.automation, input.triggerEvent);
  try {
    const now = clock.now();
    const r = await tx.db
      .insertInto('platform.workflow')
      .values({
        name: input.name,
        // placeholder live columns: a draft never matches startRuns' `status = 'active'` filter, so these
        // values are never read by a run; they exist only because the columns are not null.
        trigger_event: input.triggerEvent,
        definition: JSON.stringify({ steps: [] }),
        allow_chained: false,
        status: 'draft',
        version: 0,
        draft_definition: JSON.stringify(input.definition),
        draft_trigger_event: input.triggerEvent,
        draft_allow_chained: input.allowChained === true,
        draft_updated_at: now,
        created_at: now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { id: r.id };
  } catch (e) {
    if ((e as { code?: string })?.code === '23505')
      throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'duplicate' }] });
    throw e;
  }
}

/** Updates the draft columns only; never touches what a run reads. Any status (even `archived`? no — archived
 *  is terminal and refuses an edit, since there is no path back to draft for an archived workflow in M6-03). */
export async function editDraft(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'automation'>,
  clock: Clock,
  workflowId: string,
  input: { triggerEvent: string; definition: StoredDefinition; allowChained?: boolean },
): Promise<void> {
  await deps.access.require('workflows.manage');
  await assertNotSystem(tx, workflowId);
  validateDefinition(input.definition, input.triggerEvent, deps.automation);
  await assertTypedTextAllowed(tx, deps.access, input.definition, deps.automation);
  await assertActionDraftAllowed(tx, deps.access, input.definition, deps.automation, input.triggerEvent);
  const row = await tx.db
    .selectFrom('platform.workflow')
    .select('status')
    .where('id', '=', workflowId)
    .executeTakeFirst();
  if (!row) throw new ProblemError('not_found');
  if (row.status === 'archived')
    throw new ProblemError('bad_request', { errors: [{ field: 'status', code: 'archived' }] });
  await tx.db
    .updateTable('platform.workflow')
    .set({
      draft_definition: JSON.stringify(input.definition),
      draft_trigger_event: input.triggerEvent,
      draft_allow_chained: input.allowChained === true,
      draft_updated_at: clock.now(),
    })
    .where('id', '=', workflowId)
    .execute();
}

/** Publishes the current draft: validates it, requires the publish permission(s), runs the cycle check against
 *  every other live `active` workflow, writes one immutable `workflow_version` row, then copies that version onto
 *  the live columns and bumps `workflow.version`. A `draft` workflow becomes `active`; `active` or `paused` stay
 *  as they are (pause/resume are independent of publish, M6-03 design note). Refuses an empty or archived draft. */
export async function publishDraft(
  tx: TenantTx,
  deps: LifecycleDeps,
  workflowId: string,
  opts: { cancelInFlight?: boolean } = {},
): Promise<{ id: string; version: number; cancelledRuns: number }> {
  const row = await tx.db
    .selectFrom('platform.workflow')
    .select([
      'id',
      'name',
      'status',
      'version',
      'draft_definition',
      'draft_trigger_event',
      'draft_allow_chained',
    ])
    .where('id', '=', workflowId)
    .executeTakeFirst();
  if (!row) throw new ProblemError('not_found');
  await assertNotSystem(tx, workflowId);
  if (row.status === 'archived')
    throw new ProblemError('bad_request', { errors: [{ field: 'status', code: 'archived' }] });
  if (row.draft_definition === null || row.draft_trigger_event === null)
    throw new ProblemError('bad_request', { errors: [{ field: 'draft', code: 'empty' }] });

  const definition = row.draft_definition as StoredDefinition;
  const triggerEvent = row.draft_trigger_event;
  const chained = row.draft_allow_chained === true;

  // Permission before validation (isolation-auditor, 2026-11-28): a member without workflows.publish must
  // get a plain 403, not 400 validation detail about a draft they are not allowed to publish anyway.
  await deps.access.require('workflows.publish');
  if (chained) await deps.access.require('workflows.publish_chained');
  validateDefinition(definition, triggerEvent, deps.automation);
  // the escalation rule (PADR-051 05d 135), checked again at every publish: the publisher holds every permission the
  // actions need, tenant-wide (M6-08)
  await assertPublisherMayPublish(tx, deps.access, deps.actor, definition, deps.automation, triggerEvent);
  if (chained)
    await assertNoChainCycle(
      tx,
      deps.automation,
      { name: row.name, triggerEvent, definition },
      { id: workflowId },
    );
  // M16-08a1: last, so a draft that is wrong in another way is told that first
  assertSetupsPublishable(definition);

  const now = deps.clock.now();
  const serialized = JSON.stringify(definition);
  const nextVersion = row.version + 1;
  try {
    await tx.db
      .insertInto('platform.workflow_version')
      .values({
        workflow_id: workflowId,
        version: nextVersion,
        definition: serialized,
        trigger_event: triggerEvent,
        allow_chained: chained,
        content_hash: createHash('sha256').update(serialized).digest('hex'),
        published_by: deps.actor.kind === 'membership' ? deps.actor.id : null,
        published_at: now,
      })
      .execute();
  } catch (e) {
    // Two publishes of the same draft racing: the loser's unique(workflow_id, version) insert fails. The
    // version number was read from a stale row; the caller should retry (optimistic concurrency, no lock
    // held across the whole publish — matches how `publishWorkflow`'s duplicate-name race is handled).
    if ((e as { code?: string })?.code === '23505')
      throw new ProblemError('bad_request', { errors: [{ field: 'version', code: 'stale' }] });
    throw e;
  }

  const updated = await tx.db
    .updateTable('platform.workflow')
    .set({
      definition: serialized,
      trigger_event: triggerEvent,
      allow_chained: chained,
      version: nextVersion,
      status: row.status === 'draft' ? 'active' : row.status,
      draft_definition: null,
      draft_trigger_event: null,
      draft_allow_chained: null,
      draft_updated_at: null,
    })
    .where('id', '=', workflowId)
    .where('version', '=', row.version) // fenced: refuses if another publish already moved the version on
    .executeTakeFirst();
  if (updated.numUpdatedRows !== 1n)
    throw new ProblemError('bad_request', { errors: [{ field: 'version', code: 'stale' }] });

  // "Cancel in-flight runs" (PADR-051 `05d` 82), the admin's choice at publish: every waiting run still pinned to an
  // older version stops now, its remaining steps dropped and logged on the run. Without the flag they carry on, each
  // on its own version. Moving a run onto the new version is not offered.
  let cancelledRuns = 0;
  if (opts.cancelInFlight === true) {
    // M16-08a2: with every Setup of their passes, also one a worker starts at this very moment (records.ts)
    cancelledRuns = await endWaitingRuns(
      tx,
      { workflowId, versionBelow: nextVersion },
      'cancelled_by_publish',
      now,
    );
  }

  await auditWorkflow(tx, deps, 'workflow.published', workflowId, {
    trigger_event: triggerEvent,
    chained,
    version: nextVersion,
    steps: stepCountOf(definition),
    ...(opts.cancelInFlight === true ? { cancelled_runs: cancelledRuns } : {}),
  });
  return { id: workflowId, version: nextVersion, cancelledRuns };
}

/** A fixed, auditable set of pause reasons — never free text (isolation-auditor, 2026-11-28): a route that let
 *  staff type a reason could put a name or a phone number straight into `pause_reason` and the audit log. */
export type PauseReason = 'manual' | 'circuit_breaker';

/** Stops new runs starting and holds future ticks of waiting runs at the status check in the step executor
 *  (unchanged logic, `engine.ts`); M6-05 covers re-evaluating held waits on resume. Publish permission covers
 *  pause (PADR-051 `05d` 134). */
export async function pauseWorkflow(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'actor' | 'correlationId'>,
  workflowId: string,
  reason: PauseReason = 'manual',
): Promise<void> {
  await deps.access.require('workflows.publish');
  await assertNotOperator(tx, deps.actor);
  await assertNotSystem(tx, workflowId);
  const r = await tx.db
    .updateTable('platform.workflow')
    .set({ status: 'paused', pause_reason: reason })
    .where('id', '=', workflowId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw new ProblemError('not_found');
  await auditWorkflow(tx, deps, 'workflow.paused', workflowId, { reason: reason ?? null });
}

/** Resumes a paused workflow back to active. Re-activating is publishing in effect (`05d` 134 puts "activate" under
 *  `workflows.publish`), so the escalation rule applies again: the person resuming must hold every permission the
 *  workflow's actions need, which matters most for one the circuit breaker stopped. Re-evaluating held waits is M6-05. */
export async function resumeWorkflow(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'actor' | 'correlationId' | 'automation' | 'clock'> & {
    registry: WorkRegistry;
  },
  workflowId: string,
): Promise<{ wokenRuns: number }> {
  await deps.access.require('workflows.publish');
  await assertNotOperator(tx, deps.actor);
  await assertNotSystem(tx, workflowId);
  const live = await tx.db
    .selectFrom('platform.workflow')
    .select(['name', 'definition', 'trigger_event', 'allow_chained'])
    .where('id', '=', workflowId)
    .where('status', '=', 'paused')
    .executeTakeFirst();
  if (!live) throw new ProblemError('not_found');
  // M16-08a1: a definition that cannot be read is refused before any check could pass on "no steps"
  assertDefinitionReadable(live.definition);
  await assertPublisherMayPublish(
    tx,
    deps.access,
    deps.actor,
    live.definition as StoredDefinition,
    deps.automation,
    live.trigger_event,
  );
  // Resuming is publishing in effect, so the cycle check runs again (A4 (e), independent review 2026-12-03): while
  // this one was paused another chained workflow may have been published that closes a loop with it. Refusing here
  // is the only place that can catch it, because the pause itself is not a refusal.
  if (live.allow_chained)
    await assertNoChainCycle(
      tx,
      deps.automation,
      {
        name: live.name,
        triggerEvent: live.trigger_event,
        definition: live.definition as StoredDefinition,
      },
      { id: workflowId },
    );
  // M16-08a1: resuming is publishing in effect, so the Setups gate holds here too, last
  assertSetupsPublishable(live.definition);
  const r = await tx.db
    .updateTable('platform.workflow')
    .set({ status: 'active', pause_reason: null })
    .where('id', '=', workflowId)
    .where('status', '=', 'paused')
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw new ProblemError('not_found');
  // Wake every run the pause held (they stayed `waiting`). Each tick re-reads its record: a wait not yet due sleeps
  // again until its time; a step whose deadline passed during the pause is dropped and logged on the run, never
  // sent late; one that is due and still valid goes now, once (the execution key makes a repeat harmless).
  // A run that already has a READY timer needs none: it will be claimed after this commit and sees `active`. A run
  // whose timer is CLAIMED right now may have read `paused` just before this commit and finished its tick, so it gets
  // a new one. That one carries NO dedupe key on purpose: a key coalesces only with ready items, and two items with
  // the same key (the claimed one going back to ready, and this one) collide on the unique index and loop errors
  // until the lease ends. Two timers for one run are harmless: the run row is locked for update and the execution
  // key stops a second send.
  const held = (
    await sql<{ id: string; correlation_id: string; has_ready: boolean }>`
      select r.id, r.correlation_id,
             exists (select 1 from platform.work_item w
                     where w.kind = ${WORKFLOW_TIMER_KIND} and w.ref_id = r.id and w.state = 'ready') as has_ready
      from platform.workflow_run r
      where r.workflow_id = ${workflowId} and r.state = 'waiting'`.execute(tx.db)
  ).rows;
  for (const run of held) {
    if (run.has_ready) continue;
    await enqueue(tx, deps.registry, deps.clock, {
      kind: WORKFLOW_TIMER_KIND,
      correlationId: run.correlation_id,
      refType: 'workflow_run',
      refId: run.id,
    });
  }
  await auditWorkflow(tx, deps, 'workflow.resumed', workflowId, { runs: held.length });
  return { wokenRuns: held.length };
}

/** Archives a workflow: terminal in M6-03 (no un-archive). Stops new runs via the existing `status = 'active'`
 *  filter in `startRuns`; "cancel in-flight" is M6-05. */
export async function archiveWorkflow(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'actor' | 'correlationId' | 'clock'>,
  workflowId: string,
): Promise<void> {
  await deps.access.require('workflows.publish');
  await assertNotOperator(tx, deps.actor);
  await assertNotSystem(tx, workflowId);
  const r = await tx.db
    .updateTable('platform.workflow')
    .set({ status: 'archived' })
    .where('id', '=', workflowId)
    .where('status', 'in', ['active', 'paused'])
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) throw new ProblemError('not_found');
  // Archive is terminal (no un-archive): exit every waiting run of this workflow now, in the same
  // transaction, rather than leaving the step executor's own archived-status check (engine.ts) as the only
  // thing that stops them — belt and braces for a rolling deploy where an older copy has not learned about
  // `archived` yet (migration-reviewer, 2026-11-28).
  // M16-08a2: with every Setup of their passes, also one a worker starts at this very moment (records.ts)
  await endWaitingRuns(tx, { workflowId }, 'workflow_archived', deps.clock.now());
  await auditWorkflow(tx, deps, 'workflow.archived', workflowId, {});
}
