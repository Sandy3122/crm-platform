// The one outbound send path (M4-07; PADR-035, PADR-081 items 4 and 6, PADR-048, 020, 031).
//
// `requestSend` runs in the caller's business transaction and decides everything that can be decided before a call:
//   * the recipient is tied to what is checked: the sender key (the Conversation's key: window, opt-out, consent) must
//     be the recipient's own key (the digits of a phone, the provider's id of a provider user), or the request is
//     `recipient_mismatch`; the consent port in turn checks the contact point whose number IS the recipient;
//   * the connection comes from the Booking's Location only (`inbound.connection_location`, read under RLS), never a
//     fallback to another connection or number; none is `no_connection` (and an alert, so the Booking can be put in
//     needs_attention by its owner); a caller that names the connection it must use (a staff reply: the connection
//     the patient wrote to) gets `no_connection` too when the Location's connection is another one;
//   * a template is checked against the registry first (name, language, status, effective category): the adapter
//     does not check it (M4-01 decision (a));
//   * free text only inside the 24-hour window (the platform's rule);
//   * consent on the EFFECTIVE category from the platform's own record (the consent port): a deferrable send or a
//     template whose effective category is marketing needs marketing consent, and a Conversation that opted out
//     (STOP) refuses it at once; a transactional send, and a reply that uses a template, need the transactional
//     answer of the port (refused only by an explicit transactional opt-out: a STOP stops marketing, not reminders);
//     a free-text reply inside the window needs no consent (the patient just wrote to us), but when the Contact or its
//     point is named the port still checks that the Contact may be messaged at all (erased, merged and held Contacts
//     get nothing) and that the point is the recipient's;
//   * reply and transactional are never deferred; a deferrable send gets `not_before` from `earliestSendTime` (the
//     contact-time preference of M4-10, read in this transaction) and a `drop_after`;
//   * an optional idempotency key: the same key again in the tenant returns the same attempt (`duplicate: true`) and
//     enqueues nothing more (a unique index decides between two at once).
// It writes the attempt row (`queued`, the recipient only as a keyed hash), keeps the recipient and the content in
// the outbox port (never in the work item) and enqueues one work item that holds the attempt id only, plus the
// tenant's cleanup sweep (one item per tenant, coalesced).
//
// The work kind does the call. The order is the whole point (PADR-081 item 6, M4-07 design decision 8):
//   1. one committed transaction: re-check consent, opt-out, window, recipient and template at run time (a failing
//      check ends the item `dropped` with the attempt `failed`), then mark the attempt `pending`;
//   2. the provider call, ONE request;
//   3. a second transaction records `accepted` with the provider's id, `failed`, or `outcome_unknown`.
// A work item claimed again while its attempt is still `pending` means the call may have reached the patient: the
// attempt becomes `outcome_unknown`, one alert is raised and `send` is NEVER called again. Only a refusal before the
// call (nothing left) puts the attempt back to `queued` for a retry.
// Every attempt that ends `failed` (a run-time check, a lost connection, an incomplete payload, a provider refusal)
// raises one alert, deletes its outbox row and, when it is transactional, raises one staff task.
//
// The sweep (`messaging.send_sweep`, hourly per tenant while an attempt is open) catches what the handler never saw:
// an attempt still `queued` whose work item was dropped (its drop time passed before it ran) or dead-lettered, or is
// gone and past its drop time plus one hour; and an attempt still `pending` long after its drop time (plus the grace
// hour) with no live work item (a worker that died between the two transactions). A `queued` one never left: it is
// set `failed` with `expired`, its outbox row deleted, the alert raised and the staff task for a transactional one. A
// `pending` one may have reached the patient: it becomes `outcome_unknown` (one alert, outbox row deleted, never failed,
// never sent again). It never touches `accepted` or `outcome_unknown`, nor a `pending` attempt whose drop time is not
// that far past. It also deletes every
// outbox row past its `expires_at` (the bound on how long a recipient and a text are kept there).
//
// Erasure of the recipient (M12-21, `endSendsOfErased`): a send still `queued` ends `failed` with `recipient_erased`,
// with no staff task and no alert. One already `pending` cannot be called back; it carries the same code, so whatever
// the call answers it is never put back in the queue and makes no staff task. `requestSend` takes the sender lock
// (raw-messages.ts), so a send asked for during an erasure is either ended by it or refused after it.
//
// Delivery status (`applyDeliveryStatus`) never moves backwards (`mergeStatus`), is matched by the provider's message
// id inside the tenant (RLS), and a message that fails raises the alert (a transactional one also one staff task).
//
// No personal data (number, text, name, provider id, sender key) in any log line, error, work item, metric label,
// alert or staff-task argument: ids and fixed codes only.
import { hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { AUTOMATION_CAPS, type ConversationFlagCode, DAY_MS, HOUR_MS } from '../automation/limits.ts';
import type { Clock } from '../clock/index.ts';
import { sql, type TenantTx, type Updateable } from '../db/index.ts';
import type { MessageAttemptStatus, MessageAttemptTable } from '../db/schema.ts';
import { ProblemError } from '../http/problems.ts';
import { isUuid, uuidv7 } from '../ids.ts';
import {
  activeChannelClaim,
  canSendTemplate,
  getConversation,
  getTemplate,
  sendableTemplateShape,
  isWindowOpen,
  saidStop,
  saidStopAnywhere,
} from '../inbound/index.ts';
import { tryLockSender } from '../inbound/raw-messages.ts';
import type { Counter, Logger, MetricsRegistry } from '../log/index.ts';
import { lifecycleLock } from '../tenancy/lifecycle-lock.ts';
import { SANDBOX_TENANT, tenantKindIn } from '../tenancy/outside.ts';
import { tenantStandingIn } from '../tenancy/suspension.ts';
import {
  enqueue,
  heldNow,
  type Outcome,
  type WorkContext,
  type WorkKind,
  type WorkRegistry,
} from '../work/index.ts';
import { isMessagingError } from './errors.ts';
import { parkedIdentifier } from './limits.ts';
import {
  type ContactRef,
  MESSAGE_STATUSES,
  type MessageStatus,
  type MessagingChannel,
  mergeStatus,
  OUTBOUND_MEDIA_KINDS,
  type OutboundContent,
  type SendReceipt,
} from './types.ts';

export const SEND_KIND = 'messaging.send';
/**
 * M15-IX group B (migration review M-1, the rolling deploy): a staff file (content kind `media`) is its own kind, so a worker of
 * an older release, which knows only `messaging.send` and would take a file for a template, never claims it. The same handler,
 * the same declarations, the same one send path, gates and holds; only the name differs.
 */
export const SEND_MEDIA_KIND = 'messaging.send_media';
/** The send kinds: every queued send is one of them. */
export const SEND_KINDS: readonly string[] = [SEND_KIND, SEND_MEDIA_KIND];
export const SEND_SWEEP_KIND = 'messaging.send_sweep';

/** reply: an answer inside the window; transactional: a booked-visit message, never deferred; deferrable: marketing. */
export type SendCategory = 'reply' | 'transactional' | 'deferrable';
/**
 * What the consent port is asked. `none`: a free-text reply that names its Contact or point; no consent is needed,
 * only that the Contact may be messaged at all and that the point is the recipient's.
 */
export type ConsentCategory = 'transactional' | 'marketing' | 'none';
export type SendRefusal =
  | 'consent_missing'
  /** the per-conversation cap on automated messages (PADR-051 as amended by `05e` §12.1 point 2, M6-07) */
  | 'conversation_cap'
  | 'outside_window'
  | 'template_not_sendable'
  | 'no_connection'
  | 'opted_out'
  | 'recipient_mismatch';
export type SendResult = { ok: true; attemptId: string; duplicate?: true } | { ok: false; code: SendRefusal };
/** M16-08f: what a caller may learn beside the result: with `conversation_cap`, which count was full. */
export interface SendNotes {
  cap?: 'hour' | 'day';
}

export interface OutboundSend {
  readonly category: SendCategory;
  /** the Booking's Location (the caller resolves it from the Booking); the connection comes from it only */
  readonly locationId: string;
  /**
   * the connection the send must leave from (a staff reply: the one the patient wrote to). When given, a Location whose
   * connection is another one is `no_connection`: the send never leaves from a number the patient did not write to.
   */
  readonly connectionId?: string;
  readonly bookingId?: string;
  readonly contactPointId?: string;
  /** the Contact, when the caller knows it: the consent port then also checks its state and retention hold */
  readonly contactId?: string;
  /**
   * the contact's key on the connection (the Conversation's `contact_wa_id`): window and opt-out; never logged. It must
   * be the recipient's own key (`to`'s digits or provider id), or the request is `recipient_mismatch`.
   */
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
  /** the caller's key for this send (1 to 255 characters, ids only): the same key again returns the same attempt */
  readonly idempotencyKey?: string;
  /**
   * The workflow whose action asked for this send (an id; no personal data). Present means the send is automated,
   * so the per-conversation caps apply (`05e` §12.1 point 2 as amended by PADR-088): at most 10 automated messages
   * per conversation per day across every workflow, and — for a marketing send only — at most one per workflow per
   * conversation per hour. A staff reply and any other send by a person leave it out and are never capped.
   */
  readonly automationWorkflowId?: string;
  /**
   * M16-08f (F1): does this AUTOMATED send say that it is about a booking? Only `true`, together with `bookingId`, keeps
   * the booking rules above (PADR-088: capped per conversation, a transactional one exempt from the hourly rule, a STOP
   * stops marketing only). Anything else is the strict rule for an automated send without a booking, whatever its
   * category: counted by the recipient's hashed number on the send records, also when no chat exists, at most one an
   * hour per workflow and number and 10 a day per number over every automated send; and a STOP on the number stops it,
   * checked when it is requested and again right before the call. Leaving it out can never win the exemption: an
   * automated send that names a booking without saying `true`, or says `true` without a booking, is a programming error
   * (`SendError`), so the stored row (workflow and booking) always tells the run time which rule holds. Without
   * `automationWorkflowId` it must be left out.
   */
  readonly aboutBooking?: boolean;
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
  /**
   * `visit_moved`: the visit changed time after the message was queued; the patient must still be told the new time.
   * `transactional_outcome_unknown`: the call may or may not have reached the patient and is never repeated, so a
   * person at the clinic checks (M6-12; the at-most-once rule of design decision 8 stays: nothing is sent again).
   */
  reason: 'transactional_message_failed' | 'visit_moved' | 'transactional_outcome_unknown';
  attemptId: string;
  connectionId: string;
  locationId: string | null;
  bookingId: string | null;
};
export type SendAlert = {
  /** send_failed: an attempt ended `failed` (its fixed code in `reasonCode`) */
  event: 'outcome_unknown' | 'no_connection' | 'send_failed';
  tenantId: string;
  attemptId: string | null;
  connectionId: string | null;
  locationId: string | null;
  bookingId: string | null;
  /** the work item's correlation id (or the request's); the alert logs this one, never a new one */
  correlationId: string;
  /** a fixed code, never a value */
  reasonCode?: string;
};

export interface SendDeps {
  registry: WorkRegistry;
  clock: Clock;
  metrics: MetricsRegistry;
  logger: Logger;
  /** the channel of a connection; read in the item's tenant transaction (the connection row is under RLS) */
  channelFor(connectionId: string, tx: TenantTx): MessagingChannel | Promise<MessagingChannel>;
  consent: {
    /**
     * May this recipient get a message of this category? `recipient_mismatch` when the named contact point (or the
     * named Contact) does not have the recipient's number. `to` and `senderKey` are the same person (checked first).
     */
    canSend(
      tx: TenantTx,
      a: {
        contactPointId?: string;
        contactId?: string;
        category: ConsentCategory;
        connectionId: string;
        senderKey: string;
        /** always given by the send path; optional in the type only so narrower test ports still fit */
        to?: ContactRef;
      },
    ): Promise<boolean | 'recipient_mismatch'>;
  };
  locations: { connectionForLocation(tx: TenantTx, locationId: string): Promise<string | undefined> };
  outbox: {
    keep(tx: TenantTx, attemptId: string, p: OutboxPayload): Promise<void>;
    load(tx: TenantTx, attemptId: string): Promise<OutboxLoaded>;
    /** removes the stored recipient and content once the call is over or the send is dropped */
    discard?(tx: TenantTx, attemptId: string): Promise<void>;
    /** the sweep: deletes up to `limit` rows whose `expiresAt` is at or before `now`; answers how many */
    purgeExpired?(tx: TenantTx, now: Date, limit: number): Promise<number>;
  };
  /**
   * The contact-time preference (PADR-035, M4-10): the earliest time a DEFERRABLE send to this recipient may go, at or
   * after `now`. Read in the caller's transaction (`tx`, never a new one) with the send's Location (its time zone and
   * windows) and the Contact when the caller names one. Never asked for a reply or a transactional send.
   */
  earliestSendTime(
    contactPointId: string | undefined,
    now: Date,
    tx?: TenantTx,
    at?: { locationId: string; contactId?: string },
  ): Promise<Date>;
  staffTask(tx: TenantTx, a: StaffTaskRequest): Promise<void>;
  alert(a: SendAlert): void;
  /**
   * M15-S5: whether ANOTHER tenant holds the active claim of this Gallabox channel (read through the router, in its own
   * transaction, never inside the item's). Asked only for a connection whose own tenant does not hold the claim (one that
   * waits for its template proof); `true` and the send FAILS `no_connection` before the call, as for a removed
   * connection. Absent: not asked (a narrower caller).
   */
  channelHeldElsewhere?(tenantId: string, channelId: string): Promise<boolean>;
  /**
   * A send a workflow step handed off (its `idempotencyKey` is the step's execution key) may run much later than the step
   * checked its guards (a held pool, a retry delay). Asked in the send item's first transaction, right before the call:
   * false means the visit was cancelled or rebooked (or is held as missing) meanwhile, and the send is DROPPED
   * (`step_no_longer_valid`): not sent, no staff Task (nothing failed; the world changed), no alert.
   * `'visit_moved'` means the visit still happens but at another time than the message says: the send is not made and it
   * FAILS like any message that could not go (`visit_moved`): a transactional one raises its staff Task and the alert,
   * because the patient must still be told the new time and the finished workflow run will not do it.
   * `'held'` means the workflow is paused: the send waits (looked at again in 15 minutes) and is dropped by its own
   * deadline if the pause lasts. Absent: no check.
   */
  stepStillValid?(
    tx: TenantTx,
    a: { idempotencyKey: string; bookingId?: string },
  ): Promise<boolean | 'visit_moved' | 'held'>;
  /**
   * The platform key of the recipient hash (HMAC, at least 16 characters); the same in every process. Absent: a random
   * key for this process (development and tests only; `registerSendPath` refuses it in production).
   */
  recipientKey?: string;
  /**
   * M15-IX group B (PADR-111): makes the short-lived link a provider fetches a staff file through (media-link.ts), in the send
   * item's first transaction, right before the attempt is marked pending, so the link exists when the call is made. Absent (no
   * public address): a file send FAILS `media_link_unavailable` before the call.
   */
  mediaLinks?: { mint(tx: TenantTx, a: { fileKey: string; mime: string }): Promise<string> };
}

export interface SendPath {
  /** `notes` (M16-08f), when given, is filled with what the caller may learn beside the result (which cap was full) */
  requestSend(tx: TenantTx, req: OutboundSend, notes?: SendNotes): Promise<SendResult>;
  /**
   * Would `requestSend` refuse this send on its checks (M6-04 guards)? The SAME checks, in the same order: the
   * Location's connection, the recipient, the template, the window, the opt-out and the consent on the effective
   * category. Writes nothing, enqueues nothing, counts nothing and raises no alert: a workflow guard asks this before a
   * step acts, and the send path still checks again when the send is requested and when it runs.
   */
  checkSend(
    tx: TenantTx,
    req: Pick<
      OutboundSend,
      | 'category'
      | 'locationId'
      | 'senderKey'
      | 'to'
      | 'contactId'
      | 'contactPointId'
      | 'content'
      // M16-08f: an automated guard names its workflow (and `aboutBooking`, `bookingId`): then a STOP is checked as
      // `requestSend` checks it. Without them the guard asks as today (a STOP stops marketing only)
      | 'automationWorkflowId'
      | 'aboutBooking'
      | 'bookingId'
    >,
  ): Promise<{ ok: true } | { ok: false; code: SendRefusal }>;
  applyDeliveryStatus(
    tx: TenantTx,
    ev: {
      providerMessageId: string;
      status: string;
      failureCodes: readonly number[];
      at: Date;
      /** the attempt `matchesAttempt` found (a webhook): the update names it and its connection, not only the id */
      attempt?: { id: string; connectionId: string };
    },
  ): Promise<{ changed: boolean }>;
  /**
   * A status event names one of THIS connection's attempts (M4 review M1): an attempt of the connection with this
   * provider id whose recipient, hashed with the platform key, is the recipient the event names (compared in constant
   * time). Read under RLS, so another tenant's attempt never matches. The recipient is compared only, never stored or
   * logged. Answers the attempt's id, or undefined.
   */
  matchesAttempt(
    tx: TenantTx,
    a: { connectionId: string; providerMessageId: string; recipientDigits: string | undefined },
  ): Promise<string | undefined>;
  /**
   * Did WE message THIS number about THIS visit on THIS connection? (M6-13, confirm-by-reply.) A quick-reply tap
   * carries a code of ours, and a code alone is not proof: it could be forwarded, or replayed from another phone. So
   * the reply only acts when an attempt of this connection for this booking was addressed to the number that is
   * replying, compared in constant time on the keyed hash. Read under RLS, so another tenant's attempt never matches.
   * The number is compared only, never stored or logged. Answers the newest matching attempt's id, or undefined.
   */
  matchesReminder(
    tx: TenantTx,
    a: { connectionId: string; bookingId: string; recipientDigits: string | undefined },
  ): Promise<string | undefined>;
}

const HOUR = 3_600_000;
/** the error code of a send whose recipient was erased before it was over (M12-21) */
export const RECIPIENT_ERASED = 'recipient_erased';
/** a transactional message or a reply older than this is no longer useful */
const DEFAULT_DROP_MS = 24 * HOUR;
/** a deferrable send the caller gave no drop time for */
const DEFERRABLE_DROP_MS = 72 * HOUR;
/** the sweep runs hourly while an attempt of the tenant is open */
export const SEND_SWEEP_INTERVAL_MS = HOUR;
/** a queued attempt whose work item is gone is expired this long after its drop time */
const SWEEP_GRACE_MS = HOUR;
/**
 * How many of a booking's own attempts a reply is compared with (newest first). A visit has a handful of messages;
 * the cap keeps one booking's history from turning a reply into a long scan.
 */
const ATTEMPT_MATCH_LIMIT = 50;
/** attempts expired per sweep run; a full batch runs again a minute later */
const SWEEP_BATCH = 200;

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

/** The recipient's own key on a connection: the digits of a phone, the provider's id of a provider user. */
const keyOfRecipient = (to: ContactRef): string => (to.kind === 'phone' ? to.digits : to.id);

// M12-06b-F2: the hash is keyed per business. One platform key gave the same code for the same number in every business, so two
// businesses' exports side by side showed which customers they share. The key of a business is derived from the platform key
// like the erasure fingerprints (`fingerprintKeys` in retention: HKDF, purpose label as salt, tenant id as info): equal numbers
// give equal codes inside one business (its caps, its webhook and reminder matches, its exports), and different codes across.
const tenantRecipientKeys = new Map<string, string>();
function tenantRecipientKey(key: string, tenantId: string): string {
  if (!isUuid(tenantId)) throw new Error('tenant id must be a uuid');
  const id = `${key}\u0000${tenantId}`;
  let k = tenantRecipientKeys.get(id);
  if (!k) {
    k = Buffer.from(hkdfSync('sha256', key, 'crm.recipient_hash.v1', tenantId, 32)).toString('hex');
    if (tenantRecipientKeys.size >= 1_000) tenantRecipientKeys.clear();
    tenantRecipientKeys.set(id, k);
  }
  return k;
}

/** The stored code of a recipient in one business (`message_attempt.recipient_hash`); `key` is the platform key (`recipientKey`). */
export const recipientHash = (to: ContactRef, key: string, tenantId: string): string =>
  parkedIdentifier(to.kind === 'phone' ? to.digits : `u:${to.id}`, tenantRecipientKey(key, tenantId));

const validRecipient = (to: unknown): to is ContactRef => {
  if (typeof to !== 'object' || to === null) return false;
  const r = to as Record<string, unknown>;
  if (r.kind === 'phone') return typeof r.digits === 'string' && /^[1-9]\d{5,14}$/.test(r.digits);
  if (r.kind === 'provider_user') return typeof r.id === 'string' && r.id.length > 0 && r.id.length <= 255;
  return false;
};

interface Checked {
  ok: true;
  templateId: string | null;
  /** the Conversation this send belongs to, when one exists yet: the per-conversation caps and the flag need it */
  conversationId: string | null;
  /**
   * The category that really applies, not the one the caller named: marketing for a deferrable send OR for a
   * marketing template sent through a transactional step. PADR-088's hourly exemption reads THIS, so no caller can
   * win the exemption by labelling a marketing template transactional (independent review, 2026-12-03).
   */
  effectiveMarketing: boolean;
}
type CheckResult = Checked | { ok: false; code: SendRefusal };

/**
 * The checks done when the send is requested AND again when it runs: the recipient, the template, the window, the
 * opt-out and the consent on the effective category.
 */
async function check(
  deps: SendDeps,
  tx: TenantTx,
  a: {
    category: SendCategory;
    connectionId: string;
    senderKey: string;
    to: ContactRef;
    contactPointId: string | undefined;
    contactId: string | undefined;
    content: OutboundContent;
    /**
     * M16-08f: an automated send without a booking. A STOP on the number then stops it whatever its category (the one
     * opt-out reading, `saidStop`; a read that fails throws, so nothing is sent and the request or the item is tried
     * again).
     */
    stopForAll: boolean;
  },
): Promise<CheckResult> {
  if (!validRecipient(a.to) || a.senderKey !== keyOfRecipient(a.to))
    return { ok: false, code: 'recipient_mismatch' };
  let templateId: string | null = null;
  let templateMarketing = false;
  if (a.content.kind === 'template') {
    const t = await getTemplate(tx, a.connectionId, a.content.templateName, a.content.language);
    if (!t || !canSendTemplate(t).allowed) return { ok: false, code: 'template_not_sendable' };
    templateId = t.id;
    templateMarketing = t.effectiveCategory === 'marketing';
  }
  const conversation = await getConversation(tx, a.connectionId, a.senderKey);
  // free text and a staff file (M15-IX group B, PADR-111 point 4) only inside the 24-hour window; outside it only a template
  if (a.content.kind === 'text' || a.content.kind === 'media') {
    if (!conversation || !isWindowOpen(conversation.windowExpiresAt, deps.clock))
      return { ok: false, code: 'outside_window' };
  }
  // the effective category: marketing for a deferrable send or a marketing template (whatever the caller called it);
  // transactional for a transactional send and for a reply that uses a template; a free-text reply needs no consent
  const named = a.contactId !== undefined || a.contactPointId !== undefined;
  const consentCategory: ConsentCategory | null =
    a.category === 'deferrable' || templateMarketing
      ? 'marketing'
      : a.category === 'transactional' || a.content.kind === 'template'
        ? 'transactional'
        : named
          ? 'none'
          : null;
  // a STOP (the Conversation's opt-out flag) stops marketing at once; it does not stop reminders or replies. An automated
  // message that is not about a booking (M16-08f) is stopped by a STOP to ANY number of the business (`saidStopAnywhere`):
  // an answer to a lead is not a visit the person booked, and the person said they want no more automatic messages.
  // Marketing and booking messages keep the per-connection reading, as before.
  if (a.stopForAll) {
    if (await saidStopAnywhere(tx, a.senderKey)) return { ok: false, code: 'opted_out' };
  } else if (consentCategory === 'marketing' && (await saidStop(tx, a.connectionId, a.senderKey)))
    return { ok: false, code: 'opted_out' };
  if (consentCategory !== null) {
    const allowed = await deps.consent.canSend(tx, {
      ...(a.contactPointId !== undefined ? { contactPointId: a.contactPointId } : {}),
      ...(a.contactId !== undefined ? { contactId: a.contactId } : {}),
      category: consentCategory,
      connectionId: a.connectionId,
      senderKey: a.senderKey,
      to: a.to,
    });
    if (allowed === 'recipient_mismatch') return { ok: false, code: 'recipient_mismatch' };
    if (allowed !== true) return { ok: false, code: 'consent_missing' };
  }
  return {
    ok: true,
    templateId,
    conversationId: conversation?.id ?? null,
    effectiveMarketing: consentCategory === 'marketing',
  };
}

/**
 * M15-S5: the Gallabox channel id of a connection whose tenant does NOT hold that channel's claim (the connection waits for
 * its template proof), else undefined. The tenant's own claims only (RLS), through the one claim helper.
 */
async function unclaimedChannelOf(tx: TenantTx, connectionId: string): Promise<string | undefined> {
  const c = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['provider', 'provider_channel_id'])
    .where('id', '=', connectionId)
    .executeTakeFirst();
  if (c?.provider !== 'gallabox' || !c.provider_channel_id) return undefined;
  return (await activeChannelClaim(tx, c.provider_channel_id)) === undefined
    ? c.provider_channel_id
    : undefined;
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

const MEDIA_FILE_KEY = /^conversation-media\/[0-9a-f-]{36}$/;
const MEDIA_TYPE = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/;
const validContent = (c: OutboundContent): boolean => {
  if (c.kind === 'text') return typeof c.body === 'string' && c.body.trim().length > 0;
  // M15-IX group B: a staff file, by the files helper's key; the link is made at run time, never stored (PADR-111)
  if (c.kind === 'media')
    return (
      OUTBOUND_MEDIA_KINDS.includes(c.media) &&
      typeof c.fileKey === 'string' &&
      MEDIA_FILE_KEY.test(c.fileKey) &&
      typeof c.mimeType === 'string' &&
      MEDIA_TYPE.test(c.mimeType) &&
      c.link === undefined &&
      (c.caption === undefined || (typeof c.caption === 'string' && c.caption.length <= 1024)) &&
      !(c.media === 'audio' && c.caption !== undefined)
    );
  // a template may carry a header file (image, video or document: by key, never a stored link) and the text of its link buttons
  const h = c.header;
  const headerOk =
    h === undefined ||
    (['image', 'video', 'document'].includes(h.media) &&
      typeof h.fileKey === 'string' &&
      MEDIA_FILE_KEY.test(h.fileKey) &&
      typeof h.mimeType === 'string' &&
      MEDIA_TYPE.test(h.mimeType) &&
      typeof h.name === 'string' &&
      h.name.length > 0 &&
      h.name.length <= 100 &&
      h.link === undefined);
  const urlsOk =
    c.urlButtonValues === undefined ||
    (c.urlButtonValues.length <= 10 &&
      c.urlButtonValues.every(
        (u) =>
          Number.isInteger(u.index) &&
          u.index >= 0 &&
          u.index < 10 &&
          typeof u.text === 'string' &&
          u.text.length > 0 &&
          u.text.length <= 512,
      ));
  return (
    typeof c.templateName === 'string' &&
    c.templateName.length > 0 &&
    typeof c.language === 'string' &&
    c.language.length > 0 &&
    headerOk &&
    urlsOk &&
    c.quickReplyIndexes === undefined // set at delivery only, from the template's own record
  );
};

const hasKind = (registry: WorkRegistry, name: string): boolean =>
  registry.all().some((k) => k.name === name);

/** The attempt already stored under this idempotency key in the tenant (RLS), if any. */
async function attemptByKey(tx: TenantTx, key: string): Promise<string | undefined> {
  const r = await tx.db
    .selectFrom('inbound.message_attempt')
    .select('id')
    .where('idempotency_key', '=', key)
    .executeTakeFirst();
  return r?.id;
}

/**
 * Enqueues the tenant's cleanup sweep: ONE item per tenant (dedupe key `send_sweep:<tenantId>`), due at `at` (default
 * an hour from now). While one is ready, a second call changes nothing. Inside the caller's transaction.
 */
export async function scheduleSendSweep(
  tx: TenantTx,
  deps: Pick<SendDeps, 'registry' | 'clock'>,
  at?: Date,
): Promise<void> {
  const now = deps.clock.now();
  await enqueue(tx, deps.registry, deps.clock, {
    kind: SEND_SWEEP_KIND,
    correlationId: uuidv7(now.getTime()),
    dedupeKey: `send_sweep:${tx.tenantId}`,
    notBefore: at ?? new Date(now.getTime() + SEND_SWEEP_INTERVAL_MS),
  });
}

/**
 * The per-conversation cap on workflow message actions (PADR-051 as amended by `05e` §12.1 point 2, M6-07, and by
 * PADR-088 of 2026-12-03): at most 10 automated messages per conversation per day across every workflow, and at most
 * one per workflow per conversation per hour for a MARKETING send. It stops a reply loop with an outside bot long
 * before the circuit breaker would, and it is checked here, in the one send path, so no action can go around it.
 *
 * PADR-088: a TRANSACTIONAL send (a reminder, a confirmation, a corrected time) is exempt from the hourly rule and
 * keeps only the daily one. A loop is caused by an INBOUND message; a transactional message is caused by a visit the
 * clinic owns, so it cannot loop with a bot, and the hourly rule dropped real messages: two children booked on one
 * parent's number, two visits on one number in the same hour, and a visit moved inside the hour (the corrected time
 * was refused and the patient kept the old one). 10 a day still stops a flood.
 *
 * An attempt that FAILED never reached anyone, so it does not count (`outcome_unknown` does count: the provider may
 * have taken it).
 *
 * The counts are read from the send attempts themselves (`workflow_id` and `wa_conversation_id`, migration of M6-07),
 * not from a second counter table that could disagree with them. Like the breaker it is SOFT: two sends requested in
 * the same instant can both pass, because neither sees the other's row yet. It is checked when the send is REQUESTED
 * and never again when it runs, so an attempt can never block itself.
 *
 * Returns the flag code when the send must be dropped, or null when it may go.
 */
async function conversationCapHit(
  tx: TenantTx,
  a: {
    conversationId: string;
    workflowId: string;
    now: Date;
    marketing: boolean;
    category: OutboundSend['category'];
  },
): Promise<ConversationFlagCode | null> {
  // Marketing, OR an automated free-text reply. The re-check of 2026-12-03 found that reading the effective category
  // alone let an automated `reply` past the hourly rule, and a reply inside the 24-hour window is exactly the
  // bot-loop `05e` §12.1 point 2 was written for. PADR-088 exempts a TRANSACTIONAL send and nothing else, so a reply
  // keeps the tighter rule. No automated caller sends `reply` today; the rule is here before one does.
  const hourly = a.marketing || a.category === 'reply';
  // M16-08f: only automated sends ABOUT A BOOKING (`booking_id is not null`) count here, so lead and other automated
  // messages in the same chat can never push a reminder out; they have their own count by number (`numberCapHit`), which
  // counts booking messages too. Today every automated send is about a booking (the send_message action is bookings
  // only, and `automatedRule` refuses an automated send that names a booking without saying so), so what this counts
  // today is exactly what it counted before.
  const r = await sql<{ hour: number; day: number }>`
    select
      count(*) filter (where workflow_id = ${a.workflowId}
        and created_at > ${new Date(a.now.getTime() - HOUR_MS)})::int as hour,
      count(*)::int as day
    from inbound.message_attempt
    where wa_conversation_id = ${a.conversationId}
      and workflow_id is not null
      and booking_id is not null
      and status <> 'failed'
      and created_at > ${new Date(a.now.getTime() - DAY_MS)}`.execute(tx.db);
  const hour = r.rows[0]?.hour ?? 0;
  const day = r.rows[0]?.day ?? 0;
  if (hourly && hour >= AUTOMATION_CAPS.perConversationPerHourPerWorkflow) return 'automation_cap_hour';
  if (day >= AUTOMATION_CAPS.perConversationPerDay) return 'automation_cap_day';
  return null;
}

/**
 * The caps of an automated send WITHOUT a booking (M16-08f F1, the amendment to PADR-088 and `05e` §12.1 point 2): by
 * the recipient's keyed hash on the send records, so a number that never wrote to us (no chat yet, a number typed into
 * a form) is counted too. At most one an hour per workflow and number, also for a transactional answer (an outsider
 * makes a lead, so PADR-088's reason for the exemption does not hold), and 10 a day per number over EVERY automated
 * send, booking messages included: the daily number is what reaches one phone, and the person feels every message.
 * Booking messages are never refused by this count (they keep `conversationCapHit`); they only use up the day's room
 * for the messages that are not about a visit. Row level security keeps the count inside this business. EXACT since
 * M16-08f F2: the caller holds the lock per business and number (`requestSend`), so two requests cannot both pass. Index: `message_attempt (tenant_id,
 * recipient_hash, created_at) include (workflow_id, status) where workflow_id is not null`.
 */
async function numberCapHit(
  tx: TenantTx,
  a: { recipientHash: string; workflowId: string; now: Date },
): Promise<ConversationFlagCode | null> {
  const r = await sql<{ hour: number; day: number }>`
    select
      count(*) filter (where workflow_id = ${a.workflowId}
        and created_at > ${new Date(a.now.getTime() - HOUR_MS)})::int as hour,
      count(*)::int as day
    from inbound.message_attempt
    where recipient_hash = ${a.recipientHash}
      and workflow_id is not null
      and status <> 'failed'
      and created_at > ${new Date(a.now.getTime() - DAY_MS)}`.execute(tx.db);
  if ((r.rows[0]?.hour ?? 0) >= AUTOMATION_CAPS.perNumberPerHourPerWorkflow) return 'automation_cap_hour';
  if ((r.rows[0]?.day ?? 0) >= AUTOMATION_CAPS.perNumberPerDay) return 'automation_cap_day';
  return null;
}

/** Which rule an automated send is under; undefined: not automated (a person's send, the holding reply). */
function automatedRule(req: {
  automationWorkflowId?: string;
  aboutBooking?: boolean;
  bookingId?: string;
}): 'booking' | 'strict' | undefined {
  if (req.automationWorkflowId === undefined) {
    if (req.aboutBooking !== undefined) throw new SendError('about_booking_without_automation');
    return undefined;
  }
  if (req.aboutBooking === true) {
    if (req.bookingId === undefined) throw new SendError('about_booking_without_booking');
    return 'booking';
  }
  // named a booking but did not say the send is about it: never the exemption by accident, and never a row that would
  // read as a booking send at run time
  if (req.bookingId !== undefined) throw new SendError('about_booking_unstated');
  return 'strict';
}

/**
 * Flags the conversation for staff (`05e` §12.1 point 2: "the conversation is flagged for staff"). A fixed reason
 * code and a time, never free text and never a name. The newest drop wins, so the inbox shows why it was flagged
 * last; the log line keeps the history (no audit row: a dropped send is an operations fact, not a tenant one).
 */
async function flagConversation(
  tx: TenantTx,
  conversationId: string,
  code: ConversationFlagCode,
  now: Date,
): Promise<void> {
  await sql`
    update inbound.whatsapp_conversation
    set automation_flagged_at = ${now}, automation_flag_code = ${code}, updated_at = ${now}
    where id = ${conversationId}`.execute(tx.db);
}

export function createSendPath(deps: SendDeps): SendPath {
  const counter = sendCounter(deps.metrics);
  return {
    async checkSend(tx, req) {
      if (req.senderKey !== keyOfRecipient(req.to)) return { ok: false, code: 'recipient_mismatch' };
      const connectionId = isUuid(req.locationId)
        ? await deps.locations.connectionForLocation(tx, req.locationId)
        : undefined;
      if (connectionId === undefined || (await connectionUsable(tx, connectionId)) === undefined)
        return { ok: false, code: 'no_connection' };
      const checked = await check(deps, tx, {
        category: req.category,
        connectionId,
        senderKey: req.senderKey,
        to: req.to,
        contactPointId: req.contactPointId,
        contactId: req.contactId,
        content: req.content,
        stopForAll: automatedRule(req) === 'strict',
      });
      return checked.ok ? { ok: true } : { ok: false, code: checked.code };
    },
    // M16-08f (F1), for the tests: the new option is `OutboundSend.aboutBooking`. Only `aboutBooking: true` with a
    // `bookingId` keeps the booking rules; an automated send (`automationWorkflowId`) that leaves it out is under the
    // strict rule (caps by the hashed number also without a chat, a STOP stops every category, at request and run time).
    async requestSend(tx, req, notes) {
      if (!['reply', 'transactional', 'deferrable'].includes(req.category))
        throw new SendError('bad_category');
      if (typeof req.senderKey !== 'string' || req.senderKey.length === 0 || req.senderKey.length > 255)
        throw new SendError('bad_sender_key');
      if (req.bookingId !== undefined && !isUuid(req.bookingId)) throw new SendError('bad_booking_id');
      if (req.contactPointId !== undefined && !isUuid(req.contactPointId))
        throw new SendError('bad_contact_point_id');
      if (req.contactId !== undefined && !isUuid(req.contactId)) throw new SendError('bad_contact_id');
      if (req.connectionId !== undefined && !isUuid(req.connectionId))
        throw new SendError('bad_connection_id');
      if (req.automationWorkflowId !== undefined && !isUuid(req.automationWorkflowId))
        throw new SendError('bad_workflow_id');
      if (req.aboutBooking !== undefined && typeof req.aboutBooking !== 'boolean')
        throw new SendError('bad_about_booking');
      const rule = automatedRule(req);
      if (!validContent(req.content)) throw new SendError('bad_content');
      if (!validRecipient(req.to)) throw new SendError('bad_recipient');
      const key = req.idempotencyKey;
      if (key !== undefined && (typeof key !== 'string' || key.length === 0 || key.length > 255))
        throw new SendError('bad_idempotency_key');
      const now = deps.clock.now();
      const refuse = (code: SendRefusal): SendResult => {
        counter.inc({ category: req.category, outcome: code });
        return { ok: false, code };
      };

      // the checked key must be the recipient's own, before anything is looked up or written
      if (req.senderKey !== keyOfRecipient(req.to)) return refuse('recipient_mismatch');

      // Before anything about the person is read: an erasure of this recipient runs before this or after it (M12-21).
      // Never waited for: the caller may hold the Contact the erasure wants. A route answers 409 with Retry-After, a
      // work item is retried.
      if (!(await tryLockSender(tx, req.senderKey)))
        throw new ProblemError('request_in_progress', undefined, 1);

      // a repeated request: the same attempt, nothing more is enqueued (whatever the checks would say now)
      if (key !== undefined) {
        const existing = await attemptByKey(tx, key);
        if (existing !== undefined) return { ok: true, attemptId: existing, duplicate: true };
      }

      // M16-08f (the audit): the booking an automated send says it is about must be one of this business, read in this
      // transaction (RLS), or a made-up id would win the booking exemption. Another business's Booking reads as missing.
      // Checked when the send is requested only: Bookings are not deleted (an erasure clears their texts, the row stays),
      // and at run time a step's send is judged as before, by `stepStillValid` (the engine's guards read the Booking and
      // a missing one is an error: the item fails and is retried, and once it is dead or past its drop time the sweep
      // ends the attempt `expired`, with the staff Task of a transactional one)
      if (rule === 'booking' && (await bookingStartOf(tx, req.bookingId as string)) === undefined)
        throw new SendError('unknown_booking');

      // the connection: from the Location only, through the caller's transaction (RLS); never a fallback
      const connectionId = isUuid(req.locationId)
        ? await deps.locations.connectionForLocation(tx, req.locationId)
        : undefined;
      if (
        connectionId === undefined ||
        (req.connectionId !== undefined && connectionId !== req.connectionId) ||
        (await connectionUsable(tx, connectionId)) === undefined
      ) {
        deps.alert({
          event: 'no_connection',
          tenantId: tx.tenantId,
          attemptId: null,
          connectionId: null,
          locationId: isUuid(req.locationId) ? req.locationId : null,
          bookingId: req.bookingId ?? null,
          // no work item exists yet: the request's own id, or one made once for this request
          correlationId:
            req.correlationId !== undefined && isUuid(req.correlationId)
              ? req.correlationId
              : uuidv7(now.getTime()),
        });
        return refuse('no_connection');
      }

      const checked = await check(deps, tx, {
        category: req.category,
        connectionId,
        senderKey: req.senderKey,
        to: req.to,
        contactPointId: req.contactPointId,
        contactId: req.contactId,
        content: req.content,
        stopForAll: rule === 'strict',
      });
      if (!checked.ok) return refuse(checked.code);

      // An automated send is capped per conversation (`05e` §12.1 point 2, M6-07). Checked here, after the content
      // and consent checks and before any row is written, so a dropped send leaves no attempt behind and cannot
      // count itself. A booking send with no conversation yet (the first template to a new number) is never capped:
      // there is nothing to loop with. An automated send WITHOUT a booking (M16-08f) is counted by the hashed number
      // instead, with or without a conversation (`numberCapHit`).
      const hashOfRecipient = recipientHash(req.to, recipientKeyOf(deps), tx.tenantId);
      // M16-08f (05f §47 addition A): the count by number is EXACT. One lock per business and number (its keyed hash, never
      // the number), taken after the sender lock and held to the end of this transaction, so a second request for the
      // same number counts after this one's row is committed. Booking sends are unchanged (soft, per conversation).
      if (req.automationWorkflowId !== undefined && rule === 'strict')
        await sql`select pg_advisory_xact_lock(hashtextextended(${`auto_cap:${tx.tenantId}:${hashOfRecipient}`}, 0))`.execute(
          tx.db,
        );
      const hit =
        req.automationWorkflowId === undefined
          ? null
          : rule === 'strict'
            ? await numberCapHit(tx, {
                recipientHash: hashOfRecipient,
                workflowId: req.automationWorkflowId,
                now,
              })
            : checked.conversationId !== null
              ? await conversationCapHit(tx, {
                  conversationId: checked.conversationId,
                  workflowId: req.automationWorkflowId,
                  now,
                  // the effective category, never the caller's label (see `Checked.effectiveMarketing`)
                  marketing: checked.effectiveMarketing,
                  category: req.category,
                })
              : null;
      if (hit !== null) {
        // the staff flag is on the conversation; a number without a chat has none to flag, and the refusal and the
        // log line below are its record (the workflow's run history shows `conversation_cap`)
        if (checked.conversationId !== null) await flagConversation(tx, checked.conversationId, hit, now);
        // always logged, even when the caller passed no correlation id (then one is made for this request, as the
        // no-connection alert does): the log line is the only history a dropped send leaves behind.
        deps.logger
          .with({
            tenantId: tx.tenantId,
            correlationId:
              req.correlationId !== undefined && isUuid(req.correlationId)
                ? req.correlationId
                : uuidv7(now.getTime()),
          })
          // fixed codes and the workflow's id only, never the number or its hash. A booking send's line is as it always
          // was; one without a booking (counted by number) also says whether a conversation was flagged for staff
          .warn('messaging.automation_cap', {
            reason_code: hit,
            ref_id: req.automationWorkflowId,
            ...(rule === 'strict'
              ? {
                  outcome:
                    checked.conversationId !== null ? 'by_number:flagged' : 'by_number:no_conversation',
                }
              : {}),
          });
        if (notes) notes.cap = hit === 'automation_cap_day' ? 'day' : 'hour';
        return refuse('conversation_cap');
      }

      // when: reply and transactional now (never deferred); deferrable after the caller's time and the contact's
      let notBefore = now;
      let dropAfter: Date;
      if (req.category === 'deferrable') {
        const base = req.notBefore && req.notBefore.getTime() > now.getTime() ? req.notBefore : now;
        const earliest = await deps.earliestSendTime(req.contactPointId, base, tx, {
          locationId: req.locationId,
          ...(req.contactId !== undefined ? { contactId: req.contactId } : {}),
        });
        notBefore = earliest.getTime() > base.getTime() ? earliest : base;
        dropAfter = req.dropAfter ?? new Date(notBefore.getTime() + DEFERRABLE_DROP_MS);
      } else {
        dropAfter = req.dropAfter ?? new Date(now.getTime() + DEFAULT_DROP_MS);
      }

      // the attempt; with a key, a concurrent duplicate waits on the unique index and then finds this row
      const attemptId = uuidv7(now.getTime());
      const inserted = await tx.db
        .insertInto('inbound.message_attempt')
        .values({
          id: attemptId,
          connection_id: connectionId,
          location_id: req.locationId,
          booking_id: req.bookingId ?? null,
          template_id: checked.templateId,
          category: req.category,
          status: 'queued',
          // ids only: which workflow asked for this send, and which conversation it belongs to. The
          // per-conversation caps of the next automated send are counted from exactly these two columns.
          workflow_id: req.automationWorkflowId ?? null,
          wa_conversation_id: checked.conversationId,
          recipient_hash: hashOfRecipient,
          idempotency_key: key ?? null,
          drop_after: dropAfter,
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'idempotency_key']).where('idempotency_key', 'is not', null).doNothing(),
        )
        .returning('id')
        .executeTakeFirst();
      if (!inserted) {
        const existing = key !== undefined ? await attemptByKey(tx, key) : undefined;
        if (existing === undefined) throw new SendError('idempotency_conflict');
        return { ok: true, attemptId: existing, duplicate: true };
      }
      await deps.outbox.keep(tx, attemptId, {
        to: req.to,
        content: req.content,
        senderKey: req.senderKey,
        ...(req.contactPointId !== undefined ? { contactPointId: req.contactPointId } : {}),
        ...(req.contactId !== undefined ? { contactId: req.contactId } : {}),
        expiresAt: dropAfter,
      });
      const itemId = await enqueue(tx, deps.registry, deps.clock, {
        kind: req.content.kind === 'media' ? SEND_MEDIA_KIND : SEND_KIND,
        correlationId: req.correlationId ?? attemptId,
        refType: 'message_attempt',
        refId: attemptId,
        notBefore,
        dropAfter,
        // PADR-098 point 2: a transactional send or a reply runs while the tenant is suspended, marketing holds;
        // decided from the effective category (never the caller's label) and re-checked when the send runs.
        // M16-08f (05f §47 addition D): an automated send without a booking holds too, an answer to a lead included
        runsWhenSuspended: !checked.effectiveMarketing && rule !== 'strict',
        ...(req.membershipId !== undefined ? { membershipId: req.membershipId } : {}),
      });
      if (itemId !== null)
        await tx.db
          .updateTable('inbound.message_attempt')
          .set({ work_item_id: itemId })
          .where('id', '=', attemptId)
          .execute();
      // the cleanup sweep of this tenant (coalesced: one ready item per tenant). registerSendPath always registers
      // it; a registry that has only the send kind (a test of the kind alone) gets no sweep.
      if (hasKind(deps.registry, SEND_SWEEP_KIND)) await scheduleSendSweep(tx, deps);
      counter.inc({ category: req.category, outcome: 'queued' });
      return { ok: true, attemptId };
    },

    async matchesAttempt(tx, a) {
      if (a.recipientDigits === undefined || typeof a.providerMessageId !== 'string') return undefined;
      if (a.providerMessageId.length === 0 || a.providerMessageId.length > 255) return undefined;
      const row = await tx.db
        .selectFrom('inbound.message_attempt')
        .select(['id', 'recipient_hash'])
        .where('connection_id', '=', a.connectionId)
        .where('provider_message_id', '=', a.providerMessageId)
        .executeTakeFirst();
      if (!row) return undefined;
      const want = Buffer.from(
        recipientHash({ kind: 'phone', digits: a.recipientDigits }, recipientKeyOf(deps), tx.tenantId),
        'hex',
      );
      const got = Buffer.from(row.recipient_hash, 'hex');
      return got.length === want.length && timingSafeEqual(got, want) ? row.id : undefined;
    },
    async matchesReminder(tx, a) {
      if (a.recipientDigits === undefined || !isUuid(a.bookingId)) return undefined;
      const want = Buffer.from(
        recipientHash({ kind: 'phone', digits: a.recipientDigits }, recipientKeyOf(deps), tx.tenantId),
        'hex',
      );
      const rows = await tx.db
        .selectFrom('inbound.message_attempt')
        .select(['id', 'recipient_hash'])
        .where('connection_id', '=', a.connectionId)
        .where('booking_id', '=', a.bookingId)
        // only a message that left us: a queued or failed attempt never reached a phone, so it proves nothing
        .where('status', 'in', ['sent', 'delivered', 'read'])
        .orderBy('created_at', 'desc')
        .limit(ATTEMPT_MATCH_LIMIT)
        .execute();
      for (const row of rows) {
        const got = Buffer.from(row.recipient_hash, 'hex');
        if (got.length === want.length && timingSafeEqual(got, want)) return row.id;
      }
      return undefined;
    },
    async applyDeliveryStatus(tx, ev) {
      if (typeof ev.providerMessageId !== 'string' || ev.providerMessageId.length === 0)
        return { changed: false };
      if (!(MESSAGE_STATUSES as readonly string[]).includes(ev.status)) return { changed: false };
      const incoming = ev.status as MessageStatus;
      let q = tx.db
        .selectFrom('inbound.message_attempt')
        .select(['id', 'status', 'category', 'connection_id', 'location_id', 'booking_id'])
        .where('provider_message_id', '=', ev.providerMessageId);
      // a webhook names the attempt it matched (and its connection); the reconcile reads by the provider id alone
      if (ev.attempt)
        q = q.where('id', '=', ev.attempt.id).where('connection_id', '=', ev.attempt.connectionId);
      const row = await q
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
      // the transition to failed happens once, so a repeated failed event makes no second task and no second alert
      if (next === 'failed' && row.category === 'transactional')
        await deps.staffTask(tx, {
          reason: 'transactional_message_failed',
          attemptId: row.id,
          connectionId: row.connection_id,
          locationId: row.location_id,
          bookingId: row.booking_id,
        });
      // The alert is raised here, inside the caller's transaction (the webhook's or the reconcile's): this function is
      // handed a transaction and cannot wait for its commit. A rollback after it leaves an alert for a failure that is
      // not stored; the next delivery event or reconcile read raises it again.
      if (next === 'failed')
        deps.alert({
          event: 'send_failed',
          tenantId: tx.tenantId,
          attemptId: row.id,
          connectionId: row.connection_id,
          locationId: row.location_id,
          bookingId: row.booking_id,
          // no work item: the attempt's id, as a send without an explicit correlation id gets
          correlationId: row.id,
          reasonCode: 'delivery_failed',
        });
      return { changed: true };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Ending an attempt `failed`: one place, so no path forgets the outbox row, the staff task or the alert

type AttemptRow = {
  id: string;
  category: SendCategory;
  connection_id: string;
  location_id: string | null;
  booking_id: string | null;
};
type AttemptIds = { connectionId: string; locationId: string | null; bookingId: string | null };
const idsOf = (a: AttemptRow): AttemptIds => ({
  connectionId: a.connection_id,
  locationId: a.location_id,
  bookingId: a.booking_id,
});

/**
 * Called once, right after an attempt moved from `pending` to `outcome_unknown`, in the same transaction: a
 * transactional message (a reminder, a confirmation) that may not have reached the patient makes one staff Task, so
 * the clinic - not only operations - learns of it. Nothing is ever sent again.
 */
async function unknownOutcomeTask(deps: SendDeps, tx: TenantTx, a: AttemptRow): Promise<void> {
  if (a.category === 'transactional')
    await deps.staffTask(tx, { reason: 'transactional_outcome_unknown', attemptId: a.id, ...idsOf(a) });
}

/**
 * Sets the attempt `failed` (only from one of `from`), deletes its outbox row and, for a transactional one, raises the
 * staff task, all in the caller's transaction. Returns the alert to raise once that transaction has committed, or
 * undefined when the attempt was no longer in one of `from` (nothing changed).
 */
async function failAttempt(
  deps: SendDeps,
  tx: TenantTx,
  a: AttemptRow,
  errorCode: string,
  from: readonly MessageAttemptStatus[],
  correlationId: string,
): Promise<SendAlert | undefined> {
  const r = await tx.db
    .updateTable('inbound.message_attempt')
    .set({ status: 'failed', error_code: errorCode, updated_at: deps.clock.now() })
    .where('id', '=', a.id)
    .where('status', 'in', [...from])
    .executeTakeFirst();
  if (r.numUpdatedRows !== 1n) return undefined;
  await deps.outbox.discard?.(tx, a.id);
  if (a.category === 'transactional')
    await deps.staffTask(tx, {
      reason: errorCode === 'visit_moved' ? 'visit_moved' : 'transactional_message_failed',
      attemptId: a.id,
      ...idsOf(a),
    });
  return {
    event: 'send_failed',
    tenantId: tx.tenantId,
    attemptId: a.id,
    ...idsOf(a),
    correlationId,
    reasonCode: errorCode,
  };
}

/**
 * End the unfinished sends among these attempts because their recipient was erased (M12-21), inside the erasure's
 * transaction. The caller deletes their outbox rows. Returns how many were stopped before the call.
 */
export async function endSendsOfErased(
  tx: TenantTx,
  clock: Clock,
  attemptIds: readonly string[],
): Promise<number> {
  if (attemptIds.length === 0) return 0;
  // waits for a worker that is between its two transactions' writes; then sees what it wrote
  const open = await tx.db
    .selectFrom('inbound.message_attempt')
    .select(['id', 'status'])
    .where('id', 'in', [...attemptIds])
    .where('status', 'in', ['queued', 'pending'])
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const a of open)
    await tx.db
      .updateTable('inbound.message_attempt')
      .set({
        error_code: RECIPIENT_ERASED,
        updated_at: clock.now(),
        ...(a.status === 'queued' ? { status: 'failed' as const } : {}),
      })
      .where('id', '=', a.id)
      .execute();
  return open.filter((a) => a.status === 'queued').length;
}

/** Was this attempt's recipient erased while the call was out? Locks the attempt, so the answer holds. */
async function recipientErased(tx: TenantTx, attemptId: string): Promise<boolean> {
  const r = await tx.db
    .selectFrom('inbound.message_attempt')
    .select('error_code')
    .where('id', '=', attemptId)
    .forUpdate()
    .executeTakeFirst();
  return r?.error_code === RECIPIENT_ERASED;
}

/**
 * The send path's one read of a Booking: its start, or undefined when this business has no such Booking (row level
 * security: another business's Booking reads exactly like one that does not exist). The booking component exports no read
 * by id, so this stays the one read here, for `appointmentPassed` and for the check of `aboutBooking` (M16-08f).
 */
async function bookingStartOf(tx: TenantTx, bookingId: string): Promise<Date | undefined> {
  const b = await tx.db
    .selectFrom('platform.booking')
    .select('starts_at')
    .where('id', '=', bookingId)
    .executeTakeFirst();
  return b ? new Date(b.starts_at) : undefined;
}

/**
 * Was this send asked for before its appointment started, and has the appointment started now? `requestedAt` is the
 * attempt's own `created_at`, written once at the request: it never moves when the work item is retried or rescheduled.
 * Read under RLS in the item's tenant; a booking that cannot be read is left to the other checks (never a guess here).
 */
async function appointmentPassed(
  tx: TenantTx,
  bookingId: string,
  requestedAt: Date,
  now: Date,
): Promise<boolean> {
  const start = await bookingStartOf(tx, bookingId);
  if (!start) return false;
  const startsAt = start.getTime();
  return requestedAt.getTime() < startsAt && startsAt <= now.getTime();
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
    // PADR-098 point 2: decided per item at enqueue (transactional and replies run, marketing holds) and re-checked
    // in runSend; `hold` is only the declared default
    pause: { maintenance: 'hold', suspended: 'hold', suspendedByItem: true },
    retry: { maxAttempts: 5, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    // the provider call has its own 15 s deadline; the lease is longer than the timeout so a slow call is not re-run
    leaseMs: 180_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'clinic_needs_attention',
    handler: (ctx) => runSend(deps, counter, ctx),
  };
}

/** The send of a staff file (SEND_MEDIA_KIND): the send kind under its own name (the same handler and declarations). */
export function sendMediaKind(deps: SendDeps): WorkKind {
  return { ...sendKind(deps), name: SEND_MEDIA_KIND };
}

type Prepared =
  /** `recheck`: the connection does not hold its channel's claim; ask the router, then prepare again (M15-S5) */
  | { go: false; outcome: Outcome; alert?: SendAlert; recheck?: string }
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
  const correlationId = d.correlationId;
  const log = deps.logger.with({ tenantId: ctx.item.tenantId, correlationId });
  const unknownAlert = (a: AttemptIds): SendAlert => ({
    event: 'outcome_unknown',
    tenantId: ctx.item.tenantId,
    attemptId,
    ...a,
    correlationId,
  });

  // ---- step 1: one committed transaction before the call ----
  // `heldElsewhere`: undefined on the first pass; the router's answer on the second (only for an unclaimed channel)
  const prepare = (heldElsewhere: boolean | undefined) =>
    ctx.inTenant(async (tx): Promise<Prepared> => {
      // M12-28: a freeze or a maintenance waits for this transaction, or it came first and is seen below
      await lifecycleLock(tx, ctx.item.tenantId, 'shared');
      if (!(await ctx.stillClaimedIn(tx))) return { go: false, outcome: { status: 'done' } }; // the pool records "fenced"
      const a = await tx.db
        .selectFrom('inbound.message_attempt')
        .select([
          'id',
          'status',
          'category',
          'connection_id',
          'location_id',
          'booking_id',
          'workflow_id',
          'idempotency_key',
          'created_at',
          'error_code',
        ])
        .where('id', '=', attemptId)
        .forUpdate()
        .executeTakeFirst();
      // "expected record not found" is an error (PADR-019)
      if (!a) return { go: false, outcome: { status: 'dead', errorCode: 'attempt_not_found' } };
      const ids = idsOf(a);
      // a final failure before the call: failed, outbox row gone, staff task (transactional), one alert after commit
      const fail = async (errorCode: string): Promise<Prepared> => {
        const alert = await failAttempt(deps, tx, a, errorCode, ['queued'], correlationId);
        counter.inc({ category: a.category, outcome: errorCode });
        log.info('messaging.send_dropped', {
          ref_type: 'message_attempt',
          ref_id: attemptId,
          reason_code: errorCode,
        });
        return { go: false, outcome: { status: 'dropped', reason: errorCode }, ...(alert ? { alert } : {}) };
      };
      switch (a.status) {
        case 'pending':
          // claimed again while the call may have gone: never call again (design decision 8)
          await tx.db
            .updateTable('inbound.message_attempt')
            .set({
              status: 'outcome_unknown',
              error_code: a.error_code === RECIPIENT_ERASED ? RECIPIENT_ERASED : 'reclaimed_while_pending',
              updated_at: deps.clock.now(),
            })
            .where('id', '=', attemptId)
            .execute();
          await deps.outbox.discard?.(tx, attemptId);
          if (a.error_code !== RECIPIENT_ERASED) await unknownOutcomeTask(deps, tx, a);
          counter.inc({ category: a.category, outcome: 'outcome_unknown' });
          return {
            go: false,
            outcome: { status: 'outcome_unknown', errorCode: 'send_outcome_unknown' },
            alert: unknownAlert(ids),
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
      // M12-28: taken just before the clinic was frozen or put in maintenance: it goes back untouched and waits with the rest
      if (await heldNow(tx, ctx.item.id))
        return { go: false, outcome: { status: 'reschedule', notBefore: deps.clock.now() } };
      // M12-19: a partner's sandbox reaches no provider, and trying again cannot change that: DROPPED like the two below, with no
      // staff Task and no alert. A kind that cannot be read throws, so a clinic's message is tried again and never lost here.
      if ((await tenantKindIn(tx)) !== 'standard') {
        await tx.db
          .updateTable('inbound.message_attempt')
          .set({ status: 'failed', error_code: SANDBOX_TENANT, updated_at: deps.clock.now() })
          .where('id', '=', attemptId)
          .where('status', '=', 'queued')
          .execute();
        await deps.outbox.discard?.(tx, attemptId);
        counter.inc({ category: a.category, outcome: SANDBOX_TENANT });
        log.info('messaging.send_dropped', {
          ref_type: 'message_attempt',
          ref_id: attemptId,
          reason_code: SANDBOX_TENANT,
        });
        return { go: false, outcome: { status: 'dropped', reason: SANDBOX_TENANT } };
      }
      // A workflow step's send may run long after the step checked its guards: ask whether the step still holds (a visit
      // cancelled, rebooked or moved meanwhile). If not, the send is DROPPED: nothing failed, so no staff Task and no alert.
      const verdict =
        deps.stepStillValid !== undefined && a.idempotency_key !== null
          ? await deps.stepStillValid(tx, {
              idempotencyKey: a.idempotency_key,
              ...(a.booking_id !== null ? { bookingId: a.booking_id } : {}),
            })
          : true;
      if (verdict === 'visit_moved') return fail('visit_moved');
      if (verdict === 'held')
        return {
          go: false,
          outcome: { status: 'reschedule', notBefore: new Date(deps.clock.now().getTime() + 15 * 60_000) },
        };
      if (verdict === false) {
        await tx.db
          .updateTable('inbound.message_attempt')
          .set({ status: 'failed', error_code: 'step_no_longer_valid', updated_at: deps.clock.now() })
          .where('id', '=', attemptId)
          .where('status', '=', 'queued')
          .execute();
        await deps.outbox.discard?.(tx, attemptId);
        counter.inc({ category: a.category, outcome: 'step_no_longer_valid' });
        log.info('messaging.send_dropped', {
          ref_type: 'message_attempt',
          ref_id: attemptId,
          reason_code: 'step_no_longer_valid',
        });
        return { go: false, outcome: { status: 'dropped', reason: 'step_no_longer_valid' } };
      }
      // A send asked for before its appointment began but running only after it (held by a suspension, then let go on
      // reactivation) is about a visit that has started: DROPPED, no staff Task and no alert (PADR-098, M11-07). Recorded
      // exactly like the other drops before the call (`step_no_longer_valid`, the sweep's `expired`): the attempt ends
      // `failed` with its code, the only end state an unsent attempt has. A send asked for after the start (a review
      // request, a follow-up) is not touched.
      if (
        a.booking_id !== null &&
        (await appointmentPassed(tx, a.booking_id, new Date(a.created_at), deps.clock.now()))
      ) {
        await tx.db
          .updateTable('inbound.message_attempt')
          .set({ status: 'failed', error_code: 'appointment_passed', updated_at: deps.clock.now() })
          .where('id', '=', attemptId)
          .where('status', '=', 'queued')
          .execute();
        await deps.outbox.discard?.(tx, attemptId);
        counter.inc({ category: a.category, outcome: 'appointment_passed' });
        log.info('messaging.send_dropped', {
          ref_type: 'message_attempt',
          ref_id: attemptId,
          reason_code: 'appointment_passed',
        });
        return { go: false, outcome: { status: 'dropped', reason: 'appointment_passed' } };
      }
      // the connection must still be this tenant's (RLS) and not removed; a paused one waits
      const usable = await connectionUsable(tx, a.connection_id);
      if (usable === undefined) return fail('no_connection');
      if (usable === 'disabled')
        return {
          go: false,
          outcome: { status: 'reschedule', notBefore: new Date(deps.clock.now().getTime() + 15 * 60_000) },
        };
      const payload = await deps.outbox.load(tx, attemptId);
      // without the key the consent and the opt-out cannot be re-checked: fail closed
      if (payload.senderKey === undefined) return fail('payload_incomplete');
      // recipient, consent, opt-out, window and template again, at run time
      const checked = await check(deps, tx, {
        category: a.category,
        connectionId: a.connection_id,
        senderKey: payload.senderKey,
        to: payload.to,
        contactPointId: payload.contactPointId,
        contactId: payload.contactId,
        content: payload.content,
        // M16-08f: the row tells which rule holds (`automatedRule` refuses an automated send that names a booking without
        // saying it is about it): automated and without a booking, a STOP stops it right before the call too
        stopForAll: a.workflow_id !== null && a.booking_id === null,
      });
      if (!checked.ok) return fail(checked.code);
      // PADR-098 point 2, the run-time half: while the tenant is suspended a marketing send never goes, whatever the
      // item was told at enqueue (a template re-categorised since); it waits and its own deadline still drops it
      // M16-08f (05f §47 addition D): so does an automated send without a booking (an answer to a lead included)
      const strictRule = a.workflow_id !== null && a.booking_id === null;
      if ((checked.effectiveMarketing || strictRule) && (await tenantStandingIn(tx)).suspended)
        return {
          go: false,
          outcome: { status: 'reschedule', notBefore: new Date(deps.clock.now().getTime() + HOUR) },
        };
      // M15-S5: a connection that does not hold its channel's claim never sends while another business holds it; asked
      // before the attempt is marked pending, so a failed router read leaves it queued (retried), never unknown
      if (deps.channelHeldElsewhere) {
        const unclaimed = await unclaimedChannelOf(tx, a.connection_id);
        if (unclaimed !== undefined) {
          if (heldElsewhere === undefined)
            return { go: false, outcome: { status: 'done' }, recheck: unclaimed };
          if (heldElsewhere) return fail('no_connection');
        }
      }
      const channel = await deps.channelFor(a.connection_id, tx);
      // M15-IX group B (PADR-111): a staff file goes as a short-lived link of ours, made now (this transaction commits before the
      // call). The link lives in memory for the one call only: never stored in the outbox, the attempt, a log or an error.
      let content = payload.content;
      if (content.kind === 'media') {
        if (!deps.mediaLinks) return fail('media_link_unavailable');
        const link = await deps.mediaLinks.mint(tx, { fileKey: content.fileKey, mime: content.mimeType });
        content = { ...content, link };
      } else if (content.kind === 'template') {
        // the same for a template's header file: the link exists for the one call only
        if (content.header) {
          if (!deps.mediaLinks) return fail('media_link_unavailable');
          const link = await deps.mediaLinks.mint(tx, {
            fileKey: content.header.fileKey,
            mime: content.header.mimeType,
          });
          content = { ...content, header: { ...content.header, link } };
        }
        // the codes of a booking reply go on the template's real quick-reply positions (its own record, read now), or nowhere
        if (content.buttonPayloads !== undefined) {
          const at = (
            await sendableTemplateShape(tx, a.connection_id, content.templateName, content.language)
          )?.quickReplies;
          content =
            at !== undefined && at.length >= content.buttonPayloads.length
              ? { ...content, quickReplyIndexes: at.slice(0, content.buttonPayloads.length) }
              : { ...content, quickReplyIndexes: undefined };
        }
      }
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
        content,
      };
    });
  let prepared = await prepare(undefined);
  if (!prepared.go && prepared.recheck !== undefined && deps.channelHeldElsewhere)
    prepared = await prepare(await deps.channelHeldElsewhere(ctx.item.tenantId, prepared.recheck));
  if (!prepared.go) {
    // told only after the record is stored; an attempt already unknown or failed is not alerted again
    if (prepared.alert) deps.alert(prepared.alert);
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
    // An adapter that cannot carry a quick-reply payload gets none: the shape is never guessed at, so the message
    // still goes out (with whatever the template's own buttons say) and confirm-by-reply is simply off there (M6-13).
    const content =
      prepared.content.kind === 'template' &&
      prepared.content.buttonPayloads !== undefined &&
      prepared.channel.capabilities.quickReplyPayloads !== true
        ? { ...prepared.content, buttonPayloads: undefined }
        : prepared.content;
    receipt = await prepared.channel.send({ attemptId, to: prepared.to, content });
  } catch (e) {
    error = e;
  }

  // ---- step 3: record the result. Written even when this worker lost its claim, so the provider id is never lost:
  //      only the completion is fenced. ----
  const unknownOutcome = !receipt && (!isMessagingError(error) || error.sent === 'unknown');
  const refusal = !receipt && isMessagingError(error) && error.sent === 'no' ? error : undefined;
  let failedAlert: SendAlert | undefined;
  // set when THIS run moved the attempt out of `pending`: a re-claim that got there first already raised the alert
  let unknownMoved = false;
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
    const erased = await recipientErased(tx, attemptId);
    if (refusal && erased) {
      // nothing was sent and the person is gone: it ends here, whatever the refusal, with no task and no alert
      await tx.db
        .updateTable('inbound.message_attempt')
        .set({ status: 'failed', updated_at: now })
        .where('id', '=', attemptId)
        .where('status', 'in', ['pending', 'outcome_unknown'])
        .execute();
      await deps.outbox.discard?.(tx, attemptId);
      return { status: 'dropped', reason: RECIPIENT_ERASED };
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
      failedAlert = await failAttempt(
        deps,
        tx,
        {
          id: attemptId,
          category: prepared.category,
          connection_id: prepared.connectionId,
          location_id: prepared.locationId,
          booking_id: prepared.bookingId,
        },
        refusal.code,
        ['pending', 'outcome_unknown'],
        correlationId,
      );
      return { status: 'dead', errorCode: `send_refused_${refusal.code}` };
    }
    // unknown: the message may be with the patient. Never retried by the platform.
    const moved = await tx.db
      .updateTable('inbound.message_attempt')
      .set({
        status: 'outcome_unknown',
        error_code: erased ? RECIPIENT_ERASED : 'send_outcome_unknown',
        updated_at: now,
      })
      .where('id', '=', attemptId)
      .where('status', '=', 'pending')
      .executeTakeFirst();
    await deps.outbox.discard?.(tx, attemptId);
    // only the move out of `pending` makes the Task: a re-claim that got there first made it already
    unknownMoved = moved.numUpdatedRows === 1n;
    if (unknownMoved && !erased)
      await unknownOutcomeTask(deps, tx, {
        id: attemptId,
        category: prepared.category,
        connection_id: prepared.connectionId,
        location_id: prepared.locationId,
        booking_id: prepared.bookingId,
      });
    return { status: 'outcome_unknown', errorCode: 'send_outcome_unknown' };
  });

  const result = receipt
    ? 'accepted'
    : unknownOutcome
      ? 'outcome_unknown'
      : outcome.status === 'dropped'
        ? RECIPIENT_ERASED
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
  if (unknownOutcome && unknownMoved) deps.alert(unknownAlert(ids));
  if (failedAlert) deps.alert(failedAlert);
  return outcome;
}

// ---------------------------------------------------------------------------------------------------------------------
// The cleanup sweep

/**
 * One item per tenant, re-armed hourly by itself while an attempt of the tenant is `queued` or `pending`, and started
 * again by the next `requestSend` once the chain has ended. Registered wherever `sendKind` is.
 */
export function sendSweepKind(deps: SendDeps): WorkKind {
  return {
    name: SEND_SWEEP_KIND,
    // housekeeping, not a provider call; not pool a, so a run sees the send items that pool already dropped
    pool: 'b',
    priority: 3,
    orderingKey: 'none',
    expiry: {
      kind: 'never',
      reason: 'a late sweep still expires the same attempts; ending the chain early would leave them queued',
    },
    // PADR-098: transactional sends run while suspended, so their cleanup does too
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 8, baseDelayMs: 30_000, maxDelayMs: 15 * 60_000 },
    leaseMs: 120_000,
    timeoutMs: 60_000,
    deadLetterOwner: 'platform_operations',
    handler: (ctx) => runSweep(deps, ctx),
  };
}

async function runSweep(deps: SendDeps, ctx: WorkContext): Promise<Outcome> {
  const d = await ctx.details();
  const log = deps.logger.with({ tenantId: ctx.item.tenantId, correlationId: d.correlationId });
  const alerts: SendAlert[] = [];
  // a lost claim writes nothing (the pool records "fenced")
  await ctx.inTenant(async (tx): Promise<void> => {
    if (!(await ctx.stillClaimedIn(tx))) return;
    const now = deps.clock.now();
    const graceCutoff = new Date(now.getTime() - SWEEP_GRACE_MS);
    const legacyCutoff = new Date(now.getTime() - DEFERRABLE_DROP_MS - SWEEP_GRACE_MS);
    // queued attempts with no live send item, whose item was dropped or dead-lettered, or is gone (or finished
    // without resolving the attempt) and past the attempt's drop time plus the grace hour; and pending attempts with
    // no live item that are past their drop time plus the grace hour (long stale: the call's worker died between its
    // two transactions; they become `outcome_unknown`, never `failed`, because the call may have gone). Live items (ready or claimed) are the handler's; accepted and
    // outcome_unknown are never touched (status filter).
    const pastDrop = sql<boolean>`((a.drop_after is not null and a.drop_after <= ${graceCutoff})
              or (a.drop_after is null and a.created_at <= ${legacyCutoff}))`;
    const rows = await sql<
      AttemptRow & { correlation_id: string | null; status: MessageAttemptStatus; error_code: string | null }
    >`
      select a.id, a.category, a.connection_id, a.location_id, a.booking_id, a.status, a.error_code, w.correlation_id
        from inbound.message_attempt a
        left join platform.work_item w on w.id = a.work_item_id
       where a.status in ('queued', 'pending')
         and (w.id is null or w.state not in ('ready', 'claimed'))
         and ((a.status = 'queued' and (w.state in ('dropped', 'dead', 'failed') or ${pastDrop}))
              or (a.status = 'pending' and ${pastDrop}))
       order by a.id
       limit ${SWEEP_BATCH}
       for update of a skip locked`.execute(tx.db);
    for (const r of rows.rows) {
      const correlationId = r.correlation_id ?? d.correlationId;
      if (r.status === 'pending') {
        // The worker died between its two transactions: the call may have reached the patient. Never `failed` (that
        // would put the thread back under "needs reply" and invite a duplicate): `outcome_unknown`, one alert, the
        // outbox row discarded, and the send is never called again.
        const moved = await tx.db
          .updateTable('inbound.message_attempt')
          .set({
            status: 'outcome_unknown',
            error_code: r.error_code === RECIPIENT_ERASED ? RECIPIENT_ERASED : 'send_outcome_unknown',
            updated_at: now,
          })
          .where('id', '=', r.id)
          .where('status', '=', 'pending')
          .executeTakeFirst();
        if (moved.numUpdatedRows === 1n) {
          await deps.outbox.discard?.(tx, r.id);
          if (r.error_code !== RECIPIENT_ERASED) await unknownOutcomeTask(deps, tx, r);
          alerts.push({
            event: 'outcome_unknown',
            tenantId: tx.tenantId,
            attemptId: r.id,
            ...idsOf(r),
            correlationId,
          });
        }
        continue;
      }
      const alert = await failAttempt(deps, tx, r, 'expired', [r.status], correlationId);
      if (alert) alerts.push(alert);
    }
    // the outbox rows past their expiry (a recipient and a text are never kept longer than the send could still go)
    const purged = (await deps.outbox.purgeExpired?.(tx, now, SWEEP_BATCH)) ?? 0;
    if (purged > 0)
      log.info('messaging.outbox_purged', {
        ref_type: 'message_outbox',
        count: purged,
        reason_code: 'expired',
      });
    if (rows.rows.length > 0)
      log.info('messaging.send_sweep', {
        ref_type: 'message_attempt',
        count: rows.rows.length,
        reason_code: 'expired',
      });
    // the chain goes on while anything is open; a full batch comes back in a minute
    const open = await tx.db
      .selectFrom('inbound.message_attempt')
      .select('id')
      .where('status', 'in', ['queued', 'pending'])
      .limit(1)
      .executeTakeFirst();
    const full = rows.rows.length === SWEEP_BATCH || purged === SWEEP_BATCH;
    if (open || full)
      await scheduleSendSweep(tx, deps, new Date(now.getTime() + (full ? 60_000 : SEND_SWEEP_INTERVAL_MS)));
    await ctx.completeIn(tx);
  });
  // told only after the record is stored
  for (const a of alerts) deps.alert(a);
  return { status: 'done' };
}
