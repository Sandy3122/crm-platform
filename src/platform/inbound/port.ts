// The seam between the inbox processor (platform) and the people and threads it needs (feature modules), M4-05.
// The platform never imports a module (.dependency-cruiser.cjs), so the processor calls this port and the composition
// root (src/app/inbound-identity.ts) implements it with the contact and conversation modules, as the erasure hook and
// the merge movers are joined.
//
// Every call runs INSIDE the processing transaction (the one that also completes the work item): it receives that
// transaction and never opens its own. A throw rolls back everything of the entry and the item retries.
// Nothing passed here or returned may be logged: the sender and the profile name are personal data.

import type { TenantTx } from '../db/index.ts';
import type { MessageContent } from '../messaging/inbound.ts';
import type { ContactRef } from '../messaging/types.ts';
import type { WorkRegistry } from '../work/index.ts';
import type { FormIntake, UnmappedAnswer } from './form-mapping.ts';
import type { Keyword } from './keywords.ts';

/** What every call carries: the processing transaction, the registry (for feed entries) and the correlation id. */
export interface InboundCall {
  readonly tx: TenantTx;
  readonly registry: WorkRegistry;
  readonly correlationId: string;
}

export interface ThreadRequest extends InboundCall {
  /** A phone sender (digits, no "+") or a provider user id for a sender with no phone number. */
  readonly sender: ContactRef;
  /** The provider's profile name, for a Contact that has to be created. Personal data. */
  readonly profileName: string | undefined;
  /** The staff thread the sender's platform row already links to, or null for the sender's first message. */
  readonly conversationId: string | null;
  /**
   * A click-to-WhatsApp referral on this message (whitelisted string fields): first touch of a NEW thread only (a known
   * thread's empty ad places are filled by `fillLaterAd`, M16-06).
   */
  readonly referral: Readonly<Record<string, string>> | undefined;
  /**
   * M16-06a: when the message was sent (never later than now): the click time of a new thread's click id. Optional only so
   * narrower test ports still fit; the processor always gives it.
   */
  readonly sentAt?: Date;
  /**
   * The messaging connection the message arrived on (M4-10 review H1): a new thread is placed in the Location this
   * connection sends for (`inbound.connection_location`), so a staff reply leaves from the number the patient wrote to.
   * Optional only so narrower test ports still fit; the processor always gives it.
   */
  readonly connectionId?: string;
}

export interface ThreadAnswer {
  /** The staff thread of this sender: attached to exactly one Contact, or held for staff. */
  readonly conversationId: string;
  readonly conversationVersion: number;
  /**
   * True when the linked thread was gone (missing, or detached by an erasure: an erased person's thread takes no new
   * message) and a new one was made: the link must be replaced.
   */
  readonly relink: boolean;
  /**
   * M15-S7: true when the Contact the thread attaches to was made for this message (the number was new to the business). Optional
   * only so narrower test ports still fit; unset counts as "not known" (no lead is labelled "known number" on a guess).
   */
  readonly newContact?: boolean;
}

export interface KeywordRequest extends InboundCall {
  /** Only a phone sender has a contact point to record consent on. */
  readonly sender: { readonly kind: 'phone'; readonly digits: string };
  readonly keyword: Keyword;
  /** When the patient sent it: the record is dated by this, so a retry or a late run cannot reorder a STOP and a START. */
  readonly at: Date;
}

/** The marketing state of the number after the record: the platform's flag follows it (undefined: no contact point). */
export interface KeywordResult {
  readonly optedOut: boolean;
}

export interface MessageRecordRequest extends InboundCall {
  /** The staff thread of the sender (the one `resolveThread` answered). */
  readonly conversationId: string;
  /** The text of a text message; null for every other message type. Health data: never logged. */
  readonly body: string | null;
  /** The provider's id for the message: the history is idempotent on it (one row per tenant and id). */
  readonly providerMessageId: string;
  /** When the patient sent it (the time the window runs from), never the processing time. */
  readonly sentAt: Date;
  /**
   * M15-S111: what a message that is not text was, and a file's name (personal data: never logged). A photo, voice note,
   * video, sticker or file is fetched and saved after the commit; its link stays in the raw inbox entry.
   */
  readonly content?: MessageContent;
}

/** A message written on its thread: the thread's version AFTER it (the version `message.received` carries). */
export interface MessageRecorded {
  readonly conversationVersion: number;
}

export interface InboundIdentityPort {
  /**
   * The staff thread for this sender. Exactly one Contact on the number attaches; none creates a Contact (origin
   * `integration`) with the phone; two or more, or a sender with no phone, give a thread held for staff that names
   * no candidate anywhere. An existing link is returned as it is (M16-06: a referral fills its empty ad places), unless its
   * thread is gone or detached by an erasure: then a new thread is made as for a first message and `relink` is true.
   */
  resolveThread(req: ThreadRequest): Promise<ThreadAnswer>;
  /** Appends the opt-out or opt-in record for the number (marketing on WhatsApp). Never changes an earlier record. */
  recordKeyword(req: KeywordRequest): Promise<KeywordResult | undefined>;
  /**
   * Writes the message on its staff thread (direction inbound), M4-08, and opens a resolved thread again. A second
   * call with the same provider id adds nothing, does not throw and answers undefined; a thread of another tenant or an
   * unknown one is refused (throws) and writes nothing.
   */
  recordMessage(req: MessageRecordRequest): Promise<MessageRecorded | undefined>;
  /**
   * M11-07 (PADR-098): writes an outbound message of OURS (the holding reply) on the staff thread, recorded exactly as
   * a staff reply is: `send` hands it to the one send path in the same transaction and answers the attempt id; a throw
   * from `send` records nothing. Optional only so narrower test ports still fit; without it no holding reply is sent.
   */
  recordSystemReply?(req: SystemReplyRequest): Promise<void>;
  /**
   * M16-06: the visit of a WhatsApp tap whose code came in this message, joined to the thread (a newer joined visit replaces
   * an older one; click ids only with their own click time). When the thread names an open lead, the lead's empty places are
   * filled from it. Called inside a savepoint: a throw undoes only the join, never the message. Optional only so narrower
   * test ports still fit; without it no code is taken. M15-S7: also the visit of a website's own visitor id, with `marks`;
   * answers false when nothing was joined (a detached thread, a visit with nothing usable, an older message's visit).
   */
  joinVisit?(req: VisitJoinRequest): Promise<boolean>;
  /**
   * M16-06 (decision 6): a referral on a message of a known thread fills the thread's empty ad places. Run by the processor in a
   * savepoint and not from the third attempt on, so it never costs a message. Optional so narrower test ports still fit.
   */
  fillLaterAd?(req: LaterAdRequest): Promise<void>;
  /**
   * M15-S7 (PADR-105; owner, 2026-12-30 and 2026-12-31): a message whose thread names no open lead makes a lead through the one
   * lead intake, or links the thread to the person's open lead; a thread linked to an open lead is left alone (`skipped`). Called
   * by the processor only when the business's switch is on, inside the processing transaction and a savepoint. Optional so
   * narrower test ports still fit; without it no chat makes a lead.
   */
  chatLead?(req: ChatLeadRequest): Promise<ChatLeadResult>;
  /**
   * M15-S7 (owner, 2026-12-31, PADR-105 amendment B): the website's own visitor id a message carried with no visit recorded for it,
   * on the thread's empty identifier place (and its open lead's). Answers whether it was written. In a savepoint. Optional so
   * narrower test ports still fit.
   */
  markSiteVisitor?(req: SiteVisitorMarkRequest): Promise<boolean>;
}

/** M15-S7 amendment B: the id a message carried. Never logged. */
export interface SiteVisitorMarkRequest extends InboundCall {
  readonly conversationId: string;
  /** it matched a `site_id` website's pattern */
  readonly siteVisitorId: string;
}

/** M15-S7: what the message brings to a lead. Never logged. */
export interface ChatLeadRequest extends InboundCall {
  /** the sender's thread (attached to one Contact, else nothing is made) */
  readonly conversationId: string;
  /** the inbox entry: the lead's reference */
  readonly inboxId: string;
  /** the sender's number (digits, no "+"): the intake checks it against the erasure fingerprints */
  readonly digits: string;
  /** the provider's profile name (personal data) */
  readonly profileName: string | undefined;
  /** the Contact existed before this message (ThreadAnswer.newContact false) */
  readonly knownNumber: boolean;
  /** the message came from a click-to-WhatsApp ad (a referral) */
  readonly adClick: boolean;
  /** the thread's ad and visit may be copied to the lead (they are this message's: a new thread, or a visit it joined) */
  readonly fills: boolean;
  /** when the message was sent (never later than now): the lead's first-touch time */
  readonly sentAt: Date;
  /** the website visit the message joined, or only the website's own id it carried (in memory only, this same run), if any */
  readonly joined?: {
    /** undefined: the id was in the message but no click was recorded (amendment B) */
    readonly visit: unknown | undefined;
    readonly visitorId: string | undefined;
    readonly siteVisitorId: string | undefined;
    readonly whatsappRef: string | undefined;
  };
}

/**
 * `created`: a new lead, the thread linked to it; `linked`: the thread linked to the person's open lead; `erased`: the number belongs
 * to an erased person, nothing made; `skipped`: nothing to do (a thread held for staff, detached, or linked to an open lead).
 */
export type ChatLeadResult =
  | {
      readonly outcome: 'created' | 'linked';
      readonly inquiryId: string;
      readonly conversationVersion: number;
    }
  | { readonly outcome: 'erased' | 'skipped' };

/** M16-06 (decision 6): the ad of a later message from a known sender, for its existing thread. */
export interface LaterAdRequest extends InboundCall {
  readonly conversationId: string;
  /** the message's referral (whitelisted string fields). Never logged */
  readonly referral: Readonly<Record<string, string>>;
  /** when the message was sent (never later than now): the click time of its click id */
  readonly sentAt: Date;
}

export interface VisitJoinRequest extends InboundCall {
  readonly conversationId: string;
  /** the visit as the tap stored it (cleaned then; cleaned again before it is written). Never logged */
  readonly visit: unknown;
  /** when the message was sent (never later than now): the time the visit was joined */
  readonly sentAt: Date;
  /** M15-S7: what matched the visit, for the thread's empty identifier places. Never logged */
  readonly marks?: {
    /** the website's own visitor id as the message carried it */
    readonly siteVisitorId?: string;
    /** the tap's code in its normal form */
    readonly whatsappRef?: string;
  };
}

export interface SystemReplyRequest extends InboundCall {
  readonly conversationId: string;
  /** our fixed words (never anything a patient or a person typed) */
  readonly body: string;
  readonly sentAt: Date;
  readonly send: () => Promise<string>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Confirm by reply (M6-13): the staff side of a quick-reply tap. The rule itself is platform
// (src/platform/inbound/booking-reply.ts); only the Task belongs to a module, so only the Task comes through here.
// Called inside the processing transaction.
// ---------------------------------------------------------------------------------------------------------------------

export interface BookingReplyTaskRequest extends InboundCall {
  /**
   * What the Task is about. `reply_change`: the patient tapped "Need to change". `reply_confirm_external`: they
   * confirmed a visit whose Location is owned by an external system, so a person carries the confirmation over.
   * `reply_stale`: they answered a reminder for a visit that has since changed, and `code` says how.
   */
  readonly reason: 'reply_change' | 'reply_confirm_external' | 'reply_stale';
  /** For `reply_stale`: the fixed code of what changed. Never free text. */
  readonly code?: string;
  readonly bookingId: string;
  readonly locationId: string;
  readonly contactId: string;
  /** Makes the Task idempotent: the same tap arriving twice (a provider retry) makes ONE Task. */
  readonly executionKey: string;
}

export interface BookingReplyPort {
  openTask(req: BookingReplyTaskRequest): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------------
// Leads (M5-06; PADR-014, 037, 052): a Meta lead or a website form becomes a Contact and an Inquiry through the owning
// modules, joined at the composition root (src/app/lead-intake.ts). Called inside the processing transaction.
// ---------------------------------------------------------------------------------------------------------------------

/** One touch of a lead's website visit (M16-03a): the shape of the inquiry module's `VisitTouchInput`. */
export interface LeadVisitTouch {
  readonly at?: Date;
  readonly page?: string;
  readonly referrer?: string;
  /** URL values by name, as the page had them; public input, never logged */
  readonly values?: Readonly<Record<string, string>>;
}

/**
 * The website visit that came with a lead (M16-03a; supplied by M16-04): the shape of the inquiry module's `VisitInput`,
 * declared here because the platform never imports a module. Public input that can be faked: it may change a marketing
 * label, never access, and nothing in it may stop or delay the lead. Never logged.
 */
export interface LeadVisit {
  readonly visitorId?: string;
  /** M15-S7 decision 14: the website's own visitor id and the WhatsApp code the visit carried (checked); never logged */
  readonly siteVisitorId?: string;
  readonly whatsappRef?: string;
  readonly first?: LeadVisitTouch;
  readonly latest?: LeadVisitTouch;
  readonly clickIds?: Readonly<Record<string, string>>;
  readonly clickedAt?: Date;
  /** told how many items were dropped (a count only) */
  readonly onDropped?: (count: number) => void;
}

/** How a lead came in (M16-03a), apart from its source category: only a Meta form lead has a Meta lead id. */
export type LeadChannel = 'meta_form' | 'website' | 'webhook' | 'whatsapp';

export interface LeadIntakeRequest extends InboundCall {
  /** the tenant's map applied to the answers (form-mapping.ts); personal data, never logged */
  readonly intake: FormIntake;
  /**
   * first-touch source (PADR-052): an ad, an organic Meta form, a website form; M16-05: an incoming webhook carries its
   * source's category (any of these but `unknown`)
   */
  readonly sourceCategory:
    | 'meta_ads'
    | 'whatsapp_ad'
    | 'google_ads'
    | 'website'
    | 'referral'
    | 'walk_in'
    | 'phone'
    | 'organic_social'
    | 'other'
    /** M15-S7: a lead from a chat that matched no visit and no ad */
    | 'unknown';
  /**
   * M16-03a: the way the lead came. A Meta form lead keeps its lead id and is recognised when it comes again; a source rule
   * never touches it. Every other lead may carry a visit, and the business's source rules may change its category.
   */
  readonly channel: LeadChannel;
  /** M16-03a: the website visit of a website or webhook lead (ignored for a Meta form lead) */
  readonly visit?: LeadVisit;
  readonly attribution: {
    readonly formId: string | null;
    readonly adId: string | null;
    readonly adsetId: string | null;
    readonly campaignId: string | null;
    /** M15-S111: the names Meta returned with a lead ad's lead (kept on its first touch from schema 111); absent elsewhere */
    readonly campaignName?: string | null;
    readonly adsetName?: string | null;
    readonly adName?: string | null;
    readonly organic: boolean;
  };
  /**
   * the vendor's lead id (Meta), the submission id (website) or the inbox entry's id (incoming webhook): kept apart as an
   * erasable identifier and evidence
   */
  readonly leadRef: string;
  /** the consent record's source code (M16-05: `webhook` for an incoming webhook) */
  readonly consentSource: 'meta_lead_form' | 'website_form' | 'webhook' | 'whatsapp_chat';
  /** when the person sent the form (the vendor's time), the first-touch time and the consent time */
  readonly submittedAt: Date;
  /**
   * M16-08f F2a: the time of the request could not be proven (an incoming webhook's mapped "submitted at" was missing or could
   * not be used): the lead is made, dated at the arrival, but gets no request channel (so no automatic answer later)
   */
  readonly requestNotProven?: true;
  /**
   * M15-S7: a lead from a WhatsApp chat (channel `whatsapp`): the thread's Contact is the person (never matched again), and the
   * website marks and the New / Returning label are written with the lead
   */
  readonly chat?: {
    readonly contactId: string;
    readonly siteVisitorId?: string | undefined;
    readonly whatsappRef?: string | undefined;
    readonly returningKind: 'new' | 'known_number' | 'same_visitor';
    readonly sameVisitorLeadId: string | null;
  };
}

export type LeadIntakeResult =
  | {
      readonly outcome: 'created';
      readonly contactId: string;
      readonly inquiryId: string;
      readonly newContact: boolean;
      /** mapped answers the modules could not take (a field gone, restricted, or a value of the wrong type) */
      readonly unmapped?: readonly UnmappedAnswer[];
    }
  /** no usable phone or e-mail: nothing is created (a name alone could never be matched again) */
  | { readonly outcome: 'not_identified' }
  /** the phone or e-mail belongs to an erased person (fingerprint): nothing is created */
  | { readonly outcome: 'erased' }
  /** a Lead of this tenant already holds this Meta lead id (M12-05: the inbox was lost, the Lead was not): nothing is created */
  | {
      readonly outcome: 'already_here';
      /** M15-L5b: the Lead that already holds it, so the lead log links it (for a viewer who may see it) */
      readonly inquiryId?: string;
    };

export interface LeadIntakePort {
  createLead(req: LeadIntakeRequest): Promise<LeadIntakeResult>;
}
