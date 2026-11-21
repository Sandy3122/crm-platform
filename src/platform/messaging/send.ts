// The one outbound send path (M4-07; PADR-035, PADR-081 items 4 and 6, PADR-048, 020, 031).
//
// `requestSend` runs in the caller's business transaction and decides everything that can be decided before a call:
//   * the connection comes from the Booking's Location only (`inbound.connection_location`, read under RLS), never a
//     fallback to another connection or number; none is `no_connection` (and an alert, so the Booking can be put in
//     needs_attention by its owner);
//   * a template is checked against the registry first (name, language, status, effective category): the adapter
//     does not check it (M4-01 decision (a));
//   * free text only inside the 24-hour window (the platform's rule);
//   * consent on the EFFECTIVE category from the platform's own record (the consent port): a deferrable send or a
//     template whose effective category is marketing needs marketing consent, and a Conversation that opted out
//     refuses it at once; a transactional send needs the transactional answer of the port; a reply inside the window
//     needs none (the patient just wrote to us);
//   * reply and transactional are never deferred; a deferrable send gets `not_before` from `earliestSendTime` (the
//     contact-time seam, M4-10 builds the preference) and a `drop_after`.
// It writes the attempt row (`queued`, the recipient only as a keyed hash), keeps the recipient and the content in
// the outbox port (never in the work item) and enqueues one work item that holds the attempt id only.
//
// The work kind does the call. The order is the whole point (PADR-081 item 6, M4-07 design decision 8):
//   1. one committed transaction: re-check consent, opt-out, window and template at run time (a failing check ends
//      the item `dropped` with the attempt `failed`), then mark the attempt `pending`;
//   2. the provider call, ONE request;
//   3. a second transaction records `accepted` with the provider's id, `failed`, or `outcome_unknown`.
// A work item claimed again while its attempt is still `pending` means the call may have reached the patient: the
// attempt becomes `outcome_unknown`, one alert is raised and `send` is NEVER called again. Only a refusal before the
// call (nothing left) puts the attempt back to `queued` for a retry.
//
// Delivery status (`applyDeliveryStatus`) never moves backwards (`mergeStatus`), is matched by the provider's message
// id inside the tenant (RLS), and a transactional message that fails becomes one staff task.
//
// No personal data (number, text, name, provider id, sender key) in any log line, error, work item, metric label,
// alert or staff-task argument: ids and fixed codes only.
import { randomBytes } from 'node:crypto';
import type { Clock } from '../clock/index.ts';
import type { TenantTx, Updateable } from '../db/index.ts';
import type { MessageAttemptTable } from '../db/schema.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import { canSendTemplate, getConversation, getTemplate, isWindowOpen } from '../inbound/index.ts';
import type { Counter, Logger, MetricsRegistry } from '../log/index.ts';
import { enqueue, type Outcome, type WorkContext, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { isMessagingError } from './errors.ts';
import { parkedIdentifier } from './limits.ts';
import {
  type ContactRef,
  MESSAGE_STATUSES,
  type MessageStatus,
  type MessagingChannel,
  mergeStatus,
  type OutboundContent,
  type SendReceipt,
} from './types.ts';

export const SEND_KIND = 'messaging.send';

/** reply: an answer inside the window; transactional: a booked-visit message, never deferred; deferrable: marketing. */
export type SendCategory = 'reply' | 'transactional' | 'deferrable';
export type ConsentCategory = 'transactional' | 'marketing';
export type SendRefusal =
  | 'consent_missing'
  | 'outside_window'
  | 'template_not_sendable'
  | 'no_connection'
  | 'opted_out';
export type SendResult = { ok: true; attemptId: string } | { ok: false; code: SendRefusal };

export interface OutboundSend {
  readonly category: SendCategory;
  /** the Booking's Location (the caller resolves it from the Booking); the connection comes from it only */
  readonly locationId: string;
  readonly bookingId?: string;
  readonly contactPointId?: string;
  /** the Contact, when the caller knows it: the consent port then also checks its state and retention hold */
  readonly contactId?: string;
  /** the contact's key on the connection (the Conversation's `contact_wa_id`): window and opt-out; never logged */
  readonly senderKey: string;
  readonly to: ContactRef;
  readonly content: OutboundContent;
  /** deferrable only: the earliest time the caller wants it sent */
  readonly notBefore?: Date;
  /** deferrable (or any send): after this the item is dropped, not sent */
  readonly dropAfter?: Date;
  readonly correlationId?: string;
  /** a person's send (a staff reply): the work queue re-checks the Membership before the call (PADR-039) */
  readonly membershipId?: string;
}

/** What the outbox keeps for one attempt; the store is the caller's (src/app keeps it in a tenant table). */
export type OutboxPayload = {
  to: ContactRef;
  content: OutboundContent;
  senderKey: string;
  contactPointId?: string;
  contactId?: string;
  /** when the stored row may be removed even if the item never ran */
  expiresAt?: Date;
};
export type OutboxLoaded = {
  to: ContactRef;
  content: OutboundContent;
  senderKey?: string;
  contactPointId?: string;
  contactId?: string;
};

/** Ids and fixed codes only. A `type`, not an interface, so a port taking `Record<string, unknown>` fits. */
export type StaffTaskRequest = {
  reason: 'transactional_message_failed';
  attemptId: string;
  connectionId: string;
  locationId: string | null;
  bookingId: string | null;
};
export type SendAlert = {
  event: 'outcome_unknown' | 'no_connection';
  tenantId: string;
  attemptId: string | null;
  connectionId: string | null;
  locationId: string | null;
  bookingId: string | null;
};

export interface SendDeps {
  registry: WorkRegistry;
  clock: Clock;
  metrics: MetricsRegistry;
  logger: Logger;
  /** the channel of a connection; read in the item's tenant transaction (the connection row is under RLS) */
  channelFor(connectionId: string, tx: TenantTx): MessagingChannel | Promise<MessagingChannel>;
  consent: {
    canSend(
      tx: TenantTx,
      a: {
        contactPointId?: string;
        contactId?: string;
        category: ConsentCategory;
        connectionId: string;
        senderKey: string;
      },
    ): Promise<boolean>;
  };
  locations: { connectionForLocation(tx: TenantTx, locationId: string): Promise<string | undefined> };
  outbox: {
    keep(tx: TenantTx, attemptId: string, p: OutboxPayload): Promise<void>;
    load(tx: TenantTx, attemptId: string): Promise<OutboxLoaded>;
    /** removes the stored recipient and content once the call is over or the send is dropped */
    discard?(tx: TenantTx, attemptId: string): Promise<void>;
  };
  earliestSendTime(contactPointId: string | undefined, now: Date): Promise<Date>;
  staffTask(tx: TenantTx, a: StaffTaskRequest): Promise<void>;
  alert(a: SendAlert): void;
  /**
   * The platform key of the recipient hash (HMAC, at least 16 characters); the same in every process. Absent: a random
   * key for this process (tests only; the hashes then match only within the process).
   */
  recipientKey?: string;
}

export interface SendPath {
  requestSend(tx: TenantTx, req: OutboundSend): Promise<SendResult>;
  applyDeliveryStatus(
    tx: TenantTx,
    ev: { providerMessageId: string; status: string; failureCodes: readonly number[]; at: Date },
  ): Promise<{ changed: boolean }>;
}

const HOUR = 3_600_000;
/** a transactional message or a reply older than this is no longer useful */
const DEFAULT_DROP_MS = 24 * HOUR;
/** a deferrable send the caller gave no drop time for */
const DEFERRABLE_DROP_MS = 72 * HOUR;

/** A refusal or an error by code only; never a value. */
export class SendError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`messaging send: ${code}`);
    this.name = 'SendError';
    this.code = code;
  }
}

// One counter per metrics registry: the API and the tests build the path and the kind on the same registry.
const counters = new WeakMap<MetricsRegistry, Counter>();
function sendCounter(m: MetricsRegistry): Counter {
  let c = counters.get(m);
  if (!c) {
    c = m.counter('messaging_send_total', ['category', 'outcome']);
    counters.set(m, c);
  }
  return c;
}

// A random key per deps object when none is configured (see SendDeps.recipientKey).
const randomKeys = new WeakMap<object, string>();
function recipientKeyOf(deps: SendDeps): string {
  if (deps.recipientKey !== undefined) return deps.recipientKey;
  let k = randomKeys.get(deps);
  if (!k) {
    k = randomBytes(32).toString('hex');
    randomKeys.set(deps, k);
  }
  return k;
}

const recipientHash = (to: ContactRef, key: string): string =>
  parkedIdentifier(to.kind === 'phone' ? to.digits : `u:${to.id}`, key);

interface Checked {
  ok: true;
  templateId: string | null;
}
type CheckResult = Checked | { ok: false; code: SendRefusal };

/**
 * The checks done when the send is requested AND again when it runs: the template, the window, the opt-out and the
 * consent on the effective category.
 */
async function check(
  deps: SendDeps,
  tx: TenantTx,
  a: {
    category: SendCategory;
    connectionId: string;
    senderKey: string;
    contactPointId: string | undefined;
    contactId: string | undefined;
    content: OutboundContent;
  },
): Promise<CheckResult> {
  let templateId: string | null = null;
  let templateMarketing = false;
  if (a.content.kind === 'template') {
    const t = await getTemplate(tx, a.connectionId, a.content.templateName, a.content.language);
    if (!t || !canSendTemplate(t).allowed) return { ok: false, code: 'template_not_sendable' };
    templateId = t.id;
    templateMarketing = t.effectiveCategory === 'marketing';
  }
  const conversation = await getConversation(tx, a.connectionId, a.senderKey);
  if (a.content.kind === 'text') {
    if (!conversation || !isWindowOpen(conversation.windowExpiresAt, deps.clock))
      return { ok: false, code: 'outside_window' };
  }
  const consentCategory: ConsentCategory | null =
    a.category === 'deferrable' || templateMarketing
      ? 'marketing'
      : a.category === 'transactional'
        ? 'transactional'
        : null;
  if (consentCategory === 'marketing' && conversation?.optedOut) return { ok: false, code: 'opted_out' };
  if (consentCategory !== null) {
    const allowed = await deps.consent.canSend(tx, {
      ...(a.contactPointId !== undefined ? { contactPointId: a.contactPointId } : {}),
      ...(a.contactId !== undefined ? { contactId: a.contactId } : {}),
      category: consentCategory,
      connectionId: a.connectionId,
      senderKey: a.senderKey,
    });
    if (!allowed) return { ok: false, code: 'consent_missing' };
  }
  return { ok: true, templateId };
}

/** The connection exists in this tenant (RLS) and is not removed. */
async function connectionUsable(
  tx: TenantTx,
  connectionId: string,
): Promise<'active' | 'disabled' | undefined> {
  if (!isUuid(connectionId)) return undefined;
  const c = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select('status')
    .where('id', '=', connectionId)
    .executeTakeFirst();
  if (!c || c.status === 'removed') return undefined;
  return c.status;
}

const validContent = (c: OutboundContent): boolean =>
  c.kind === 'text'
    ? typeof c.body === 'string' && c.body.trim().length > 0
    : typeof c.templateName === 'string' &&
      c.templateName.length > 0 &&
      typeof c.language === 'string' &&
      c.language.length > 0;

export function createSendPath(deps: SendDeps): SendPath {
  const counter = sendCounter(deps.metrics);
  return {
    async requestSend(tx, req) {
      if (!['reply', 'transactional', 'deferrable'].includes(req.category))
        throw new SendError('bad_category');
      if (typeof req.senderKey !== 'string' || req.senderKey.length === 0 || req.senderKey.length > 255)
        throw new SendError('bad_sender_key');
      if (req.bookingId !== undefined && !isUuid(req.bookingId)) throw new SendError('bad_booking_id');
      if (req.contactPointId !== undefined && !isUuid(req.contactPointId))
        throw new SendError('bad_contact_point_id');
      if (req.contactId !== undefined && !isUuid(req.contactId)) throw new SendError('bad_contact_id');
      if (!validContent(req.content)) throw new SendError('bad_content');
      const now = deps.clock.now();
      const refuse = (code: SendRefusal): SendResult => {
        counter.inc({ category: req.category, outcome: code });
        return { ok: false, code };
      };

      // the connection: from the Location only, through the caller's transaction (RLS); never a fallback
      const connectionId = isUuid(req.locationId)
        ? await deps.locations.connectionForLocation(tx, req.locationId)
        : undefined;
      if (connectionId === undefined || (await connectionUsable(tx, connectionId)) === undefined) {
        deps.alert({
          event: 'no_connection',
          tenantId: tx.tenantId,
          attemptId: null,
          connectionId: null,
          locationId: isUuid(req.locationId) ? req.locationId : null,
          bookingId: req.bookingId ?? null,
        });
        return refuse('no_connection');
      }

      const checked = await check(deps, tx, {
        category: req.category,
        connectionId,
        senderKey: req.senderKey,
        contactPointId: req.contactPointId,
        contactId: req.contactId,
        content: req.content,
      });
      if (!checked.ok) return refuse(checked.code);

      // when: reply and transactional now (never deferred); deferrable after the caller's time and the contact's
      let notBefore = now;
      let dropAfter: Date;
      if (req.category === 'deferrable') {
        const base = req.notBefore && req.notBefore.getTime() > now.getTime() ? req.notBefore : now;
        const earliest = await deps.earliestSendTime(req.contactPointId, base);
        notBefore = earliest.getTime() > base.getTime() ? earliest : base;
        dropAfter = req.dropAfter ?? new Date(notBefore.getTime() + DEFERRABLE_DROP_MS);
      } else {
        dropAfter = req.dropAfter ?? new Date(now.getTime() + DEFAULT_DROP_MS);
      }

      const attemptId = uuidv7(now.getTime());
      await tx.db
        .insertInto('inbound.message_attempt')
        .values({
          id: attemptId,
          connection_id: connectionId,
          location_id: req.locationId,
          booking_id: req.bookingId ?? null,
          template_id: checked.templateId,
          category: req.category,
          status: 'queued',
          recipient_hash: recipientHash(req.to, recipientKeyOf(deps)),
          created_at: now,
          updated_at: now,
        })
        .execute();
      await deps.outbox.keep(tx, attemptId, {
        to: req.to,
        content: req.content,
        senderKey: req.senderKey,
        ...(req.contactPointId !== undefined ? { contactPointId: req.contactPointId } : {}),
        ...(req.contactId !== undefined ? { contactId: req.contactId } : {}),
        expiresAt: dropAfter,
      });
      await enqueue(tx, deps.registry, deps.clock, {
        kind: SEND_KIND,
        correlationId: req.correlationId ?? attemptId,
        refType: 'message_attempt',
        refId: attemptId,
        notBefore,
        dropAfter,
        ...(req.membershipId !== undefined ? { membershipId: req.membershipId } : {}),
      });
      counter.inc({ category: req.category, outcome: 'queued' });
      return { ok: true, attemptId };
    },

    async applyDeliveryStatus(tx, ev) {
      if (typeof ev.providerMessageId !== 'string' || ev.providerMessageId.length === 0)
        return { changed: false };
      if (!(MESSAGE_STATUSES as readonly string[]).includes(ev.status)) return { changed: false };
      const incoming = ev.status as MessageStatus;
      const row = await tx.db
        .selectFrom('inbound.message_attempt')
        .select(['id', 'status', 'category', 'connection_id', 'location_id', 'booking_id'])
        .where('provider_message_id', '=', ev.providerMessageId)
        .forUpdate() // two events at once: one wins, the other sees the result
        .executeTakeFirst();
      if (!row) return { changed: false };
      const current: MessageStatus = (MESSAGE_STATUSES as readonly string[]).includes(row.status)
        ? (row.status as MessageStatus)
        : 'accepted'; // an id is stored only on acceptance: an event proves the provider took it
      const next = mergeStatus(current, incoming);
      if (next === row.status) return { changed: false };
      const codes = next === 'failed' ? ev.failureCodes.filter((n) => Number.isInteger(n)).slice(0, 20) : [];
      await tx.db
        .updateTable('inbound.message_attempt')
        .set({
          status: next,
          status_at: ev.at,
          updated_at: deps.clock.now(),
          ...(next === 'failed' ? { failure_codes: [...codes], error_code: 'delivery_failed' } : {}),
        })
        .where('id', '=', row.id)
        .execute();
      // the transition to failed happens once, so a repeated failed event makes no second task
      if (next === 'failed' && row.category === 'transactional')
        await deps.staffTask(tx, {
          reason: 'transactional_message_failed',
          attemptId: row.id,
          connectionId: row.connection_id,
          locationId: row.location_id,
          bookingId: row.booking_id,
        });
      return { changed: true };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The work kind

/** Refusals that left nothing at the provider and may pass later. */
const RETRYABLE = new Set(['rate_limited', 'unavailable', 'auth_failed']);

export function sendKind(deps: SendDeps): WorkKind {
  const counter = sendCounter(deps.metrics);
  return {
    name: SEND_KIND,
    pool: 'a', // external writes and transactional messaging
    priority: 1,
    orderingKey: 'none',
    // the send path always gives drop_after (a late reminder is useless); this is the floor if a caller ever does not
    expiry: { kind: 'after', ms: DEFAULT_DROP_MS },
    pause: { maintenance: 'hold', suspended: 'hold' },
    retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    // the provider call has its own 15 s deadline; the lease is longer than the timeout so a slow call is not re-run
    leaseMs: 180_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: (ctx) => runSend(deps, counter, ctx),
  };
}

type AttemptIds = { connectionId: string; locationId: string | null; bookingId: string | null };
type Prepared =
  | { go: false; outcome: Outcome; alert?: AttemptIds }
  | {
      go: true;
      attemptId: string;
      connectionId: string;
      category: SendCategory;
      locationId: string | null;
      bookingId: string | null;
      channel: MessagingChannel;
      to: ContactRef;
      content: OutboundContent;
    };

async function runSend(deps: SendDeps, counter: Counter, ctx: WorkContext): Promise<Outcome> {
  const d = await ctx.details();
  if (d.refType !== 'message_attempt' || !isUuid(d.refId))
    return { status: 'dead', errorCode: 'bad_work_item' };
  const attemptId = d.refId;
  const log = deps.logger.with({ tenantId: ctx.item.tenantId, correlationId: d.correlationId });
  const alertUnknown = (a: AttemptIds) =>
    deps.alert({ event: 'outcome_unknown', tenantId: ctx.item.tenantId, attemptId, ...a });

  // ---- step 1: one committed transaction before the call ----
  const prepared = await ctx.inTenant(async (tx): Promise<Prepared> => {
    if (!(await ctx.stillClaimedIn(tx))) return { go: false, outcome: { status: 'done' } }; // the pool records "fenced"
    const a = await tx.db
      .selectFrom('inbound.message_attempt')
      .select(['id', 'status', 'category', 'connection_id', 'location_id', 'booking_id'])
      .where('id', '=', attemptId)
      .forUpdate()
      .executeTakeFirst();
    // "expected record not found" is an error (PADR-019)
    if (!a) return { go: false, outcome: { status: 'dead', errorCode: 'attempt_not_found' } };
    const ids = { connectionId: a.connection_id, locationId: a.location_id, bookingId: a.booking_id };
    const finish = async (status: 'failed' | 'outcome_unknown', errorCode: string) => {
      await tx.db
        .updateTable('inbound.message_attempt')
        .set({ status, error_code: errorCode, updated_at: deps.clock.now() })
        .where('id', '=', attemptId)
        .execute();
      await deps.outbox.discard?.(tx, attemptId);
    };
    switch (a.status) {
      case 'pending':
        // claimed again while the call may have gone: never call again (design decision 8)
        await finish('outcome_unknown', 'reclaimed_while_pending');
        counter.inc({ category: a.category, outcome: 'outcome_unknown' });
        return {
          go: false,
          outcome: { status: 'outcome_unknown', errorCode: 'send_outcome_unknown' },
          alert: ids,
        };
      case 'outcome_unknown':
        return { go: false, outcome: { status: 'outcome_unknown', errorCode: 'send_outcome_unknown' } };
      case 'failed':
        return { go: false, outcome: { status: 'dropped', reason: 'attempt_failed' } };
      case 'queued':
        break;
      default: // accepted or a delivery status: the call already succeeded
        await ctx.completeIn(tx);
        return { go: false, outcome: { status: 'done' } };
    }
    // the connection must still be this tenant's (RLS) and not removed; a paused one waits
    const usable = await connectionUsable(tx, a.connection_id);
    if (usable === undefined) {
      await finish('failed', 'no_connection');
      counter.inc({ category: a.category, outcome: 'no_connection' });
      return { go: false, outcome: { status: 'dropped', reason: 'no_connection' } };
    }
    if (usable === 'disabled')
      return {
        go: false,
        outcome: { status: 'reschedule', notBefore: new Date(deps.clock.now().getTime() + 15 * 60_000) },
      };
    const payload = await deps.outbox.load(tx, attemptId);
    if (payload.senderKey === undefined) {
      // without the key the consent and the opt-out cannot be re-checked: fail closed
      await finish('failed', 'payload_incomplete');
      return { go: false, outcome: { status: 'dropped', reason: 'payload_incomplete' } };
    }
    // consent, opt-out, window and template again, at run time
    const checked = await check(deps, tx, {
      category: a.category,
      connectionId: a.connection_id,
      senderKey: payload.senderKey,
      contactPointId: payload.contactPointId,
      contactId: payload.contactId,
      content: payload.content,
    });
    if (!checked.ok) {
      await finish('failed', checked.code);
      counter.inc({ category: a.category, outcome: checked.code });
      log.info('messaging.send_dropped', {
        ref_type: 'message_attempt',
        ref_id: attemptId,
        reason_code: checked.code,
      });
      return { go: false, outcome: { status: 'dropped', reason: checked.code } };
    }
    const channel = await deps.channelFor(a.connection_id, tx);
    await tx.db
      .updateTable('inbound.message_attempt')
      .set({ status: 'pending', attempt_no: ctx.item.attempt, updated_at: deps.clock.now() })
      .where('id', '=', attemptId)
      .execute();
    return {
      go: true,
      attemptId,
      ...ids,
      category: a.category,
      channel,
      to: payload.to,
      content: payload.content,
    };
  });
  if (!prepared.go) {
    // told only after the record is stored; an attempt already unknown is not alerted again
    if (prepared.alert) alertUnknown(prepared.alert);
    return prepared.outcome;
  }
  const ids = {
    connectionId: prepared.connectionId,
    locationId: prepared.locationId,
    bookingId: prepared.bookingId,
  };

  // ---- step 2: the provider call, one request; the request is exactly what the provider needs ----
  let receipt: SendReceipt | undefined;
  let error: unknown;
  try {
    receipt = await prepared.channel.send({ attemptId, to: prepared.to, content: prepared.content });
  } catch (e) {
    error = e;
  }

  // ---- step 3: record the result. Written even when this worker lost its claim, so the provider id is never lost:
  //      only the completion is fenced. ----
  const unknownOutcome = !receipt && (!isMessagingError(error) || error.sent === 'unknown');
  const refusal = !receipt && isMessagingError(error) && error.sent === 'no' ? error : undefined;
  const outcome = await ctx.inTenant(async (tx): Promise<Outcome> => {
    const now = deps.clock.now();
    const claimed = await ctx.stillClaimedIn(tx);
    const update = (set: Updateable<MessageAttemptTable>) =>
      tx.db
        .updateTable('inbound.message_attempt')
        .set(set)
        .where('id', '=', attemptId)
        .where('status', 'in', ['pending', 'outcome_unknown'])
        .execute();
    if (receipt) {
      // a receipt resolves an unknown outcome a re-claim may have set meanwhile
      await update({
        status: 'accepted',
        provider_message_id: receipt.providerMessageId,
        status_at: receipt.acceptedAt,
        error_code: null,
        updated_at: now,
      });
      await deps.outbox.discard?.(tx, attemptId);
      if (claimed) await ctx.completeIn(tx);
      return { status: 'done' };
    }
    if (refusal && RETRYABLE.has(refusal.code)) {
      // nothing left: the attempt may run again
      await tx.db
        .updateTable('inbound.message_attempt')
        .set({ status: 'queued', error_code: refusal.code, updated_at: now })
        .where('id', '=', attemptId)
        .where('status', '=', 'pending')
        .execute();
      const retryAfterMs = refusal.retryAt
        ? Math.max(0, refusal.retryAt.getTime() - now.getTime())
        : undefined;
      return {
        status: 'retry',
        errorCode: `send_${refusal.code}`,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    if (refusal) {
      await update({ status: 'failed', error_code: refusal.code, updated_at: now });
      await deps.outbox.discard?.(tx, attemptId);
      if (prepared.category === 'transactional')
        await deps.staffTask(tx, { reason: 'transactional_message_failed', attemptId, ...ids });
      return { status: 'dead', errorCode: `send_refused_${refusal.code}` };
    }
    // unknown: the message may be with the patient. Never retried by the platform.
    await update({ status: 'outcome_unknown', error_code: 'send_outcome_unknown', updated_at: now });
    await deps.outbox.discard?.(tx, attemptId);
    return { status: 'outcome_unknown', errorCode: 'send_outcome_unknown' };
  });

  const result = receipt
    ? 'accepted'
    : unknownOutcome
      ? 'outcome_unknown'
      : refusal && RETRYABLE.has(refusal.code)
        ? 'retry'
        : 'failed';
  counter.inc({ category: prepared.category, outcome: result });
  log.info('messaging.send_result', {
    ref_type: 'message_attempt',
    ref_id: attemptId,
    outcome: result,
    ...(refusal ? { error_code: refusal.code } : {}),
    attempt: ctx.item.attempt,
  });
  // told only after the record is stored
  if (unknownOutcome) alertUnknown(ids);
  return outcome;
}
