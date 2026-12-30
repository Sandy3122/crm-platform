// The New / Returning label of a new lead (M15-S7; PADR-105 decision 11, owner 2026-12-30), decided ONE way for a lead from a chat
// (chat-lead.ts) and from a form or an incoming webhook (lead-intake.ts), inside the business only (row level security):
//  * `known_number`: the person was already known (the Contact existed before this chat or form);
//  * `same_visitor`: a new person, but the same website visitor (the site's own id, or the tracking script's visitor id) came with
//    an earlier lead of the business, else with another chat (its lead, when it has one): a hint naming that lead, never a merge;
//  * `new`: neither.
// It reads the two modules' published look-ups only; an erased lead or chat has no rows left to be found. Nothing here logs.
import { earlierChatOfVisitor } from '../modules/conversation/index.ts';
import { earlierLeadOfVisitor, type ReturningKind } from '../modules/inquiry/index.ts';
import type { TenantTx } from '../platform/db/index.ts';

export async function decideReturning(
  tx: TenantTx,
  o: {
    knownNumber: boolean;
    /** the chat the lead is made from (it carries the same ids itself); none for a form */
    conversationId?: string;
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
