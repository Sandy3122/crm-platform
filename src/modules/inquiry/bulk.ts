// Bulk change-stage of Inquiries (UI1-10; PADR-005, 039, 049, 074). A person sends at most 200 ids and one target
// stage; the preview counts what would change and why the rest would be skipped (it stores nothing); the apply stores
// one job (the ids and its progress) and enqueues `inquiry.bulk_stage` in the same transaction; the work moves every
// id through `moveStage`, exactly as a single change (origin `user`, the starter's Membership, the same history,
// change-feed entry, audit row and business event), and records one outcome and one audit row per id.
//
// Who may: `inquiries.bulk` (any scope) to start or preview; a job and its outcomes are read only by the Membership
// that started it (anyone else gets the unknown-id 404). For each record `inquiries.view` in its
// Location (a held Contact also needs `retention_hold.view`), else `not_found` like an unknown id, plus
// `inquiries.manage` and `inquiries.bulk` in its Location, else `not_permitted`. The starter's Membership and
// permissions are read again when the work runs. Ids and codes only: no name or error text is stored or logged.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { BulkItemOutcome } from '../../platform/db/schema.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isMembershipActive } from '../../platform/identity/index.ts';
import { isUuid } from '../../platform/ids.ts';
import { type Grants, loadGrants, type PermissionCatalogue } from '../../platform/policy/index.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import { enqueue, type WorkRegistry } from '../../platform/work/index.ts';
import type { ContactCtx } from '../contact/index.ts';
import {
  bulkCandidates,
  InquiryAlreadyInStage,
  type InquiryCtx,
  moveStage,
  resolveStageTarget,
} from './commands.ts';

export const BULK_STAGE_KIND = 'inquiry.bulk_stage';
export const BULK_JOB_REF = 'inquiry_bulk_job';
/** one bulk job at a time per tenant, and its work never overlaps another of the same tenant */
export const BULK_ORDERING_KEY = 'inquiry.bulk';
export const BULK_MAX_IDS = 200;
/** ids worked per transaction; the work reschedules itself 2 s later for the next batch */
export const BULK_BATCH_SIZE = 200;
export const BULK_NEXT_BATCH_MS = 2_000;
/** the code of a record whose change failed unexpectedly (the error text is never kept) */
export const BULK_FAILED_CODE = 'stage_change_failed';
const RETRY_AFTER_S = 5;
const BODY_KEYS = new Set(['action', 'ids', 'stage_id', 'lost_reason_id']);

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export interface BulkStageRequest {
  ids: string[];
  stageId: string;
  lostReasonId: string | null;
}

/**
 * The request body, checked by hand (the route's validator would strip unknown fields and coerce types): an object
 * with only the known fields, action `change_stage`, 1 to 200 distinct uuids, a string stage id and an optional
 * string (or null) lost reason id. Field names in errors are the contract's, never what the caller sent.
 */
export function parseBulkStage(body: unknown): BulkStageRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return bad('request', 'invalid');
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => !BODY_KEYS.has(k))) bad('request', 'unknown_field');
  if (b.action !== 'change_stage') bad('action', 'invalid');
  if (!Array.isArray(b.ids)) return bad('ids', 'invalid');
  if (b.ids.length === 0) bad('ids', 'empty');
  if (b.ids.length > BULK_MAX_IDS) bad('ids', 'too_many_ids');
  const ids = b.ids.map((x) =>
    typeof x === 'string' && isUuid(x) ? x.toLowerCase() : bad('ids', 'invalid'),
  );
  if (new Set(ids).size !== ids.length) bad('ids', 'duplicate_ids');
  if (typeof b.stage_id !== 'string') return bad('stage_id', 'invalid');
  const lost = b.lost_reason_id;
  if (lost !== undefined && lost !== null && typeof lost !== 'string') bad('lost_reason_id', 'invalid');
  return { ids, stageId: b.stage_id, lostReasonId: (lost as string | null | undefined) ?? null };
}

type Decision = 'change' | Exclude<BulkItemOutcome, 'changed' | 'invalid' | 'failed'>;

/** What the caller may do with one candidate (the one rule the preview and the work share). */
function decide(
  grants: Grants,
  c: Awaited<ReturnType<typeof bulkCandidates>> extends Map<string, infer V> ? V | undefined : never,
  targetStageId: string,
): Decision {
  if (!c || !grants.has('inquiries.view', c.locationId)) return 'not_found';
  if (c.held && !grants.has('retention_hold.view', c.contactLocationId ?? undefined)) return 'not_found';
  if (!grants.has('inquiries.manage', c.locationId) || !grants.has('inquiries.bulk', c.locationId))
    return 'not_permitted';
  if (c.stageId === targetStageId) return 'skipped_already';
  return 'change';
}

export interface BulkPreview {
  wouldChange: number;
  wouldSkip: number;
  reasons: Record<'skipped_already' | 'not_found' | 'not_permitted' | 'invalid', number>;
}

/** Count what the request would do now. Reads only; the whole request is refused as a single move would be. */
export async function previewBulkStage(
  tx: TenantTx,
  grants: Grants,
  req: BulkStageRequest,
): Promise<BulkPreview> {
  const target = await resolveStageTarget(tx, req);
  const candidates = await bulkCandidates(tx, req.ids);
  const reasons = { skipped_already: 0, not_found: 0, not_permitted: 0, invalid: 0 };
  let wouldChange = 0;
  for (const id of req.ids) {
    const d = decide(grants, candidates.get(id), target.id);
    if (d === 'change') wouldChange++;
    else reasons[d]++;
  }
  return { wouldChange, wouldSkip: req.ids.length - wouldChange, reasons };
}

const lockBulk = (tx: TenantTx) =>
  sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, 1105))`.execute(
    tx.db,
  );

/**
 * Start a job: one transaction under a per-tenant lock. The request is checked as the preview checks it; a job that
 * still runs refuses the start (409 request_in_progress); then the job row, its work item and the audit row.
 */
export async function startBulkStage(c: ContactCtx, req: BulkStageRequest): Promise<{ id: string }> {
  const target = await resolveStageTarget(c.tx, req);
  await lockBulk(c.tx);
  // reconcile first: a job whose work ended without ending it would refuse every start for ever
  await failOrphanedBulkJobs(c.tx, c.clock);
  const running = await c.tx.db
    .selectFrom('inquiry.bulk_job')
    .select('id')
    .where('state', '=', 'running')
    .executeTakeFirst();
  if (running) throw new ProblemError('request_in_progress', undefined, RETRY_AFTER_S);
  if (c.actor.actorType !== 'membership' || !c.actor.actorId) throw new ProblemError('forbidden');
  const job = await c.tx.db
    .insertInto('inquiry.bulk_job')
    .values({
      state: 'running',
      stage_id: target.id,
      lost_reason_id: target.lostReasonId,
      ids: [...req.ids].sort(),
      planned: req.ids.length,
      started_by: c.actor.actorId,
      started_at: c.clock.now(),
      finished_at: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await enqueue(c.tx, c.registry, c.clock, {
    kind: BULK_STAGE_KIND,
    correlationId: c.actor.correlationId,
    refType: BULK_JOB_REF,
    refId: job.id,
    orderingKey: BULK_ORDERING_KEY,
    // no membershipId on the item: the pool would DROP the item of a removed Membership before the handler runs,
    // leaving the job `running` for ever (and every later start refused). The handler re-checks the starter itself.
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry.bulk_stage.started',
    entityType: 'inquiry_bulk_job',
    entityId: job.id,
    data: { planned: req.ids.length, stage_id: target.id },
  });
  return { id: job.id };
}

/**
 * A `running` job whose work is no longer ready or claimed (dead, dropped or missing) can never end by itself: it is
 * set `failed` (finished now). What it changed stays changed. The start runs this under its lock.
 */
export async function failOrphanedBulkJobs(tx: TenantTx, clock: Clock): Promise<number> {
  const r = await sql<{ id: string }>`
    update inquiry.bulk_job j set state = 'failed', finished_at = ${clock.now()}
    where j.state = 'running'
      and not exists (select 1 from platform.work_item w
                      where w.ref_type = ${BULK_JOB_REF} and w.ref_id = j.id and w.state in ('ready', 'claimed'))
    returning j.id`.execute(tx.db);
  for (const x of r.rows)
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: 'inquiry.bulk_stage.failed',
      entityType: 'inquiry_bulk_job',
      entityId: x.id,
      correlationId: x.id,
      data: { reason: 'work_ended' },
    });
  return r.rows.length;
}

/**
 * End a job `failed` (the work's last attempt, or too many failed records), only while it is still `running`: a job
 * that another attempt already ended stays as it is. Writes the audit row `inquiry.bulk_stage.failed` (the job id,
 * its counters and a short reason; never error text). Returns whether it was running.
 */
export async function failBulkJob(
  tx: TenantTx,
  clock: Clock,
  id: string,
  opts: { correlationId?: string; reason: 'last_attempt' | 'too_many_failures' } = { reason: 'last_attempt' },
): Promise<boolean> {
  const r = await tx.db
    .updateTable('inquiry.bulk_job')
    .set({ state: 'failed', finished_at: clock.now() })
    .where('id', '=', id)
    .where('state', '=', 'running')
    .returning(['id', 'planned', 'changed', 'skipped', 'failed'])
    .executeTakeFirst();
  if (!r) return false;
  await audit(tx, {
    actorType: 'system',
    actorId: null,
    action: 'inquiry.bulk_stage.failed',
    entityType: 'inquiry_bulk_job',
    entityId: r.id,
    correlationId: opts.correlationId ?? r.id,
    data: {
      reason: opts.reason,
      planned: r.planned,
      changed: r.changed,
      skipped: r.skipped,
      failed: r.failed,
    },
  });
  return true;
}

export interface BulkJobRecord {
  id: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  planned: number;
  changed: number;
  skipped: number;
  failed: number;
  startedAt: Date;
  finishedAt: Date | null;
}

/**
 * One job, read only by the Membership that started it (`starterId`; null for any other principal, such as a service
 * client, which cannot start a job). Another starter's job, another tenant's id, an unknown id and a malformed id are
 * the same: undefined.
 */
export async function getBulkJob(
  tx: TenantTx,
  id: string,
  starterId: string | null,
): Promise<BulkJobRecord | undefined> {
  if (!isUuid(id) || starterId === null) return undefined;
  const r = await tx.db
    .selectFrom('inquiry.bulk_job')
    .select(['id', 'state', 'planned', 'changed', 'skipped', 'failed', 'started_at', 'finished_at'])
    .where('id', '=', id)
    .where('started_by', '=', starterId)
    .executeTakeFirst();
  return r
    ? {
        id: r.id,
        state: r.state,
        planned: r.planned,
        changed: r.changed,
        skipped: r.skipped,
        failed: r.failed,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }
    : undefined;
}

/** A page of a job's outcomes in id order, after `after`. */
export async function listBulkItems(
  tx: TenantTx,
  jobId: string,
  q: { limit: number; after?: string },
): Promise<{ inquiryId: string; outcome: BulkItemOutcome; code: string | null }[]> {
  let query = tx.db
    .selectFrom('inquiry.bulk_job_item')
    .select(['inquiry_id', 'outcome', 'code'])
    .where('job_id', '=', jobId)
    .orderBy('inquiry_id')
    .limit(q.limit);
  if (q.after) query = query.where('inquiry_id', '>', q.after);
  return (await query.execute()).map((r) => ({ inquiryId: r.inquiry_id, outcome: r.outcome, code: r.code }));
}

// ---- the work ---------------------------------------------------------------------------------------------------

/**
 * A record's change failed with an ordinary unexpected (not a Problem, not transient) error: the batch is rolled
 * back, the failure is recorded in its own transaction (`recordBulkFailure`) and the batch runs again without it.
 */
export class BulkRecordFailed extends Error {
  readonly inquiryId: string;
  constructor(inquiryId: string) {
    super('a record of the bulk change failed');
    this.inquiryId = inquiryId;
  }
}

export interface BulkDeps {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  reporting: Reporting;
  bus: EventBus;
  permissions: PermissionCatalogue;
  correlationId: string;
  /** the work item's abort signal: the batch stops between records once it fires (the transaction rolls back) */
  signal?: AbortSignal;
}

/** at this many failed records the job ends `failed`: a failure that common is not about one record */
export const BULK_MAX_FAILED = 20;

/**
 * Database errors that say nothing about the record: serialization failure and deadlock (class 40), lock not
 * available (55P03), statement timeout (57014) and connection errors (class 08). The whole batch is retried later.
 */
export function isTransientDbError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code !== 'string' || code.length !== 5) return false;
  return code.startsWith('40') || code.startsWith('08') || code === '55P03' || code === '57014';
}

export type BulkStep = { status: 'more' | 'done' | 'cancelled' | 'not_running' | 'not_found' };

const NOT_FOUND_PROBLEMS = new Set(['not_found', 'record_merged', 'record_erased']);

/**
 * One batch of a job: the next ids after the cursor, each decided by the caller's live grants and moved by
 * `moveStage` (the version read under its row lock). The job row is locked first, so a re-run continues from the
 * stored cursor and never counts an id twice. An id that already has an outcome (a failure recorded by
 * `recordBulkFailure`) is not tried again; it is already counted.
 */
export async function bulkBatch(
  d: BulkDeps,
  jobId: string,
  opts: { batch?: number } = {},
): Promise<BulkStep> {
  if (!isUuid(jobId)) return { status: 'not_found' };
  const job = await d.tx.db
    .selectFrom('inquiry.bulk_job')
    .selectAll()
    .where('id', '=', jobId)
    .forUpdate()
    .executeTakeFirst();
  if (!job) return { status: 'not_found' };
  if (job.state !== 'running') return { status: 'not_running' };
  const now = d.clock.now();
  const finish = async (
    state: 'done' | 'cancelled',
    counts: { changed: number; skipped: number; failed: number },
  ) => {
    await d.tx.db
      .updateTable('inquiry.bulk_job')
      .set({ state, finished_at: now })
      .where('id', '=', job.id)
      .execute();
    await audit(d.tx, {
      actorType: 'system',
      actorId: null,
      action: `inquiry.bulk_stage.${state}`,
      entityType: 'inquiry_bulk_job',
      entityId: job.id,
      correlationId: d.correlationId,
      data: { planned: job.planned, ...counts },
    });
  };
  const counts = { changed: job.changed, skipped: job.skipped, failed: job.failed };
  // user-started work re-checks the Membership that started it and its permissions now (PADR-039, 074)
  const active = await isMembershipActive(d.tx, job.started_by, now);
  const grants = active
    ? await loadGrants(d.tx, d.permissions, { kind: 'membership', id: job.started_by }, now)
    : undefined;
  if (!grants?.hasAny('inquiries.bulk')) {
    await finish('cancelled', counts);
    return { status: 'cancelled' };
  }
  const remaining = job.ids.filter((id) => job.cursor === null || id > job.cursor);
  const todo = remaining.slice(0, opts.batch ?? BULK_BATCH_SIZE);
  const recorded = new Set(
    todo.length === 0
      ? []
      : (
          await d.tx.db
            .selectFrom('inquiry.bulk_job_item')
            .select('inquiry_id')
            .where('job_id', '=', job.id)
            .where('inquiry_id', 'in', todo)
            .execute()
        ).map((r) => r.inquiry_id),
  );
  const candidates = await bulkCandidates(d.tx, todo);
  const c: InquiryCtx = {
    tx: d.tx,
    clock: d.clock,
    registry: d.registry,
    bus: d.bus,
    reporting: d.reporting,
    actor: { actorType: 'membership', actorId: job.started_by, correlationId: d.correlationId },
    origin: 'user',
  };
  const results: { inquiryId: string; outcome: BulkItemOutcome; code: string | null }[] = [];
  // a running job blocks the delete of its stage (PADR-107): only a finished one loses it
  const stageId = job.stage_id;
  if (stageId === null) throw new Error('bulk_job_stage_deleted');
  for (const id of todo) {
    // between records: once the work item gave up, stop (the transaction rolls back, nothing is half-recorded)
    d.signal?.throwIfAborted();
    if (recorded.has(id)) continue;
    const decision = decide(grants, candidates.get(id), stageId);
    if (decision !== 'change') {
      results.push({ inquiryId: id, outcome: decision, code: decision });
      continue;
    }
    try {
      await moveStage(c, id, {
        stageId,
        lostReasonId: job.lost_reason_id,
        skipIfAlready: true,
      });
      results.push({ inquiryId: id, outcome: 'changed', code: null });
    } catch (e) {
      // these are thrown before moveStage writes anything; the transaction is still usable
      if (e instanceof InquiryAlreadyInStage)
        results.push({ inquiryId: id, outcome: 'skipped_already', code: 'skipped_already' });
      else if (e instanceof ProblemError)
        results.push(
          NOT_FOUND_PROBLEMS.has(e.code)
            ? { inquiryId: id, outcome: 'not_found', code: 'not_found' }
            : { inquiryId: id, outcome: 'invalid', code: e.code },
        );
      // a transient database error is not the record's fault: the whole batch is retried later
      else if (isTransientDbError(e)) throw e;
      // anything else aborted the transaction: the batch rolls back, the id is recorded failed, the batch runs again
      else throw new BulkRecordFailed(id);
    }
  }
  d.signal?.throwIfAborted();
  for (const r of results) {
    if (r.outcome === 'changed') counts.changed++;
    else if (r.outcome === 'failed') counts.failed++;
    else counts.skipped++;
  }
  if (results.length > 0) {
    await d.tx.db
      .insertInto('inquiry.bulk_job_item')
      .values(
        results.map((r) => ({ job_id: job.id, inquiry_id: r.inquiryId, outcome: r.outcome, code: r.code })),
      )
      .execute();
    for (const r of results)
      await audit(d.tx, {
        actorType: 'membership',
        actorId: job.started_by,
        action: 'inquiry.bulk_stage.item',
        entityType: 'inquiry',
        entityId: r.inquiryId,
        correlationId: d.correlationId,
        data: { job_id: job.id, outcome: r.outcome, ...(r.code ? { code: r.code } : {}) },
      });
  }
  const more = remaining.length > todo.length;
  await d.tx.db
    .updateTable('inquiry.bulk_job')
    .set({ ...counts, cursor: todo.at(-1) ?? job.cursor })
    .where('id', '=', job.id)
    .execute();
  if (more) return { status: 'more' };
  await finish('done', counts);
  return { status: 'done' };
}

/**
 * Record one record's ordinary failure in its own transaction, after the batch that hit it rolled back: its outcome
 * `failed` (a short code, no error text), its audit row and the job's failed counter. At BULK_MAX_FAILED failures the
 * job ends `failed`. `not_running`: the job is no longer running (nothing written).
 */
export async function recordBulkFailure(
  tx: TenantTx,
  clock: Clock,
  jobId: string,
  inquiryId: string,
  correlationId: string,
): Promise<'recorded' | 'ended' | 'not_running'> {
  const job = await tx.db
    .selectFrom('inquiry.bulk_job')
    .select(['id', 'state', 'ids', 'cursor', 'failed', 'started_by'])
    .where('id', '=', jobId)
    .forUpdate()
    .executeTakeFirst();
  if (job?.state !== 'running') return 'not_running';
  const open =
    job.ids.includes(inquiryId) &&
    (job.cursor === null || inquiryId > job.cursor) &&
    !(await tx.db
      .selectFrom('inquiry.bulk_job_item')
      .select('inquiry_id')
      .where('job_id', '=', job.id)
      .where('inquiry_id', '=', inquiryId)
      .executeTakeFirst());
  if (!open) throw new Error('bulk failure for an id that is not open in the job');
  await tx.db
    .insertInto('inquiry.bulk_job_item')
    .values({ job_id: job.id, inquiry_id: inquiryId, outcome: 'failed', code: BULK_FAILED_CODE })
    .execute();
  await audit(tx, {
    actorType: 'membership',
    actorId: job.started_by,
    action: 'inquiry.bulk_stage.item',
    entityType: 'inquiry',
    entityId: inquiryId,
    correlationId,
    data: { job_id: job.id, outcome: 'failed', code: BULK_FAILED_CODE },
  });
  const failed = job.failed + 1;
  await tx.db.updateTable('inquiry.bulk_job').set({ failed }).where('id', '=', job.id).execute();
  if (failed < BULK_MAX_FAILED) return 'recorded';
  await failBulkJob(tx, clock, job.id, { correlationId, reason: 'too_many_failures' });
  return 'ended';
}
