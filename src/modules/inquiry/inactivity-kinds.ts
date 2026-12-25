// The inactivity work kinds (M1-11b; PADR-049 declarations). Both run in pool d (bulk), priority 3, and share the
// ordering key `inquiry.inactivity`, so in one tenant the sweep and a backlog close (or two closes) never run at once.
//
// The sweep is armed due-now (never parked in the future): a ready item of an ordering key blocks every later item of
// that key until it runs, so a sweep waiting for tomorrow would hold a decided backlog close back for up to a day.
// `ensureInactivitySweep` (the worker calls it every hour for every tenant) enqueues one when none is live and none
// finished in the last 24 hours, which gives one sweep a day.
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { EventBus } from '../../platform/events/index.ts';
import type { PermissionCatalogue } from '../../platform/policy/index.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import {
  enqueue,
  FencedOut,
  type Outcome,
  type WorkContext,
  type WorkItemDetails,
  type WorkKind,
  type WorkRegistry,
} from '../../platform/work/index.ts';
import { bulkStageKind } from './bulk-kinds.ts';
import { type ClickIdPurgeAlert, clickIdPurgeKind } from './click-id-purge.ts';
import {
  backlogBatch,
  deleteExpiredPreviews,
  ensureInactivityParameter,
  failOrphanedChanges,
  INACTIVITY_BACKLOG_KIND,
  INACTIVITY_BATCH_SIZE,
  INACTIVITY_CHANGE_REF,
  INACTIVITY_NEXT_BATCH_MS,
  INACTIVITY_ORDERING_KEY,
  INACTIVITY_SWEEP_KIND,
  type InactivityConfig,
  inactivityConfig,
  sweepBatch,
} from './inactivity.ts';
import { inquirySearchRebuildKind } from './search-rebuild.ts';
import { trackingFillKind } from './tracking-fill.ts';
import { trackingSetupKind } from './tracking-setup.ts';
import { type WorkingSourceNotice, workingSourceSetupKind } from './working-source.ts';

export const SWEEP_EVERY_MS = 24 * 3_600_000;
const BACKLOG_MAX_ATTEMPTS = 10;

export interface InactivityKindDeps {
  clock: Clock;
  registry: WorkRegistry;
  reporting: Reporting;
  bus: EventBus;
  /** tests use a small batch; production uses INACTIVITY_BATCH_SIZE */
  batchSize?: number;
  /** the parameter catalogue and template (default: the dental template) */
  inactivity?: InactivityConfig;
  /** the permission catalogue the bulk work reads the starter's grants with (default: platform + this module) */
  permissions?: PermissionCatalogue;
  /** M16-02: the worker's alert for the 90-day deletion of click ids (the API only arms nothing and runs nothing) */
  clickIdAlert?: ClickIdPurgeAlert;
  /** M16-08c: the admin notice when a business has no room for "Working source" (the Task module's sink) */
  notifyAdmins?: WorkingSourceNotice;
}

/** The daily forward-rule sweep (origin system; emits inquiry.stage_changed) and the expired-preview cleanup. */
export function inactivitySweepKind(deps: InactivityKindDeps): WorkKind {
  return {
    name: INACTIVITY_SWEEP_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'required',
    expiry: { kind: 'never', reason: 'a late sweep is still correct; it re-arms from now' },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      // read the item first: details() opens its own transaction
      const d = await ctx.details();
      return ctx.inTenant(async (tx) => {
        // a tenant set up before the rule existed gets its version 1 here (forward, effective now: nothing early)
        await ensureInactivityParameter(tx, deps.clock, deps.inactivity ?? inactivityConfig());
        const batch = deps.batchSize ?? INACTIVITY_BATCH_SIZE;
        const closed = await sweepBatch(
          {
            tx,
            clock: deps.clock,
            registry: deps.registry,
            reporting: deps.reporting,
            bus: deps.bus,
            origin: 'system',
            correlationId: d.correlationId,
          },
          batch,
        );
        if (closed === batch)
          return {
            status: 'reschedule' as const,
            notBefore: new Date(deps.clock.now().getTime() + INACTIVITY_NEXT_BATCH_MS),
          };
        await deleteExpiredPreviews(tx, deps.clock.now());
        await ctx.completeIn(tx);
        return { status: 'done' as const };
      });
    },
  };
}

/** The backlog close of one applied change (origin parameter_change; no business event). */
export function inactivityBacklogKind(deps: InactivityKindDeps): WorkKind {
  const kind: WorkKind = {
    name: INACTIVITY_BACKLOG_KIND,
    pool: 'd',
    priority: 3,
    orderingKey: 'required',
    expiry: {
      kind: 'never',
      reason:
        'a decided backlog close stopped halfway leaves the cohort half-closed against the preview the admin saw',
    },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: BACKLOG_MAX_ATTEMPTS, baseDelayMs: 30_000, maxDelayMs: 3_600_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      let changeId: string | null = null;
      try {
        // inside the try: a details() that throws on the last attempt also ends the change `failed`
        const d = await ctx.details();
        if (d.refType !== INACTIVITY_CHANGE_REF || !d.refId)
          return { status: 'dead', errorCode: 'bad_work_item' };
        changeId = d.refId;
        return await runBatch(ctx, d, changeId);
      } catch (e) {
        if (e instanceof FencedOut) throw e;
        // the last attempt: the change row says failed (the admin sees it and may apply again), then dead letter.
        // The change id is read from the item itself, so this works even when details() was what failed.
        const item = await ctx.inTenant(async (tx) =>
          tx.db
            .selectFrom('platform.work_item')
            .select(['failures', 'ref_type', 'ref_id'])
            .where('id', '=', ctx.item.id)
            .executeTakeFirst(),
        );
        if ((item?.failures ?? 0) + 1 < BACKLOG_MAX_ATTEMPTS) throw e;
        const id = changeId ?? (item?.ref_type === INACTIVITY_CHANGE_REF ? item.ref_id : null);
        if (id !== null)
          await ctx.inTenant((tx) =>
            tx.db
              .updateTable('inquiry.inactivity_change')
              .set({ state: 'failed', finished_at: deps.clock.now() })
              .where('id', '=', id)
              .where('state', '=', 'running')
              .execute(),
          );
        return { status: 'dead', errorCode: 'inactivity_close_failed' };
      }
    },
  };

  return kind;

  function runBatch(ctx: WorkContext, d: WorkItemDetails, changeId: string): Promise<Outcome> {
    return ctx.inTenant(async (tx) => {
      const step = await backlogBatch(
        {
          tx,
          clock: deps.clock,
          registry: deps.registry,
          reporting: deps.reporting,
          origin: 'parameter_change',
          correlationId: d.correlationId,
        },
        changeId,
        { batch: deps.batchSize ?? INACTIVITY_BATCH_SIZE },
      );
      switch (step.status) {
        // another tenant's change id looks like an unknown one: a clean dead letter, nothing touched
        case 'not_found':
          return { status: 'dead' as const, errorCode: 'inactivity_change_not_found' };
        case 'more':
          return {
            status: 'reschedule' as const,
            notBefore: new Date(deps.clock.now().getTime() + INACTIVITY_NEXT_BATCH_MS),
          };
        case 'failed':
          // the change row says failed (visible to the admin; committed with this transaction) and the item goes
          // to its dead-letter owner
          return { status: 'dead' as const, errorCode: step.errorCode };
        default:
          await ctx.completeIn(tx);
          return { status: 'done' as const };
      }
    });
  }
}

/** The Inquiry module's work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function registerInquiryKinds(
  registry: WorkRegistry,
  deps: Omit<InactivityKindDeps, 'registry'>,
): void {
  const full = { ...deps, registry };
  registry.register(inactivitySweepKind(full));
  registry.register(inactivityBacklogKind(full));
  registry.register(bulkStageKind(full));
  registry.register(inquirySearchRebuildKind());
  registry.register(
    clickIdPurgeKind({ clock: deps.clock, registry: () => registry, alert: deps.clickIdAlert }),
  );
  registry.register(trackingSetupKind({ clock: deps.clock }));
  registry.register(
    trackingFillKind({
      clock: deps.clock,
      registry,
      ...(deps.permissions ? { permissions: deps.permissions } : {}),
    }),
  );
  registry.register(
    workingSourceSetupKind({
      clock: deps.clock,
      ...(deps.notifyAdmins ? { notifyAdmins: deps.notifyAdmins } : {}),
    }),
  );
}

/**
 * Make sure the tenant's daily sweep runs: enqueue one due now when none is ready or claimed and none finished in the
 * last 24 hours. Safe to call again and again, also from two workers at once (a per-tenant advisory lock).
 */
export async function ensureInactivitySweep(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, 1104))`.execute(
    tx.db,
  );
  // a backlog close whose work ended without ending the change (dead, dropped, missing) stops blocking applies
  await failOrphanedChanges(tx, clock);
  const since = new Date(clock.now().getTime() - SWEEP_EVERY_MS);
  // a sweep that went dead in the last 24 h is not armed again: platform operations look at it first (no pile-up).
  // A dead item has no finished_at, so its last change of state is not_before / claimed_at.
  const seen = await sql`select 1 from platform.work_item
                         where kind = ${INACTIVITY_SWEEP_KIND}
                           and (state in ('ready', 'claimed')
                                or (state = 'done' and finished_at > ${since})
                                or (state = 'dead' and coalesce(finished_at, claimed_at, not_before) > ${since}))
                         limit 1`.execute(tx.db);
  if (seen.rows.length > 0) return false;
  await enqueue(tx, registry, clock, {
    kind: INACTIVITY_SWEEP_KIND,
    correlationId,
    orderingKey: INACTIVITY_ORDERING_KEY,
  });
  return true;
}
