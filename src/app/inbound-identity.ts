// The inbound identity port (M4-05; PADR-014, 028, 035, 048): the composition root's implementation of
// `InboundIdentityPort`, joining the inbox processor (platform) to the contact and conversation modules. It runs inside
// the processor's transaction and uses only the modules' public commands, so every write has its feed entry and audit
// row (origin `integration`, ids only).
//
// Identity, never guessed:
//  * exactly one active Contact on the number: the thread attaches to it (the Contact is not renamed);
//  * none: a Contact is created (the profile name, else "WhatsApp contact") with the phone, and the thread attaches;
//  * two or more (a family phone), a sender with no phone number, or a number that is not a valid phone: the thread is
//    held for staff with no Contact. No candidate id is written anywhere (work item, event, feed, audit, log).
// Location of a new thread (M4-10 review H1): the Location the message's connection sends for
// (`inbound.connection_location`; the oldest mapping when it serves several), so a staff reply from the thread leaves
// from the same number; only a connection with no mapping falls back to an attached Contact's own Location, then the
// tenant's first Location (oldest, then id). A new Contact is created in the same Location.
//
// History (M4-08): every processed message is written on its thread (`recordMessage`), the text only for a text message;
// a resolved thread is opened again by it. A thread detached by an erasure counts as gone: the sender gets a new thread
// (attached or held, as for a first message) and the platform row is relinked, so a message is never dropped.
//
// Keywords: the opt-out or opt-in is a record on the CONTACT POINT (no Contact), source `reply_stop` or `reply_start`.
// A number-level record stops every Contact on a shared number, survives an erasure of one Contact (erasure removes
// only a Contact's own records) and a later number-level opt-in is the only thing that clears it. Append-only.
import {
  addContactPoint,
  type ContactCtx,
  createContact,
  effectiveConsent,
  findContactsByPoint,
  getContact,
  listContactPoints,
  recordConsent,
} from '../modules/contact/index.ts';
import {
  createConversation,
  fillThreadAd,
  getConversation,
  IDENTIFIER_MAX,
  joinConversationVisit,
  markConversationSiteVisitor,
  recordInboundMessage,
  recordReply,
} from '../modules/conversation/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import type {
  InboundCall,
  InboundIdentityPort,
  KeywordRequest,
  KeywordResult,
  LaterAdRequest,
  LeadIntakePort,
  MessageRecorded,
  MessageRecordRequest,
  ThreadAnswer,
  ThreadRequest,
  VisitJoinRequest,
} from '../platform/inbound/port.ts';
import { normalizePhone } from '../platform/locale/index.ts';
import type { Reporting } from '../platform/reporting/index.ts';
import { createChatLead } from './chat-lead.ts';

export const NEW_CONTACT_NAME = 'WhatsApp contact';

/** A fixed code, never a value: the item retries and then goes to the dead letters with this code. */
class InboundIdentityError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

const ctxOf = (clock: Clock, call: InboundCall, bus?: EventBus): ContactCtx => ({
  tx: call.tx,
  clock,
  registry: call.registry,
  actor: { actorType: 'system', actorId: null, correlationId: call.correlationId },
  origin: 'integration',
  // M6-22: a Contact made from an inbound message publishes `contact.created`, so a welcome workflow can start
  ...(bus ? { events: { bus } } : {}),
});

/** The number as stored on a contact point (E.164), or undefined when it is not a valid phone. */
const e164Of = (digits: string): string | undefined => normalizePhone(`+${digits}`, '')?.e164;

async function firstLocation(tx: TenantTx): Promise<string> {
  const r = await tx.db
    .selectFrom('platform.location')
    .select('id')
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  if (!r) throw new InboundIdentityError('no_location');
  return r.id;
}

/** The Location this connection sends for, or undefined when it serves none (the oldest mapping when several). */
async function mappedLocation(tx: TenantTx, connectionId: string | undefined): Promise<string | undefined> {
  if (connectionId === undefined) return undefined;
  const r = await tx.db
    .selectFrom('inbound.connection_location')
    .select('location_id')
    .where('connection_id', '=', connectionId)
    .orderBy('created_at')
    .orderBy('location_id')
    .limit(1)
    .executeTakeFirst();
  return r?.location_id;
}

const answer = (c: { id: string; version: number }, relink = false): ThreadAnswer => ({
  conversationId: c.id,
  conversationVersion: c.version,
  relink,
});

const CODE = /^[A-Za-z0-9_.:-]{1,100}$/;
const code = (v: string | undefined): string | undefined => (v !== undefined && CODE.test(v) ? v : undefined);
/** The thread refuses a longer identifier; ad addresses are often longer. */
const fits = (v: string | undefined): v is string => !!v && v.length <= IDENTIFIER_MAX;

/**
 * The click-to-WhatsApp referral as first touch of a new thread: codes in the first-touch record, and the click id,
 * the ad address and the headline in the identifiers kept apart (erasable, never returned). A field the thread's own
 * rules would refuse is left out, never cut: the platform row keeps the whole whitelisted referral.
 */
function touchOf(r: Readonly<Record<string, string>> | undefined, at?: Date) {
  if (r === undefined) return {};
  const firstTouch = {
    ...(code(r.source_type) ? { waSourceType: r.source_type } : {}),
    ...(code(r.source_id) ? { adId: r.source_id } : {}),
  };
  const identifiers = {
    ...(fits(r.ctwa_clid) ? { ctwaClid: r.ctwa_clid } : {}),
    ...(fits(r.source_url) ? { waSourceUrl: r.source_url } : {}),
    ...(fits(r.headline) ? { waHeadline: r.headline } : {}),
  };
  return {
    ...(Object.keys(firstTouch).length > 0 ? { firstTouch } : {}),
    ...(Object.keys(identifiers).length > 0 ? { identifiers } : {}),
    // M16-06a: the click id ages from when the message was sent
    ...(at !== undefined ? { clickedAt: at } : {}),
  };
}

async function heldThread(
  c: ContactCtx,
  referral: Readonly<Record<string, string>> | undefined,
  relink: boolean,
  mapped: string | undefined,
  at?: Date,
): Promise<ThreadAnswer> {
  return answer(
    await createConversation(c, {
      channel: 'whatsapp',
      contactId: null,
      locationId: mapped ?? (await firstLocation(c.tx)),
      flaggedForStaff: true,
      ...touchOf(referral, at),
    }),
    relink,
  );
}

async function attachedThread(
  c: ContactCtx,
  contactId: string,
  referral: Readonly<Record<string, string>> | undefined,
  relink: boolean,
  mapped: string | undefined,
  at?: Date,
): Promise<ThreadAnswer> {
  const contact = await getContact(c.tx, contactId);
  return answer(
    await createConversation(c, {
      channel: 'whatsapp',
      contactId,
      locationId: mapped ?? contact?.locationId ?? (await firstLocation(c.tx)),
      ...touchOf(referral, at),
    }),
    relink,
  );
}

async function newContact(
  c: ContactCtx,
  e164: string,
  profileName: string | undefined,
  mapped: string | undefined,
): Promise<string> {
  const created = await createContact(c, {
    name: profileName ?? NEW_CONTACT_NAME,
    locationId: mapped ?? (await firstLocation(c.tx)),
  });
  await addContactPoint(c, created.id, { kind: 'phone', value: e164, primary: true });
  return created.id;
}

/**
 * M16-06 (decision 6): the ad of a later message from a known sender fills the thread's empty ad places, only when the thread has
 * no ad data yet; the click time is the message's own. The sender's first referral (the platform row) is never touched.
 */
async function laterAdClick(clock: Clock, req: LaterAdRequest): Promise<void> {
  const r = req.referral;
  await fillThreadAd(ctxOf(clock, req), req.conversationId, {
    ...(r.ctwa_clid ? { ctwaClid: r.ctwa_clid } : {}),
    ...(r.source_url ? { waSourceUrl: r.source_url } : {}),
    ...(r.headline ? { waHeadline: r.headline } : {}),
    ...(code(r.source_id) ? { adId: r.source_id } : {}),
    ...(code(r.source_type) ? { adType: r.source_type } : {}),
    clickedAt: req.sentAt,
  });
}

async function resolveThread(clock: Clock, req: ThreadRequest, bus?: EventBus): Promise<ThreadAnswer> {
  const c = ctxOf(clock, req, bus);
  let relink = false;
  if (req.conversationId !== null) {
    const existing = await getConversation(req.tx, req.conversationId);
    if (existing && existing.identityState !== 'detached') return answer(existing);
    // The linked thread is gone, or detached by an erasure (an erased person's thread takes no new message). Never let
    // that block this sender for ever or drop the message: a new thread is made as for a first message and the
    // platform row's link is replaced.
    relink = true;
  }
  const mapped = await mappedLocation(req.tx, req.connectionId);
  const at = req.sentAt;
  if (req.sender.kind !== 'phone') return heldThread(c, req.referral, relink, mapped, at);
  const e164 = e164Of(req.sender.digits);
  if (e164 === undefined) return heldThread(c, req.referral, relink, mapped, at);
  const ids = await findContactsByPoint(req.tx, { kind: 'phone', value: e164 });
  if (ids.length > 1) return heldThread(c, req.referral, relink, mapped, at);
  const known = ids[0];
  const contactId = known ?? (await newContact(c, e164, req.profileName, mapped));
  // M15-S7: whether the number was new to the business (the New / Returning label of a lead from this chat)
  return {
    ...(await attachedThread(c, contactId, req.referral, relink, mapped, at)),
    newContact: known === undefined,
  };
}

/** The contact point of the number, found through a Contact that uses it; undefined when nobody uses it. */
async function pointOf(tx: TenantTx, e164: string): Promise<string | undefined> {
  const [contactId] = await findContactsByPoint(tx, { kind: 'phone', value: e164 });
  if (contactId === undefined) return undefined;
  const points = await listContactPoints(tx, contactId);
  return points.find((p) => p.kind === 'phone' && p.value === e164)?.id;
}

async function recordKeyword(clock: Clock, req: KeywordRequest): Promise<KeywordResult | undefined> {
  const e164 = e164Of(req.sender.digits);
  const pointId = e164 === undefined ? undefined : await pointOf(req.tx, e164);
  // no contact point (an invalid number held for staff): the platform's own opt-out flag is the record
  if (pointId === undefined) return undefined;
  // dated by when the patient sent it: if a STOP and a START are processed out of order (a retry, a pause), the later
  // one by the patient's clock still wins
  const sent: Clock = { now: () => req.at };
  await recordConsent(ctxOf(sent, req), {
    contactPointId: pointId,
    channel: 'whatsapp',
    purpose: 'marketing',
    kind: req.keyword,
    source: req.keyword === 'opt_out' ? 'reply_stop' : 'reply_start',
  });
  return { optedOut: (await effectiveConsent(req.tx, pointId, 'whatsapp', 'marketing')) === 'opt_out' };
}

/**
 * The message on its staff thread (M4-08), through the conversation module's history command: idempotent on the
 * provider id (a repeat answers undefined), written on a closed thread too (which opens it again), skipped on a thread
 * detached by an erasure; another tenant's thread is not found (RLS) and throws, so nothing is written.
 */
async function recordMessage(clock: Clock, req: MessageRecordRequest): Promise<MessageRecorded | undefined> {
  const r = await recordInboundMessage(ctxOf(clock, req), req.conversationId, {
    body: req.body,
    providerMessageId: req.providerMessageId,
    sentAt: req.sentAt,
    ...(req.content !== undefined
      ? {
          content: {
            kind: req.content.kind,
            ...(req.content.fileName !== undefined ? { fileName: req.content.fileName } : {}),
          },
        }
      : {}),
  });
  return r === undefined ? undefined : { conversationVersion: r.conversationVersion };
}

/**
 * M16-06: the visit of a tap whose code came in the message, joined to its thread; an open Lead the thread names gets its empty
 * places filled (its feed entry, reports and `inquiry.click_ids_filled` through `bus` and `reporting`).
 */
async function joinVisit(
  clock: Clock,
  req: VisitJoinRequest,
  bus?: EventBus,
  reporting?: Reporting,
): Promise<boolean> {
  return joinConversationVisit(
    { ...ctxOf(clock, req), ...(bus ? { bus } : {}), ...(reporting ? { reporting } : {}) },
    req.conversationId,
    req.visit,
    req.sentAt,
    req.marks,
  );
}

export function createInboundIdentity(deps: {
  clock: Clock;
  /** where a Contact made for a new sender publishes `contact.created` (M6-22); without it, no event */
  bus?: EventBus;
  /** M16-06: a Lead filled from a joined visit marks its reports; without it, none are marked */
  reporting?: Reporting;
  /**
   * M15-S7: the one lead intake, for a lead from a new chat (late-bound: the runtime's lead wiring is set after this port); without
   * it no chat makes a lead
   */
  intake?: () => LeadIntakePort | undefined;
}): InboundIdentityPort {
  const intake = deps.intake;
  return {
    ...(intake
      ? {
          chatLead: createChatLead({
            clock: deps.clock,
            intake,
            ...(deps.bus ? { bus: deps.bus } : {}),
            ...(deps.reporting ? { reporting: deps.reporting } : {}),
          }),
        }
      : {}),
    joinVisit: (req) => joinVisit(deps.clock, req, deps.bus, deps.reporting),
    // M15-S7 amendment B: the website's own id without a recorded visit
    markSiteVisitor: (req) =>
      markConversationSiteVisitor(
        {
          ...ctxOf(deps.clock, req),
          ...(deps.bus ? { bus: deps.bus } : {}),
          ...(deps.reporting ? { reporting: deps.reporting } : {}),
        },
        req.conversationId,
        req.siteVisitorId,
      ),
    fillLaterAd: (req) => laterAdClick(deps.clock, req),
    resolveThread: (req) => resolveThread(deps.clock, req, deps.bus),
    recordKeyword: (req) => recordKeyword(deps.clock, req),
    recordMessage: (req) => recordMessage(deps.clock, req),
    // M11-07: the holding reply, recorded on the thread like a staff reply (with its send attempt)
    recordSystemReply: async (req) => {
      await recordReply(
        ctxOf(deps.clock, req),
        req.conversationId,
        { body: req.body, sentAt: req.sentAt },
        req.send,
      );
    },
  };
}
