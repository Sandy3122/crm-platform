// Template sync, connection health and reconcile for a messaging connection (M4-06; PADR-081 items 7 and 8, PADR-048,
// 035; design decisions 5, 6 and 7 of TASKS-M4).
//
// Three self-re-arming work kinds, one item per connection each (`messaging_connection`, the connection id), built like
// the silence check (silence.ts):
//   * template sync: reads the provider's template list and applies status and category to the registry. Templates are
//     made at the provider, never by us. An `UNKNOWN` category is stored as MARKETING, an `UNKNOWN` status as DISABLED.
//     A template that became stricter (`applyMetaCategory`) calls the task port once, with a change name unique per
//     change, so the one admin alert is raised for every genuine change. The CRM never relabels a template or a send.
//     A provider template the registry does not have is registered blocked until staff set its platform category.
//   * health: one `health()` read. A refused key is unhealthy at once; three failed reads in a row (a 429 storm or an
//     outage) are unhealthy; unhealthy alerts once and pauses the connection's sends once (after the commit); the first
//     good read clears it with one alert and never resumes the sends (staff's action). A falling quality or tier alerts
//     once; the first reading is a baseline.
//   * reconcile: re-registers our disabled webhook (alert once) and reads the status of attempts still `accepted` or
//     `sent` after a minimum age, applying it through the send path, so a missed status event is repaired once.
//
// The order of every run: (1) a tenant transaction reads the connection under RLS (another tenant's id is missing:
// dead `connection_missing`, the channel is never built; a removed one ends its chain) and builds the channel;
// (2) the provider calls, outside any transaction; (3) a second transaction applies the result, re-arms and completes.
// Alerts and the pause are told only after that commit. A provider error never ends a chain: it is logged with a code
// and the item re-arms. Logs, alerts, work items and task arguments carry ids and fixed codes only.
import type { Clock } from '../clock/index.ts';
import type { Selectable, TenantTx } from '../db/index.ts';
import type { WhatsAppTemplateTable } from '../db/schema.ts';
import { isUuid } from '../ids.ts';
import { applyMetaCategory, registerTemplate, updateTemplateStatus } from '../inbound/index.ts';
import type { Counter, Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type Outcome, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { isMessagingError } from './errors.ts';
import {
  type ChannelHealth,
  type MessageStatusRead,
  type MessagingChannel,
  type ProviderTemplate,
  type QualityRating,
  WEBHOOK_EVENTS,
} from './types.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;

export const TEMPLATE_SYNC_KIND = 'messaging.template_sync';
export const HEALTH_KIND = 'messaging.connection_health_check';
export const RECONCILE_KIND = 'messaging.connection_reconcile';

export const TEMPLATE_SYNC_INTERVAL_MS = HOUR;
export const HEALTH_INTERVAL_MS = 15 * MIN;
export const RECONCILE_INTERVAL_MS = 30 * MIN;
/** An attempt younger than this (by its last change) is not read back: its status event may still be on its way. */
export const RECONCILE_MIN_AGE_MS = 30 * MIN;
/** Attempts older than this are no longer read back (the provider keeps statuses for a limited time). */
const RECONCILE_MAX_AGE_MS = 7 * 24 * HOUR;
/** Status reads per run (each is one provider call). */
const RECONCILE_BATCH = 20;
/** Failed health reads in a row that make a connection unhealthy. */
const UNHEALTHY_STREAK = 3;

/** The connection alerts. Ids and fixed codes only. */
export type MessagingCheckEvent =
  | 'quality_fell'
  | 'tier_fell'
  | 'connection_unhealthy'
  | 'connection_recovered'
  | 'webhook_reregistered'
  /** our webhook is disabled and cannot be re-registered without the token: the asynchronous rotate (M4-10) */
  | 'webhook_needs_rotation';
export type MessagingCheckAlert = {
  event: MessagingCheckEvent;
  tenantId: string;
  connectionId: string;
  /** a fixed code (for example the error code that made it unhealthy); never a value */
  reasonCode?: string;
};

/** Exactly the input of the task module's `deadlineTasksForStricterTemplate` (the platform does not import modules). */
export type StricterTemplateTasks = {
  templateId: string;
  becameStricter: true;
  /** unique per genuine change (`<CATEGORY>.<epoch ms>`): the one admin alert is keyed on it */
  metaCategory: string;
  bookings: AffectedBooking[];
};
export type AffectedBooking = {
  bookingId: string;
  contactId: string | null;
  startsAt: Date;
  locationId: string;
};

export interface MessagingCheckDeps {
  registry: WorkRegistry;
  clock: Clock;
  metrics: MetricsRegistry;
  logger: Logger;
  /** the channel of a connection; read in the item's tenant transaction (RLS) */
  channelFor(connectionId: string, tx: TenantTx): MessagingChannel | Promise<MessagingChannel>;
  tasks: { deadlineTasks(tx: TenantTx, input: StricterTemplateTasks): Promise<unknown> };
  /** Bookings with a queued or pending send of the template on this connection */
  affectedBookings(
    tx: TenantTx,
    a: { connectionId: string; templateName: string; language: string },
  ): Promise<AffectedBooking[]>;
  /** Our callback URLs for this connection (the first is the current one); may be empty when only a digest is kept */
  ownCallbackUrls(tx: TenantTx, connectionId: string): Promise<readonly string[]>;
  /** The provider's id of our webhook as stored on the connection; a webhook with this id is ours as well */
  ownWebhookId?(tx: TenantTx, connectionId: string): Promise<string | undefined>;
  /** Pause the connection's sends; called after the item's commit, never with "resume" */
  pauseConnection(a: { tenantId: string; connectionId: string }): Promise<void>;
  /** the send path's `applyDeliveryStatus` */
  applyStatus(
    tx: TenantTx,
    ev: { providerMessageId: string; status: string; failureCodes: readonly number[]; at: Date },
  ): Promise<{ changed: boolean }>;
  alert(a: MessagingCheckAlert): void;
}

// ---------------------------------------------------------------------------------------------------------------------
// Scheduling

/**
 * One waiting item per connection and kind. An item due now (a Template.Status event) has its own dedupe key, so it
 * runs at once even while the interval item waits; its own re-arm then meets the waiting interval item and adds
 * nothing, so afterwards exactly one item waits.
 */
async function schedule(
  kind: string,
  intervalMs: number,
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> {
  const now = clock.now();
  const at = notBefore ?? new Date(now.getTime() + intervalMs);
  const immediate = at.getTime() <= now.getTime();
  await enqueue(tx, registry, clock, {
    kind,
    correlationId,
    refType: 'messaging_connection',
    refId: connectionId,
    dedupeKey: `${kind}:${immediate ? 'now' : 'next'}:${connectionId}`,
    notBefore: at,
  });
}

export const scheduleTemplateSync = (
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> =>
  schedule(
    TEMPLATE_SYNC_KIND,
    TEMPLATE_SYNC_INTERVAL_MS,
    tx,
    registry,
    clock,
    connectionId,
    correlationId,
    notBefore,
  );

export const scheduleHealthCheck = (
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> =>
  schedule(HEALTH_KIND, HEALTH_INTERVAL_MS, tx, registry, clock, connectionId, correlationId, notBefore);

export const scheduleReconcile = (
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> =>
  schedule(
    RECONCILE_KIND,
    RECONCILE_INTERVAL_MS,
    tx,
    registry,
    clock,
    connectionId,
    correlationId,
    notBefore,
  );

/** True when this registry runs the connection checks (the composition root registers them with their ports). */
export function hasMessagingChecks(registry: WorkRegistry): boolean {
  const names = new Set(registry.all().map((k) => k.name));
  return names.has(TEMPLATE_SYNC_KIND) && names.has(HEALTH_KIND) && names.has(RECONCILE_KIND);
}

/**
 * Start the three checks of a new connection: the template sync at once, health and reconcile one interval later. The
 * kinds carry module ports and are registered only at the composition root (src/app, like the send path), so a
 * registry built without them (a platform-only registry: tests of the connection service and the silence alert)
 * schedules nothing here. Returns whether they were scheduled.
 */
export async function scheduleConnectionChecks(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
): Promise<boolean> {
  if (!hasMessagingChecks(registry)) return false;
  await scheduleTemplateSync(tx, registry, clock, connectionId, correlationId, clock.now());
  await scheduleHealthCheck(tx, registry, clock, connectionId, correlationId);
  await scheduleReconcile(tx, registry, clock, connectionId, correlationId);
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// Shared parts of a run

const KIND_BASE = {
  pool: 'b' as const,
  priority: 2 as const,
  orderingKey: 'none' as const,
  expiry: {
    kind: 'never' as const,
    reason: 'a late check is still right; the item re-arms itself and the next run covers the same ground',
  },
  pause: { maintenance: 'hold' as const, suspended: 'hold' as const },
  retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 900_000 },
  deadLetterOwner: 'platform_operations' as const,
};

const counters = new WeakMap<MetricsRegistry, Counter>();
function runCounter(m: MetricsRegistry): Counter {
  let c = counters.get(m);
  if (!c) {
    c = m.counter('messaging_connection_check_total', ['kind', 'outcome']);
    counters.set(m, c);
  }
  return c;
}

/** A fixed error code of a provider failure; never its message. */
const codeOf = (e: unknown): string => (isMessagingError(e) ? e.code : 'unexpected');

type Opened<T> =
  | { go: false; outcome: Outcome }
  | { go: true; connectionId: string; channel: MessagingChannel; extra: T };

/** Step 1: the connection under the item's tenant (RLS) and its channel. */
async function open<T>(
  ctx: WorkContext,
  deps: MessagingCheckDeps,
  read: (tx: TenantTx, connectionId: string) => Promise<T>,
): Promise<Opened<T>> {
  const details = await ctx.details();
  if (details.refType !== 'messaging_connection' || !isUuid(details.refId))
    return { go: false, outcome: { status: 'dead', errorCode: 'bad_work_item' } };
  const connectionId = details.refId;
  return ctx.inTenant(async (tx): Promise<Opened<T>> => {
    const c = await tx.db
      .selectFrom('inbound.whatsapp_connection')
      .select(['status'])
      .where('id', '=', connectionId)
      .executeTakeFirst();
    // "record not found" is an error, not "nothing to do" (PADR-019); another tenant's connection is not found
    if (!c) return { go: false, outcome: { status: 'dead', errorCode: 'connection_missing' } };
    // a removed connection ends its own chain
    if (c.status === 'removed')
      return { go: false, outcome: { status: 'dropped', reason: 'connection_removed' } };
    const channel = await deps.channelFor(connectionId, tx);
    return { go: true, connectionId, channel, extra: await read(tx, connectionId) };
  });
}

/** Step 3: apply in one transaction, re-arm and complete. Undefined when this worker lost its claim. */
async function finish<R>(
  ctx: WorkContext,
  fn: (tx: TenantTx) => Promise<R>,
  rearm: (tx: TenantTx) => Promise<void>,
): Promise<R | undefined> {
  return ctx.inTenant(async (tx) => {
    if (!(await ctx.stillClaimedIn(tx))) return undefined; // the pool records "fenced"
    const r = await fn(tx);
    await rearm(tx);
    await ctx.completeIn(tx);
    return r;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Template sync

type MetaCategory = Selectable<WhatsAppTemplateTable>['meta_category'];
type MetaStatus = Selectable<WhatsAppTemplateTable>['meta_status'];
const CATEGORIES: readonly string[] = ['UTILITY', 'MARKETING', 'AUTHENTICATION'];
const STATUSES: readonly string[] = ['APPROVED', 'PENDING', 'REJECTED', 'PAUSED', 'DISABLED'];
/** UNKNOWN (or anything the adapter did not map) is the strictest: marketing */
const categoryOf = (p: ProviderTemplate): MetaCategory =>
  CATEGORIES.includes(p.category) ? (p.category as MetaCategory) : 'MARKETING';
/** UNKNOWN (or anything the adapter did not map) is never sendable */
const statusOf = (p: ProviderTemplate): MetaStatus =>
  STATUSES.includes(p.status) ? (p.status as MetaStatus) : 'DISABLED';
const validTemplate = (p: ProviderTemplate): boolean =>
  typeof p.name === 'string' &&
  p.name.length >= 1 &&
  p.name.length <= 512 &&
  typeof p.language === 'string' &&
  p.language.length >= 1 &&
  p.language.length <= 20 &&
  typeof p.providerTemplateId === 'string' &&
  p.providerTemplateId.length >= 1 &&
  p.providerTemplateId.length <= 255;

export function templateSyncKind(deps: MessagingCheckDeps): WorkKind {
  const counter = runCounter(deps.metrics);
  return {
    ...KIND_BASE,
    name: TEMPLATE_SYNC_KIND,
    leaseMs: 180_000,
    timeoutMs: 120_000,
    handler: async (ctx) => {
      const opened = await open(ctx, deps, async () => undefined);
      if (!opened.go) return opened.outcome;
      const { connectionId, channel } = opened;
      const log = deps.logger.with({ tenantId: ctx.item.tenantId, correlationId: ctx.item.id });

      let list: readonly ProviderTemplate[] | undefined;
      let failure: string | undefined;
      try {
        list = await channel.listTemplates();
      } catch (e) {
        if (!isMessagingError(e)) throw e;
        failure = e.code;
      }

      const result = await finish(
        ctx,
        async (tx) => (list ? applyTemplates(deps, tx, connectionId, list) : undefined),
        (tx) =>
          scheduleTemplateSync(
            tx,
            deps.registry,
            deps.clock,
            connectionId,
            ctx.item.id,
            new Date(deps.clock.now().getTime() + TEMPLATE_SYNC_INTERVAL_MS),
          ),
      );
      if (failure !== undefined) {
        counter.inc({ kind: 'template_sync', outcome: 'provider_failed' });
        log.warn('messaging.template_sync_failed', {
          ref_type: 'messaging_connection',
          ref_id: connectionId,
          error_code: failure,
        });
      } else if (result) {
        counter.inc({ kind: 'template_sync', outcome: 'done' });
        log.info('messaging.template_sync_done', {
          ref_type: 'messaging_connection',
          ref_id: connectionId,
          count: result.read,
        });
      }
      return { status: 'done' };
    },
  };
}

async function applyTemplates(
  deps: MessagingCheckDeps,
  tx: TenantTx,
  connectionId: string,
  list: readonly ProviderTemplate[],
): Promise<{ read: number; registered: number; stricter: number }> {
  const now = deps.clock.now();
  const rows = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select(['id', 'template_name', 'language', 'meta_status', 'awaiting_platform_category'])
    .where('connection_id', '=', connectionId)
    .execute();
  const key = (name: string, language: string) => `${name}\u0000${language}`;
  const byKey = new Map(rows.map((r) => [key(r.template_name, r.language), r]));
  const seen = new Set<string>();
  const out = { read: 0, registered: 0, stricter: 0 };
  for (const p of list) {
    if (!validTemplate(p)) continue;
    const k = key(p.name, p.language);
    if (seen.has(k)) continue; // a template listed twice is read once
    seen.add(k);
    out.read++;
    const row = byKey.get(k);
    if (!row) {
      // not in the registry: registered as MARKETING and blocked until staff set its platform category
      await registerTemplate(
        tx,
        {
          connection_id: connectionId,
          template_name: p.name,
          language: p.language,
          meta_category: 'MARKETING',
          meta_status: 'DISABLED',
          platform_category: 'marketing',
          provider_template_id: p.providerTemplateId,
          last_synced_at: now,
          awaiting_platform_category: true,
        },
        deps.clock,
      );
      out.registered++;
      continue;
    }
    if (!row.awaiting_platform_category) {
      const status = statusOf(p);
      if (row.meta_status !== status) await updateTemplateStatus(tx, row.id, status, deps.clock);
      const category = categoryOf(p);
      const change = await applyMetaCategory(tx, row.id, category, deps.clock);
      if (change.becameStricter) {
        const bookings = await deps.affectedBookings(tx, {
          connectionId,
          templateName: p.name,
          language: p.language,
        });
        // a name unique to this change: the one admin alert is keyed on it, so a flip back and forth alerts again
        await deps.tasks.deadlineTasks(tx, {
          templateId: row.id,
          becameStricter: true,
          metaCategory: `${category}.${now.getTime()}`,
          bookings,
        });
        out.stricter++;
      }
    }
    await tx.db
      .updateTable('inbound.whatsapp_template')
      .set({ provider_template_id: p.providerTemplateId, last_synced_at: now })
      .where('id', '=', row.id)
      .execute();
  }
  // a registry template the provider no longer lists is left as it is: an empty or partial list (an outage the
  // adapter did not see) must never switch templates off; the provider's own status event or a later list decides
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Health

const QUALITY_RANK: Record<Exclude<QualityRating, 'unknown'>, number> = { low: 0, medium: 1, high: 2 };
const TIER = /^[A-Za-z0-9_.-]{1,64}$/;

type Reading =
  | { kind: 'good'; health: ChannelHealth }
  /** a refused key, or a read that is not ok for a reason that is not a passing error: unhealthy at once */
  | { kind: 'fatal'; code: string }
  /** a rate limit or an outage: counts in the streak */
  | { kind: 'error'; code: string };

const PASSING = new Set(['rate_limited', 'unavailable']);

/**
 * One health read. A real adapter may answer `ok:false` instead of throwing (Gallabox hides the code there), so an
 * `ok:false` answer is followed by ONE cheap read (the template list) to learn the code: a rate limit or an outage
 * counts in the streak, anything else (a refused key, a channel the keys do not reach) is unhealthy at once.
 */
async function readHealth(channel: MessagingChannel): Promise<Reading> {
  let h: ChannelHealth;
  try {
    h = await channel.health();
  } catch (e) {
    if (!isMessagingError(e)) throw e;
    return e.code === 'auth_failed' ? { kind: 'fatal', code: e.code } : { kind: 'error', code: e.code };
  }
  if (h.ok) return { kind: 'good', health: h };
  try {
    await channel.listTemplates();
    return { kind: 'fatal', code: 'health_not_ok' };
  } catch (e) {
    if (!isMessagingError(e)) throw e;
    return PASSING.has(e.code) ? { kind: 'error', code: e.code } : { kind: 'fatal', code: e.code };
  }
}

type HealthDecision = { alerts: MessagingCheckAlert[]; pause: boolean };

export function healthKind(deps: MessagingCheckDeps): WorkKind {
  const counter = runCounter(deps.metrics);
  return {
    ...KIND_BASE,
    name: HEALTH_KIND,
    leaseMs: 120_000,
    timeoutMs: 60_000,
    handler: async (ctx) => {
      const opened = await open(ctx, deps, async () => undefined);
      if (!opened.go) return opened.outcome;
      const { connectionId, channel } = opened;
      const tenantId = ctx.item.tenantId;
      const log = deps.logger.with({ tenantId, correlationId: ctx.item.id });
      const reading = await readHealth(channel);

      const decided = await finish(
        ctx,
        (tx) => applyHealth(deps, tx, tenantId, connectionId, reading),
        (tx) =>
          scheduleHealthCheck(
            tx,
            deps.registry,
            deps.clock,
            connectionId,
            ctx.item.id,
            new Date(deps.clock.now().getTime() + HEALTH_INTERVAL_MS),
          ),
      );
      counter.inc({ kind: 'health', outcome: reading.kind });
      if (!decided) return { status: 'done' };
      // told only after the state is stored
      for (const a of decided.alerts) deps.alert(a);
      if (decided.pause) {
        try {
          await deps.pauseConnection({ tenantId, connectionId });
        } catch (e) {
          // never silent: logged and counted, and the flag is cleared so the next run alerts and pauses again
          counter.inc({ kind: 'health', outcome: 'pause_failed' });
          log.error('messaging.connection_pause_failed', {
            ref_type: 'messaging_connection',
            ref_id: connectionId,
            error_code: codeOf(e),
          });
          await ctx.inTenant((tx) =>
            tx.db
              .updateTable('inbound.connection_health')
              .set({ unhealthy: false, updated_at: deps.clock.now() })
              .where('connection_id', '=', connectionId)
              .execute(),
          );
        }
      }
      return { status: 'done' };
    },
  };
}

/** The connection's health row, locked; made on first use. */
async function lockHealth(deps: MessagingCheckDeps, tx: TenantTx, connectionId: string) {
  await tx.db
    .insertInto('inbound.connection_health')
    .values({ connection_id: connectionId, updated_at: deps.clock.now() })
    .onConflict((oc) => oc.columns(['tenant_id', 'connection_id']).doNothing())
    .execute();
  return tx.db
    .selectFrom('inbound.connection_health')
    .selectAll()
    .where('connection_id', '=', connectionId)
    .forUpdate()
    .executeTakeFirstOrThrow();
}

async function applyHealth(
  deps: MessagingCheckDeps,
  tx: TenantTx,
  tenantId: string,
  connectionId: string,
  reading: Reading,
): Promise<HealthDecision> {
  const now = deps.clock.now();
  const s = await lockHealth(deps, tx, connectionId);
  const alerts: MessagingCheckAlert[] = [];
  const ids = { tenantId, connectionId };
  let pause = false;
  let unhealthy = s.unhealthy;
  let streak = s.error_streak;
  let quality = s.quality_rating;
  let tier = s.tier;
  let limit = s.broadcast_limit;

  if (reading.kind === 'good') {
    streak = 0;
    if (unhealthy) {
      unhealthy = false;
      alerts.push({ event: 'connection_recovered', ...ids });
    }
    // a reading from an outage never overwrites the baseline; the first reading is a baseline, never an alert
    const q = reading.health.qualityRating;
    if (q !== 'unknown' && q in QUALITY_RANK) {
      if (quality !== null && QUALITY_RANK[q] < QUALITY_RANK[quality])
        alerts.push({ event: 'quality_fell', ...ids, reasonCode: q });
      quality = q;
    }
    const b = reading.health.broadcastLimit;
    if (typeof b === 'number' && Number.isInteger(b) && b >= 0) {
      if (limit !== null && b < limit) alerts.push({ event: 'tier_fell', ...ids });
      limit = b;
    }
    const t = reading.health.tier;
    if (typeof t === 'string' && TIER.test(t)) tier = t;
  } else {
    streak = Math.min(streak + 1, 1000);
    const becomes = reading.kind === 'fatal' || streak >= UNHEALTHY_STREAK;
    if (becomes && !unhealthy) {
      unhealthy = true;
      pause = true;
      alerts.push({ event: 'connection_unhealthy', ...ids, reasonCode: reading.code });
    }
  }
  await tx.db
    .updateTable('inbound.connection_health')
    .set({
      quality_rating: quality,
      tier,
      broadcast_limit: limit,
      error_streak: streak,
      unhealthy,
      last_checked_at: now,
      updated_at: now,
    })
    .where('connection_id', '=', connectionId)
    .execute();
  return { alerts, pause };
}

// ---------------------------------------------------------------------------------------------------------------------
// Reconcile

type ReconcileRead = {
  urls: readonly string[];
  storedWebhookId: string | undefined;
  attempts: { providerMessageId: string }[];
};

export function reconcileKind(deps: MessagingCheckDeps): WorkKind {
  const counter = runCounter(deps.metrics);
  return {
    ...KIND_BASE,
    name: RECONCILE_KIND,
    leaseMs: 600_000,
    timeoutMs: 300_000,
    handler: async (ctx) => {
      const opened = await open(ctx, deps, async (tx, connectionId): Promise<ReconcileRead> => {
        const now = deps.clock.now().getTime();
        const attempts = await tx.db
          .selectFrom('inbound.message_attempt')
          .select(['provider_message_id'])
          .where('connection_id', '=', connectionId)
          .where('status', 'in', ['accepted', 'sent'])
          .where('provider_message_id', 'is not', null)
          .where('updated_at', '<=', new Date(now - RECONCILE_MIN_AGE_MS))
          .where('updated_at', '>=', new Date(now - RECONCILE_MAX_AGE_MS))
          .orderBy('updated_at', 'desc') // the freshest first: a stuck old one never starves a newer missed event
          .limit(RECONCILE_BATCH)
          .execute();
        return {
          urls: await deps.ownCallbackUrls(tx, connectionId),
          storedWebhookId: deps.ownWebhookId ? await deps.ownWebhookId(tx, connectionId) : undefined,
          attempts: attempts.flatMap((a) =>
            a.provider_message_id ? [{ providerMessageId: a.provider_message_id }] : [],
          ),
        };
      });
      if (!opened.go) return opened.outcome;
      const { connectionId, channel, extra } = opened;
      const tenantId = ctx.item.tenantId;
      const log = deps.logger.with({ tenantId, correlationId: ctx.item.id });
      const failures: string[] = [];

      // the webhooks: ours when the URL matches OR the provider's id is the one stored on the connection; a webhook
      // that is not ours is never touched
      let reregistered = 0;
      let needsRotation: boolean | undefined;
      try {
        const hooks = await channel.listWebhooks(extra.urls);
        needsRotation = false;
        for (const h of hooks) {
          const ours =
            h.ours || (extra.storedWebhookId !== undefined && h.providerWebhookId === extra.storedWebhookId);
          if (!ours || !h.disabled) continue;
          const callbackUrl = extra.urls[0];
          if (callbackUrl === undefined) {
            // only a digest of the token is kept: the URL cannot be rebuilt here; the rotate makes a new one (M4-10)
            needsRotation = true;
            continue;
          }
          try {
            await channel.reRegisterWebhook(h.providerWebhookId, { callbackUrl, events: WEBHOOK_EVENTS });
            reregistered++;
          } catch (e) {
            if (!isMessagingError(e)) throw e;
            failures.push(e.code);
          }
        }
      } catch (e) {
        if (!isMessagingError(e)) throw e;
        failures.push(e.code);
      }

      // the statuses of attempts that are still accepted or sent: read once each, applied through the send path
      const reads: (MessageStatusRead & { providerMessageId: string })[] = [];
      for (const a of extra.attempts) {
        try {
          reads.push({
            providerMessageId: a.providerMessageId,
            ...(await channel.readStatus(a.providerMessageId)),
          });
        } catch (e) {
          if (!isMessagingError(e)) throw e;
          if (e.code === 'not_found') continue;
          failures.push(e.code);
          break; // a rate limit or an outage: the next run reads the rest
        }
      }

      const done = await finish(
        ctx,
        async (tx) => {
          let repaired = 0;
          for (const r of reads) {
            const { changed } = await deps.applyStatus(tx, {
              providerMessageId: r.providerMessageId,
              status: r.status,
              failureCodes: r.failureCodes,
              at: r.at,
            });
            if (changed) repaired++;
          }
          let rotationRaised = false;
          if (needsRotation !== undefined) {
            const s = await lockHealth(deps, tx, connectionId);
            if (s.needs_rotation !== needsRotation) {
              rotationRaised = needsRotation;
              await tx.db
                .updateTable('inbound.connection_health')
                .set({ needs_rotation: needsRotation, updated_at: deps.clock.now() })
                .where('connection_id', '=', connectionId)
                .execute();
            }
          }
          return { repaired, rotationRaised };
        },
        (tx) =>
          scheduleReconcile(
            tx,
            deps.registry,
            deps.clock,
            connectionId,
            ctx.item.id,
            new Date(deps.clock.now().getTime() + RECONCILE_INTERVAL_MS),
          ),
      );
      if (!done) return { status: 'done' };
      // told only after the commit
      const ids = { tenantId, connectionId };
      for (let i = 0; i < reregistered; i++) deps.alert({ event: 'webhook_reregistered', ...ids });
      if (done.rotationRaised) deps.alert({ event: 'webhook_needs_rotation', ...ids });
      counter.inc({ kind: 'reconcile', outcome: failures.length > 0 ? 'provider_failed' : 'done' });
      for (const code of new Set(failures))
        log.warn('messaging.reconcile_provider_failed', {
          ref_type: 'messaging_connection',
          ref_id: connectionId,
          error_code: code,
        });
      log.info('messaging.reconcile_done', {
        ref_type: 'messaging_connection',
        ref_id: connectionId,
        count: done.repaired,
      });
      return { status: 'done' };
    },
  };
}

/** Register the three connection checks (the composition root: the API enqueues them, the worker runs them). */
export function registerMessagingChecks(registry: WorkRegistry, deps: MessagingCheckDeps): void {
  registry.register(templateSyncKind(deps));
  registry.register(healthKind(deps));
  registry.register(reconcileKind(deps));
}
