// The 90-day deletion of a thread's click ids (M16-06; PADR-101 point 9, PADR-049). Built like the Lead's
// (src/modules/inquiry/click-id-purge.ts). Each part goes 90 days after its own click; exactly 90 days old is due:
//  * the WhatsApp click id of the thread and its click time (conversation.conversation_identifier). Without a click time (older
//    rows, an older export) the days count from when the thread began (conversation.created_at), which a restore and a move
//    carry over;
//  * the click ids of the website visit joined to the thread, with their click time (conversation.conversation_visit);
//  * the click id inside the referral of the sender's first message, 90 days after that row was made
//    (inbound.whatsapp_conversation, through src/platform/inbound/referral-purge.ts).
// The ad address, headline, ad id, Meta lead id, raw value and the visit itself stay: they go with the person (erasure).
//  * One item per tenant and day, armed by the worker's hourly check when a row is due. A full batch, or a row that was skipped,
//    comes back in a minute. A dead item is said, and a fresh one is armed a day after it.
//  * Suspended: runs. Maintenance: waits and catches up after. Offboarding: does not run; the tenant's rows are deleted as a
//    whole. Moved to another tenant: runs, as the Lead's deletion does.
//  * Nothing is waited for: a row another transaction holds (a message being processed, an erasure, a merge) is skipped
//    (`for update ... skip locked`), so this never waits in a circle and never holds up the receiving of messages.
// Alerts, logs and the work item hold ids and counts only, never a click id.
import type { AiService } from '../../platform/ai/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { MediaDownloader } from '../../platform/egress/index.ts';
import type { Files } from '../../platform/files/index.ts';
import { purgeReferralClickIds, referralClickIdsDue } from '../../platform/inbound/referral-purge.ts';
import type { Logger, MetricsRegistry } from '../../platform/log/index.ts';
import type { SendPath } from '../../platform/messaging/send.ts';
import type { PermissionCatalogue } from '../../platform/policy/index.ts';
import { lifecycleLock } from '../../platform/tenancy/lifecycle-lock.ts';
import { clearingStandingIn } from '../../platform/tenancy/suspension.ts';
import {
  enqueue,
  ranWithinADay,
  releaseForMovedOut,
  type WorkKind,
  type WorkRegistry,
} from '../../platform/work/index.ts';
import { aiAutoReplyKind } from './ai-auto-reply.ts';
import { aiLogPurgeKind } from './ai-log-purge.ts';
import { attachmentExpireKind } from './attachments.ts';
import { type AutoAssignAlert, autoAssignKind } from './auto-assign.ts';
import { mediaDeleteKind, mediaFetchKind } from './media.ts';

export const CHAT_CLICK_ID_PURGE_KIND = 'conversation.purge_click_ids';
export const CHAT_CLICK_ID_RETENTION_DAYS = 90;
export const CHAT_CLICK_ID_PURGE_BATCH = 1_000;
export const CHAT_CLICK_ID_PURGE_SOON_MS = 60_000;
const DAY_MS = 86_400_000;
const DEDUPE_KEY = 'purge_chat_click_ids';

export interface ChatClickIdPurgeAlert {
  purged(info: { tenantId: string; workItemId: string; count: number }): void;
  deadLettered(info: { tenantId: string; workItemId: string; errorCode: string }): void;
}

export function chatClickIdPurgeAlert(logger: Logger, metrics: MetricsRegistry): ChatClickIdPurgeAlert {
  const purged = metrics.counter('conversation_click_ids_purged_total');
  const dead = metrics.counter('conversation_click_id_purge_dead_letter_total');
  const line = (tenantId: string, workItemId: string) => logger.with({ tenantId, correlationId: workItemId });
  return {
    purged({ tenantId, workItemId, count }) {
      purged.inc({}, count);
      line(tenantId, workItemId).info('conversation.click_ids_purged', {
        count,
        ref_type: 'tenant',
        ref_id: tenantId,
        reason_code: 'click_id_retention',
      });
    },
    deadLettered({ tenantId, workItemId, errorCode }) {
      dead.inc();
      line(tenantId, workItemId).error('conversation.click_id_purge_dead_lettered', {
        ref_type: 'work_item',
        ref_id: workItemId,
        error_code: errorCode,
      });
    },
  };
}

const cutoffOf = (now: Date): Date => new Date(now.getTime() - CHAT_CLICK_ID_RETENTION_DAYS * DAY_MS);

/** by the click time (index conversation_identifier_click_due); a click time left alone is emptied too */
const byClick = (cutoff: Date) => sql`
  from conversation.conversation_identifier i
  where (i.ctwa_clid is not null or i.clicked_at is not null) and i.clicked_at <= ${cutoff}`;
/** without a click time: by the thread's start (index conversation_identifier_click_untimed) */
const untimed = (cutoff: Date) => sql`
  from conversation.conversation_identifier i
  join conversation.conversation c on c.tenant_id = i.tenant_id and c.id = i.conversation_id
  where i.clicked_at is null and i.ctwa_clid is not null and c.created_at <= ${cutoff}`;
/** the click ids of a joined visit (index conversation_visit_click_due) */
const byVisit = (cutoff: Date) => sql`
  from conversation.conversation_visit v
  where v.click_ids is not null and v.clicked_at <= ${cutoff}`;

async function anyDue(tx: TenantTx, cutoff: Date): Promise<boolean> {
  const r = await sql<{ due: boolean }>`
    select (exists (select 1 ${byClick(cutoff)}) or exists (select 1 ${untimed(cutoff)})
      or exists (select 1 ${byVisit(cutoff)})) as due`.execute(tx.db);
  return r.rows[0]?.due === true || (await referralClickIdsDue(tx, cutoff));
}

/**
 * Empty the click ids of at most `batch` due rows of the three tables, each part in its own statement. Answers how many, and
 * whether more may be due: a full batch, or a due row left (skipped), comes back in a minute.
 */
export async function purgeChatClickIds(
  tx: TenantTx,
  cutoff: Date,
  batch = CHAT_CLICK_ID_PURGE_BATCH,
): Promise<{ purged: number; more: boolean }> {
  let purged = 0;
  const run = async (q: (limit: number) => Promise<number>) => {
    if (purged < batch) purged += await q(batch - purged);
  };
  const count = (r: { rows: { n: number }[] }) => r.rows[0]?.n ?? 0;
  await run(async (limit) =>
    count(
      await sql<{ n: number }>`
        with due as (
          select i.tenant_id, i.conversation_id ${byClick(cutoff)} limit ${limit} for update of i skip locked
        ), gone as (
          update conversation.conversation_identifier t set ctwa_clid = null, clicked_at = null
            from due where t.tenant_id = due.tenant_id and t.conversation_id = due.conversation_id
          returning 1
        ) select count(*)::int as n from gone`.execute(tx.db),
    ),
  );
  await run(async (limit) =>
    count(
      await sql<{ n: number }>`
        with due as (
          select i.tenant_id, i.conversation_id ${untimed(cutoff)} limit ${limit} for update of i skip locked
        ), gone as (
          update conversation.conversation_identifier t set ctwa_clid = null
            from due where t.tenant_id = due.tenant_id and t.conversation_id = due.conversation_id
          returning 1
        ) select count(*)::int as n from gone`.execute(tx.db),
    ),
  );
  await run(async (limit) =>
    count(
      await sql<{ n: number }>`
        with due as (
          select v.tenant_id, v.conversation_id ${byVisit(cutoff)} limit ${limit} for update of v skip locked
        ), gone as (
          update conversation.conversation_visit t set click_ids = null, clicked_at = null
            from due where t.tenant_id = due.tenant_id and t.conversation_id = due.conversation_id
          returning 1
        ) select count(*)::int as n from gone`.execute(tx.db),
    ),
  );
  await run((limit) => purgeReferralClickIds(tx, cutoff, limit));
  if (purged >= batch) return { purged, more: true };
  // this transaction sees its own rows emptied, so a row still due here is one that was skipped
  return { purged, more: await anyDue(tx, cutoff) };
}

/**
 * The worker's hourly call for each runnable tenant and each one being offboarded (where only a moved-out one is armed).
 * Arms a run when one is due; answers whether it did.
 */
export async function ensureChatClickIdPurge(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  correlationId: string,
): Promise<boolean> {
  const now = clock.now();
  // under the lock: the deletion (step 5) takes it alone before it empties the work queue, so nothing is armed after that
  await lifecycleLock(tx, tx.tenantId, 'shared');
  const standing = await clearingStandingIn(tx);
  if (standing === 'closed') return false;
  const movedOut = standing === 'moved_out';
  if (movedOut) await releaseForMovedOut(tx, registry, CHAT_CLICK_ID_PURGE_KIND);
  const recent = await sql<{ ran: boolean }>`
    select ${ranWithinADay(CHAT_CLICK_ID_PURGE_KIND, now)} as ran`.execute(tx.db);
  if (recent.rows[0]?.ran || !(await anyDue(tx, cutoffOf(now)))) return false;
  await enqueue(tx, registry, clock, {
    kind: CHAT_CLICK_ID_PURGE_KIND,
    correlationId,
    dedupeKey: DEDUPE_KEY,
    runsWhenMovedOut: movedOut,
  });
  return true;
}

export function chatClickIdPurgeKind(deps: {
  clock: Clock;
  registry: () => WorkRegistry;
  alert?: ChatClickIdPurgeAlert | undefined;
}): WorkKind {
  return {
    name: CHAT_CLICK_ID_PURGE_KIND,
    // housekeeping in the database, no vendor call
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a late run still empties the same click ids' },
    // it empties click ids, which an export holds (PADR-100)
    pause: { maintenance: 'hold', suspended: 'run', movedOutByItem: true, besideExport: 'counts' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    onDeadLetter: (item, errorCode) =>
      deps.alert?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, errorCode }),
    handler: async (ctx) => {
      const { correlationId } = await ctx.details();
      const now = deps.clock.now();
      const purged = await ctx.inTenant(async (tx) => {
        await lifecycleLock(tx, ctx.item.tenantId, 'shared');
        const standing = await clearingStandingIn(tx);
        if (standing === 'closed' || standing === 'maintenance') return 'not_now' as const;
        if (!(await ctx.stillClaimedIn(tx))) return 0; // the pool records "fenced"
        const r = await purgeChatClickIds(tx, cutoffOf(now));
        if (r.more)
          await enqueue(tx, deps.registry(), deps.clock, {
            kind: CHAT_CLICK_ID_PURGE_KIND,
            correlationId,
            dedupeKey: DEDUPE_KEY,
            notBefore: new Date(now.getTime() + CHAT_CLICK_ID_PURGE_SOON_MS),
            runsWhenMovedOut: standing === 'moved_out',
          });
        await ctx.completeIn(tx);
        return r.purged;
      });
      // the worker's next hourly check arms a fresh item, held until maintenance ends
      if (purged === 'not_now') return { status: 'dropped', reason: 'tenant_paused' };
      // after the commit: a rolled-back or fenced run says nothing
      if (purged > 0)
        deps.alert?.purged({ tenantId: ctx.item.tenantId, workItemId: ctx.item.id, count: purged });
      return { status: 'done' };
    },
  };
}

/** The Conversation module's work kinds; the API (to enqueue) and the worker (to run) both register them. */
export function registerConversationKinds(
  registry: WorkRegistry,
  deps: {
    clock: Clock;
    clickIdAlert?: ChatClickIdPurgeAlert;
    /**
     * M15-S111: the files helper and the media download. The API registers the kinds without them (it only queues: an erasure's
     * file deletion); the worker passes both. Absent there, a fetch marks the message failed and ends dead `files_unavailable`.
     */
    media?: { files: Files | undefined; download: MediaDownloader | undefined };
    /**
     * M15-IX: the automatic sharing of new chats asks the one permission point who may see a Location (the catalogue) and
     * counts a chat nobody could take (the alert). The API registers the kind to queue it; the worker runs it.
     */
    permissions?: PermissionCatalogue;
    autoAssignAlert?: AutoAssignAlert;
    /**
     * M15-IX group C: the AI's automatic reply runs with the process's AI (the one gateway) and the ONE send path. The API
     * registers the kind to queue it, without them; the worker passes both.
     */
    ai?: () => AiService | undefined;
    sendPath?: () => SendPath | undefined;
    logger?: Logger;
  },
): void {
  registry.register(
    chatClickIdPurgeKind({ clock: deps.clock, registry: () => registry, alert: deps.clickIdAlert }),
  );
  registry.register(
    mediaFetchKind({ clock: deps.clock, files: deps.media?.files, download: deps.media?.download }),
  );
  registry.register(mediaDeleteKind({ files: deps.media?.files }));
  // M15-IX group B: the end of an unsent upload, a day after it was made (the API queues it, the worker runs it)
  registry.register(attachmentExpireKind({ clock: deps.clock, registry: () => registry }));
  registry.register(
    autoAssignKind({
      clock: deps.clock,
      registry: () => registry,
      permissions: deps.permissions,
      alert: deps.autoAssignAlert,
    }),
  );
  // M15-IX group C: the AI log's 13 months (the worker arms it)
  registry.register(aiLogPurgeKind({ clock: deps.clock, registry: () => registry }));
  registry.register(
    aiAutoReplyKind({
      clock: deps.clock,
      registry: () => registry,
      ai: deps.ai ?? (() => undefined),
      sendPath: deps.sendPath ?? (() => undefined),
      logger: deps.logger,
    }),
  );
}
