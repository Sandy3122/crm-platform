// Inbox processing (PADR-045, 049; M4-05): the webhook route only STORES; processing is a work item enqueued in the
// same transaction. While the tenant is in maintenance the item is held (the retry clock stops) and it runs when the
// pause ends. While it is suspended the item RUNS (PADR-098, M11-07): stored, opt-out and booking replies applied, no
// automation trigger, and the holding reply (holding-reply.ts).
//
// A Gallabox message becomes, in ONE transaction with the completion of the item: the platform conversation row (the
// 24-hour window and the first-touch referral), the staff thread and the identity decision (through the injected
// `InboundIdentityPort`: the platform never imports a module), the opt-out or opt-in keyword, the message on the staff
// thread (M4-08, through the same port), a `message.received` event (ids only, origin `integration`, the thread's
// version after the message; only when a message was recorded) and the entry marked processed. Any failure rolls all
// of it back and the item
// retries; a second run of a processed entry changes nothing. With the lead wiring set, a Meta lead (lead-processing.ts),
// a website form entry (hosted-processing.ts) and an incoming webhook delivery (lead-source-processing.ts, M16-05) become a
// Contact and an Inquiry; without it (tests of the pipeline alone, the A10 proofs) the first two are only marked processed,
// as before M5, and a webhook delivery goes to the dead letters (it is never processed without an outcome). An entry of a
// system this code does not know goes to the dead letters too: an older worker during a release never loses it.
//
// Nothing here logs a value from the payload, and no error carries one: the sender, the name and the text are personal.
// The one log line (the holding reply's outcome) carries a code and ids only.
import type { Clock } from '../clock/index.ts';
import { type TenantTx, withSavepoint } from '../db/index.ts';
import type { EventBus } from '../events/index.ts';
import type { Logger } from '../log/index.ts';
import { chatLeadsOn } from '../messaging/chat-leads.ts';
import { enqueueConsentMirror } from '../messaging/consent-mirror.ts';
import { parseGallaboxInbound } from '../messaging/gallabox-inbound.ts';
import { ErasureKeyMissing, type FingerprintKeys } from '../retention/index.ts';
import { tenantStandingIn } from '../tenancy/suspension.ts';
import { enqueue, type Outcome, type WorkKind, type WorkRegistry } from '../work/index.ts';
import { applyBookingReply, type BookingReplyDeps } from './booking-reply.ts';
import { applyDeliveryNotice, type DeliveryPort, readDeliveryNotice } from './delivery-notice.ts';
import { DELIVERY_NOTICE } from './event-types.ts';
import { type HoldingReplySender, maybeHoldingReply } from './holding-reply.ts';
import { processHostedEntry } from './hosted-processing.ts';
import { clearOptOut, linkConversation, optOut, upsertConversation } from './index.ts';
import { keywordOf } from './keywords.ts';
import type { InboxDeadLetterAlert } from './lead-attention.ts';
import { recordLeadOutcome } from './lead-outcome.ts';
import { type LeadWiring, NOT_CONNECTED_WAIT_MS, processMetaLead } from './lead-processing.ts';
import { processLeadWebhookEntry } from './lead-source-processing.ts';
import type { ChatLeadRequest, ChatLeadResult, InboundCall, InboundIdentityPort } from './port.ts';
import { blankRawMessages, isErasedPayload, lockSender, senderOf } from './raw-messages.ts';
import { siteIdsIn } from './site-id-pattern.ts';
import { withoutLeadingId } from './staff-body.ts';
import { markWebsiteWhatsapp, siteIdWebsites } from './websites.ts';
import { takeWhatsappSiteVisit } from './whatsapp-site-visits.ts';
import { takeWhatsappTap, tapCodesIn } from './whatsapp-taps.ts';

export const INBOUND_PROCESS_KIND = 'inbound.process_inbox';
export const MESSAGE_RECEIVED = 'message.received';

/** Call in the same transaction that stored the entry (skip it for a duplicate). */
export async function enqueueInboxProcessing(
  tx: TenantTx,
  registry: WorkRegistry,
  clock: Clock,
  inboxId: string,
  correlationId: string,
): Promise<void> {
  await enqueue(tx, registry, clock, {
    kind: INBOUND_PROCESS_KIND,
    correlationId,
    refType: 'inbox_entry',
    refId: inboxId,
    dedupeKey: inboxId,
  });
}

/** Late-bound, because the port is made by the composition root after the modules exist. */
export interface InboundWiring {
  port: () => InboundIdentityPort | undefined;
  bus: () => EventBus;
  /**
   * The lead path (M5-06): a Meta lead entry is read and turned into a Contact and an Inquiry. Unset (tests of the
   * pipeline alone), a Meta lead entry is only marked processed, as before M5.
   */
  leads?: () => LeadWiring | undefined;
  /** the registry, for the lead path's feed entries */
  registry?: () => WorkRegistry;
  /** said when an entry is committed as dead (late-bound: the worker sets it with its logger) */
  deadLetter?: () => InboxDeadLetterAlert | undefined;
  /**
   * Confirm by reply (M6-13): the send path's recipient match and the staff-Task port. Unset (a registry that feeds
   * no bookings, and the pipeline tests), a quick-reply tap is only a message on the staff thread, as before M6.
   */
  bookingReply?: () => Omit<BookingReplyDeps, 'clock' | 'registry' | 'bus'> | undefined;
  /**
   * The one send path: the holding reply while the tenant is suspended (M11-07; unset, none is sent), and what became of a message we
   * sent, kept during maintenance (M12-02d; unset, such an entry is dead).
   */
  send?: () => (HoldingReplySender & DeliveryPort) | undefined;
  /**
   * When this sender (a phone, or a provider user id) was last erased in the tenant, by the erasure fingerprints (M12-21). Set where the
   * fingerprint key is configured: a message sent before the erasure and handled after it is blanked, not processed.
   */
  erasedAt?: () =>
    | ((tx: TenantTx, sender: { kind: 'phone' | 'provider_user'; key: string }) => Promise<Date | undefined>)
    | undefined;
  /** where the holding reply's outcome code is logged (ids and a code only); the worker sets it */
  logger?: () => Logger | undefined;
  /**
   * M15-S7: the erasure fingerprint keys a website's own visitor id is kept under. Unset (no key configured), a message is
   * matched by a tap's code only.
   */
  siteVisitKeys?: () => FingerprintKeys | undefined;
}

interface Entry {
  id: string;
  system: string;
  eventType: string;
  routeId: string | null;
  hostedFormId: string | null;
  leadSourceId: string | null;
  processed: boolean;
  payload: unknown;
  receivedAt: Date;
}

interface Step {
  tx: TenantTx;
  entry: Entry;
  correlationId: string;
}

type Finish = (tx: TenantTx) => Promise<Outcome>;

const dead = (errorCode: string): Outcome => ({ status: 'dead', errorCode });

/** The systems this processor knows; an entry of any other goes to the dead letters, never "processed" (M16-05). */
const KNOWN_SYSTEMS: ReadonlySet<string> = new Set([
  'meta_leadgen',
  'whatsapp',
  'gallabox',
  'hosted_form',
  'lead_webhook',
]);

/** The entry, locked: a second item for the same entry waits for the first and then sees it processed. */
async function lockEntry(tx: TenantTx, id: string): Promise<Entry | undefined> {
  const r = await tx.db
    .selectFrom('inbound.inbox')
    .select([
      'id',
      'system',
      'event_type',
      'route_id',
      'hosted_form_id',
      'lead_source_id',
      'processed',
      'payload',
      'received_at',
    ])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  return (
    r && {
      id: r.id,
      system: r.system,
      eventType: r.event_type,
      routeId: r.route_id,
      hostedFormId: r.hosted_form_id,
      leadSourceId: r.lead_source_id,
      processed: r.processed,
      payload: r.payload,
      receivedAt: r.received_at,
    }
  );
}

/**
 * The sender lock of a WhatsApp entry, taken before the entry and everything else (raw-messages.ts): an erasure of the
 * same sender runs before this or after it, never in between. The entry is read again, locked, right after.
 */
async function lockSenderOfEntry(tx: TenantTx, id: string): Promise<void> {
  const r = await tx.db
    .selectFrom('inbound.inbox')
    .select('payload')
    .where('id', '=', id)
    .where('system', '=', 'gallabox')
    .executeTakeFirst();
  const event = r && parseGallaboxInbound(r.payload);
  const sender = event?.kind === 'message_received' ? senderOf(event) : undefined;
  if (sender) await lockSender(tx, sender.key);
}

async function markProcessed(tx: TenantTx, clock: Clock, id: string): Promise<void> {
  await tx.db
    .updateTable('inbound.inbox')
    .set({ processed: true, processed_at: clock.now() })
    .where('id', '=', id)
    .where('processed', '=', false)
    .execute();
}

/**
 * The connection that owns the entry's route (during a token rotation the old route still maps to it). M15-S5 (review
 * L-2): a removed Gallabox connection whose number the business connected again (a reconnect replaces a connection that
 * waited for its template proof) hands what it left unprocessed to the live connection of the same channel.
 */
async function connectionOf(tx: TenantTx, routeId: string): Promise<string | undefined> {
  const r = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select(['id', 'status', 'provider', 'provider_channel_id'])
    .where((eb) => eb.or([eb('route_id', '=', routeId), eb('previous_route_id', '=', routeId)]))
    .executeTakeFirst();
  if (r?.status !== 'removed' || r.provider !== 'gallabox' || !r.provider_channel_id) return r?.id;
  const live = await tx.db
    .selectFrom('inbound.whatsapp_connection')
    .select('id')
    .where('provider', '=', 'gallabox')
    .where('provider_channel_id', '=', r.provider_channel_id)
    .where('status', '<>', 'removed')
    .executeTakeFirst();
  return live?.id ?? r.id;
}

/** M16-06: from this attempt of the processing item on, a code in the message is not taken (a join never uses up the retries) */
export const JOIN_LAST_ATTEMPT = 2;

/**
 * What a message joined (M15-S7, the seam of S7-4): the website it came from, how it matched, the script's visitor id of the
 * visit and what matched it. Held in memory only; never logged, never in a work item, the feed or an event.
 */
export interface JoinedVisit {
  readonly websiteId: string;
  readonly via: 'code' | 'site_id';
  /** the tracking script's visitor id of the joined visit, when it had one */
  readonly visitorId: string | undefined;
  /** the website's own visitor id the message carried (`site_id` only) */
  readonly siteVisitorId: string | undefined;
  /** the tap's code (`code` only) */
  readonly whatsappRef: string | undefined;
  /** the visit as it was stored (S7-4: it goes with a lead made from this chat); undefined: only the id was marked */
  readonly visit: unknown | undefined;
}

const visitorIdOf = (visit: unknown): string | undefined => {
  const v = (visit as { visitor_id?: unknown } | null)?.visitor_id;
  return typeof v === 'string' ? v : undefined;
};

/** Thrown inside the join's savepoint when the port joined nothing: the savepoint is undone, so the visit is not used up. */
class NotJoined extends Error {}
/** Thrown when a joined message turns out to be a redelivery: the savepoint undoes the join (M15-IB). */
class Redelivered extends Error {}

const errorCodeOf = (e: unknown): string =>
  typeof (e as { code?: unknown })?.code === 'string' ? String((e as { code: string }).code) : 'error';

/**
 * Takes the visit a message points to and joins it to the thread, in a savepoint (M16-06, M15-S7 decision 10): first a tap's
 * code (last line, first line, anywhere; at most 3), then, for each website of the business in `site_id` mode, the website's
 * own visitor id (start, end, anywhere; at most 3 of the first 4,096 characters). The first candidate with a visit wins. A join
 * notes the website's last match (the live check). When the port joins nothing (a detached thread, a visit with nothing usable,
 * an older message's visit) the savepoint is undone: the visit is not used up and no match is noted (review L2/L3).
 * Owner, 2026-12-31 (PADR-105 amendment B): a message that carries a website's own visitor id with no visit recorded for it (an
 * ad blocker, no consent, a site that opens WhatsApp its own way) still gets the id on the chat (and its open lead), in a
 * savepoint of its own: only the visit is missing. Nothing is said about a code or id that is not found; a fault is said with a
 * fixed code and ids, and the message goes on as if there had been nothing. Answers what was joined or marked (S7-4 builds on it).
 */
async function joinTap(
  s: Step,
  port: InboundIdentityPort,
  call: InboundCall,
  m: { conversationId: string; text: string | undefined; sentAt: Date },
  clock: Clock,
  logger: Logger | undefined,
  keys: FingerprintKeys | undefined,
): Promise<JoinedVisit | undefined> {
  // a message with no text costs nothing more; one without a code still asks for the business's site_id websites (one read)
  if (typeof m.text !== 'string' || m.text.length === 0) return undefined;
  const join = port.joinVisit;
  if (join === undefined) return undefined;
  const text = m.text;
  // the code, the id, the visit and the error text stay out: an error of the database may quote a value
  const say = (code: `${string}.${string}`, e: unknown) => {
    const fields = {
      outcome: 'failed',
      error_code: errorCodeOf(e),
      ref_type: 'conversation',
      ref_id: m.conversationId,
    };
    logger?.with({ tenantId: s.tx.tenantId, correlationId: s.correlationId }).warn(code, fields);
  };
  let sites: Awaited<ReturnType<typeof siteIdWebsites>> = [];
  let joined: JoinedVisit | undefined;
  try {
    joined = await withSavepoint(s.tx, async (): Promise<JoinedVisit | undefined> => {
      const tap = tapCodesIn(text).length > 0 ? await takeWhatsappTap(s.tx, text, m.sentAt) : undefined;
      if (!tap) sites = await siteIdWebsites(s.tx);
      const site = tap || !keys ? undefined : await takeWhatsappSiteVisit(s.tx, keys, sites, text, m.sentAt);
      const taken = tap ?? site;
      if (!taken) return undefined;
      const marks = tap ? { whatsappRef: tap.code } : site ? { siteVisitorId: site.siteVisitorId } : {};
      const ok = await join({
        ...call,
        conversationId: m.conversationId,
        visit: taken.visit,
        sentAt: m.sentAt,
        marks,
      });
      if (ok === false) throw new NotJoined();
      await markWebsiteWhatsapp(s.tx, clock.now(), taken.websiteId, 'match');
      return {
        websiteId: taken.websiteId,
        via: tap ? 'code' : 'site_id',
        visitorId: visitorIdOf(taken.visit),
        siteVisitorId: site?.siteVisitorId,
        whatsappRef: tap?.code,
        visit: taken.visit,
      };
    });
  } catch (e) {
    if (!(e instanceof NotJoined)) say('inbound.whatsapp_tap_join_failed', e);
    joined = undefined;
  }
  if (joined) {
    logger
      ?.with({ tenantId: s.tx.tenantId, correlationId: s.correlationId })
      .info('inbound.whatsapp_tap_joined', {
        outcome: 'joined',
        reason_code: joined.via,
        ref_type: 'conversation',
        ref_id: m.conversationId,
      });
    return joined;
  }
  // amendment B: the website's own id without a recorded visit (the first one found, in the order of the match)
  const mark = port.markSiteVisitor;
  if (mark === undefined || tapCodesIn(text).length > 0) return undefined;
  for (const site of sites) {
    const id = siteIdsIn(site.pattern, text)[0];
    if (id === undefined) continue;
    try {
      const marked = await withSavepoint(s.tx, () =>
        mark({ ...call, conversationId: m.conversationId, siteVisitorId: id }),
      );
      if (!marked) return undefined;
      return {
        websiteId: site.websiteId,
        via: 'site_id',
        visitorId: undefined,
        siteVisitorId: id,
        whatsappRef: undefined,
        visit: undefined,
      };
    } catch (e) {
      say('inbound.whatsapp_site_id_mark_failed', e);
      return undefined;
    }
  }
  return undefined;
}

/**
 * M15-S7 (S7-4; PADR-105, owner 2026-12-30 and 2026-12-31): a message whose thread names no open lead makes a lead, or links the
 * thread to the person's open lead, through the port (the one lead intake), when the business's switch is on. In a savepoint: a fault undoes
 * the lead alone. On the first two attempts it is thrown (the whole entry retries, so a passing fault never costs a lead); from the
 * third it is said with a fixed code and ids and the message goes on without a lead (a message is never lost). An erasure key that is
 * missing always goes up (the entry waits). The entry notes what became of the lead (`lead_outcome`), ids and codes only.
 */
async function chatLead(
  s: Step,
  port: InboundIdentityPort,
  req: Omit<ChatLeadRequest, keyof InboundCall>,
  call: InboundCall,
  logger: Logger | undefined,
  attempt: number,
): Promise<ChatLeadResult | undefined> {
  const make = port.chatLead;
  if (make === undefined || !(await chatLeadsOn(s.tx))) return undefined;
  try {
    const made = await withSavepoint(s.tx, () => make({ ...call, ...req }));
    // M15-L1: a made or joined lead is noted with its id, so the chat shows in the lead log
    if (made.outcome === 'created' || made.outcome === 'linked')
      await recordLeadOutcome(s.tx, s.entry.id, {
        outcome: made.outcome,
        inquiryId: made.inquiryId,
        contactNew: made.outcome === 'created' ? !req.knownNumber : false,
      });
    else if (made.outcome === 'erased') await recordLeadOutcome(s.tx, s.entry.id, { outcome: 'erased' });
    logger?.with({ tenantId: s.tx.tenantId, correlationId: s.correlationId }).info('inbound.chat_lead', {
      outcome: made.outcome,
      ref_type: 'conversation',
      ref_id: req.conversationId,
    });
    return made;
  } catch (e) {
    if (e instanceof ErasureKeyMissing || attempt <= JOIN_LAST_ATTEMPT) throw e;
    // the error text stays out: an error of the database may quote a value
    logger
      ?.with({ tenantId: s.tx.tenantId, correlationId: s.correlationId })
      .warn('inbound.chat_lead_failed', {
        outcome: 'failed',
        error_code:
          typeof (e as { code?: unknown })?.code === 'string'
            ? String((e as { code: string }).code)
            : 'error',
        ref_type: 'conversation',
        ref_id: req.conversationId,
      });
    return undefined;
  }
}

/**
 * M16-06 (decision 6): the ad of a later message fills its known thread's empty ad places, in a savepoint; a fault undoes it
 * alone and is said with a fixed code and ids, and the message goes on.
 */
async function laterAd(
  s: Step,
  port: InboundIdentityPort,
  call: InboundCall,
  m: { conversationId: string; referral: Readonly<Record<string, string>>; sentAt: Date },
  logger: Logger | undefined,
): Promise<void> {
  try {
    await withSavepoint(s.tx, async () => {
      await port.fillLaterAd?.({ ...call, ...m });
    });
  } catch (e) {
    // the referral and the error text stay out: an error of the database may quote a value
    logger
      ?.with({ tenantId: s.tx.tenantId, correlationId: s.correlationId })
      .warn('inbound.later_ad_fill_failed', {
        outcome: 'failed',
        error_code:
          typeof (e as { code?: unknown })?.code === 'string'
            ? String((e as { code: string }).code)
            : 'error',
        ref_type: 'conversation',
        ref_id: m.conversationId,
      });
  }
}

async function processGallabox(
  s: Step,
  clock: Clock,
  port: InboundIdentityPort,
  bus: EventBus,
  reply: InboundWiring['bookingReply'],
  send: HoldingReplySender | undefined,
  logger: Logger | undefined,
  erasedAt: ReturnType<NonNullable<InboundWiring['erasedAt']>>,
  attempt: number,
  siteVisitKeys: FingerprintKeys | undefined,
): Promise<Outcome | undefined> {
  // blanked by an erasure while it waited: nothing is left to process
  if (isErasedPayload(s.entry.payload)) return undefined;
  const event = parseGallaboxInbound(s.entry.payload);
  // the route stores only accepted messages; anything else here is a stored entry we cannot read (fixed codes only)
  if (event.kind !== 'message_received') return dead('payload_unreadable');
  const sender = senderOf(event);
  if (!sender) return dead('sender_unreadable');
  // written before the person was erased, handled only now: it belongs to what was erased (M12-21)
  if (erasedAt) {
    const written = Math.min((event.at ?? s.entry.receivedAt).getTime(), clock.now().getTime());
    let erased: Date | undefined;
    try {
      erased = await erasedAt(s.tx, { kind: sender.ref.kind, key: sender.key });
    } catch (e) {
      // without the key nobody can tell; written after the last erasure, it belongs to none (M12-02f)
      if (!(e instanceof ErasureKeyMissing) || written <= e.lastErasedAt.getTime()) throw e;
    }
    if (erased && written <= erased.getTime()) {
      await blankRawMessages(s.tx, clock, [s.entry.id]);
      return undefined;
    }
  }
  const connectionId = s.entry.routeId ? await connectionOf(s.tx, s.entry.routeId) : undefined;
  if (!connectionId) return dead('connection_missing');

  // the platform row first: it serialises two messages of the same sender and opens the window
  const sentAt =
    event.at !== undefined && event.at.getTime() < clock.now().getTime() ? event.at : clock.now();
  const row = await upsertConversation(s.tx, connectionId, sender.key, clock, event.referral, {
    senderKind: sender.ref.kind,
    at: sentAt,
  });
  const call = { tx: s.tx, registry: bus.registry, correlationId: s.correlationId };
  const thread = await port.resolveThread({
    ...call,
    sender: sender.ref,
    profileName: event.profileName,
    conversationId: row.conversationId,
    referral: event.referral,
    sentAt,
    connectionId,
  });
  // a thread made by this message (the sender's first, or made again after an erasure): S7-4's "new chat"
  const newThread = row.conversationId === null || thread.relink;
  if (newThread) await linkConversation(s.tx, row.id, thread.conversationId, { replace: thread.relink });
  // M16-06: the ad of a later message from a known sender fills its thread's empty ad places; never costs the message
  else if (event.referral !== undefined && port.fillLaterAd !== undefined && attempt <= JOIN_LAST_ATTEMPT)
    await laterAd(
      s,
      port,
      call,
      { conversationId: thread.conversationId, referral: event.referral, sentAt },
      logger,
    );

  const keyword = keywordOf(event.text);
  if (keyword !== undefined) {
    // The platform flag follows the state of the number AFTER the dated record (so an out-of-order run cannot flip it);
    // a sender with no phone, or no contact point, has only the flag, which follows the keyword as it arrives.
    const result =
      sender.ref.kind === 'phone'
        ? await port.recordKeyword({ ...call, sender: sender.ref, keyword, at: sentAt })
        : undefined;
    const optedOut = result ? result.optedOut : keyword === 'opt_out';
    if (optedOut) await optOut(s.tx, connectionId, sender.key, clock);
    else await clearOptOut(s.tx, connectionId, sender.key, clock);
    // the provider's flags follow ours, best effort, after this commit (PADR-081 item 9(d)); only a phone has them
    if (sender.ref.kind === 'phone')
      await enqueueConsentMirror(s.tx, bus.registry, clock, row.id, s.correlationId);
  }

  // the message on its staff thread (M4-08): the text of a text message, or the caption of a photo, video or file
  // (M15-WA-M: the customer's own words, kept and erased exactly as a text); a button or list reply is a code the keyword
  // rule reads, not a message body. The patient's time; a retried entry adds nothing (provider id). The kind of a message
  // that is not text ("Photo", "Voice note") and a file's name are kept with it, and its media is saved (M15-S111).
  // M15-IB: a text is saved without the website's visitor id the join below took a visit by, at its start (staff-body.ts)
  const record = (joinedId?: string) =>
    port.recordMessage({
      ...call,
      conversationId: thread.conversationId,
      body:
        event.messageType === 'text'
          ? withoutLeadingId(event.text ?? null, joinedId)
          : (event.content?.caption ?? null),
      providerMessageId: event.providerMessageId,
      sentAt,
      ...(event.content !== undefined ? { content: event.content } : {}),
    });

  let joined: JoinedVisit | undefined;
  let recorded: Awaited<ReturnType<typeof record>>;
  // M16-06: the code of a tap on the business's WhatsApp button joins that visit to the thread, once. Only a new text message,
  // and not from the third attempt on. In a savepoint: a fault undoes the join alone, never the message, the opt-out or the
  // event; it is said by a code. An unknown, used, expired or other business's code changes nothing and is told to nobody.
  // M15-IB: the join runs before the message is written (it reads the raw text), in a savepoint with it; a redelivery (the
  // message was there already, nothing written) undoes the join, so only a new message ever joins, as before.
  if (port.joinVisit !== undefined && event.messageType === 'text' && attempt <= JOIN_LAST_ATTEMPT) {
    try {
      [joined, recorded] = await withSavepoint(s.tx, async () => {
        const j = await joinTap(
          s,
          port,
          call,
          { conversationId: thread.conversationId, text: event.text, sentAt },
          clock,
          logger,
          siteVisitKeys,
        );
        // only an id a recorded click vouches for (a visit joined by it), never one that merely fits a pattern
        const r = await record(j?.via === 'site_id' && j.visit !== undefined ? j.siteVisitorId : undefined);
        if (r === undefined && j !== undefined) throw new Redelivered();
        return [r === undefined ? undefined : j, r] as const;
      });
    } catch (e) {
      if (!(e instanceof Redelivered)) throw e;
      [joined, recorded] = [undefined, undefined];
    }
  } else recorded = await record();

  // A quick-reply tap on a reminder (M6-13): read from the button's payload, never from the words. It runs in this
  // same transaction, so the confirmation and the message on the thread arrive together or not at all. A tap we may
  // not act on changes nothing; a real failure throws and the whole entry retries.
  const replyDeps = reply?.();
  if (replyDeps !== undefined && event.replyPayload !== undefined)
    await applyBookingReply(
      s.tx,
      { ...replyDeps, clock, registry: bus.registry, bus },
      {
        connectionId,
        senderDigits: sender.ref.kind === 'phone' ? sender.ref.digits : undefined,
        replyPayload: event.replyPayload,
        correlationId: s.correlationId,
      },
    );

  // PADR-098 (M11-07): while the tenant is suspended nobody reads the inbox. The message is stored and the opt-out and
  // booking reply above still apply, but no automation starts from it (no event), and the patient gets the holding
  // reply (at most one per conversation per 24 h, inside the window, only when a clinic phone is set)
  const standing = await tenantStandingIn(s.tx);
  if (standing.suspended) {
    if (recorded !== undefined) {
      const result = await maybeHoldingReply(s.tx, {
        clock,
        clinicPhone: standing.clinicPhone,
        rowId: row.id,
        conversationId: thread.conversationId,
        connectionId,
        senderKey: sender.key,
        sender: sender.ref,
        windowExpiresAt: row.windowExpiresAt,
        correlationId: s.correlationId,
        registry: bus.registry,
        port,
        send,
        stopKeyword: keyword === 'opt_out',
      });
      // the outcome as a code, with ids only (never the number, the text or the clinic phone)
      logger
        ?.with({ tenantId: s.tx.tenantId, correlationId: s.correlationId })
        .info('inbound.holding_reply', {
          reason_code: result,
          ref_type: 'conversation',
          ref_id: thread.conversationId,
        });
    }
    return undefined;
  }

  // M15-S7 (S7-4; owner, 2026-12-31, PADR-105 amendment A): a message from a phone whose thread names no OPEN lead makes a lead,
  // or links the thread to the person's open one (a closed lead does not count: a new one is made, "Returning: known number").
  // Only after the suspension check (PADR-098: nothing starts from a message while the business is suspended). Never for a
  // message already recorded (a redelivery), a STOP or START, or a quick-reply tap (an answer to our reminder, not a request).
  // Duplicates cannot happen: the entry is locked and processed once, the sender is locked (two messages of one sender run one
  // after the other, and the second finds the thread linked to the open lead), and a retry starts again from nothing.
  let conversationVersion = recorded?.conversationVersion;
  if (
    recorded !== undefined &&
    sender.ref.kind === 'phone' &&
    keyword === undefined &&
    event.replyPayload === undefined &&
    port.chatLead !== undefined
  ) {
    const made = await chatLead(
      s,
      port,
      {
        conversationId: thread.conversationId,
        inboxId: s.entry.id,
        digits: sender.ref.digits,
        profileName: event.profileName,
        // a thread that was there before this message has its Contact from before it
        knownNumber: newThread ? thread.newContact === false : true,
        adClick: event.referral !== undefined,
        // the thread's own ad and visit go to the lead only when they are this message's (a new thread, or a visit it joined); a
        // new lead gets the id this message carried in any case (`joined.siteVisitorId`)
        fills: newThread || joined?.visit !== undefined,
        sentAt,
        ...(joined
          ? {
              joined: {
                visit: joined.visit,
                visitorId: joined.visitorId,
                siteVisitorId: joined.siteVisitorId,
                whatsappRef: joined.whatsappRef,
              },
            }
          : {}),
      },
      call,
      logger,
      attempt,
    );
    // the event carries the thread's version after the link
    if (made && (made.outcome === 'created' || made.outcome === 'linked'))
      conversationVersion = made.conversationVersion;
  }

  // the event says a message is on the thread, at the version that holds it; nothing recorded (a provider id already
  // stored), no event
  if (recorded !== undefined)
    await bus.emit(s.tx, {
      type: MESSAGE_RECEIVED,
      origin: 'integration',
      entityType: 'conversation',
      entityId: thread.conversationId,
      entityVersion: conversationVersion ?? recorded.conversationVersion,
      correlationId: s.correlationId,
    });
  return undefined;
}

/**
 * The wiring is optional only for registries that never see a Gallabox entry (the sweep and alert tests): without it a
 * Gallabox entry goes to the dead letters with `no_identity_port`, exactly as with an unset port. Production passes it
 * (src/platform/runtime). No default value, so the declared arity stays two.
 */
export function inboundProcessKind(clock: Clock, wiring?: InboundWiring): WorkKind {
  const kind: WorkKind = {
    name: INBOUND_PROCESS_KIND,
    pool: 'b',
    priority: 1,
    orderingKey: 'none',
    expiry: { kind: 'never', reason: 'a stored notification must be processed however late' },
    // PADR-098: processed while suspended (opt-out, booking replies, the holding reply); no automation trigger then
    pause: { maintenance: 'hold', suspended: 'run' },
    retry: { maxAttempts: 10, baseDelayMs: 1000, maxDelayMs: 60_000 },
    leaseMs: 60_000,
    timeoutMs: 20_000,
    deadLetterOwner: 'clinic_needs_attention',
    // every entry that ends in the dead letters is said (lead-attention.ts), also when its retries ran out
    onDeadLetter: (item, errorCode) =>
      wiring
        ?.deadLetter?.()
        ?.deadLettered({ tenantId: item.tenantId, workItemId: item.id, reason: errorCode }),
    handler: async (ctx) => {
      const details = await ctx.details();
      if (details.refType !== 'inbox_entry' || !details.refId) return dead('bad_work_item');
      const id = details.refId;
      const finish: Finish = async (tx) => {
        await ctx.completeIn(tx);
        return { status: 'done' };
      };
      const leadWiring = wiring?.leads?.();
      const registryOf = wiring?.registry;
      const first = await ctx.inTenant(async (tx): Promise<Outcome | 'lead'> => {
        await lockSenderOfEntry(tx, id);
        const entry = await lockEntry(tx, id);
        // "record not found" is an error, not "nothing to do" (PADR-019); already processed is fine
        if (!entry) return dead('inbox_entry_missing');
        if (entry.processed) return finish(tx);
        // a system this code does not know (a newer release wrote it): kept for staff, never lost as "processed"
        if (!KNOWN_SYSTEMS.has(entry.system)) return dead('unknown_system');
        // M16-05: an incoming webhook delivery holds its bytes: no vendor call, processed under this lock. Without the lead
        // wiring it waits in the dead letters (an entry of this system is never processed without an outcome)
        if (entry.system === 'lead_webhook') {
          if (!leadWiring || !registryOf) return dead('no_lead_wiring');
          const log = wiring?.logger?.();
          const stop = await processLeadWebhookEntry(
            tx,
            {
              clock,
              registry: registryOf(),
              intake: leadWiring.intake,
              correlationId: details.correlationId,
              attempt: ctx.item.attempt,
              // M16-08f F2a: a mapped "submitted at" that could not be used (the source's id and a code)
              ...(log
                ? { log: log.with({ tenantId: tx.tenantId, correlationId: details.correlationId }) }
                : {}),
            },
            entry,
          );
          if (stop) return stop;
        }
        // a Meta lead is read from Meta outside this transaction (lead-processing.ts)
        if (entry.system === 'meta_leadgen' && leadWiring && registryOf) return 'lead';
        // a website form entry holds its answers: no vendor call, so it is processed under this lock (M5-07, M5-08)
        if (entry.system === 'hosted_form' && leadWiring && registryOf) {
          const stop = await processHostedEntry(
            tx,
            {
              clock,
              registry: registryOf(),
              intake: leadWiring.intake,
              correlationId: details.correlationId,
              // M16-04: from the third attempt the lead is made without its visit
              attempt: ctx.item.attempt,
            },
            entry,
          );
          if (stop) return stop;
          // (the separate copy of the answers is deleted by processHostedEntry; the inbox is never rewritten)
        }
        if (entry.system === 'gallabox' && entry.eventType === DELIVERY_NOTICE) {
          const send = wiring?.send?.();
          if (!wiring || !send) return dead('no_send_path');
          const notice = readDeliveryNotice(entry.payload);
          if (!notice) return dead('payload_unreadable');
          const deps = { registry: wiring.bus().registry, clock };
          await applyDeliveryNotice(tx, deps, send, notice, details.correlationId);
        } else if (entry.system === 'gallabox') {
          const port = wiring?.port();
          if (!wiring || !port) return dead('no_identity_port');
          const stop = await processGallabox(
            { tx, entry, correlationId: details.correlationId },
            clock,
            port,
            wiring.bus(),
            wiring.bookingReply,
            wiring.send?.(),
            wiring.logger?.(),
            wiring.erasedAt?.(),
            ctx.item.attempt,
            wiring.siteVisitKeys?.(),
          );
          if (stop) return stop;
        }
        await markProcessed(tx, clock, id);
        return finish(tx);
      });
      if (first !== 'lead') return first;
      if (!leadWiring || !registryOf) return dead('no_lead_wiring');
      return processMetaLead(ctx, clock, registryOf, leadWiring, id);
    },
  };
  return {
    ...kind,
    // No erasure key, in a clinic that erased somebody (M12-02f): nothing was written. The entry waits and is said every time;
    // it never becomes a person who asked to be forgotten, and it never goes to the dead letters.
    handler: async (ctx) => {
      try {
        return await kind.handler(ctx);
      } catch (e) {
        if (!(e instanceof ErasureKeyMissing)) throw e;
        wiring
          ?.logger?.()
          ?.with({ tenantId: ctx.item.tenantId, correlationId: ctx.item.id })
          .error('inbound.held_without_erasure_key', { reason_code: e.code });
        return { status: 'reschedule', notBefore: new Date(clock.now().getTime() + NOT_CONNECTED_WAIT_MS) };
      }
    },
  };
}
