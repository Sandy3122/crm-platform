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
import { assertSetupIdsNotReused } from './setup-ids.ts';
import {
  assertDefinitionReadable,
  assertSetupsPublishable,
  draftHasSetupsSql,
  stepCountOf,
} from './setups.ts';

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

/**
 * The version of a workflow as its editor reads it (M16-08d, G4): its name, its published `version` and the stamp of its
 * draft. It moves with every draft save, every rename and every publish, and with nothing else, so pausing an automation
 * never makes an open editor stale. The published version is in it because a publish clears the draft stamp: without it,
 * an automation with no draft would show the same version again after another person's save and publish (audit, HIGH).
 * The draft stamp (`draft_updated_at`) only ever moves forward (`nextDraftStamp`), so two saves in the same millisecond
 * still differ. Strong ETag text, without the quotes.
 */
export function workflowEtagOf(w: { name: string; version: number; draftUpdatedAt: Date | null }): string {
  return createHash('sha256')
    .update(`${w.name}\u0000${w.version}\u0000${w.draftUpdatedAt?.getTime() ?? 'none'}`)
    .digest('base64url')
    .slice(0, 22);
}

/**
 * The next draft stamp: the clock's time, but always at least a millisecond after the one before, so it is a version
 * that never repeats (the clock of a test stands still; two saves can share a millisecond). Milliseconds, so the stamp a
 * reader holds as a JavaScript date is exactly the stored one.
 */
const nextDraftStamp = (now: Date) =>
  sql<Date>`greatest(${now}::timestamptz, date_trunc('milliseconds', draft_updated_at) + interval '1 millisecond')`;

/** The row an editor's write is checked against: what `workflowEtagOf` is made of, and what refuses a write. */
async function editableRow(tx: TenantTx, workflowId: string) {
  const r = await tx.db
    .selectFrom('platform.workflow')
    .select([
      'status',
      'name',
      'system_type',
      'version',
      sql<Date | null>`date_trunc('milliseconds', draft_updated_at)`.as('stamp'),
      draftHasSetupsSql().as('setups_draft'),
    ])
    .where('id', '=', workflowId)
    .executeTakeFirst();
  if (!r) return undefined;
  const stamp = r.stamp === null ? null : new Date(r.stamp);
  return {
    status: r.status,
    name: r.name,
    systemType: r.system_type,
    version: r.version,
    draftUpdatedAt: stamp,
    setupsDraft: r.setups_draft === true,
  };
}

/** The version an editor's write must still find, checked in the UPDATE itself (compare-and-set). */
const stillAt = (row: { name: string; version: number; draftUpdatedAt: Date | null }) =>
  sql<boolean>`name = ${row.name} and version = ${row.version}
    and date_trunc('milliseconds', draft_updated_at) is not distinct from ${row.draftUpdatedAt}::timestamptz`;

/** The ETag of a row an UPDATE answered. */
const etagOfWritten = (w: { name: string; version: number; draft_updated_at: Date | string | null }) =>
  workflowEtagOf({ name: w.name, version: w.version, draftUpdatedAt: asStamp(w.draft_updated_at) });

/**
 * Updates the draft columns only; never touches what a run reads. An archived workflow refuses the edit (terminal; there
 * is no path back to draft). `expectedEtag` (M16-08d, G4): the version the editor read (`workflowEtagOf`); another one is
 * 412, checked again inside the UPDATE itself (compare-and-set), so of two saves of the same version one wins and the
 * other is 412. Without it the save replaces a draft of the older form as it always did, but never a draft with Setups:
 * that one only the builder writes, so a save without the version (an older screen or client) is 428, checked in the same
 * UPDATE. Answers the new version.
 */
export async function editDraft(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'automation'>,
  clock: Clock,
  workflowId: string,
  input: {
    triggerEvent: string;
    definition: StoredDefinition;
    allowChained?: boolean;
    expectedEtag?: string;
  },
): Promise<{ etag: string }> {
  await deps.access.require('workflows.manage');
  await assertNotSystem(tx, workflowId);
  validateDefinition(input.definition, input.triggerEvent, deps.automation);
  await assertTypedTextAllowed(tx, deps.access, input.definition, deps.automation);
  await assertActionDraftAllowed(tx, deps.access, input.definition, deps.automation, input.triggerEvent);
  const row = await editableRow(tx, workflowId);
  if (!row) throw new ProblemError('not_found');
  if (row.status === 'archived')
    throw new ProblemError('bad_request', { errors: [{ field: 'status', code: 'archived' }] });
  if (input.expectedEtag !== undefined && input.expectedEtag !== workflowEtagOf(row))
    throw new ProblemError('precondition_failed');
  if (input.expectedEtag === undefined && row.setupsDraft) throw new ProblemError('precondition_required');
  let update = tx.db
    .updateTable('platform.workflow')
    .set({
      draft_definition: JSON.stringify(input.definition),
      draft_trigger_event: input.triggerEvent,
      draft_allow_chained: input.allowChained === true,
      draft_updated_at: nextDraftStamp(clock.now()),
    })
    .where('id', '=', workflowId)
    .where('status', '<>', 'archived');
  // the compare-and-set: what the version was made of must still hold when the row is written; without a version, the
  // stored draft must still be of the older form (a draft with Setups saved in between is not replaced either)
  update =
    input.expectedEtag !== undefined
      ? update.where(stillAt(row))
      : update.where(sql<boolean>`not ${draftHasSetupsSql()}`);
  const written = await update.returning(['name', 'version', 'draft_updated_at']).executeTakeFirst();
  if (written) return { etag: etagOfWritten(written) };
  if (input.expectedEtag !== undefined) throw new ProblemError('precondition_failed');
  const now = await editableRow(tx, workflowId);
  throw new ProblemError(now && now.status !== 'archived' ? 'precondition_required' : 'not_found');
}

const asStamp = (v: Date | string | null): Date | null => (v === null ? null : new Date(v));

/**
 * Changes an automation's name (M16-08d, G5), with the checks of a new one: not empty, not the platform's own
 * `notification:` names (`name_reserved`), not a name the tenant already uses (`duplicate`). A protected system workflow
 * and an archived one refuse it. `expectedEtag` is the version the editor read: another one is 412, checked again in the
 * UPDATE itself. The name is the tenant's word for an automation, never a person's; it is not audited, as a draft save is
 * not. Answers the new version.
 */
export async function renameWorkflow(
  tx: TenantTx,
  deps: Pick<LifecycleDeps, 'access' | 'actor' | 'correlationId'>,
  workflowId: string,
  input: { name: string; expectedEtag: string },
): Promise<{ etag: string }> {
  await deps.access.require('workflows.manage');
  const row = await editableRow(tx, workflowId);
  if (!row) throw new ProblemError('not_found');
  if (input.expectedEtag !== workflowEtagOf(row)) throw new ProblemError('precondition_failed');
  if (row.systemType)
    throw new ProblemError('bad_request', { errors: [{ field: 'status', code: 'system_workflow' }] });
  if (row.status === 'archived')
    throw new ProblemError('bad_request', { errors: [{ field: 'status', code: 'archived' }] });
  const name = input.name.trim();
  if (name.length === 0)
    throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'required' }] });
  assertNameAllowed(name);
  try {
    const written = await tx.db
      .updateTable('platform.workflow')
      .set({ name })
      .where('id', '=', workflowId)
      .where(stillAt(row))
      // archive is final: one that committed after the row was read is not renamed either (412, like any change between)
      .where('status', '<>', 'archived')
      .returning(['name', 'version', 'draft_updated_at'])
      .executeTakeFirst();
    if (!written) throw new ProblemError('precondition_failed');
    // that it was renamed and by whom; the names themselves stay out (ids and codes only)
    await auditWorkflow(tx, deps, 'workflow.renamed', workflowId, {});
    return { etag: etagOfWritten(written) };
  } catch (e) {
    if ((e as { code?: string })?.code === '23505')
      throw new ProblemError('bad_request', { errors: [{ field: 'name', code: 'duplicate' }] });
    throw e;
  }
}

/** Publishes the current draft: validates it, requires the publish permission(s), runs the cycle check against
 *  every other live `active` workflow, writes one immutable `workflow_version` row, then copies that version onto
 *  the live columns and bumps `workflow.version`. A `draft` workflow becomes `active`; `active` or `paused` stay
 *  as they are (pause/resume are independent of publish, M6-03 design note). Refuses an empty or archived draft.
 *  `expectedEtag` (M16-08d, independent review): the version the editor read (`workflowEtagOf`). Another one is 412 and
 *  nothing goes live, checked again in the UPDATE that fences the publish (compare-and-set), so a draft another person
 *  saved after the editor read it is never published for them. Without it the stored draft is published, as before. */
export async function publishDraft(
  tx: TenantTx,
  deps: LifecycleDeps,
  workflowId: string,
  opts: { cancelInFlight?: boolean; expectedEtag?: string } = {},
): Promise<{ id: string; version: number; cancelledRuns: number; etag: string }> {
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
      sql<Date | null>`date_trunc('milliseconds', draft_updated_at)`.as('draft_stamp'),
    ])
    .where('id', '=', workflowId)
    .executeTakeFirst();
  if (!row) throw new ProblemError('not_found');
  await assertNotSystem(tx, workflowId);
  const draftStamp = row.draft_stamp === null ? null : new Date(row.draft_stamp);
  const expectedEtag = opts.expectedEtag;
  if (expectedEtag !== undefined) {
    // the permission first, so a caller who may not publish learns nothing more than a plain 403; then the version,
    // before the draft's own state: a draft another person published or emptied in between is 412 too
    await deps.access.require('workflows.publish');
    if (expectedEtag !== workflowEtagOf({ name: row.name, version: row.version, draftUpdatedAt: draftStamp }))
      throw new ProblemError('precondition_failed');
  }
  // what a refused fence answers: 412 for an editor who sent the version it read, else the older 400 `stale`
  const stale = () =>
    expectedEtag !== undefined
      ? new ProblemError('precondition_failed')
      : new ProblemError('bad_request', { errors: [{ field: 'version', code: 'stale' }] });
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
  // M16-08d B4: a Setup id a later version dropped does not come back as another Setup while runs of it are kept
  await assertSetupIdsNotReused(tx, workflowId, definition);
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
    if ((e as { code?: string })?.code === '23505') throw stale();
    throw e;
  }

  let fence = tx.db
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
    // and if a pause, an archive or the circuit breaker's pause committed after the row was read: the status written is
    // judged from the one read, so it is never undone (an archived or paused automation does not become active again)
    .where('status', '=', row.status)
    // M16-08d (audit): and if a draft save committed after the draft was read, so the newer draft is never cleared for
    // the older one. No lock is taken for it: the workflow row is still locked once, by this UPDATE (which waits for a
    // save, rename or pause in progress and then judges the row they left), then the waiting runs, as before, so the
    // order of save, rename, pause, resume and the engine's run locks is unchanged.
    .where(
      sql`date_trunc('milliseconds', draft_updated_at)`,
      'is not distinct from',
      sql`${draftStamp}::timestamptz`,
    );
  // with a version: everything it was made of must still hold when the row is written (the name as well; the published
  // version and the draft stamp are fenced above), the same compare-and-set as a draft save (`stillAt`)
  if (expectedEtag !== undefined)
    fence = fence.where(stillAt({ name: row.name, version: row.version, draftUpdatedAt: draftStamp }));
  // the row as this publish left it: its version is the ETag of the answer, so the editor's next save sends exactly it
  const written = await fence.returning(['name', 'version', 'draft_updated_at']).executeTakeFirst();
  if (!written) throw stale();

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
  return { id: workflowId, version: nextVersion, cancelledRuns, etag: etagOfWritten(written) };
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
    .select(['name', 'definition', 'trigger_event', 'allow_chained', 'version', 'pause_reason'])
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
    // the pause and the version the checks above judged: a pause that came after the read (another resume, then the
    // circuit breaker) or a publish in between is not resumed for them; an archive in between finds nothing (404)
    .where('pause_reason', 'is not distinct from', live.pause_reason)
    .where('version', '=', live.version)
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) {
    const still = await tx.db
      .selectFrom('platform.workflow')
      .select('id')
      .where('id', '=', workflowId)
      .where('status', '=', 'paused')
      .executeTakeFirst();
    throw still
      ? new ProblemError('bad_request', { errors: [{ field: 'version', code: 'stale' }] })
      : new ProblemError('not_found');
  }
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
