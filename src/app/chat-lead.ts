// A lead from a WhatsApp chat (M15-S7 S7-4; PADR-105, owner 2026-12-30): the composition root's `chatLead` of the inbound identity
// port, run by the inbox processor for the first message of a new thread when the business's switch is on (on by default), inside
// the processing transaction and a savepoint.
//
//  * The thread must be attached to exactly one Contact (a thread held for staff or detached makes nothing: staff decide who it is).
//  * The person has an OPEN lead: the thread is linked to the newest one, and its empty places are filled from the chat (the one fill,
//    fillFromChat, through updateConversation). No second lead for a customer who writes about the same thing.
//  * Otherwise a lead is made through THE lead intake (createLead, channel `whatsapp`): the erasure fingerprints, the Location, the
//    `inquiry.created` event and the feed entries exactly as for a form. Its source: `whatsapp_ad` for a click-to-WhatsApp ad, `website`
//    for a matched website visit (the business's source rules may change it, as for a form), else `unknown` ("WhatsApp - source
//    unknown"). The joined visit goes with it, and the thread is then linked, so the ad of the chat is copied by the one fill.
//  * The New / Returning label, decided here, inside the business only: `known_number` when the Contact existed before this message;
//    else `same_visitor` when the same website visitor (the site's own id, or the script's visitor id) came with an earlier lead or
//    chat of the business (a hint with that lead's id when there is one, never a merge); else `new`. Written with the lead.
// Nothing here logs or puts a value in an error: the number, the name, the ids and the visit are personal.
import type { ContactCtx } from '../modules/contact/index.ts';
import { earlierChatOfVisitor, getConversation, updateConversation } from '../modules/conversation/index.ts';
import {
  earlierLeadOfVisitor,
  listInquiriesOfContact,
  type ReturningKind,
} from '../modules/inquiry/index.ts';
import type { Clock } from '../platform/clock/index.ts';
import type { TenantTx } from '../platform/db/index.ts';
import type { EventBus } from '../platform/events/index.ts';
import type { ChatLeadRequest, ChatLeadResult, LeadIntakePort } from '../platform/inbound/port.ts';
import { toLeadVisit } from '../platform/inbound/visit-envelope.ts';
import type { Reporting } from '../platform/reporting/index.ts';

/** The label of a lead made from a chat (see the head of this file). */
export async function decideReturning(
  tx: TenantTx,
  o: {
    knownNumber: boolean;
    conversationId: string;
    siteVisitorId: string | undefined;
    visitorId: string | undefined;
  },
): Promise<{ kind: ReturningKind; sameVisitorLeadId: string | null }> {
  if (o.knownNumber) return { kind: 'known_number', sameVisitorLeadId: null };
  if (o.siteVisitorId === undefined && o.visitorId === undefined)
    return { kind: 'new', sameVisitorLeadId: null };
  const ids = { siteVisitorId: o.siteVisitorId, visitorId: o.visitorId };
  const lead = await earlierLeadOfVisitor(tx, ids);
  if (lead !== undefined) return { kind: 'same_visitor', sameVisitorLeadId: lead };
  const chat = await earlierChatOfVisitor(tx, ids, o.conversationId);
  if (chat !== undefined) return { kind: 'same_visitor', sameVisitorLeadId: chat.inquiryId };
  return { kind: 'new', sameVisitorLeadId: null };
}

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
    if (
      !thread ||
      thread.contactId === null ||
      thread.identityState !== 'resolved' ||
      thread.inquiryId !== null
    )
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
    // the person's open lead gets the chat (the newest, by its time-ordered id)
    const open = (await listInquiriesOfContact(req.tx, thread.contactId)).filter((l) => l.outcome === 'open');
    const current = open.at(-1);
    if (current !== undefined) {
      const linked = await updateConversation(c, thread.id, { inquiryId: current.id, fillsLead: true });
      return { outcome: 'linked', inquiryId: current.id, conversationVersion: linked.version };
    }
    const label = await decideReturning(req.tx, {
      knownNumber: req.knownNumber,
      conversationId: thread.id,
      siteVisitorId: req.joined?.siteVisitorId,
      visitorId: req.joined?.visitorId,
    });
    const visit = req.joined ? toLeadVisit(req.joined.visit) : undefined;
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
      sourceCategory: req.adClick ? 'whatsapp_ad' : visit ? 'website' : 'unknown',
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
    // the thread names its lead; the chat's WhatsApp ad goes to the lead's empty places by the one fill
    const linked = await updateConversation(c, thread.id, { inquiryId: made.inquiryId, fillsLead: true });
    return { outcome: 'created', inquiryId: made.inquiryId, conversationVersion: linked.version };
  };
}
