// Template sync, connection health and reconcile for a messaging connection (M4-06; PADR-081 items 7 and 8, PADR-048,
// 035; design decisions 5, 6 and 7 of TASKS-M4).
//
// Three self-re-arming work kinds, one item per connection each (`messaging_connection`, the connection id), built like
// the silence check (silence.ts):
//   * template sync: reads the provider's template list and applies status and category to the registry. Templates are
//     made at the provider, never by us. An `UNKNOWN` category is stored as MARKETING, an `UNKNOWN` status as DISABLED.
//     A template that became stricter (`applyMetaCategory`) calls the task port once, with a change name unique per
//     change, so the one admin alert is raised for every genuine change. The CRM never relabels a template or a send.
//     A provider template the registry does not have is registered with its real status and category, its platform
//     category taken from WhatsApp's (M15-TPL); staff may override it while it awaits one.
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
import type { Database, Selectable, TenantTx } from '../db/index.ts';
import type { WhatsAppTemplateTable } from '../db/schema.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  activeChannelClaim,
  applyMetaCategory,
  canSendTemplate,
  platformCategoryFor,
  registerTemplate,
  settleTemplateCategory,
  updateTemplateStatus,
} from '../inbound/index.ts';
import type { Counter, Logger, MetricsRegistry } from '../log/index.ts';
import { runnableTenantIds } from '../tenancy/index.ts';
import { outsideKind } from '../tenancy/outside.ts';
import { enqueue, type Outcome, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { isMessagingError } from './errors.ts';
import { MESSAGING_SILENCE_KIND, scheduleSilenceCheck } from './silence.ts';
import { shapeToParams } from './template-shape.ts';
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
/** The asynchronous webhook rotation (M4-06 fix item 1; the settings screen's rotate action of M4-10 queues it too). */
export const ROTATE_KIND = 'messaging.connection_rotate';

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
/** A rotation that failed on an unexpected error is tried again this much later. */
const ROTATE_RETRY_MS = 15 * MIN;

/** The connection alerts. Ids and fixed codes only. */
export type MessagingCheckEvent =
  | 'quality_fell'
  | 'tier_fell'
  | 'connection_unhealthy'
  | 'connection_recovered'
  | 'webhook_reregistered'
  /** our webhook is disabled or deleted and cannot be re-registered without the token: the asynchronous rotate */
  | 'webhook_needs_rotation'
  /** the rotate could not run here (no public base URL or no secret store): staff must rotate by hand */
  | 'rotation_unavailable';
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
  /** unique per genuine change (`<CATEGORY or STATUS>.<epoch ms>`): the one admin alert is keyed on it */
  metaCategory: string;
  /** each genuine change gets its own deadline task per booking (a second change of the same template is new work) */
  deadlinePerChange?: boolean;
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
  /**
   * M15-S5: claim the channel of a connection that waits for its proof (connection.ts `claimProvenChannel`). Called after
   * the item's commit, and ONLY right after this item read, with the connection's own keys, a template naming the channel.
   * Absent: nothing is claimed here (a registry built without the connection service).
   */
  claimChannel?(a: { tenantId: string; connectionId: string }): Promise<string>;
  /**
   * Rotate the connection's webhook token (a new callback URL registered at the provider). Called OUTSIDE any
   * transaction (it opens its own). 'unavailable' when this process cannot rotate (no public base URL or no secrets).
   */
  rotate(a: { tenantId: string; connectionId: string }): Promise<'rotated' | 'unavailable'>;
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

/**
 * Queue the asynchronous webhook rotation of a connection: one waiting item per connection (`rotate:<connectionId>`),
 * pool a (an external write). Due now unless `notBefore` says later.
 */
export async function scheduleRotate(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  connectionId: string,
  correlationId: string,
  notBefore?: Date,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: ROTATE_KIND,
    correlationId,
    refType: 'messaging_connection',
    refId: connectionId,
    dedupeKey: `rotate:${connectionId}`,
    notBefore: notBefore ?? clock.now(),
  });
}

const hasKind = (registry: WorkRegistry, name: string): boolean =>
  registry.all().some((k) => k.name === name);

/** The four connection kinds; the API and the worker both check them at start (a missing one is a loud failure). */
export const MESSAGING_CHECK_KINDS: readonly string[] = [
  TEMPLATE_SYNC_KIND,
  HEALTH_KIND,
  RECONCILE_KIND,
  ROTATE_KIND,
];

/** Throws, naming the kind, when one of the four connection kinds is not registered. */
export function assertMessagingKindsRegistered(registry: WorkRegistry): void {
  const names = new Set(registry.all().map((k) => k.name));
  const missing = MESSAGING_CHECK_KINDS.filter((n) => !names.has(n));
  if (missing.length > 0) throw new Error(`messaging work kinds not registered: ${missing.join(', ')}`);
}

/**
 * Every live connection of every active or suspended tenant gets its check chains (template sync, health,
 * reconcile, and the silence check where it is registered): a chain with no ready or running item (never started, or its item died) is armed again. Idempotent: a
 * connection whose chains wait gets nothing. Each tenant in its own transaction under its own RLS; a removed connection
 * gets nothing. A tenant that fails is reported through `onError` and the others still get theirs. Runs hourly in the
 * worker. Returns the number of chains armed.
 */
export async function ensureMessagingChecks(
  db: Database,
  registry: WorkRegistry,
  clock: Clock,
  onError?: (tenantId: string, e: unknown) => void,
): Promise<number> {
  if (!hasMessagingChecks(registry)) return 0;
  const tenants = (await runnableTenantIds(db)).map((id) => ({ id }));
  const chains: [string, (tx: TenantTx, id: string, c: string) => Promise<void>][] = [
    [TEMPLATE_SYNC_KIND, (tx, id, c) => scheduleTemplateSync(tx, registry, clock, id, c, clock.now())],
    [HEALTH_KIND, (tx, id, c) => scheduleHealthCheck(tx, registry, clock, id, c)],
    [RECONCILE_KIND, (tx, id, c) => scheduleReconcile(tx, registry, clock, id, c)],
  ];
  // the hourly silence check (M4-03) is a chain of its own: a dead one is armed again too (M4 review M4), where
  // this registry runs it
  if (hasKind(registry, MESSAGING_SILENCE_KIND))
    chains.push([MESSAGING_SILENCE_KIND, (tx, id, c) => scheduleSilenceCheck(tx, registry, clock, id, c)]);
  let armed = 0;
  for (const t of tenants) {
    try {
      armed += await db.withTenant(t.id, async (tx) => {
        const conns = await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select('id')
          .where('status', '<>', 'removed')
          .execute();
        if (conns.length === 0) return 0;
        const live = await tx.db
          .selectFrom('platform.work_item')
          .select(['kind', 'ref_id'])
          .where('ref_type', '=', 'messaging_connection')
          .where(
            'ref_id',
            'in',
            conns.map((c) => c.id),
          )
          .where(
            'kind',
            'in',
            chains.map(([k]) => k),
          )
          .where('state', 'in', ['ready', 'claimed'])
          .execute();
        const has = new Set(live.map((i) => `${i.kind}|${i.ref_id}`));
        const correlationId = uuidv7();
        let n = 0;
        for (const c of conns)
          for (const [kind, arm] of chains) {
            if (has.has(`${kind}|${c.id}`)) continue;
            await arm(tx, c.id, correlationId);
            n++;
          }
        return n;
      });
    } catch (e) {
      onError?.(t.id, e);
    }
  }
  return armed;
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

/**
 * The handler of every connection kind: the item must name a connection; then `run`. ANY error of a run (a secret
 * store that refuses, a port that throws, a database error inside a step) is logged with a fixed code (never its
 * message) and the chain re-arms once in a fresh transaction, the failed item ending `done`, so no chain ends on an
 * unexpected error and the run never retries itself. A removed or missing connection is an outcome of `run`, not an
 * error: it still ends the chain.
 */
function guardedHandler(
  deps: MessagingCheckDeps,
  label: 'template_sync' | 'health' | 'reconcile' | 'rotate',
  rearm: (tx: TenantTx, connectionId: string, correlationId: string) => Promise<void>,
  run: (ctx: WorkContext, connectionId: string) => Promise<Outcome>,
): WorkKind['handler'] {
  const counter = runCounter(deps.metrics);
  return async (ctx) => {
    const details = await ctx.details();
    if (details.refType !== 'messaging_connection' || !isUuid(details.refId))
      return { status: 'dead', errorCode: 'bad_work_item' };
    const connectionId = details.refId;
    try {
      return await run(ctx, connectionId);
    } catch (e) {
      counter.inc({ kind: label, outcome: 'error' });
      deps.logger
        .with({ tenantId: ctx.item.tenantId, correlationId: ctx.item.id })
        .error(`messaging.${label}_error`, {
          ref_type: 'messaging_connection',
          ref_id: connectionId,
          error_code: codeOf(e),
        });
      await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return; // the pool records "fenced"
        await rearm(tx, connectionId, ctx.item.id);
        await ctx.completeIn(tx);
      });
      return { status: 'done' };
    }
  };
}

/** The next run of a chain, one interval from now. */
const nextRun =
  (
    deps: MessagingCheckDeps,
    fn: typeof scheduleTemplateSync,
    intervalMs: number,
  ): ((tx: TenantTx, connectionId: string, correlationId: string) => Promise<void>) =>
  (tx, connectionId, correlationId) =>
    fn(
      tx,
      deps.registry,
      deps.clock,
      connectionId,
      correlationId,
      new Date(deps.clock.now().getTime() + intervalMs),
    );

/** Step 1: the connection under the item's tenant (RLS) and its channel. */
async function open<T>(
  ctx: WorkContext,
  deps: MessagingCheckDeps,
  connectionId: string,
  read: (tx: TenantTx, connectionId: string) => Promise<T>,
): Promise<Opened<T>> {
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
  const rearm = nextRun(deps, scheduleTemplateSync, TEMPLATE_SYNC_INTERVAL_MS);
  return {
    ...KIND_BASE,
    name: TEMPLATE_SYNC_KIND,
    leaseMs: 180_000,
    timeoutMs: 120_000,
    handler: guardedHandler(deps, 'template_sync', rearm, async (ctx, connectionId) => {
      const opened = await open(ctx, deps, connectionId, waitsForProof);
      if (!opened.go) return opened.outcome;
      const { channel } = opened;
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
        (tx) => rearm(tx, connectionId, ctx.item.id),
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
        // M15-S5: a connection that waits for its proof asks its own keys once more whether a template names the channel
        // (a Template.Status event triggers this sync, so a template added in Gallabox is seen soon); one call, waiting only
        if (opened.extra && deps.claimChannel) {
          let proven = false;
          try {
            proven = (await channel.health()).ok;
          } catch (e) {
            if (!isMessagingError(e)) throw e;
          }
          if (proven)
            await claimAfterProof(deps, log, counter, { tenantId: ctx.item.tenantId, connectionId });
        }
      }
      return { status: 'done' };
    }),
  };
}

/** The registry's own rule (status APPROVED, not a transactional template made marketing). */
const sendable = (t: {
  meta_status: string;
  platform_category: string;
  effective_category: string;
}): boolean =>
  canSendTemplate({
    metaStatus: t.meta_status,
    platformCategory: t.platform_category,
    effectiveCategory: t.effective_category,
  }).allowed;

/**
 * Writes the provider's list into the registry of one connection. The template sync uses it, and the move (M12-02e).
 * `chosen`: the platform category staff already gave a template (the move passes the old clinic's choices); a template
 * without one takes WhatsApp's category (M15-TPL).
 */
export async function applyTemplates(
  deps: Pick<MessagingCheckDeps, 'clock' | 'affectedBookings' | 'tasks'>,
  tx: TenantTx,
  connectionId: string,
  list: readonly ProviderTemplate[],
  chosen?: (name: string, language: string) => 'transactional' | 'marketing' | undefined,
): Promise<{ read: number; registered: number; stricter: number }> {
  const platformOf = (p: ProviderTemplate) =>
    chosen?.(p.name, p.language) ?? platformCategoryFor(categoryOf(p));
  const now = deps.clock.now();
  const rows = await tx.db
    .selectFrom('inbound.whatsapp_template')
    .select([
      'id',
      'template_name',
      'language',
      'meta_status',
      'platform_category',
      'effective_category',
      'awaiting_platform_category',
    ])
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
      // M15-TPL (owner, 2027-01-01): not in the registry: registered with the provider's real status and category, its
      // platform category taken from WhatsApp's (staff need no extra step). An APPROVED one is sendable at once; any
      // other status is not. The effective category is the stricter of the two, so a MARKETING one still needs opt-in.
      const category = categoryOf(p);
      await registerTemplate(
        tx,
        {
          connection_id: connectionId,
          template_name: p.name,
          language: p.language,
          meta_category: category,
          meta_status: statusOf(p),
          platform_category: platformOf(p),
          provider_template_id: p.providerTemplateId,
          last_synced_at: now,
          awaiting_platform_category: false,
          // M15-TPL-SEND: the body and its named variables, so staff can fill them and the reply route can check them
          ...(p.shape ? { params: JSON.stringify(shapeToParams(p.shape)) } : {}),
        },
        deps.clock,
      );
      out.registered++;
      continue;
    }
    // M15-TPL: a template an earlier sync registered blocked (awaiting its category) settles now, by the same rule, through
    // the one settle write; then it takes the provider's status and category below like any other. It was never sendable
    // (DISABLED), so settling it raises no alert.
    const wasSendable = sendable(row);
    if (row.awaiting_platform_category) await settleTemplateCategory(tx, row.id, platformOf(p), deps.clock);
    const status = statusOf(p);
    if (row.meta_status !== status) await updateTemplateStatus(tx, row.id, status, deps.clock);
    const category = categoryOf(p);
    const change = await applyMetaCategory(tx, row.id, category, deps.clock);
    const after = await tx.db
      .selectFrom('inbound.whatsapp_template')
      .select(['meta_status', 'platform_category', 'effective_category'])
      .where('id', '=', row.id)
      .executeTakeFirstOrThrow();
    // a template that can no longer carry its sends (PAUSED, REJECTED, DISABLED or a stricter category): staff get
    // one deadline task per affected booking and the admin one alert, once per transition
    if (change.becameStricter || (wasSendable && !sendable(after))) {
      const bookings = await deps.affectedBookings(tx, {
        connectionId,
        templateName: p.name,
        language: p.language,
      });
      // a name unique to this change: the one admin alert (and, with deadlinePerChange, each deadline task) is keyed
      // on it, so a flip back and forth is a new change with its own alert and tasks
      await deps.tasks.deadlineTasks(tx, {
        templateId: row.id,
        becameStricter: true,
        metaCategory: `${status === 'APPROVED' ? category : status}.${now.getTime()}`,
        deadlinePerChange: true,
        bookings,
      });
      out.stricter++;
    }
    await tx.db
      .updateTable('inbound.whatsapp_template')
      .set({
        provider_template_id: p.providerTemplateId,
        last_synced_at: now,
        // M15-TPL-SEND: the body as the provider lists it now (an edited template gets its new variables); a list that
        // carries no body leaves the stored one as it is
        ...(p.shape ? { params: JSON.stringify(shapeToParams(p.shape)) } : {}),
      })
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
  /** a refused key: unhealthy at once */
  | { kind: 'fatal'; code: string }
  /** a rate limit, an outage or an inconclusive reading: one step in the streak */
  | { kind: 'error'; code: string }
  /**
   * M15-S5 (owner's rule "warn, don't block", 2026-12-30): the keys work but no template names the channel. While the
   * connection was never proven good (`provenGood`: a Gallabox connection that still waits for its channel claim, or
   * another with no quality, tier or limit baseline), never good and never a step: the streak and the unhealthy flag
   * stay, nothing is paused, no alert, and the card warns. Once proven it counts as one error step (review M-3).
   */
  | { kind: 'neutral'; code: 'no_templates' };

/**
 * One health read. The Gallabox adapter answers `ok:false` instead of throwing (it hides the code there), so an
 * `ok:false` answer is followed by ONE cheap read (the template list) to learn the code. Only a refused key
 * (`auth_failed`) is unhealthy at once; a rate limit, an outage or any other code is one step in the three-in-a-row
 * streak; a follow-up read that succeeds makes the reading inconclusive (one `unavailable` step, never fatal: one 429
 * or a channel with no templates yet never pauses a connection by itself).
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
  // M15-S5: an account that lists no template is neutral (neither good nor a step: see Reading). An unreadable list is
  // `unavailable` and the follow-up read below makes it a step, as an outage is.
  if (h.problem === 'no_templates') return { kind: 'neutral', code: 'no_templates' };
  try {
    await channel.listTemplates();
    return { kind: 'error', code: 'unavailable' };
  } catch (e) {
    if (!isMessagingError(e)) throw e;
    return e.code === 'auth_failed' ? { kind: 'fatal', code: e.code } : { kind: 'error', code: e.code };
  }
}

type HealthDecision = { alerts: MessagingCheckAlert[]; pause: boolean };

export function healthKind(deps: MessagingCheckDeps): WorkKind {
  const counter = runCounter(deps.metrics);
  const rearm = nextRun(deps, scheduleHealthCheck, HEALTH_INTERVAL_MS);
  return {
    ...KIND_BASE,
    name: HEALTH_KIND,
    leaseMs: 120_000,
    timeoutMs: 60_000,
    handler: guardedHandler(deps, 'health', rearm, async (ctx, connectionId) => {
      const opened = await open(ctx, deps, connectionId, waitsForProof);
      if (!opened.go) return opened.outcome;
      const { channel } = opened;
      const tenantId = ctx.item.tenantId;
      const log = deps.logger.with({ tenantId, correlationId: ctx.item.id });
      const reading = await readHealth(channel);

      const decided = await finish(
        ctx,
        (tx) => applyHealth(deps, tx, tenantId, connectionId, reading),
        (tx) => rearm(tx, connectionId, ctx.item.id),
      );
      counter.inc({ kind: 'health', outcome: reading.kind });
      if (!decided) return { status: 'done' };
      // M15-S5: a good reading is a template naming the channel, read with the connection's own keys: the proof
      if (reading.kind === 'good' && opened.extra)
        await claimAfterProof(deps, log, counter, { tenantId, connectionId });
      // told only after the state is stored
      for (const a of decided.alerts) deps.alert(a);
      if (decided.pause) {
        try {
          await deps.pauseConnection({ tenantId, connectionId });
        } catch (e) {
          // never silent: logged and counted; the flag stays set and the connection still active, so the next failed
          // reading pauses again (without a second alert)
          counter.inc({ kind: 'health', outcome: 'pause_failed' });
          log.error('messaging.connection_pause_failed', {
            ref_type: 'messaging_connection',
            ref_id: connectionId,
            error_code: codeOf(e),
          });
        }
      }
      return { status: 'done' };
    }),
  };
}

/**
 * M15-S5 (reviews M-3 and H-1): whether the connection was ever proven good, from existing columns only. A Gallabox
 * connection: its tenant holds the channel's claim (made only on a template naming the channel, read with its own keys);
 * one that still waits for that proof never was, whatever templates it synced. Any other connection: a baseline from a
 * good reading (quality, tier or limit).
 */
async function provenGood(
  tx: TenantTx,
  connectionId: string,
  s: { quality_rating: string | null; tier: string | null; broadcast_limit: number | null },
): Promise<boolean> {
  const c = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['provider', 'provider_channel_id'])
    .where('id', '=', connectionId)
    .executeTakeFirst();
  if (c?.provider === 'gallabox')
    return !!c.provider_channel_id && (await activeChannelClaim(tx, c.provider_channel_id)) !== undefined;
  return s.quality_rating !== null || s.tier !== null || s.broadcast_limit !== null;
}

/**
 * M15-S5: whether this connection waits for its channel proof: a Gallabox connection whose channel the tenant does not
 * claim (its own claims only, RLS; the one query is `activeChannelClaim`).
 */
async function waitsForProof(tx: TenantTx, connectionId: string): Promise<boolean> {
  const c = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['provider', 'provider_channel_id'])
    .where('id', '=', connectionId)
    .executeTakeFirst();
  if (c?.provider !== 'gallabox' || !c.provider_channel_id) return false;
  return (await activeChannelClaim(tx, c.provider_channel_id)) === undefined;
}

/** M15-S5 (review L-5): when the refused-claim line of each connection was last written, in this process (bounded). */
const refusalLogged = new Map<string, number>();
const REFUSAL_LOG_EVERY_MS = 60 * 60_000;
function refusalLogDue(clock: Clock, connectionId: string): boolean {
  const now = clock.now().getTime();
  const last = refusalLogged.get(connectionId);
  if (last !== undefined && now - last < REFUSAL_LOG_EVERY_MS) return false;
  if (refusalLogged.size >= 10_000) refusalLogged.clear();
  refusalLogged.set(connectionId, now);
  return true;
}

/** M15-S5: after the commit, the claim of a channel just proven with the connection's own keys; never throws. */
async function claimAfterProof(
  deps: MessagingCheckDeps,
  log: ReturnType<Logger['with']>,
  counter: Counter,
  a: { tenantId: string; connectionId: string },
): Promise<void> {
  if (!deps.claimChannel) return;
  try {
    const outcome = await deps.claimChannel(a);
    counter.inc({ kind: 'channel_claim', outcome });
    // refused (another business holds it): a code for operations only; at most once an hour per connection (review
    // L-5), since every health check and sync of a waiting connection asks again; the counter still counts each one
    if (outcome === 'claimed' || (outcome === 'refused' && refusalLogDue(deps.clock, a.connectionId)))
      log.info('messaging.channel_claim', {
        ref_type: 'messaging_connection',
        ref_id: a.connectionId,
        outcome,
      });
  } catch (e) {
    counter.inc({ kind: 'channel_claim', outcome: 'error' });
    log.warn('messaging.channel_claim_failed', {
      ref_type: 'messaging_connection',
      ref_id: a.connectionId,
      error_code: codeOf(e),
    });
  }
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
  read: Reading,
): Promise<HealthDecision> {
  const now = deps.clock.now();
  const s = await lockHealth(deps, tx, connectionId);
  let reading = read;
  if (reading.kind === 'neutral' && (await provenGood(tx, connectionId, s)))
    reading = { kind: 'error', code: 'unavailable' };
  if (reading.kind === 'neutral') {
    // M15-S5: only the time of the check changes; the streak, the flag and the readings stay; no alert, no pause
    await tx.db
      .updateTable('inbound.connection_health')
      .set({ last_checked_at: now, updated_at: now })
      .where('connection_id', '=', connectionId)
      .execute();
    return { alerts: [], pause: false };
  }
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
    } else if (unhealthy) {
      // a pause lost after the commit (a crash, or a pause that threw): paused again, without a second alert, while
      // the connection is unhealthy but still active. Never a resume: that is staff's action.
      const c = await tx.db
        .selectFrom('inbound.whatsapp_connection')
        .select('status')
        .where('id', '=', connectionId)
        .executeTakeFirst();
      pause = c?.status === 'active';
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
  attempts: { id: string; providerMessageId: string }[];
};

export function reconcileKind(deps: MessagingCheckDeps): WorkKind {
  const counter = runCounter(deps.metrics);
  const rearm = nextRun(deps, scheduleReconcile, RECONCILE_INTERVAL_MS);
  return {
    ...KIND_BASE,
    name: RECONCILE_KIND,
    leaseMs: 600_000,
    timeoutMs: 300_000,
    handler: guardedHandler(deps, 'reconcile', rearm, async (ctx, connectionId) => {
      const opened = await open(ctx, deps, connectionId, async (tx, id): Promise<ReconcileRead> => {
        const now = deps.clock.now().getTime();
        const attempts = await tx.db
          .selectFrom('inbound.message_attempt')
          .select(['id', 'provider_message_id'])
          .where('connection_id', '=', id)
          .where('status', 'in', ['accepted', 'sent'])
          .where('provider_message_id', 'is not', null)
          .where('updated_at', '<=', new Date(now - RECONCILE_MIN_AGE_MS))
          .where('updated_at', '>=', new Date(now - RECONCILE_MAX_AGE_MS))
          // the least recently read first (never read first), so every stuck attempt is reached in turn and one that
          // legitimately stays `sent` is not read again every run; then the freshest
          .orderBy('last_status_read_at', (ob) => ob.asc().nullsFirst())
          .orderBy('updated_at', 'desc')
          .limit(RECONCILE_BATCH)
          .execute();
        return {
          urls: await deps.ownCallbackUrls(tx, id),
          storedWebhookId: deps.ownWebhookId ? await deps.ownWebhookId(tx, id) : undefined,
          attempts: attempts.flatMap((a) =>
            a.provider_message_id ? [{ id: a.id, providerMessageId: a.provider_message_id }] : [],
          ),
        };
      });
      if (!opened.go) return opened.outcome;
      const { channel, extra } = opened;
      const tenantId = ctx.item.tenantId;
      const log = deps.logger.with({ tenantId, correlationId: ctx.item.id });
      const failures: string[] = [];

      // the webhooks: ours when the URL matches OR the provider's id is the one stored on the connection; a webhook
      // that is not ours is never touched
      let reregistered = 0;
      let needsRotation: boolean | undefined;
      try {
        const hooks = await channel.listWebhooks(extra.urls);
        // our stored webhook is gone at the provider (deleted in its own screen): only a rotation makes a new one
        needsRotation =
          extra.storedWebhookId !== undefined &&
          !hooks.some((h) => h.providerWebhookId === extra.storedWebhookId);
        for (const h of hooks) {
          const ours =
            h.ours || (extra.storedWebhookId !== undefined && h.providerWebhookId === extra.storedWebhookId);
          if (!ours || !h.disabled) continue;
          const callbackUrl = extra.urls[0];
          if (callbackUrl === undefined) {
            // only a digest of the token is kept: the URL cannot be rebuilt here; the rotate makes a new one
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
      const readIds: string[] = [];
      for (const a of extra.attempts) {
        try {
          reads.push({
            providerMessageId: a.providerMessageId,
            ...(await channel.readStatus(a.providerMessageId)),
          });
          readIds.push(a.id);
        } catch (e) {
          if (!isMessagingError(e)) throw e;
          if (e.code === 'not_found') {
            readIds.push(a.id); // read: the provider no longer has it; it goes to the back of the queue
            continue;
          }
          failures.push(e.code);
          break; // a rate limit or an outage: the next run reads the rest, these first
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
          if (readIds.length > 0)
            await tx.db
              .updateTable('inbound.message_attempt')
              .set({ last_status_read_at: deps.clock.now() })
              .where('id', 'in', readIds)
              .execute();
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
              // one rotation per raise, in the same transaction as the flag (a registry without the rotate kind,
              // such as a test of the three checks alone, only raises the flag and the alert)
              if (needsRotation && hasKind(deps.registry, ROTATE_KIND))
                await scheduleRotate(tx, deps.registry, deps.clock, connectionId, ctx.item.id);
            }
          }
          return { repaired, rotationRaised };
        },
        (tx) => rearm(tx, connectionId, ctx.item.id),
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
    }),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rotate (fix item 1)

/**
 * The asynchronous webhook rotation: the connection is read under the item's tenant (another tenant's id is missing:
 * dead `connection_missing`; a removed one ends the item), then the rotate port runs OUTSIDE any transaction (it
 * opens its own: the token rotation of the connection service), then the result is stored. 'rotated' clears
 * `needs_rotation`; 'unavailable' (this process has no public base URL or no secrets) raises ONE
 * `rotation_unavailable` alert and ends the item, the flag staying set for staff. Not re-armed on success or
 * 'unavailable'; an unexpected error re-arms it once, later.
 */
export function rotateKind(deps: MessagingCheckDeps): WorkKind {
  const counter = runCounter(deps.metrics);
  const retry = (tx: TenantTx, connectionId: string, correlationId: string) =>
    scheduleRotate(
      tx,
      deps.registry,
      deps.clock,
      connectionId,
      correlationId,
      new Date(deps.clock.now().getTime() + ROTATE_RETRY_MS),
    );
  return {
    ...KIND_BASE,
    name: ROTATE_KIND,
    pool: 'a', // an external write: the provider's webhook is moved
    priority: 2,
    retry: { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 900_000 },
    leaseMs: 180_000,
    timeoutMs: 120_000,
    handler: guardedHandler(deps, 'rotate', retry, async (ctx, connectionId) => {
      const tenantId = ctx.item.tenantId;
      const found = await ctx.inTenant(async (tx): Promise<Outcome | undefined> => {
        const c = await tx.db
          .selectFrom('inbound.whatsapp_connection')
          .select(['status'])
          .where('id', '=', connectionId)
          .executeTakeFirst();
        if (!c) return { status: 'dead', errorCode: 'connection_missing' };
        if (c.status === 'removed') return { status: 'dropped', reason: 'connection_removed' };
        return undefined;
      });
      if (found) return found;

      // outside any transaction
      const result = await deps.rotate({ tenantId, connectionId });

      const stored = await ctx.inTenant(async (tx) => {
        if (!(await ctx.stillClaimedIn(tx))) return false; // the pool records "fenced"
        if (result === 'rotated') {
          await lockHealth(deps, tx, connectionId);
          await tx.db
            .updateTable('inbound.connection_health')
            .set({ needs_rotation: false, updated_at: deps.clock.now() })
            .where('connection_id', '=', connectionId)
            .execute();
        }
        await ctx.completeIn(tx);
        return true;
      });
      counter.inc({ kind: 'rotate', outcome: result });
      if (stored && result === 'unavailable')
        deps.alert({ event: 'rotation_unavailable', tenantId, connectionId });
      deps.logger.with({ tenantId, correlationId: ctx.item.id }).info('messaging.rotate_done', {
        ref_type: 'messaging_connection',
        ref_id: connectionId,
        reason_code: result,
      });
      return { status: 'done' };
    }),
  };
}

/**
 * Register the four connection kinds (the composition root: the API enqueues them, the worker runs them): template
 * sync, health, reconcile and the webhook rotation.
 */
export function registerMessagingChecks(registry: WorkRegistry, deps: MessagingCheckDeps): void {
  // M12-19: each calls the provider, so in a partner's sandbox its item is dropped (`sandbox_tenant`), never retried
  for (const kind of [templateSyncKind(deps), healthKind(deps), reconcileKind(deps), rotateKind(deps)])
    registry.register(outsideKind(kind));
}
