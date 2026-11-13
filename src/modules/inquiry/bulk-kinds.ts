// The bulk change-stage work kind (UI1-10; PADR-049 declarations). Pool d (bulk), priority 3, ordering key
// `inquiry.bulk` per tenant (one job's batches never overlap). A batch whose record fails with an ordinary error is
// rolled back, the record is recorded `failed` in its own transaction and the batch runs again without it (at
// BULK_MAX_FAILED failures the job ends `failed`); a transient database error or any other failure rolls the batch
// back and the item is retried with backoff; on the last attempt the job ends `failed` (with its audit row) and the
// item goes to its dead-letter owner. The handler stops between records once the item's abort signal fires.
// Completion is fenced by attempt (`completeIn` in the transaction that ends the job).
import type { Clock } from '../../platform/clock/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { type PermissionCatalogue, platformPermissions } from '../../platform/policy/index.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import { FencedOut, type Outcome, type WorkKind, type WorkRegistry } from '../../platform/work/index.ts';
import {
  BULK_BATCH_SIZE,
  BULK_JOB_REF,
  BULK_NEXT_BATCH_MS,
  BULK_STAGE_KIND,
  BulkRecordFailed,
  bulkBatch,
  failBulkJob,
  recordBulkFailure,
} from './bulk.ts';
import { registerInquiryPermissions } from './permissions.ts';

const BULK_MAX_ATTEMPTS = 5;

export interface BulkKindDeps {
  clock: Clock;
  registry: WorkRegistry;
  reporting: Reporting;
  bus: EventBus;
  /** the catalogue the starter's live grants are read with (default: the platform's and this module's) */
  permissions?: PermissionCatalogue;
  /** tests use a small batch; production uses BULK_BATCH_SIZE */
  batchSize?: number;
}

export function bulkStageKind(deps: BulkKindDeps): WorkKind {
  const permissions = deps.permissions ?? registerInquiryPermissions(platformPermissions());
  const batch = deps.batchSize ?? BULK_BATCH_SIZE;
  return {
    name: BULK_STAGE_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'required',
    expiry: {
      kind: 'never',
      reason: 'a started bulk change stopped halfway leaves the job running and every later start refused',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: BULK_MAX_ATTEMPTS, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      let jobId: string | null = null;
      try {
        // inside the try: a details() that throws on the last attempt also ends the job `failed`
        const d = await ctx.details();
        if (d.refType !== BULK_JOB_REF || !d.refId) return { status: 'dead', errorCode: 'bad_work_item' };
        jobId = d.refId;
        const id = jobId;
        for (;;) {
          ctx.signal.throwIfAborted();
          try {
            return await ctx.inTenant(async (tx): Promise<Outcome> => {
              const step = await bulkBatch(
                { ...deps, tx, permissions, correlationId: d.correlationId, signal: ctx.signal },
                id,
                { batch },
              );
              switch (step.status) {
                // another tenant's job id looks like an unknown one: a clean dead letter, nothing touched
                case 'not_found':
                  return { status: 'dead', errorCode: 'inquiry_bulk_job_not_found' };
                case 'more':
                  return {
                    status: 'reschedule',
                    notBefore: new Date(deps.clock.now().getTime() + BULK_NEXT_BATCH_MS),
                  };
                default:
                  await ctx.completeIn(tx);
                  return { status: 'done' };
              }
            });
          } catch (e) {
            if (!(e instanceof BulkRecordFailed)) throw e;
            // one record failed (its change rolled back with the batch): record it failed in its own transaction,
            // then run the batch again without it. Each failure costs one rollback; BULK_MAX_FAILED ends the job.
            const failedId = e.inquiryId;
            ctx.signal.throwIfAborted();
            const ended = await ctx.inTenant(async (tx) => {
              const r = await recordBulkFailure(tx, deps.clock, id, failedId, d.correlationId);
              if (r === 'recorded') return false;
              await ctx.completeIn(tx);
              return true;
            });
            if (ended) return { status: 'done' };
          }
        }
      } catch (e) {
        if (e instanceof FencedOut) throw e;
        // the worker gave up on this attempt (timeout) and records it itself: nothing more from here
        if (ctx.signal.aborted) throw e;
        const item = await ctx.inTenant(async (tx) =>
          tx.db
            .selectFrom('platform.work_item')
            .select(['failures', 'ref_type', 'ref_id'])
            .where('id', '=', ctx.item.id)
            .executeTakeFirst(),
        );
        if ((item?.failures ?? 0) + 1 < BULK_MAX_ATTEMPTS) throw e;
        // the last attempt: the job says failed (the starter sees it and may start again), then dead letter. Fenced:
        // only while this attempt still holds the item, and only a job that is still running.
        const id = jobId ?? (item?.ref_type === BULK_JOB_REF ? item.ref_id : null);
        if (id !== null)
          await ctx.inTenant(async (tx) => {
            if (await ctx.stillClaimedIn(tx))
              await failBulkJob(tx, deps.clock, id, { correlationId: ctx.item.id, reason: 'last_attempt' });
          });
        return { status: 'dead', errorCode: 'inquiry_bulk_failed' };
      }
    },
  };
}
