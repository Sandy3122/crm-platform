// A lead from a WhatsApp chat (M15-S7 S7-4; PADR-105, owner 2026-12-30 and amendment A of 2026-12-31): the composition root's
// `chatLead` of the inbound identity port, run by the inbox processor for a message from a phone when the business's switch is on
// (on by default), after the suspension check, inside the processing transaction and a savepoint.
//
//  * The thread must be attached to exactly one Contact (a thread held for staff or detached makes nothing: staff decide who it is).
//  * A thread linked to an OPEN lead is left alone: one lead per conversation turn, never one per message.
//  * Otherwise, when the person has an open lead, the thread is linked to the newest one (its empty places filled from the chat when
//    the chat's ad and visit are this message's). No second lead for a customer who writes about the same thing.
//  * Otherwise (no lead, or only closed ones) a lead is made through THE lead intake (createLead, channel `whatsapp`): the erasure
//    fingerprints, the Location, the `inquiry.created` event and the feed entries exactly as for a form. Its source: `whatsapp_ad` for
//    a click-to-WhatsApp ad, `website` for a matched website visit or the website's own id in the message (the business's source
//    rules may change it, as for a form), else `unknown` ("WhatsApp - source unknown"). The joined visit goes with it, and the thread
//    is then linked to it.
//  * The New / Returning label (returning-label.ts): a person known before this message is `known_number` (a closed lead included).
// Nothing here logs or puts a value in an error: the number, the name, the ids and the visit are personal.
import type { ContactCtx } from '../modules/contact/index.ts';
import { getConversation, updateConversation } from '../modules/conversation/index.ts';
import { getInquiry, listInquiriesOfContact } from '../modules/inquiry/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import { sql } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import type { ChatLeadRequest, ChatLeadResult, LeadIntakePort } from '../platform/inbound/port.ts';
import { toLeadVisit } from '../platform/inbound/visit-envelope.ts';
import type { Reporting } from '../platform/reporting/index.ts';
import { decideReturning } from './returning-label.ts';

export function createChatLead(deps: {
  clock: Clock;
  bus?: EventBus;
  reporting?: Reporting;
  /** the one lead intake (late-bound: the runtime's lead wiring is set after the identity port) */
  intake: () => LeadIntakePort | undefined;
}): (req: ChatLeadRequest) => Promise<ChatLeadResult> {
  return async (req) => {
    const intake = deps.intake();
    if (intake === undefined) return { outcome: 'skipped' };
    const thread = await getConversation(req.tx, req.conversationId);
    if (!thread || thread.contactId === null || thread.identityState !== 'resolved')
      return { outcome: 'skipped' };
    // the conversation already belongs to an open lead: nothing more per message
    if (thread.inquiryId !== null && (await getInquiry(req.tx, thread.inquiryId))?.outcome === 'open')
      return { outcome: 'skipped' };
    const c: ContactCtx & { bus?: EventBus; reporting?: Reporting } = {
      tx: req.tx,
      clock: deps.clock,
      registry: req.registry,
      actor: { actorType: 'system', actorId: null, correlationId: req.correlationId },
      origin: 'integration',
      ...(deps.bus ? { bus: deps.bus } : {}),
      ...(deps.reporting ? { reporting: deps.reporting } : {}),
    };
    // one chat lead decision per person at a time (isolation review L1): two numbers of one Contact write at the same moment run
    // one after the other, and the second finds the lead the first made (the sender lock covers one number only). A transaction
    // lock, keyed on the tenant and the Contact, taken after the thread's; released at the commit.
    await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ':chat-lead:' || ${thread.contactId}, 0))`.execute(
      req.tx.db,
    );
    // the person's open lead gets the chat (the newest, by its time-ordered id)
    const open = (await listInquiriesOfContact(req.tx, thread.contactId)).filter((l) => l.outcome === 'open');
    const current = open.at(-1);
    if (current !== undefined) {
      const linked = await updateConversation(c, thread.id, { inquiryId: current.id, fillsLead: req.fills });
      return { outcome: 'linked', inquiryId: current.id, conversationVersion: linked.version };
    }
    const label = await decideReturning(req.tx, {
      knownNumber: req.knownNumber,
      conversationId: thread.id,
      siteVisitorId: req.joined?.siteVisitorId,
      visitorId: req.joined?.visitorId,
    });
    const visit = req.joined?.visit !== undefined ? toLeadVisit(req.joined.visit) : undefined;
    const fromSite = visit !== undefined || req.joined?.siteVisitorId !== undefined;
    const made = await intake.createLead({
      tx: req.tx,
      registry: req.registry,
      correlationId: req.correlationId,
      intake: {
        contact: {
          fullName: req.profileName ?? null,
          firstName: null,
          lastName: null,
          phone: `+${req.digits}`,
          email: null,
        },
        identified: true,
        inquiryFields: [],
        // the thread's Location: the one the number the customer wrote to sends for
        locationId: thread.locationId,
        locationFrom: 'default',
        consents: [],
        unmapped: [],
      },
      sourceCategory: req.adClick ? 'whatsapp_ad' : fromSite ? 'website' : 'unknown',
      channel: 'whatsapp',
      ...(visit ? { visit } : {}),
      attribution: { formId: null, adId: null, adsetId: null, campaignId: null, organic: false },
      leadRef: req.inboxId,
      consentSource: 'whatsapp_chat',
      submittedAt: req.sentAt,
      chat: {
        contactId: thread.contactId,
        siteVisitorId: req.joined?.siteVisitorId,
        whatsappRef: req.joined?.whatsappRef,
        returningKind: label.kind,
        sameVisitorLeadId: label.sameVisitorLeadId,
      },
    });
    if (made.outcome === 'erased') return { outcome: 'erased' };
    // a number the intake cannot use (the locale component refused it) or a Meta answer: nothing is made
    if (made.outcome !== 'created') return { outcome: 'skipped' };
    // the thread names its lead (a closed one it named before is replaced); the chat's ad goes by the one fill when it is this message's
    const linked = await updateConversation(c, thread.id, {
      inquiryId: made.inquiryId,
      fillsLead: req.fills,
    });
    return { outcome: 'created', inquiryId: made.inquiryId, conversationVersion: linked.version };
  };
}
