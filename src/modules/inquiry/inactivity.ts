// The inactivity rule (M1-11b; PADR-052 parameter change, PADR-049). An open Inquiry with no activity for N days is
// closed as lost (reason `inactivity`) into the tenant's inactivity-target stage, stamped with the rule version and N.
//
//  * N is the tenant parameter `inquiry.inactivity_days` (platform bounds 7-365, narrowed by the vertical template;
//    the dental template gives 90 in 30-180). Every change is a new version.
//  * forward ("going forward only"): an open Inquiry closes when greatest(last activity, the version's effective
//    time) is more than N days ago. Changing N never closes a mass of records at once. The sweep does this.
//  * backlog: the admin first previews (the ids that would close now, kept 24 h), then applies; the backlog close
//    work closes exactly the previewed Inquiries that still qualify (re-checked under the row lock) and counts the
//    rest as skipped: closed + skipped = planned = the preview's count.
//  * Raising N never reopens anything.
// A backlog close is a parameter change: feed origin `parameter_change`, no business event, and the rollups it changes
// are marked dirty directly (`Reporting.markDirtyFor`). The daily sweep is ordinary system work and emits
// `inquiry.stage_changed` (on-lost automations may react). No names or free text go to the feed, audit or events.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { FeedOrigin, ParameterMode } from '../../platform/db/schema.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isMembershipActive } from '../../platform/identity/index.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import {
  assertInBounds,
  currentParameter,
  ensureParameter,
  ParameterCatalogue,
  type ParameterTemplate,
  setParameter,
} from '../../platform/parameters/index.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import { enqueue, type WorkRegistry } from '../../platform/work/index.ts';
import type { ContactCtx } from '../contact/index.ts';

export const INACTIVITY_KEY = 'inquiry.inactivity_days';
export const INACTIVITY_PLATFORM_BOUNDS = { min: 7, max: 365 } as const;
export const INACTIVITY_SWEEP_KIND = 'inquiry.inactivity_sweep';
export const INACTIVITY_BACKLOG_KIND = 'inquiry.inactivity_backlog_close';
/** both kinds share it, so a sweep and a backlog close (or two closes) never run at once in one tenant */
export const INACTIVITY_ORDERING_KEY = 'inquiry.inactivity';
export const INACTIVITY_CHANGE_REF = 'inquiry_inactivity_change';
/** Inquiries closed per run; the work reschedules itself 2 s later for the next batch */
export const INACTIVITY_BATCH_SIZE = 200;
export const INACTIVITY_NEXT_BATCH_MS = 2_000;
export const PREVIEW_TTL_MS = 24 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

/** The dental vertical's inactivity choice (configuration; injected at the composition root). */
export const DENTAL_INACTIVITY_TEMPLATE: ParameterTemplate = { default: 90, min: 30, max: 180 };

/** Register the Inquiry module's parameters on a catalogue. */
export function registerInquiryParameters(catalogue: ParameterCatalogue): ParameterCatalogue {
  return catalogue.register({
    key: INACTIVITY_KEY,
    platformMin: INACTIVITY_PLATFORM_BOUNDS.min,
    platformMax: INACTIVITY_PLATFORM_BOUNDS.max,
    unit: 'days',
  });
}

/** The module's own catalogue, used when the composition root passes none. */
export const inquiryParameters: ParameterCatalogue = registerInquiryParameters(new ParameterCatalogue());

/** What the inactivity code needs besides the transaction: the parameter catalogue and the tenant's template. */
export interface InactivityConfig {
  catalogue: ParameterCatalogue;
  template: ParameterTemplate;
}

/** Check a template against the platform bounds now (startup): a template outside them throws. */
export function inactivityConfig(
  template: ParameterTemplate = DENTAL_INACTIVITY_TEMPLATE,
  catalogue: ParameterCatalogue = inquiryParameters,
): InactivityConfig {
  catalogue.checkTemplate(INACTIVITY_KEY, template);
  return { catalogue, template };
}

const lockKey = (tx: TenantTx, salt: number) =>
  sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text, ${salt}))`.execute(
    tx.db,
  );

/** Version 1 from the template when the tenant has none (one per tenant, under a per-tenant lock). */
export async function ensureInactivityParameter(tx: TenantTx, clock: Clock, cfg: InactivityConfig) {
  const cur = await currentParameter(tx, INACTIVITY_KEY);
  if (cur) return cur;
  await lockKey(tx, 1102);
  return ensureParameter(tx, clock, cfg.catalogue, INACTIVITY_KEY, cfg.template);
}

export interface InactivitySetting {
  value: number;
  min: number;
  max: number;
  platformMin: number;
  platformMax: number;
  version: number;
  mode: ParameterMode;
  effectiveFrom: Date;
}

/**
 * The current setting. A GET may write: a tenant set up before this rule existed gets version 1 here, seeded under the
 * per-tenant advisory lock (two first reads give one version 1).
 */
export async function getInactivitySetting(
  tx: TenantTx,
  clock: Clock,
  cfg: InactivityConfig,
): Promise<InactivitySetting> {
  const cur = await ensureInactivityParameter(tx, clock, cfg);
  const range = cfg.catalogue.range(INACTIVITY_KEY, cfg.template);
  const def = cfg.catalogue.get(INACTIVITY_KEY);
  return {
    value: cur.value,
    min: range.min,
    max: range.max,
    platformMin: def.platformMin,
    platformMax: def.platformMax,
    version: cur.version,
    mode: cur.mode,
    effectiveFrom: cur.effectiveFrom,
  };
}

/** Preview what N days would close now (backlog definition: open and no activity for N days). */
export async function previewInactivity(
  c: ContactCtx,
  cfg: InactivityConfig,
  days: number,
): Promise<{ previewId: string; wouldClose: number; asOf: Date; cutoff: Date }> {
  assertInBounds(cfg.catalogue, INACTIVITY_KEY, cfg.template, days);
  const cur = await ensureInactivityParameter(c.tx, c.clock, cfg);
  const asOf = c.clock.now();
  const cutoff = new Date(asOf.getTime() - days * DAY_MS);
  const id = uuidv7();
  const createdBy = c.actor.actorType === 'membership' ? c.actor.actorId : null;
  // one statement: the count and the stored ids come from the same snapshot
  const r = await sql<{ count: number }>`
    with elig as (
      select id from inquiry.inquiry where outcome = 'open' and last_activity_at < ${cutoff}
    ),
    p as (
      insert into inquiry.inactivity_preview (id, days, base_version, as_of, cutoff, count, created_by, expires_at)
      select ${id}::uuid, ${days}::int, ${cur.version}::int, ${asOf}::timestamptz, ${cutoff}::timestamptz,
             (select count(*) from elig)::int, ${createdBy}::uuid,
             ${new Date(asOf.getTime() + PREVIEW_TTL_MS)}::timestamptz
      returning id, count
    ),
    items as (
      insert into inquiry.inactivity_preview_item (preview_id, inquiry_id)
      select p.id, elig.id from p cross join elig
      returning 1
    )
    select p.count, (select count(*) from items)::int as stored from p`.execute(c.tx.db);
  const count = r.rows[0]?.count ?? 0;
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_inactivity.previewed',
    entityType: 'inquiry_inactivity_preview',
    entityId: id,
    data: { days, would_close: count, base_version: cur.version },
  });
  return { previewId: id, wouldClose: count, asOf, cutoff };
}

async function inactivityTarget(tx: TenantTx): Promise<string | undefined> {
  const s = await tx.db
    .selectFrom('inquiry.stage')
    .select('id')
    .where('is_inactivity_target', '=', true)
    .where('retired_at', 'is', null)
    .where('category', '=', 'lost')
    .executeTakeFirst();
  return s?.id;
}

/**
 * Apply a previewed value. One transaction: a per-tenant lock on the key; 404 for an unknown (or another tenant's)
 * preview; 409 preview_expired, preview_stale (the value changed since the preview), parameter_change_in_progress,
 * inactivity_target_missing; then the new version and the change row. `backlog` enqueues the close work; `forward`
 * enqueues nothing (the sweep applies it) and the change is done at once.
 */
export async function applyInactivity(
  c: ContactCtx,
  cfg: InactivityConfig,
  input: { previewId: string; mode: ParameterMode },
): Promise<{ id: string; version: number; state: 'running' | 'done' }> {
  await lockKey(c.tx, 1103);
  await ensureInactivityParameter(c.tx, c.clock, cfg);
  // reconcile first: a change whose work ended without ending it would refuse every apply for ever
  await failOrphanedChanges(c.tx, c.clock);
  const preview = isUuid(input.previewId)
    ? await c.tx.db
        .selectFrom('inquiry.inactivity_preview')
        .selectAll()
        .where('id', '=', input.previewId)
        .executeTakeFirst()
    : undefined;
  if (!preview) throw new ProblemError('not_found');
  const now = c.clock.now();
  if (new Date(preview.expires_at).getTime() <= now.getTime()) throw new ProblemError('preview_expired');
  const cur = await currentParameter(c.tx, INACTIVITY_KEY);
  if (!cur || cur.version !== preview.base_version) throw new ProblemError('preview_stale');
  const running = await c.tx.db
    .selectFrom('inquiry.inactivity_change')
    .select('id')
    .where('state', '=', 'running')
    .executeTakeFirst();
  if (running) throw new ProblemError('parameter_change_in_progress');
  if (!(await inactivityTarget(c.tx))) throw new ProblemError('inactivity_target_missing');
  const membershipId = c.actor.actorType === 'membership' ? c.actor.actorId : null;
  const v = await setParameter(c.tx, c.clock, cfg.catalogue, {
    key: INACTIVITY_KEY,
    value: preview.days,
    mode: input.mode,
    template: cfg.template,
    setByMembership: membershipId,
    effectiveFrom: now,
  });
  const backlog = input.mode === 'backlog';
  const state = backlog ? 'running' : 'done';
  const change = await c.tx.db
    .insertInto('inquiry.inactivity_change')
    .values({
      preview_id: preview.id,
      version: v.version,
      mode: input.mode,
      planned: backlog ? preview.count : 0,
      state,
      started_by: membershipId,
      started_at: now,
      finished_at: backlog ? null : now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (backlog)
    await enqueue(c.tx, c.registry, c.clock, {
      kind: INACTIVITY_BACKLOG_KIND,
      correlationId: c.actor.correlationId,
      refType: INACTIVITY_CHANGE_REF,
      refId: change.id,
      orderingKey: INACTIVITY_ORDERING_KEY,
      // no membershipId on the item: the pool would DROP the item of a removed Membership before the handler runs,
      // leaving the change `running` for ever (and every later apply refused). The handler re-checks the starter
      // itself (the same isMembershipActive) and ends the change as `cancelled`.
    });
  await audit(c.tx, {
    ...c.actor,
    action: 'inquiry_inactivity.applied',
    entityType: 'inquiry_inactivity_change',
    entityId: change.id,
    data: { version: v.version, days: preview.days, mode: input.mode, planned: backlog ? preview.count : 0 },
  });
  return { id: change.id, version: v.version, state };
}

/**
 * A `running` backlog change whose close work is no longer ready or claimed (it went dead or was dropped: a timeout on
 * the last attempt, an operator's drop, a tenant that left the served states, or the item is missing) can never end by
 * itself. It is set `failed` (finished now); what it closed stays closed and its closed/skipped counts stay as they
 * were (closed + skipped < planned shows the admin it stopped). The applying transaction runs this under its lock.
 */
export async function failOrphanedChanges(tx: TenantTx, clock: Clock): Promise<number> {
  const r = await sql<{ id: string }>`
    update inquiry.inactivity_change c set state = 'failed', finished_at = ${clock.now()}
    where c.state = 'running' and c.mode = 'backlog'
      and not exists (select 1 from platform.work_item w
                      where w.ref_type = ${INACTIVITY_CHANGE_REF} and w.ref_id = c.id
                        and w.state in ('ready', 'claimed'))
    returning c.id`.execute(tx.db);
  for (const x of r.rows)
    await audit(tx, {
      actorType: 'system',
      actorId: null,
      action: 'inquiry_inactivity.failed',
      entityType: 'inquiry_inactivity_change',
      entityId: x.id,
      correlationId: x.id,
      data: { reason: 'work_ended' },
    });
  return r.rows.length;
}

export interface InactivityChangeRecord {
  id: string;
  previewId: string;
  version: number;
  mode: ParameterMode;
  state: 'running' | 'done' | 'cancelled' | 'failed';
  planned: number;
  closed: number;
  skipped: number;
  startedAt: Date;
  finishedAt: Date | null;
}

/** One change; another tenant's id, an unknown id and a malformed id are the same: undefined. */
export async function getInactivityChange(
  tx: TenantTx,
  id: string,
): Promise<InactivityChangeRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('inquiry.inactivity_change')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  return r
    ? {
        id: r.id,
        previewId: r.preview_id,
        version: r.version,
        mode: r.mode,
        state: r.state,
        planned: r.planned,
        closed: r.closed,
        skipped: r.skipped,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
      }
    : undefined;
}

// ---- closing ----------------------------------------------------------------------------------------------------

export interface CloseDeps {
  tx: TenantTx;
  clock: Clock;
  registry: WorkRegistry;
  reporting: Reporting;
  /** only for the sweep (origin system); a backlog close never emits */
  bus?: EventBus;
  origin: FeedOrigin;
  correlationId: string;
}

/** Close one locked open Inquiry by the inactivity rule. The caller re-checked eligibility under the row lock. */
async function closeOne(
  d: CloseDeps,
  row: { id: string; version: number; stage_id: string },
  rule: { targetStageId: string; version: number; value: number; changeId: string | null },
): Promise<void> {
  const now = d.clock.now();
  const version = row.version + 1;
  await d.tx.db
    .updateTable('inquiry.inquiry')
    .set({
      stage_id: rule.targetStageId,
      outcome: 'lost',
      closed_at: now,
      outcome_reason: 'inactivity',
      lost_reason_id: null,
      outcome_rule_version: rule.version,
      outcome_rule_value: rule.value,
      outcome_workflow_id: null,
      outcome_workflow_version: null,
      version,
      updated_at: now,
    })
    .where('id', '=', row.id)
    .execute();
  await d.tx.db
    .insertInto('inquiry.stage_change')
    .values({
      inquiry_id: row.id,
      from_stage_id: row.stage_id,
      to_stage_id: rule.targetStageId,
      outcome: 'lost',
      outcome_reason: 'inactivity',
      lost_reason_id: null,
      rule_version: rule.version,
      rule_value: rule.value,
      origin: d.origin,
      membership_id: null,
      changed_at: now,
      inactivity_change_id: rule.changeId,
    })
    .execute();
  await recordChange(d.tx, d.registry, d.clock, {
    entityType: 'inquiry',
    entityId: row.id,
    entityVersion: version,
    op: 'updated',
    origin: d.origin,
    correlationId: d.correlationId,
  });
  if (d.origin === 'system' && d.bus)
    await d.bus.emit(d.tx, {
      type: 'inquiry.stage_changed',
      origin: 'system',
      entityType: 'inquiry',
      entityId: row.id,
      entityVersion: version,
      correlationId: d.correlationId,
    });
  // no event: the rollups this close changes are marked directly (the outcome keys do not move with a close)
  else
    await d.reporting.markDirtyFor(d.tx, {
      type: 'inquiry.stage_changed',
      entityType: 'inquiry',
      entityId: row.id,
      correlationId: d.correlationId,
    });
}

/** Delete expired previews (and their items) that no change refers to. Returns how many went. */
export async function deleteExpiredPreviews(tx: TenantTx, now: Date): Promise<number> {
  const r = await sql<{ id: string }>`
    with gone as (
      select p.id from inquiry.inactivity_preview p
      where p.expires_at <= ${now}
        and not exists (select 1 from inquiry.inactivity_change c where c.tenant_id = p.tenant_id and c.preview_id = p.id)
    ),
    items as (
      delete from inquiry.inactivity_preview_item i using gone where i.preview_id = gone.id returning 1
    )
    select id from gone`.execute(tx.db);
  const ids = r.rows.map((x) => x.id);
  if (ids.length > 0) await tx.db.deleteFrom('inquiry.inactivity_preview').where('id', 'in', ids).execute();
  return ids.length;
}

/**
 * One sweep batch (forward rule, current version). A batch that returns fewer than `batch` rows (for instance because
 * concurrent changes made rows no longer qualify under the lock) ends the sweep; anything left waits for the next day.
 *: close up to `batch` open Inquiries whose
 * greatest(last activity, effective time) is more than N days ago. Returns how many it closed.
 */
export async function sweepBatch(d: CloseDeps, batch: number = INACTIVITY_BATCH_SIZE): Promise<number> {
  const cur = await currentParameter(d.tx, INACTIVITY_KEY);
  if (!cur) return 0; // the tenant has no inactivity setting yet: nothing can be inactive by it
  const target = await inactivityTarget(d.tx);
  if (!target) return 0;
  const cutoff = new Date(d.clock.now().getTime() - cur.value * DAY_MS);
  if (new Date(cur.effectiveFrom).getTime() >= cutoff.getTime()) return 0;
  // FOR UPDATE re-evaluates the condition on a row changed meanwhile (a stage move or a touch wins)
  const rows = await d.tx.db
    .selectFrom('inquiry.inquiry')
    .select(['id', 'version', 'stage_id'])
    .where('outcome', '=', 'open')
    .where('last_activity_at', '<', cutoff)
    .orderBy('id')
    .limit(batch)
    .forUpdate()
    .execute();
  for (const row of rows)
    await closeOne(d, row, { targetStageId: target, version: cur.version, value: cur.value, changeId: null });
  if (rows.length > 0)
    await audit(d.tx, {
      actorType: 'system',
      actorId: null,
      action: 'inquiry_inactivity.swept',
      correlationId: d.correlationId,
      data: { version: cur.version, closed: rows.length },
    });
  return rows.length;
}

export type BacklogStep =
  | { status: 'more' }
  | { status: 'done' | 'cancelled' | 'not_running' }
  | { status: 'failed'; errorCode: string }
  | { status: 'not_found' };

/**
 * One backlog batch of a change: the next `batch` previewed ids after the cursor, each locked and re-checked (still
 * open and no activity since the preview's cutoff); the rest are skipped. The change row is locked first, so a re-run
 * after a lost lease continues from the stored cursor and never counts an id twice.
 */
export async function backlogBatch(
  d: CloseDeps,
  changeId: string,
  opts: { batch?: number } = {},
): Promise<BacklogStep> {
  if (!isUuid(changeId)) return { status: 'not_found' };
  const change = await d.tx.db
    .selectFrom('inquiry.inactivity_change')
    .selectAll()
    .where('id', '=', changeId)
    .forUpdate()
    .executeTakeFirst();
  if (!change) return { status: 'not_found' };
  if (change.state !== 'running') return { status: 'not_running' };
  const now = d.clock.now();
  const finish = async (state: 'done' | 'cancelled' | 'failed') => {
    await d.tx.db
      .updateTable('inquiry.inactivity_change')
      .set({ state, finished_at: now })
      .where('id', '=', change.id)
      .execute();
    await audit(d.tx, {
      actorType: 'system',
      actorId: null,
      action: `inquiry_inactivity.${state}`,
      entityType: 'inquiry_inactivity_change',
      entityId: change.id,
      correlationId: d.correlationId,
      data: { closed: change.closed, skipped: change.skipped, planned: change.planned },
    });
  };
  // user-started work re-checks the Membership that started it (PADR-039): removed, the rest is cancelled
  if (change.started_by && !(await isMembershipActive(d.tx, change.started_by, now))) {
    await finish('cancelled');
    return { status: 'cancelled' };
  }
  const preview = await d.tx.db
    .selectFrom('inquiry.inactivity_preview')
    .select(['id', 'cutoff', 'days'])
    .where('id', '=', change.preview_id)
    .executeTakeFirst();
  if (!preview) {
    await finish('failed');
    return { status: 'failed', errorCode: 'inactivity_preview_missing' };
  }
  const target = await inactivityTarget(d.tx);
  if (!target) {
    await finish('failed');
    return { status: 'failed', errorCode: 'inactivity_target_missing' };
  }
  let q = d.tx.db
    .selectFrom('inquiry.inactivity_preview_item')
    .select('inquiry_id')
    .where('preview_id', '=', preview.id)
    .orderBy('inquiry_id')
    .limit(opts.batch ?? INACTIVITY_BATCH_SIZE);
  if (change.cursor) q = q.where('inquiry_id', '>', change.cursor);
  const items = (await q.execute()).map((x) => x.inquiry_id);
  let closed = 0;
  let skipped = 0;
  for (const id of items) {
    const row = await d.tx.db
      .selectFrom('inquiry.inquiry')
      .select(['id', 'version', 'stage_id', 'outcome', 'last_activity_at'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    const still =
      row !== undefined &&
      row.outcome === 'open' &&
      new Date(row.last_activity_at).getTime() < new Date(preview.cutoff).getTime();
    if (!row || !still) {
      skipped++;
      continue;
    }
    await closeOne(d, row, {
      targetStageId: target,
      version: change.version,
      value: preview.days,
      changeId: change.id,
    });
    closed++;
  }
  const last = items.at(-1) ?? change.cursor;
  const more = items.length === (opts.batch ?? INACTIVITY_BATCH_SIZE);
  await d.tx.db
    .updateTable('inquiry.inactivity_change')
    .set({ closed: change.closed + closed, skipped: change.skipped + skipped, cursor: last })
    .where('id', '=', change.id)
    .execute();
  if (items.length > 0)
    await audit(d.tx, {
      actorType: 'system',
      actorId: null,
      action: 'inquiry_inactivity.batch',
      entityType: 'inquiry_inactivity_change',
      entityId: change.id,
      correlationId: d.correlationId,
      data: { closed, skipped },
    });
  if (more) return { status: 'more' };
  change.closed += closed;
  change.skipped += skipped;
  await finish('done');
  return { status: 'done' };
}
