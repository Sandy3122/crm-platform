// The AI's automatic reply to a customer (M15-IX group C; PADR-110 points 7 to 11, PADR-054 A to F). Off until the business turns
// it on (ai.settings), and only with the operator's switches, the business's AI switch, the job `auto_reply` switched on with a
// provider, a model and a key.
//
//  * Queued in the SAME transaction that records a customer's text message (ai-auto-reply-queue.ts): ids only, one waiting item
//    per chat, one running per chat (ordering key `ai_reply:<chat>`). Pool e (AI): never in maintenance; held while the business
//    is suspended; dropped after 15 minutes (a late automatic reply is worse than none: staff see the chat).
//  * When it runs, first (one transaction): every rule again. Schema 116, the business's switches, the chat (open or reopened,
//    not detached), the rule (`unassigned`: nobody has it), the hours (in the Location's time zone), a hand-off still standing
//    (after a hand-off AI stays quiet on the chat until a person of the business writes), the day's cap, the newest message still
//    the customer's text, the WhatsApp side (window, opt-out: the one reading, `readAutoReplyStop`) and the contact point.
//  * Then, outside any transaction, the one gateway through `composeAutoReply`: the checks of safety.ts, the prompt with the
//    business's approved text, the vendor, the output validator. Fail closed: any vendor failure and any validator hit is a
//    hand-off, never a send. A switch that is off (the platform, the provider, the business, the job, no key) sends nothing.
//  * Then (one transaction, with the completion, fenced by the attempt): the rules again, the switches once more right before the
//    send (`gateway.canRun`: a kill switch stops a queued reply), and the send through the ONE send path as a `reply` (which
//    checks the window, the opt-out and the consent once more), recorded on the chat marked "Sent by AI". A hand-off sends the
//    holding reply it names (standard, or the emergency one with the Location country's number), once, also marked.
//  * One AI log row per run, with the outcome code, the provider, the model and the token counts: never a text. Logs carry codes
//    and ids only.
import {
  type AiInteraction,
  type AiService,
  type AiSettings,
  type AutoReplyOutcome,
  aiReady,
  autoRepliesSentSince,
  autoReplyVendorCallsSince,
  composeAutoReply,
  lastAutoReplyHandoff,
  planAutoReply,
  readAiSettings,
  readAutoReplyStop,
  withDisclosure,
  writeAiLog,
} from '../../platform/ai/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { type ThreadChannel, threadChannelsOf } from '../../platform/inbound/index.ts';
import { lockSender } from '../../platform/inbound/raw-messages.ts';
import { aiEmergencyReplyText, aiHoldingReplyText, getLocationLocale } from '../../platform/locale/index.ts';
import type { Logger } from '../../platform/log/index.ts';
import type { SendPath } from '../../platform/messaging/send.ts';
import { activeHold } from '../../platform/retention/index.ts';
import type { Outcome, WorkKind, WorkRegistry } from '../../platform/work/index.ts';
import { AI_AUTO_REPLY_KIND } from './ai-auto-reply-queue.ts';
import { type ChatRead, readChatTurns } from './ai-chat.ts';
import { type ConversationCtx, recordReply } from './commands.ts';

export {
  AI_AUTO_REPLY_KIND,
  aiAutoReplyRegistered,
  aiReplyOrderingKey,
  enqueueAiAutoReply,
} from './ai-auto-reply-queue.ts';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** the messages of the chat the reply reads (the prompt keeps the last 20) */
const HISTORY_READ = 30;

/** Whether `now` is inside the business's hours, in the Location's time zone (an end before the start runs over midnight). */
export function withinHours(
  s: Pick<AiSettings, 'hoursStart' | 'hoursEnd' | 'hoursDays'>,
  now: Date,
  timeZone: string,
): boolean {
  let minute: number;
  let day: number;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
    minute = Number(get('hour')) * 60 + Number(get('minute'));
    day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1;
  } catch {
    return false;
  }
  if (!Number.isFinite(minute) || day < 1) return false;
  if (s.hoursStart < s.hoursEnd)
    return s.hoursDays.includes(day) && minute >= s.hoursStart && minute < s.hoursEnd;
  // over midnight: the evening part belongs to the day it starts, the morning part to the day before
  if (minute >= s.hoursStart) return s.hoursDays.includes(day);
  if (minute < s.hoursEnd) return s.hoursDays.includes(day === 1 ? 7 : day - 1);
  return false;
}

/** Whether the hours rule lets the reply go now. */
export function hoursAllow(s: AiSettings, now: Date, timeZone: string): boolean {
  if (s.hoursMode === 'always') return true;
  const inside = withinHours(s, now, timeZone);
  return s.hoursMode === 'within' ? inside : !inside;
}

/** What the run read in its first transaction: enough to ask the gateway and to check again before the send. */
interface RunContext {
  conversationId: string;
  locationId: string;
  contactId: string | null;
  contactPoint: 'resolved' | 'shared' | 'unresolved';
  channel: ThreadChannel;
  optedOut: boolean;
  chat: ChatRead;
  latestId: string;
  settings: AiSettings;
  businessName: string;
  businessPhone: string | null;
  formatLocale: string | undefined;
  emergencyNumber: string | null;
  aiReplyTimes: Date[];
  /** the day's cap reached: the chat goes to staff with no model call */
  dayCapped: boolean;
  /** PADR-110 point 10: the business's automatic replies made the minute's vendor calls already (no model call) */
  businessBusy: boolean;
}

type Stop = { stop: string };

/** Every rule before the model is asked. Inside one tenant transaction. */
async function readRun(
  tx: TenantTx,
  conversationId: string,
  now: Date,
  perMinute: number,
): Promise<RunContext | Stop> {
  if (!(await aiReady(tx))) return { stop: 'skip_schema' };
  const settings = await readAiSettings(tx);
  if (!settings.aiEnabled || !settings.autoReplyEnabled) return { stop: 'skip_off' };
  const chat = await tx.db
    .selectFrom('conversation.conversation')
    .select(['id', 'location_id', 'contact_id', 'status', 'identity_state', 'assignee_membership_id'])
    .where('id', '=', conversationId)
    .executeTakeFirst();
  if (!chat) return { stop: 'missing' };
  if (chat.status !== 'open' || chat.identity_state === 'detached') return { stop: 'skip_closed' };
  if (settings.autoReplyWhen === 'unassigned' && chat.assignee_membership_id !== null)
    return { stop: 'skip_assigned' };
  // a retention hold on the customer: nothing of theirs goes to a vendor (the send path would refuse the reply too)
  if (chat.contact_id !== null && (await activeHold(tx, 'contact', chat.contact_id)))
    return { stop: 'skip_held' };
  const locale = await getLocationLocale(tx.db, chat.location_id);
  const loc = await tx.db
    .selectFrom('platform.location')
    .select('time_zone')
    .where('id', '=', chat.location_id)
    .executeTakeFirst();
  const timeZone = locale?.settings.timeZone ?? loc?.time_zone ?? 'UTC';
  if (!hoursAllow(settings, now, timeZone)) return { stop: 'skip_hours' };
  const read = await readChatTurns(tx, conversationId, HISTORY_READ);
  const latest = read.latest;
  // it answers the customer's newest message; a person (or the assistant) already wrote after it: nothing to do
  if (!latest || latest.direction !== 'inbound') return { stop: 'skip_answered' };
  if (!latest.hasText) return { stop: 'skip_no_text' };
  // a hand-off stands until a person of the business writes on the chat
  const handoff = await lastAutoReplyHandoff(tx, conversationId);
  if (handoff !== null) {
    const staff = await tx.db
      .selectFrom('conversation.message_stub')
      .select('id')
      .where('conversation_id', '=', conversationId)
      .where('direction', '=', 'outbound')
      .where('sent_by_ai', '=', false)
      // sent_at, not created_at: both times come from the platform clock (created_at is the database's own time)
      .where('sent_at', '>', handoff)
      .limit(1)
      .executeTakeFirst();
    if (!staff) return { stop: 'skip_handed_off' };
  }
  const channel = (await threadChannelsOf(tx, [conversationId])).get(conversationId);
  if (!channel) return { stop: 'skip_no_connection' };
  const tenant = await tx.db
    .selectFrom('platform.tenant')
    .select(['name', 'clinic_phone'])
    .where('id', '=', tx.tenantId)
    .executeTakeFirst();
  const times = await autoRepliesSentSince(tx, conversationId, new Date(now.getTime() - DAY_MS));
  const calls = await autoReplyVendorCallsSince(tx, new Date(now.getTime() - MINUTE_MS));
  return {
    conversationId,
    locationId: chat.location_id,
    contactId: chat.contact_id,
    contactPoint:
      chat.identity_state === 'resolved' && chat.contact_id !== null
        ? 'resolved'
        : chat.identity_state === 'held_for_staff'
          ? 'shared'
          : 'unresolved',
    channel,
    optedOut: channel.optedOut || (await readAutoReplyStop(tx, channel.contactWaId)),
    chat: read,
    latestId: latest.id,
    settings,
    businessName: tenant?.name ?? '',
    businessPhone: tenant?.clinic_phone ?? null,
    formatLocale: locale?.settings.formatLocale,
    emergencyNumber: locale?.settings.emergencyNumber ?? null,
    aiReplyTimes: times,
    dayCapped: times.length >= settings.replyCapPerDay,
    businessBusy: calls >= perMinute,
  };
}

/**
 * The checks again in the send's transaction: the switches, the chat's rule, a hold, that no newer message came and, before a
 * send, the customer's STOP (read again: it may have come while the model was asked). The caller took the sender's lock first.
 */
async function stillDue(tx: TenantTx, r: RunContext, sending: boolean): Promise<string | null> {
  const s = await readAiSettings(tx);
  if (!s.aiEnabled || !s.autoReplyEnabled) return 'skip_off';
  const chat = await tx.db
    .selectFrom('conversation.conversation')
    .select(['status', 'identity_state', 'assignee_membership_id'])
    .where('id', '=', r.conversationId)
    .forUpdate()
    .executeTakeFirst();
  if (!chat || chat.status !== 'open' || chat.identity_state === 'detached') return 'skip_closed';
  if (s.autoReplyWhen === 'unassigned' && chat.assignee_membership_id !== null) return 'skip_assigned';
  if (r.contactId !== null && (await activeHold(tx, 'contact', r.contactId))) return 'skip_held';
  const latest = (await readChatTurns(tx, r.conversationId, 1)).latest;
  // a newer message of the customer: the item queued with it answers; one of a person: nothing to do
  if (!latest || latest.id !== r.latestId) return 'skip_superseded';
  if (sending) {
    const channel = (await threadChannelsOf(tx, [r.conversationId])).get(r.conversationId);
    if (!channel || channel.optedOut || (await readAutoReplyStop(tx, r.channel.contactWaId)))
      return 'skip_opted_out';
  }
  return null;
}

class SendRefused extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/** The customer's words after a hand-off: the platform's, with the Location country's emergency number when it is urgent. */
function holdingText(r: RunContext, kind: 'standard' | 'emergency'): string {
  const text =
    kind === 'emergency' && r.emergencyNumber
      ? aiEmergencyReplyText(r.formatLocale, {
          emergencyNumber: r.emergencyNumber,
          businessPhone: r.businessPhone,
        })
      : aiHoldingReplyText(r.formatLocale);
  return disclosed(r, text);
}

/** The reply with the business's own words in front, or the platform's, unless the business turned the disclosure off. */
function disclosed(r: RunContext, text: string): string {
  const s = r.settings;
  if (!s.disclosure) return text;
  if (s.disclosureText) return text.startsWith(s.disclosureText) ? text : `${s.disclosureText} ${text}`;
  return withDisclosure(text, { disclosure: true, formatLocale: r.formatLocale });
}

const SWITCHED_OFF = new Set([
  'platform_off',
  'provider_off',
  'business_off',
  'job_off',
  'no_job_config',
  'no_key',
]);
const dead = (errorCode: string): Outcome => ({ status: 'dead', errorCode });

export interface AiAutoReplyDeps {
  clock: Clock;
  registry: () => WorkRegistry;
  /** the one AI gateway of this process; absent (a process without AI wired): the item ends dead `ai_not_wired` */
  ai: () => AiService | undefined;
  /** the ONE send path; absent: dead `send_path_missing` */
  sendPath: () => SendPath | undefined;
  logger?: Logger | undefined;
}

export function aiAutoReplyKind(deps: AiAutoReplyDeps): WorkKind {
  return {
    name: AI_AUTO_REPLY_KIND,
    // pool e: AI work, never in maintenance
    pool: 'e',
    priority: 1,
    orderingKey: 'required',
    // a reply 15 minutes late is worse than none: the chat waits for staff where they already see it
    expiry: { kind: 'after', ms: 15 * MINUTE_MS },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 3, baseDelayMs: 5_000, maxDelayMs: 30_000 },
    // the gateway's deadline (30 s, two retries) and the two transactions fit in the timeout
    leaseMs: 180_000,
    timeoutMs: 120_000,
    deadLetterOwner: 'platform_operations',
    handler: async (ctx) => {
      const d = await ctx.details();
      if (d.refType !== 'conversation' || !d.refId || !isUuid(d.refId)) return dead('bad_work_item');
      const ai = deps.ai();
      if (!ai) return dead('ai_not_wired');
      const sendPath = deps.sendPath();
      if (!sendPath) return dead('send_path_missing');
      const conversationId = d.refId;
      const tenantId = ctx.item.tenantId;
      const now = ctx.clock.now();
      const log = (outcome: string) =>
        deps.logger?.with({ tenantId, correlationId: d.correlationId }).info('conversation.ai_auto_reply', {
          reason_code: outcome,
          ref_type: 'work_item',
          ref_id: ctx.item.id,
        });

      // 1. every rule, before the vendor is asked (the platform's per-business limit is an owner's value, read live)
      const perMinute = (await ai.switches.state()).autoReplyPerMinute;
      const first = await ctx.inTenant(async (tx) => {
        const r = await readRun(tx, conversationId, now, perMinute);
        if ('stop' in r && r.stop !== 'missing') {
          // below schema 116 ai.reply_log does not exist: finish quietly, with no log row
          if (r.stop !== 'skip_schema') {
            await writeAiLog(tx, { job: 'auto_reply', conversationId, outcome: r.stop, at: now });
          }
          await ctx.completeIn(tx);
        }
        return r;
      });
      if ('stop' in first) {
        if (first.stop === 'missing') return dead('conversation_missing');
        log(first.stop);
        return { status: 'done' };
      }
      const r = first;
      const s = r.settings;

      // 2. the gateway, outside any transaction (a vendor call never holds a database connection)
      let meter: AiInteraction | undefined;
      const gateway = ai.gatewayWith((rec) => {
        meter = rec;
      });
      const prefix = s.disclosure ? (s.disclosureText ? `${s.disclosureText} ` : '') : '';
      const replyCtx = {
        now,
        windowExpiresAt: r.channel.windowExpiresAt,
        category: 'reply' as const,
        contentKind: 'text' as const,
        contactPoint: r.contactPoint,
        optedOut: r.optedOut,
        history: r.chat.turns,
        aiReplyTimes: r.aiReplyTimes,
        replyCap: s.replyCapPerHour,
        urgentWords: { words: s.urgentWords, includeDefaults: s.urgentIncludeDefaults },
        personWords: { words: s.handoffWords, includeDefaults: s.handoffIncludeDefaults },
      };
      type Plan =
        | { send: 'reply'; text: string }
        | { send: 'holding'; text: string; outcome: string }
        | { send: 'none'; outcome: string };
      let plan: Plan;
      // the day's cap and the business's minute limit, before any model call (the rules of safety.ts go first: a STOP, a
      // closed window or an unresolved number sends nothing at all)
      const capped = planAutoReply(replyCtx).go
        ? r.dayCapped
          ? 'handoff_day_cap'
          : r.businessBusy
            ? 'handoff_business_rate'
            : null
        : null;
      if (capped) plan = { send: 'holding', text: holdingText(r, 'standard'), outcome: capped };
      else {
        const outcome: AutoReplyOutcome = await composeAutoReply({
          gateway,
          tenant: tenantId,
          ctx: replyCtx,
          prompt: { businessName: r.businessName, instructions: s.instructions, knowledge: s.knowledge },
          policy: {
            // room for the disclosure words in WhatsApp's 4,096 characters
            maxLength: Math.max(1, Math.min(s.replyMaxLength, 4_096 - prefix.length - 40)),
            links: s.linkHosts.length > 0 ? { hosts: s.linkHosts } : 'none',
            allowedPhones: r.businessPhone ? [r.businessPhone] : [],
            allowedEmails: s.allowedEmails,
            forbiddenWords: s.forbiddenWords,
          },
          // the business's own words are put in front below; the platform's words here
          disclosure: s.disclosure && !s.disclosureText,
          formatLocale: r.formatLocale,
          correlationId: d.correlationId,
        });
        if (outcome.kind === 'send')
          plan = {
            send: 'reply',
            text: prefix && !outcome.text.startsWith(prefix) ? `${prefix}${outcome.text}` : outcome.text,
          };
        else if (outcome.kind === 'no_reply') plan = { send: 'none', outcome: `no_reply_${outcome.reason}` };
        else if (outcome.errorCode && SWITCHED_OFF.has(outcome.errorCode))
          // a switch that is off, or no key: nothing at all, and no hand-off (the reply comes back when it is set up)
          plan = { send: 'none', outcome: outcome.errorCode };
        else {
          const reason =
            outcome.reason === 'ai_unavailable' ? (outcome.errorCode ?? 'ai_unavailable') : outcome.reason;
          const name = `handoff_${reason}`.slice(0, 48);
          plan =
            outcome.holdingReply === 'none'
              ? { send: 'none', outcome: name }
              : { send: 'holding', text: holdingText(r, outcome.holdingReply), outcome: name };
        }
      }

      // 3. the switches once more, right before a send (a kill switch stops a queued reply within the minute)
      if (plan.send === 'reply') {
        const can = await gateway.canRun({ tenant: tenantId, job: 'auto_reply' });
        if (!can.ok) plan = { send: 'none', outcome: can.code };
      }

      // 4. the send and the completion, in one transaction fenced by the attempt
      const done = await ctx.inTenant(async (tx) => {
        const sending = plan.send !== 'none';
        // the sender before the Contact and the thread, in the order an erasure and the inbound processor take them
        if (sending) await lockSender(tx, r.channel.contactWaId);
        const again = await stillDue(tx, r, sending);
        let result: string;
        if (again !== null) result = again;
        else if (plan.send === 'none') result = plan.outcome;
        else {
          const text = plan.text;
          const c: ConversationCtx = {
            tx,
            clock: deps.clock,
            registry: deps.registry(),
            actor: { actorType: 'assistant', actorId: null, correlationId: d.correlationId },
            origin: 'assistant',
          };
          try {
            await recordReply(c, r.conversationId, { body: text, sentAt: now, sentByAi: true }, async () => {
              const sent = await sendPath.requestSend(tx, {
                category: 'reply',
                locationId: r.locationId,
                connectionId: r.channel.connectionId,
                ...(r.contactPoint === 'resolved' && r.contactId !== null ? { contactId: r.contactId } : {}),
                senderKey: r.channel.contactWaId,
                to:
                  r.channel.senderKind === 'phone'
                    ? { kind: 'phone', digits: r.channel.contactWaId }
                    : { kind: 'provider_user', id: r.channel.contactWaId },
                content: { kind: 'text', body: text },
                correlationId: d.correlationId,
                idempotencyKey: `${plan.send === 'reply' ? 'ai_reply' : 'ai_hold'}:${ctx.item.id}`,
              });
              // a refusal writes nothing (the send path checks before it writes), so the transaction stays usable
              if (!sent.ok) throw new SendRefused(sent.code);
              return sent.attemptId;
            });
            result = plan.send === 'reply' ? 'sent' : plan.outcome;
          } catch (e) {
            if (e instanceof SendRefused) result = `refused_${e.code}`.slice(0, 48);
            else if (e instanceof ProblemError && e.code === 'conversation_closed') result = 'skip_closed';
            else throw e;
          }
          // a hand-off whose holding reply was refused still stands: AI stays quiet until staff write
          if (plan.send === 'holding' && result.startsWith('refused_')) result = plan.outcome;
        }
        await writeAiLog(tx, {
          job: 'auto_reply',
          conversationId: r.conversationId,
          provider: meter?.provider ?? null,
          model: meter?.model ?? null,
          outcome: result,
          tokensIn: meter?.tokensIn,
          tokensOut: meter?.tokensOut,
          durationMs: meter?.durationMs,
          at: now,
        });
        await ctx.completeIn(tx);
        return result;
      });
      log(done);
      return { status: 'done' };
    },
  };
}
