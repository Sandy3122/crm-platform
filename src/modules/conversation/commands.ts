// Conversation commands (M1-13; PADR-014 amendment E; 05a:401, 406; blueprint 09:211, 309, 310). A conversation is a
// thread with a person on one channel, created at first touch; it holds the first-touch attribution (codes only,
// written once) until an Inquiry exists. Messages are logged stubs only: NO sending and no channel calls here (M4).
// Each command runs inside the caller's tenant transaction and writes, in that same transaction, the record, a
// change-feed entry (ids and versions only) and an audit row (ids and codes only). A message body is free text and
// health-classed: it never goes to the feed, the audit data, an error, a log or the idempotency store.
//
// Rules (tested in test/conversation*.test.ts):
//  * identity_state: 'resolved' (a Contact), 'held_for_staff' (nobody known yet, e.g. a shared number; CR-025) or
//    'detached' (the Contact was erased; written only by the erasure hook). A Contact is locked FOR SHARE (merged
//    409, erased 410 during the lag, then 404), and gives the thread its Location unless one is given.
//  * contact_id only goes from null to a Contact (resolving a held or detached thread); a linked thread is never
//    re-linked (409 conversation_already_linked) and only an erasure unlinks it.
//  * An Inquiry must belong to the thread's Contact (422 conversation_subject_mismatch).
//  * Erasure keeps the row (amendment E: a Contact deletion never cascades into shared records) and deletes the
//    bodies, provider ids and identifiers; merge moves the loser's threads (`conversationErasureHook`,
//    `conversationMergeMover`, composition root).
//  * No business events in M1: there is no consumer yet. M4 adds them with the channel logic, here in `log`.
import { createHash } from 'node:crypto';
import { audit } from '../../platform/audit/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type {
  ConversationChannel,
  ConversationIdentityState,
  ConversationStatus,
  MediaStatus,
  MessageContentKind,
  MessageDirection,
  SourceCategory,
} from '../../platform/db/schema.ts';
import type { EventBus } from '../../platform/events/index.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { CLICK_ID_MAX_AGE_MS } from '../../platform/inbound/visit-envelope.ts';
import { websiteWhatsappReady } from '../../platform/inbound/websites.ts';
import { attemptFailedSql } from '../../platform/messaging/delivery.ts';
import { deleteMediaLinksOf } from '../../platform/messaging/media-link.ts';
import type { Reporting } from '../../platform/reporting/index.ts';
import { type ContactCtx, type ErasureHook, lockContactShared, type MergeMover } from '../contact/index.ts';
import { chatHasFill, fillFromChat } from '../inquiry/index.ts';
import { enqueueAiAutoReply } from './ai-auto-reply-queue.ts';
import { enqueueAutoAssign } from './auto-assign-queue.ts';
import {
  enqueueMediaDelete,
  enqueueMediaFetch,
  MEDIA_KINDS,
  mediaKeyOf,
  mediaReady,
  mediaWorkRegistered,
} from './media.ts';
import { inboxReady, notesReady } from './ready.ts';
import { chatFillOf, type VisitMarks, writeConversationVisit, writeVisitMarks } from './visit.ts';

/**
 * Same shape as the Contact module's context, so one transaction context serves both modules' commands. M16-06: `bus` and
 * `reporting` reach a linked Lead filled from the thread (its feed, reports and `inquiry.click_ids_filled`); both optional.
 */
export type ConversationCtx = ContactCtx & { bus?: EventBus; reporting?: Reporting };

export const CHANNELS: readonly ConversationChannel[] = [
  'whatsapp',
  'sms',
  'email',
  'voice',
  'webchat',
  'other',
];
export const DIRECTIONS: readonly MessageDirection[] = ['inbound', 'outbound'];
export const BODY_MAX = 10_000;
const PROVIDER_ID_MAX = 200;
/** The longest click id, ad address or headline a thread keeps (also checked by the table). */
export const IDENTIFIER_MAX = 500;

const SOURCE_CATEGORIES: readonly SourceCategory[] = [
  'meta_ads',
  'whatsapp_ad',
  'google_ads',
  'website',
  'referral',
  'walk_in',
  'phone',
  'organic_social',
  'other',
  'unknown',
];
const AD_CODE = /^[A-Za-z0-9_.:-]{1,100}$/;

/** First-touch attribution: CODES ONLY (the same codes and category list as an Inquiry's first touch). */
export interface ConversationFirstTouch {
  /** one of the Inquiry source categories; anything else is refused */
  sourceCategory?: SourceCategory | string;
  sourceId?: string;
  campaignId?: string;
  adsetId?: string;
  adId?: string;
  formId?: string;
  organic?: boolean;
  waSourceType?: string;
  firstTouchAt?: Date;
}

/**
 * Click ids, lead ids and raw values: stored apart, erasable, never returned; the one exception is the ad's headline on
 * the read of one thread, for staff who work it (`referralHeadlineOf`, M4-08).
 */
export interface ConversationIdentifiers {
  ctwaClid?: string;
  metaLeadId?: string;
  waSourceUrl?: string;
  waHeadline?: string;
  rawSourceValue?: string;
}

export interface ConversationRecord {
  id: string;
  channel: ConversationChannel;
  contactId: string | null;
  identityState: ConversationIdentityState;
  locationId: string;
  inquiryId: string | null;
  firstTouch: ConversationFirstTouch;
  flaggedForStaff: boolean;
  status: ConversationStatus;
  /** the staff member the thread is assigned to (M4-08), or null */
  assigneeMembershipId: string | null;
  /** M15-IX (schema 114; null below it): the team the thread is given to, or null */
  assigneeTeamId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessageStubRecord {
  id: string;
  conversationId: string;
  direction: MessageDirection;
  /** health-classed free text; null after an erasure (or when none was logged) */
  body: string | null;
  providerMessageId: string | null;
  sentAt: Date;
  createdAt: Date;
  /** a staff reply's send attempt (M4-08 fix pass), or null */
  attemptId: string | null;
  /** when the message was recorded, as ISO 8601 text with the database's microseconds (the arrival cursor) */
  arrivalKey: string;
  /** M15-S111 (schema 111; null below it): the kind of a message that is not text */
  contentKind: MessageContentKind | null;
  /** M15-S111: a file's name, the customer's words (health data like the body); null after an erasure */
  attachmentName: string | null;
  /** M15-S111: the saved media; null for none, or after an erasure */
  mediaStatus: MediaStatus | null;
  mediaMime: string | null;
  mediaBytes: number | null;
  /** M15-IX group C (schema 116; false below it): the "Sent by AI" marker of a message the assistant sent */
  sentByAi: boolean;
}

export class StaleConversationVersion extends Error {
  readonly current: number;
  constructor(current: number) {
    super('stale_version');
    this.current = current;
  }
}

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export interface Row {
  id: string;
  channel: ConversationChannel;
  contact_id: string | null;
  identity_state: ConversationIdentityState;
  location_id: string;
  inquiry_id: string | null;
  first_touch: unknown;
  flagged_for_staff: boolean;
  status: ConversationStatus;
  assignee_membership_id: string | null;
  // M15-IX: present from schema 114 (selectAll)
  assignee_team_id?: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

/** The stored codes (snake_case JSON) as the record's first touch. */
function firstTouchOf(raw: unknown): ConversationFirstTouch {
  const j = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const ft: ConversationFirstTouch = {};
  if (typeof j.source_category === 'string') ft.sourceCategory = j.source_category as SourceCategory;
  if (typeof j.source_id === 'string') ft.sourceId = j.source_id;
  if (typeof j.campaign_id === 'string') ft.campaignId = j.campaign_id;
  if (typeof j.adset_id === 'string') ft.adsetId = j.adset_id;
  if (typeof j.ad_id === 'string') ft.adId = j.ad_id;
  if (typeof j.form_id === 'string') ft.formId = j.form_id;
  if (typeof j.organic === 'boolean') ft.organic = j.organic;
  if (typeof j.wa_source_type === 'string') ft.waSourceType = j.wa_source_type;
  if (typeof j.first_touch_at === 'string') ft.firstTouchAt = new Date(j.first_touch_at);
  return ft;
}

const toRecord = (r: Row): ConversationRecord => ({
  id: r.id,
  channel: r.channel,
  contactId: r.contact_id,
  identityState: r.identity_state,
  locationId: r.location_id,
  inquiryId: r.inquiry_id,
  firstTouch: firstTouchOf(r.first_touch),
  flaggedForStaff: r.flagged_for_staff,
  status: r.status,
  assigneeMembershipId: r.assignee_membership_id,
  assigneeTeamId: r.assignee_team_id ?? null,
  version: r.version,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

interface MessageRow {
  id: string;
  conversation_id: string;
  direction: MessageDirection;
  body: string | null;
  provider_message_id: string | null;
  sent_at: Date;
  created_at: Date;
  attempt_id: string | null;
  arrival_key: string;
  // M15-S111: present from schema 111 (selectAll)
  content_kind?: MessageContentKind | null;
  attachment_name?: string | null;
  media_status?: MediaStatus | null;
  media_mime?: string | null;
  media_bytes?: number | null;
  // M15-IX group C: present from schema 116 (selectAll)
  sent_by_ai?: boolean;
}

const toMessage = (r: MessageRow): MessageStubRecord => ({
  id: r.id,
  conversationId: r.conversation_id,
  direction: r.direction,
  body: r.body,
  providerMessageId: r.provider_message_id,
  sentAt: new Date(r.sent_at),
  createdAt: new Date(r.created_at),
  attemptId: r.attempt_id,
  arrivalKey: r.arrival_key,
  contentKind: r.content_kind ?? null,
  attachmentName: r.attachment_name ?? null,
  mediaStatus: r.media_status ?? null,
  mediaMime: r.media_mime ?? null,
  mediaBytes: r.media_bytes ?? null,
  sentByAi: r.sent_by_ai === true,
});

/** `created_at` as UTC ISO 8601 text with microseconds: a JS Date would cut it to milliseconds and skip a row. */
const ARRIVAL_KEY = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const selectMessage = (tx: TenantTx) =>
  tx.db.selectFrom('conversation.message_stub').selectAll().select(ARRIVAL_KEY.as('arrival_key'));

/** Feed entry (ids and version) and audit row (ids, codes and counts) for one change. No business event in M1. */
export async function log(
  c: ConversationCtx,
  action: string,
  id: string,
  version: number,
  op: 'created' | 'updated',
  data: Record<string, string | number> = {},
): Promise<void> {
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'conversation',
    entityId: id,
    entityVersion: version,
    op,
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action,
    entityType: 'conversation',
    entityId: id,
    data: { version, ...data },
  });
}

/** Another tenant's id, an unknown id and a malformed id are the same: undefined (RLS hides the other tenant's row). */
export async function getConversation(tx: TenantTx, id: string): Promise<ConversationRecord | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('conversation.conversation')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  return r ? toRecord(r as Row) : undefined;
}

/** The threads with these ids, in the order of `ids` (M15-IX-5, a search page); an unknown one (another business's) is left out. */
export async function getConversations(tx: TenantTx, ids: readonly string[]): Promise<ConversationRecord[]> {
  const list = ids.filter(isUuid);
  if (list.length === 0) return [];
  const rows = await tx.db
    .selectFrom('conversation.conversation')
    .selectAll()
    .where('id', 'in', list)
    .execute();
  const by = new Map(rows.map((r) => [r.id, toRecord(r as Row)]));
  return list.flatMap((id) => {
    const r = by.get(id);
    return r ? [r] : [];
  });
}

/** The click-to-WhatsApp ad's headline kept with the thread's identifiers (erasable), or undefined. */
export async function referralHeadlineOf(tx: TenantTx, id: string): Promise<string | undefined> {
  if (!isUuid(id)) return undefined;
  const r = await tx.db
    .selectFrom('conversation.conversation_identifier')
    .select('wa_headline')
    .where('conversation_id', '=', id)
    .executeTakeFirst();
  return r?.wa_headline ?? undefined;
}

async function assertLocation(c: ConversationCtx, locationId: unknown): Promise<string> {
  const ok =
    typeof locationId === 'string' && isUuid(locationId)
      ? await c.tx.db
          .selectFrom('platform.location')
          .select('id')
          .where('id', '=', locationId)
          .executeTakeFirst()
      : undefined;
  // another tenant's Location and an unknown one are refused the same way
  if (!ok) return bad('location_id', 'unknown');
  return ok.id;
}

/** Validates the first-touch codes and returns them as the stored JSON (snake_case, codes only). */
function firstTouchJson(ft: ConversationFirstTouch | undefined, now: Date): Record<string, unknown> {
  if (ft === undefined || ft === null) return {};
  if (typeof ft !== 'object') return bad('first_touch', 'invalid');
  const out: Record<string, unknown> = {};
  if (ft.sourceCategory !== undefined) {
    if (!SOURCE_CATEGORIES.includes(ft.sourceCategory as SourceCategory)) bad('source_category', 'invalid');
    out.source_category = ft.sourceCategory;
  }
  if (ft.sourceId !== undefined) {
    if (typeof ft.sourceId !== 'string' || !isUuid(ft.sourceId)) bad('source_id', 'invalid');
    out.source_id = ft.sourceId;
  }
  for (const [field, key, v] of [
    ['campaign_id', 'campaign_id', ft.campaignId],
    ['adset_id', 'adset_id', ft.adsetId],
    ['ad_id', 'ad_id', ft.adId],
    ['form_id', 'form_id', ft.formId],
    ['wa_source_type', 'wa_source_type', ft.waSourceType],
  ] as const) {
    if (v === undefined) continue;
    if (typeof v !== 'string' || !AD_CODE.test(v)) bad(field, 'invalid');
    out[key] = v;
  }
  if (ft.organic !== undefined) {
    if (typeof ft.organic !== 'boolean') bad('organic', 'invalid');
    out.organic = ft.organic;
  }
  const at = ft.firstTouchAt ?? (Object.keys(out).length > 0 ? now : undefined);
  if (at !== undefined) {
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) bad('first_touch_at', 'invalid');
    out.first_touch_at = at.toISOString();
  }
  return out;
}

function checkIdentifiers(ids: ConversationIdentifiers | undefined): ConversationIdentifiers {
  if (ids === undefined || ids === null) return {};
  if (typeof ids !== 'object') return bad('identifiers', 'invalid');
  for (const [field, v] of Object.entries(ids))
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > IDENTIFIER_MAX))
      bad(field, 'invalid');
  return ids;
}

/**
 * An Inquiry of this Contact, locked FOR SHARE against a merge moving it; another Contact's: 422. M16-06: FOR UPDATE when the
 * thread has something to copy to it (decided from the thread's own rows before the Inquiry is read), so a lock is never raised
 * from SHARE to UPDATE, which two links to one Lead at once could deadlock on.
 */
async function lockInquiryOf(
  c: ConversationCtx,
  inquiryId: string,
  contactId: string | null,
  forUpdate = false,
): Promise<string> {
  const q = c.tx.db.selectFrom('inquiry.inquiry').select(['id', 'contact_id']).where('id', '=', inquiryId);
  const inq = isUuid(inquiryId)
    ? await (forUpdate ? q.forUpdate() : q.forShare()).executeTakeFirst()
    : undefined;
  if (!inq) throw new ProblemError('not_found');
  if (contactId === null || inq.contact_id !== contactId)
    throw new ProblemError('conversation_subject_mismatch');
  return inq.id;
}

export interface CreateConversationInput {
  channel: ConversationChannel;
  contactId?: string | null;
  /** default: the Contact's Location; required for a thread with nobody known yet */
  locationId?: string | null;
  inquiryId?: string | null;
  firstTouch?: ConversationFirstTouch;
  identifiers?: ConversationIdentifiers;
  /** M16-06a: when the click of `identifiers.ctwaClid` happened (the message's sending time); default now */
  clickedAt?: Date;
  flaggedForStaff?: boolean;
  /**
   * M16-06: copy the thread's ad data to the Lead's empty places. The caller decides it from the one permission point (the Lead
   * edit right in the Lead's Location); without it the link is made and nothing is written to the Lead.
   */
  fillsLead?: boolean;
}

export async function createConversation(
  c: ConversationCtx,
  input: CreateConversationInput,
): Promise<ConversationRecord> {
  if (!CHANNELS.includes(input.channel)) bad('channel', 'invalid');
  const now = c.clock.now();
  const firstTouch = firstTouchJson(input.firstTouch, now);
  const identifiers = checkIdentifiers(input.identifiers);
  if (input.flaggedForStaff !== undefined && typeof input.flaggedForStaff !== 'boolean')
    bad('flagged_for_staff', 'invalid');
  // the Contact first (FOR SHARE): an erasure or merge that looks for this Contact's threads waits for this one
  const contact =
    input.contactId === undefined || input.contactId === null
      ? undefined
      : await lockContactShared(c, input.contactId);
  const wanted =
    input.locationId !== undefined && input.locationId !== null ? input.locationId : contact?.locationId;
  if (wanted === undefined || wanted === null) return bad('location_id', 'required');
  const locationId = await assertLocation(c, wanted);
  // M16-06: a new thread with ad data copies it to its Lead, so the Lead is locked for that change from the start
  const adData =
    input.fillsLead === true &&
    (!!(identifiers.ctwaClid || identifiers.waSourceUrl || identifiers.waHeadline) ||
      firstTouch.ad_id !== undefined ||
      firstTouch.wa_source_type !== undefined);
  const inquiryId =
    input.inquiryId === undefined || input.inquiryId === null
      ? null
      : await lockInquiryOf(c, input.inquiryId, contact?.id ?? null, adData);
  const id = uuidv7();
  await c.tx.db
    .insertInto('conversation.conversation')
    .values({
      id,
      channel: input.channel,
      contact_id: contact?.id ?? null,
      identity_state: contact ? 'resolved' : 'held_for_staff',
      location_id: locationId,
      inquiry_id: inquiryId,
      first_touch: JSON.stringify(firstTouch),
      flagged_for_staff: input.flaggedForStaff ?? false,
      created_at: now,
      updated_at: now,
    })
    .execute();
  if (Object.values(identifiers).some((v) => v !== undefined && v !== null && v !== ''))
    await c.tx.db
      .insertInto('conversation.conversation_identifier')
      .values({
        conversation_id: id,
        ctwa_clid: identifiers.ctwaClid ?? null,
        meta_lead_id: identifiers.metaLeadId ?? null,
        wa_source_url: identifiers.waSourceUrl ?? null,
        wa_headline: identifiers.waHeadline ?? null,
        raw_source_value: identifiers.rawSourceValue ?? null,
        // M16-06: the WhatsApp click id has its click time, so its 90-day deletion counts from it (click-id-purge.ts)
        clicked_at: identifiers.ctwaClid ? (input.clickedAt ?? now) : null,
      })
      .execute();
  await log(c, 'conversation.created', id, 1, 'created', {
    channel: input.channel,
    identity_state: contact ? 'resolved' : 'held_for_staff',
  });
  // M16-06: a thread made for a Lead gives it its ad data, into empty places only (the Lead's first source never changes)
  if (inquiryId !== null && adData) {
    const chat = await chatFillOf(c.tx, id);
    if (chat) await fillFromChat(c, inquiryId, chat);
  }
  return (await getConversation(c.tx, id)) as ConversationRecord;
}

/** The row, locked for a change; not_found like an unknown one. */
async function lockRow(c: ConversationCtx, id: string, expectedVersion?: number): Promise<Row> {
  const cur = isUuid(id)
    ? await c.tx.db
        .selectFrom('conversation.conversation')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
    : undefined;
  if (!cur) throw new ProblemError('not_found');
  if (expectedVersion !== undefined && expectedVersion !== cur.version)
    throw new StaleConversationVersion(cur.version);
  return cur as Row;
}

/**
 * Lock a thread for a change the way erasure and merge lock: its Contact first (FOR SHARE, which also refuses a
 * merged Contact with 409 and an erased one with 410 during the lag, then 404), then the thread (FOR UPDATE).
 */
export async function lockWithContact(
  c: ConversationCtx,
  id: string,
  expectedVersion?: number,
): Promise<Row> {
  const seen = isUuid(id)
    ? await c.tx.db
        .selectFrom('conversation.conversation')
        .select('contact_id')
        .where('id', '=', id)
        .executeTakeFirst()
    : undefined;
  if (!seen) throw new ProblemError('not_found');
  if (seen.contact_id !== null) await lockContactShared(c, seen.contact_id);
  const cur = await lockRow(c, id, expectedVersion);
  // a merge moved it, or an erasure detached it, between the read and the lock
  if (cur.contact_id !== seen.contact_id) {
    if (cur.contact_id === null) throw new ProblemError('conversation_closed');
    throw new ProblemError('record_merged');
  }
  return cur;
}

export interface UpdateConversationInput {
  /** only from null to a Contact (resolves a held or detached thread) */
  contactId?: string;
  inquiryId?: string | null;
  locationId?: string;
  flaggedForStaff?: boolean;
  status?: ConversationStatus;
  expectedVersion?: number;
  /** M16-06: a link to a Lead fills its empty places only when the caller may change that Lead (see the create input) */
  fillsLead?: boolean;
}

export async function updateConversation(
  c: ConversationCtx,
  id: string,
  input: UpdateConversationInput,
): Promise<ConversationRecord> {
  if (input.status !== undefined && !['open', 'closed'].includes(input.status)) bad('status', 'invalid');
  if (input.flaggedForStaff !== undefined && typeof input.flaggedForStaff !== 'boolean')
    bad('flagged_for_staff', 'invalid');
  if (input.contactId !== undefined && (typeof input.contactId !== 'string' || input.contactId === ''))
    bad('contact_id', 'invalid');
  // an already linked thread is refused before any lock: taking the new Contact's lock and then the current one's
  // could deadlock against a merge of the current Contact (which locks both Contacts FOR UPDATE in id order)
  if (input.contactId !== undefined) {
    const peek = isUuid(id)
      ? await c.tx.db
          .selectFrom('conversation.conversation')
          .select('contact_id')
          .where('id', '=', id)
          .executeTakeFirst()
      : undefined;
    if (!peek) throw new ProblemError('not_found');
    if (peek.contact_id !== null) throw new ProblemError('conversation_already_linked');
  }
  // linking: the new Contact first (FOR SHARE), so an erasure or merge of it waits for this change or refuses it.
  // On this path the thread is locked directly, never through lockWithContact: that helper re-locks whatever
  // Contact the row now names, and if another request linked the thread to X between our peek and this lock, we
  // would already hold Y (the new Contact) and then try to lock X too - deadlocking against a concurrent merge of
  // X and Y, which takes both Contacts FOR UPDATE in id order. A direct lockRow needs no "current Contact" at all.
  const linking = input.contactId !== undefined ? await lockContactShared(c, input.contactId) : undefined;
  const cur =
    linking !== undefined
      ? await lockRow(c, id, input.expectedVersion)
      : await lockWithContact(c, id, input.expectedVersion);
  // a linked thread is never re-linked (not even to the same Contact); only an erasure unlinks it
  if (linking && cur.contact_id !== null) throw new ProblemError('conversation_already_linked');
  const contactId = linking ? linking.id : cur.contact_id;
  const relinked = linking !== undefined && cur.contact_id === null;
  let locationId: string | undefined;
  if (input.locationId !== undefined) locationId = await assertLocation(c, input.locationId);
  else if (relinked && linking?.locationId) locationId = linking.locationId;
  let inquiryId: string | null | undefined;
  // M16-06: what the thread gives a Lead it is linked to, read from its own rows before the Lead is locked
  const chat =
    typeof input.inquiryId === 'string' && input.fillsLead === true
      ? await chatFillOf(c.tx, cur.id)
      : undefined;
  if (input.inquiryId === null) inquiryId = null;
  else if (input.inquiryId !== undefined)
    inquiryId = await lockInquiryOf(c, input.inquiryId, contactId, chatHasFill(chat));
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({
      ...(relinked ? { contact_id: contactId, identity_state: 'resolved' as const } : {}),
      ...(locationId !== undefined ? { location_id: locationId } : {}),
      ...(inquiryId !== undefined ? { inquiry_id: inquiryId } : {}),
      ...(input.flaggedForStaff !== undefined ? { flagged_for_staff: input.flaggedForStaff } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .execute();
  // a link names the picked Contact by id (never a name or number): the audit shows who the thread was given to
  await log(
    c,
    'conversation.updated',
    cur.id,
    version,
    'updated',
    relinked && contactId !== null ? { linked: 1, contact_id: contactId } : {},
  );
  // M16-06: linking copies the thread's ad data and visit to the Lead's empty places, all or nothing with the link
  if (typeof inquiryId === 'string' && chat) await fillFromChat(c, inquiryId, chat);
  return (await getConversation(c.tx, cur.id)) as ConversationRecord;
}

/**
 * M16-06: the visit of a WhatsApp tap whose code came in a message, joined to the thread (the inbound identity port, inside the
 * processing transaction and a savepoint). Locks as every change of a thread: its Contact, then the thread; a detached thread
 * takes nothing. When the thread names an open Lead, the Lead's empty places are filled from it (Contact, thread, Lead). The
 * thread's version does not move (nothing of the thread's answer changes); the audit row holds ids and codes only.
 * M15-S7: `marks` (the website's own visitor id the message carried, or the tap's code) fill the thread's empty places, and the
 * visit's script visitor id is kept with it; both go to the Lead with the visit. Answers whether the visit was joined.
 */
export async function joinConversationVisit(
  c: ConversationCtx,
  id: string,
  visit: unknown,
  sentAt: Date,
  marks?: VisitMarks,
): Promise<boolean> {
  const cur = await lockWithContact(c, id);
  if (cur.identity_state === 'detached') return false;
  if (!(await writeConversationVisit(c.tx, cur.id, visit, sentAt, c.clock.now()))) return false;
  // M15-S7: what matched the visit (the site's own id, or the code), on the thread's identifier row; an empty place only
  if (marks) await writeVisitMarks(c.tx, cur.id, marks);
  await audit(c.tx, {
    ...c.actor,
    action: 'conversation.visit_joined',
    entityType: 'conversation',
    entityId: cur.id,
    data: { version: cur.version },
  });
  if (cur.inquiry_id !== null) {
    const chat = await chatFillOf(c.tx, cur.id);
    // M15-S7: what matched the visit goes with it (fillFromChat writes the marks only with the visit)
    if (chat?.visit)
      await fillFromChat(c, cur.inquiry_id, {
        visit: chat.visit,
        ...(chat.marks ? { marks: chat.marks } : {}),
      });
  }
  return true;
}

/**
 * M15-S7 (owner, 2026-12-31, PADR-105 amendment B): the website's own visitor id a message carried with no visit recorded for it,
 * on the thread's empty identifier place; when the thread names an open Lead, the Lead's empty place too (fillFromChat). Locks as
 * every change of a thread; a detached thread takes nothing. Ids only in the audit row. Answers whether the thread's id was written.
 */
export async function markConversationSiteVisitor(
  c: ConversationCtx,
  id: string,
  siteVisitorId: string,
): Promise<boolean> {
  const cur = await lockWithContact(c, id);
  if (cur.identity_state === 'detached') return false;
  if (!(await writeVisitMarks(c.tx, cur.id, { siteVisitorId }))) return false;
  await audit(c.tx, {
    ...c.actor,
    action: 'conversation.site_visitor_marked',
    entityType: 'conversation',
    entityId: cur.id,
    data: { version: cur.version },
  });
  if (cur.inquiry_id !== null) {
    const chat = await chatFillOf(c.tx, cur.id);
    if (chat?.marks) await fillFromChat(c, cur.inquiry_id, { marks: chat.marks });
  }
  return true;
}

/** A later ad click: the ad of a message from a known sender. Codes as in the first touch; texts as the identifiers. */
export interface LaterAdClick {
  ctwaClid?: string;
  waSourceUrl?: string;
  waHeadline?: string;
  adId?: string;
  adType?: string;
  /** when the message was sent: the click time of `ctwaClid`, copied unchanged */
  clickedAt: Date;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const keptText = (v: string | undefined): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= IDENTIFIER_MAX && !CONTROL.test(v) ? v : null;
const keptCode = (v: string | undefined): string | null =>
  typeof v === 'string' && AD_CODE.test(v) ? v : null;

/**
 * M16-06 (decision 6, PADR-052 amendment): a returning customer's ad click fills a thread that has NO ad data yet (no ad codes in
 * its first touch, no click id, address, headline, ad id or ad type); an existing ad is never replaced, and the thread's first
 * touch is never written. A value the thread's rules would refuse is left out, never cut. The sender's first referral (the
 * platform row) is not touched. Locks as every change of a thread. Answers whether anything was filled.
 */
export async function fillThreadAd(c: ConversationCtx, id: string, ad: LaterAdClick): Promise<boolean> {
  const cur = await lockWithContact(c, id);
  if (cur.identity_state === 'detached') return false;
  const ft = firstTouchOf(cur.first_touch);
  if (ft.adId !== undefined || ft.waSourceType !== undefined) return false;
  const row = await c.tx.db
    .selectFrom('conversation.conversation_identifier')
    .select(['ctwa_clid', 'wa_source_url', 'wa_headline', 'wa_ad_id', 'wa_ad_type'])
    .where('conversation_id', '=', cur.id)
    .forUpdate()
    .executeTakeFirst();
  if (row && Object.values(row).some((v) => v !== null)) return false;
  // a click id 90 days old or older is not written (the 90-day rule of every click id); its other ad data still is
  const young = ad.clickedAt.getTime() > c.clock.now().getTime() - CLICK_ID_MAX_AGE_MS;
  const ctwa = young ? keptText(ad.ctwaClid) : null;
  const fill = {
    ctwa_clid: ctwa,
    clicked_at: ctwa !== null ? ad.clickedAt : null,
    wa_source_url: keptText(ad.waSourceUrl),
    wa_headline: keptText(ad.waHeadline),
    wa_ad_id: keptCode(ad.adId),
    wa_ad_type: keptCode(ad.adType),
  };
  if (Object.values(fill).every((v) => v === null)) return false;
  if (row)
    await c.tx.db
      .updateTable('conversation.conversation_identifier')
      .set(fill)
      .where('conversation_id', '=', cur.id)
      .execute();
  else
    await c.tx.db
      .insertInto('conversation.conversation_identifier')
      .values({ conversation_id: cur.id, meta_lead_id: null, raw_source_value: null, ...fill })
      .execute();
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ version, updated_at: c.clock.now() })
    .where('id', '=', cur.id)
    .execute();
  await log(c, 'conversation.ad_filled', cur.id, version, 'updated');
  return true;
}

/**
 * May this Membership see threads of this Location? The caller's answer through the one permission point (the route
 * asks the policy component); the command only decides when it is asked.
 */
export type AssigneeCheck = (membershipId: string, locationId: string) => Promise<boolean>;

/**
 * Assigns the thread to a staff member, or clears it (null), under the caller's expected version (M4-08). The
 * Membership must be an active one of this tenant: another tenant's and an unknown one answer the same not_found.
 * With `mayView`, a Membership that cannot see the thread's Location (checked after the lock, on the Location the thread
 * has then) is refused 400 with `assignee_cannot_view` and nothing changes (fix pass, item 4).
 */
export async function assignConversation(
  c: ConversationCtx,
  id: string,
  membershipId: string | null,
  expectedVersion: number,
  mayView?: AssigneeCheck,
): Promise<ConversationRecord> {
  if (membershipId !== null) {
    const ok = isUuid(membershipId)
      ? await c.tx.db
          .selectFrom('iam.membership')
          .select('id')
          .where('id', '=', membershipId)
          .where('status', '=', 'active')
          // M10-02/M17-17: an operator Membership (support access, a founder look) never owns work, as for deals and tasks
          .where('kind', '=', 'staff')
          .executeTakeFirst()
      : undefined;
    if (!ok) throw new ProblemError('not_found');
  }
  const cur = await lockWithContact(c, id, expectedVersion);
  if (membershipId !== null && mayView && !(await mayView(membershipId, cur.location_id)))
    bad('membership_id', 'assignee_cannot_view');
  const version = cur.version + 1;
  // M15-IX: "unassign" takes the chat from its team too (schema 114); assigning a person leaves the team as it is
  const clearTeam = membershipId === null && (await inboxReady(c.tx));
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({
      assignee_membership_id: membershipId,
      ...(clearTeam ? { assignee_team_id: null } : {}),
      version,
      updated_at: c.clock.now(),
    })
    .where('id', '=', cur.id)
    .execute();
  await log(
    c,
    membershipId === null ? 'conversation.unassigned' : 'conversation.assigned',
    cur.id,
    version,
    'updated',
    membershipId === null ? {} : { assignee_membership_id: membershipId },
  );
  return (await getConversation(c.tx, cur.id)) as ConversationRecord;
}

export interface RecordMessageInput {
  direction: MessageDirection;
  body?: string | null;
  providerMessageId?: string | null;
  /** default: now (the platform clock) */
  sentAt?: Date;
}

/** Checks a message's fields the same way for the manual log and the inbound history. */
function checkMessage(c: ConversationCtx, input: RecordMessageInput) {
  if (!DIRECTIONS.includes(input.direction)) bad('direction', 'invalid');
  const body = input.body ?? null;
  if (body !== null && (typeof body !== 'string' || body.length > BODY_MAX)) bad('body', 'invalid');
  const providerId = input.providerMessageId ?? null;
  if (
    providerId !== null &&
    (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > PROVIDER_ID_MAX)
  )
    bad('provider_message_id', 'invalid');
  const sentAt = input.sentAt ?? c.clock.now();
  if (!(sentAt instanceof Date) || Number.isNaN(sentAt.getTime())) bad('sent_at', 'invalid');
  return { direction: input.direction, body, providerId, sentAt };
}

/** How a message is written: the inbound history skips a repeated provider id and reopens a resolved thread. */
interface InsertOptions {
  /** a provider id already stored writes nothing and answers undefined (no failed statement); else a stable 400 */
  skipDuplicate: boolean;
  /** a closed (resolved) thread is opened again in the same version bump (a patient wrote after "resolved") */
  reopen?: boolean;
  /** a staff reply's send attempt, set once here (there is no update of the column) */
  attemptId?: string;
  /** M15-S111: what an inbound message that is not text was (written only on schema 111) */
  content?: InboundContent;
  /**
   * M15-IX group B (PADR-111): a staff file sent with the reply: the message takes the upload's id, so the stored file
   * (`conversation-media/<id>`) is its own, and is written `stored` with its kind, type and size (schema 115 only)
   */
  sentFile?: { id: string; kind: MessageContentKind; mime: string; bytes: number };
  /** M15-IX group C (PADR-110 point 8): the assistant sent it; the "Sent by AI" marker (schema 116 only: the caller checks) */
  sentByAi?: true;
}

/** A message written, with the thread's version after it (the version `message.received` carries). */
export interface RecordedMessage {
  message: MessageStubRecord;
  conversationVersion: number;
}

/**
 * The row, the thread's new version, its feed entry and its audit row (ids and the direction, never the body). With
 * `skipDuplicate` a provider id already stored in the tenant writes nothing and answers undefined (no failed statement,
 * so the caller's transaction stays usable); without it the same id is a stable 400.
 */
async function insertMessage(
  c: ConversationCtx,
  cur: Row,
  m: ReturnType<typeof checkMessage>,
  o: InsertOptions,
): Promise<RecordedMessage | undefined> {
  const messageId = o.sentFile?.id ?? uuidv7();
  const values = {
    id: messageId,
    conversation_id: cur.id,
    direction: m.direction,
    body: m.body,
    provider_message_id: m.providerId,
    sent_at: m.sentAt,
    attempt_id: o.attemptId ?? null,
    ...(o.content ? contentColumns(o.content) : {}),
    ...(o.sentFile
      ? {
          content_kind: o.sentFile.kind,
          media_status: 'stored' as const,
          media_mime: o.sentFile.mime,
          media_bytes: o.sentFile.bytes,
          media_key: mediaKeyOf(messageId),
        }
      : {}),
    ...(o.sentByAi ? { sent_by_ai: true } : {}),
  };
  if (o.skipDuplicate) {
    const inserted = await c.tx.db
      .insertInto('conversation.message_stub')
      .values(values)
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'provider_message_id'])
          .where('provider_message_id', 'is not', null)
          .doNothing(),
      )
      .returning('id')
      .executeTakeFirst();
    if (!inserted) return undefined;
  } else {
    try {
      await c.tx.db.insertInto('conversation.message_stub').values(values).execute();
    } catch (e) {
      // a repeated provider id: a stable 400, never the raw 23505 as a 500
      if ((e as { code?: string }).code === '23505') return bad('provider_message_id', 'already_used');
      throw e;
    }
  }
  const version = cur.version + 1;
  const reopened = o.reopen === true && cur.status === 'closed';
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ version, updated_at: c.clock.now(), ...(reopened ? { status: 'open' as const } : {}) })
    .where('id', '=', cur.id)
    .execute();
  await recordChange(c.tx, c.registry, c.clock, {
    entityType: 'conversation',
    entityId: cur.id,
    entityVersion: version,
    op: 'updated',
    origin: c.origin,
    correlationId: c.actor.correlationId,
  });
  await audit(c.tx, {
    ...c.actor,
    action: 'conversation.message_recorded',
    entityType: 'conversation',
    entityId: cur.id,
    data: {
      version,
      message_id: messageId,
      direction: m.direction,
      ...(o.attemptId !== undefined ? { attempt_id: o.attemptId } : {}),
      ...(reopened ? { reopened: 1 } : {}),
      ...(o.sentByAi ? { sent_by_ai: true } : {}),
    },
  });
  // M15-S111: a photo, voice note, video or file is fetched and saved after this commit (ids only in the item)
  if (o.content?.media === true)
    await enqueueMediaFetch(c.tx, c.registry, c.clock, messageId, c.actor.correlationId);
  const row = await selectMessage(c.tx).where('id', '=', messageId).executeTakeFirstOrThrow();
  return { message: toMessage(row as MessageRow), conversationVersion: version };
}

/** A thread that takes no new staff message: resolved (closed) or an erased person's (detached). */
async function lockWritable(c: ConversationCtx, id: string): Promise<Row> {
  const cur = await lockWithContact(c, id);
  // a detached thread belongs to an erased person: it takes no new body
  if (cur.status === 'closed' || cur.identity_state === 'detached')
    throw new ProblemError('conversation_closed');
  return cur;
}

/**
 * Logs one message on a thread (a manual entry). The thread is locked with its Contact (so a running erasure blocks
 * it, and an erased Contact's thread takes no new body). A closed or detached thread is refused (409
 * conversation_closed). The audit row holds ids and the direction, never the body.
 */
export async function recordMessageStub(
  c: ConversationCtx,
  id: string,
  input: RecordMessageInput,
): Promise<MessageStubRecord> {
  const m = checkMessage(c, input);
  const cur = await lockWritable(c, id);
  return ((await insertMessage(c, cur, m, { skipDuplicate: false })) as RecordedMessage).message;
}

/**
 * A staff reply (M4-08): the thread is locked and checked as for `recordMessageStub` (409 conversation_closed first),
 * then `send` hands the reply to the ONE send path in the same transaction and answers the attempt's id, and the
 * outbound message is recorded with it. A refusal of the send path throws from `send`, so nothing is recorded (the
 * caller's transaction rolls back). The text is the staff member's (a template has none of ours: `body` null).
 */
export async function recordReply(
  c: ConversationCtx,
  id: string,
  input: {
    body: string | null;
    sentAt?: Date;
    /** M15-IX group B: the staff file this reply sends (the upload the caller took; its id becomes the message's) */
    file?: { id: string; kind: MessageContentKind; mime: string; bytes: number };
    /** M15-IX group C: the assistant's reply (the "Sent by AI" marker); the caller asked aiReady first */
    sentByAi?: true;
  },
  send: () => Promise<string>,
): Promise<MessageStubRecord> {
  const m = checkMessage(c, {
    direction: 'outbound',
    body: input.body,
    ...(input.sentAt ? { sentAt: input.sentAt } : {}),
  });
  const cur = await lockWritable(c, id);
  const attemptId = await send();
  if (!isUuid(attemptId)) throw new Error('conversation reply: the send path gave no attempt id');
  return (
    (await insertMessage(c, cur, m, {
      skipDuplicate: false,
      attemptId,
      ...(input.file ? { sentFile: input.file } : {}),
      ...(input.sentByAi ? { sentByAi: true as const } : {}),
    })) as RecordedMessage
  ).message;
}

/** The longest prefix of a text within the body limit that does not end inside a surrogate pair. */
function withinBodyLimit(text: string): string {
  if (text.length <= BODY_MAX) return text;
  const cut = text.slice(0, BODY_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The provider id as stored: as it is within the column's limit; longer, a SHA-256 of it (`sha256:` and 64 hex
 * characters), so a retried entry still finds the row and adds nothing; empty or not a string, none.
 */
function storedProviderId(id: unknown): string | null {
  if (typeof id !== 'string' || id.length === 0) return null;
  if (id.length <= PROVIDER_ID_MAX) return id;
  return `sha256:${createHash('sha256').update(id, 'utf8').digest('hex')}`;
}

export interface InboundMessageInput {
  body: string | null;
  providerMessageId: string;
  sentAt: Date;
  /** M15-S111: the kind of a message that is not text, and a file's name (the adapter's `MessageContent`) */
  content?: { kind: MessageContentKind; fileName?: string };
}

/** What insertMessage writes for an inbound message that is not text (schema 111 only). */
interface InboundContent {
  kind: MessageContentKind;
  fileName: string | null;
  /** its file is fetched: media_status pending and a media_fetch item */
  media: boolean;
}

const contentColumns = (k: InboundContent) => ({
  content_kind: k.kind,
  attachment_name: k.fileName,
  media_status: k.media ? ('pending' as const) : null,
});

const FILE_NAME_MAX = 255;

/**
 * The inbox processor's history write (M4-08, through the inbound identity port): one inbound message on its thread,
 * inside the processing transaction. It never poisons the entry for something the patient did:
 *  * a provider id already stored adds nothing (a retried entry) and answers undefined;
 *  * a resolved (closed) thread gets the message and is opened again in the same version (a patient writing after
 *    "resolved" must reach staff, fix pass item 1);
 *  * a thread detached by an erasure takes no body and no row and answers undefined (the identity port never hands
 *    one here: it treats a detached thread as gone and makes a new one);
 *  * a text over the body limit is cut at the limit; a provider id over its limit is kept as its hash.
 * Another tenant's thread or an unknown one is refused (not_found): RLS hides it, and nothing is written.
 */
export async function recordInboundMessage(
  c: ConversationCtx,
  id: string,
  input: InboundMessageInput,
): Promise<RecordedMessage | undefined> {
  const m = checkMessage(c, {
    direction: 'inbound',
    body: typeof input.body === 'string' ? withinBodyLimit(input.body) : null,
    providerMessageId: storedProviderId(input.providerMessageId),
    sentAt: input.sentAt,
  });
  const cur = await lockWithContact(c, id);
  if (cur.identity_state === 'detached') return undefined;
  // M15-IX: the first message of a new thread that nobody has yet is shared out automatically (the Location's rule)
  const first =
    cur.assignee_membership_id === null &&
    (await c.tx.db
      .selectFrom('conversation.message_stub')
      .select('id')
      .where('conversation_id', '=', cur.id)
      .limit(1)
      .executeTakeFirst()) === undefined;
  const k = input.content;
  // schema 111 holds the kind, the file name and the media state; on 110 the message is written as before
  const content: InboundContent | undefined =
    k !== undefined && (await mediaReady(c.tx))
      ? {
          kind: k.kind,
          fileName:
            typeof k.fileName === 'string' && k.fileName.length > 0 && k.fileName.length <= FILE_NAME_MAX
              ? k.fileName
              : null,
          media: MEDIA_KINDS.has(k.kind) && mediaWorkRegistered(c.registry),
        }
      : undefined;
  const recorded = await insertMessage(c, cur, m, {
    skipDuplicate: true,
    reopen: true,
    ...(content ? { content } : {}),
  });
  // in this same transaction (ids only); the item reads the rule again when it runs and never overrides a person's choice
  if (recorded && first) await enqueueAutoAssign(c, cur.id, cur.location_id);
  // M15-IX group C: the AI's automatic reply to a customer's text, when the business has it on (the item checks every rule again)
  if (recorded && m.body !== null && m.body.trim().length > 0)
    await enqueueAiAutoReply(c, { id: cur.id, assigneeMembershipId: cur.assignee_membership_id });
  return recorded;
}

export interface MessageQuery {
  /**
   * cursor: the last message of the previous page, its time as ISO 8601 UTC text (`...Z`, up to microseconds) and id:
   * `sent_at` for `oldest`, the arrival key for `newest`
   */
  after?: { at: string; id: string };
  limit: number;
  /**
   * default `oldest`: the patient's time order (`sent_at`, then id), as since M1-13; `newest` pages backwards in
   * ARRIVAL order (`created_at`, then id), the order the inbox's "last message" uses: a message the patient sent before
   * a staff reply but that reached us after it is the newer one (fix pass, item 3)
   */
  order?: 'oldest' | 'newest';
}

/** A cursor time the database can read back: ISO 8601 in UTC, up to microseconds. Anything else matches nothing. */
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/** A page of a thread's messages (see `MessageQuery.order`). Never filtered or searched on the body. */
export async function listMessages(
  tx: TenantTx,
  conversationId: string,
  q: MessageQuery,
): Promise<MessageStubRecord[]> {
  if (!isUuid(conversationId)) return [];
  const newest = q.order === 'newest';
  const dir = newest ? 'desc' : 'asc';
  const cmp = newest ? '<' : '>';
  const col = newest ? 'created_at' : 'sent_at';
  let query = selectMessage(tx)
    .where('conversation_id', '=', conversationId)
    .orderBy(col, dir)
    .orderBy('id', dir)
    .limit(q.limit);
  const after = q.after;
  if (after) {
    if (!isUuid(after.id) || !CURSOR_TIME.test(after.at)) return [];
    const at = sql<Date>`${after.at}::timestamptz`;
    query = query.where((eb) =>
      eb.or([eb(col, cmp, at), eb.and([eb(col, '=', at), eb('id', cmp, after.id)])]),
    );
  }
  return (await query.execute()).map((r) => toMessage(r as MessageRow));
}

export interface LastMessage {
  direction: MessageDirection;
  sentAt: Date;
  /** the reply's send attempt, when the last message is a staff reply with one */
  attemptId: string | null;
}

/**
 * The latest message of each thread by ARRIVAL (`created_at`, then id; one query for a page of threads); a thread with
 * none is absent.
 */
export async function lastMessagesOf(
  tx: TenantTx,
  conversationIds: string[],
): Promise<Map<string, LastMessage>> {
  const ids = conversationIds.filter(isUuid);
  const out = new Map<string, LastMessage>();
  if (ids.length === 0) return out;
  const rows = await tx.db
    .selectFrom('conversation.message_stub')
    .distinctOn('conversation_id')
    .select(['conversation_id', 'direction', 'sent_at', 'attempt_id'])
    .where('conversation_id', 'in', ids)
    .orderBy('conversation_id')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  for (const r of rows)
    out.set(r.conversation_id, {
      direction: r.direction,
      sentAt: new Date(r.sent_at),
      attemptId: r.attempt_id,
    });
  return out;
}

export interface ConversationQuery {
  after?: string;
  limit: number;
  /** the Locations the caller may see threads in */
  locations: 'all' | string[];
  contactId?: string;
  status?: ConversationStatus;
  identityState?: ConversationIdentityState;
  channel?: ConversationChannel;
  /**
   * M4-08 inbox filters: the assignee (a Membership id); unassigned (nobody, or a Membership no longer active); needs
   * a reply (open, and the last message by arrival is inbound or a reply whose send failed or expired)
   */
  assigneeMembershipId?: string;
  unassigned?: boolean;
  needsReply?: boolean;
  /**
   * M15-IX (schema 114; the caller asks inboxReady first): the threads this Membership pinned, the threads that carry this chat
   * tag, the threads given to this team
   */
  pinnedBy?: string;
  tagId?: string;
  teamId?: string;
  /** M15-IX group B (schema 115; the caller asks notesReady first): the threads with an unread mention of this Membership */
  mentionedBy?: string;
}

/**
 * A page of threads in id order, filtered by ids and codes only. Holds are not applied here: the caller leaves out a
 * held Contact's threads for a viewer without retention_hold.view (the route does, with the viewer's grants).
 */
export async function listConversations(tx: TenantTx, q: ConversationQuery): Promise<ConversationRecord[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  for (const v of [q.after, q.contactId, q.pinnedBy, q.tagId, q.teamId, q.mentionedBy])
    if (v !== undefined && !isUuid(v)) return [];
  let query = tx.db.selectFrom('conversation.conversation').selectAll().orderBy('id').limit(q.limit);
  if (q.locations !== 'all') query = query.where('location_id', 'in', q.locations);
  if (q.after) query = query.where('id', '>', q.after);
  if (q.contactId) query = query.where('contact_id', '=', q.contactId);
  if (q.status) query = query.where('status', '=', q.status);
  if (q.identityState) query = query.where('identity_state', '=', q.identityState);
  if (q.channel) query = query.where('channel', '=', q.channel);
  if (q.assigneeMembershipId !== undefined) {
    if (!isUuid(q.assigneeMembershipId)) return [];
    query = query.where('assignee_membership_id', '=', q.assigneeMembershipId);
  }
  if (q.teamId) query = query.where('assignee_team_id', '=', q.teamId);
  const pinnedBy = q.pinnedBy;
  if (pinnedBy)
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom('conversation.conversation_pin as cp')
          .select('cp.conversation_id')
          .whereRef('cp.conversation_id', '=', 'conversation.conversation.id')
          .where('cp.membership_id', '=', pinnedBy),
      ),
    );
  const mentionedBy = q.mentionedBy;
  if (mentionedBy)
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom('conversation.note_mention as nm')
          .select('nm.conversation_id')
          .whereRef('nm.conversation_id', '=', 'conversation.conversation.id')
          .where('nm.membership_id', '=', mentionedBy)
          .where('nm.read_at', 'is', null),
      ),
    );
  const tagId = q.tagId;
  if (tagId)
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom('conversation.conversation_tag as ct')
          .select('ct.conversation_id')
          .whereRef('ct.conversation_id', '=', 'conversation.conversation.id')
          .where('ct.tag_id', '=', tagId),
      ),
    );
  // unassigned: nobody, or a Membership that is no longer active (a leaver's threads go back to the team)
  if (q.unassigned)
    query = query.where((eb) =>
      eb.or([
        eb('assignee_membership_id', 'is', null),
        eb.not(
          eb.exists(
            eb
              .selectFrom('iam.membership as am')
              .select('am.id')
              .whereRef('am.id', '=', 'conversation.conversation.assignee_membership_id')
              .where('am.status', '=', 'active'),
          ),
        ),
      ]),
    );
  // needs a reply: open, and the last message by arrival is the person's, or is a staff reply whose send failed
  // (refused, failed on delivery, or expired)
  if (q.needsReply)
    query = query.where('status', '=', 'open').where(
      sql<boolean>`exists (
        select 1 from (
          select m.direction, m.attempt_id from conversation.message_stub m
           where m.conversation_id = conversation.conversation.id
           order by m.created_at desc, m.id desc
           limit 1
        ) l
        where l.direction = 'inbound' or ${attemptFailedSql('l.attempt_id')}
      )`,
    );
  return (await query.execute()).map((r) => toRecord(r as Row));
}

/**
 * The threads of one Contact (see listConversations). `q` has NO default: a caller must state its own Location
 * scope ('all' is a real, visible choice for an internal caller that has already checked it, never a silent one).
 */
export async function listConversationsOfContact(
  tx: TenantTx,
  contactId: string,
  q: Omit<ConversationQuery, 'contactId'>,
): Promise<ConversationRecord[]> {
  if (!isUuid(contactId)) return [];
  return listConversations(tx, { ...q, contactId });
}

/**
 * The Conversation module's part of a Contact merge: the loser's threads move to the survivor (each one a new
 * version and a feed entry); they stay 'resolved'. Registered at the composition root with the other merge movers.
 */
export const conversationMergeMover: MergeMover = async (c, m) => {
  const moved = await c.tx.db
    .updateTable('conversation.conversation')
    .set((eb) => ({ contact_id: m.survivorId, version: eb('version', '+', 1), updated_at: c.clock.now() }))
    .where('contact_id', '=', m.loserId)
    .returning(['id', 'version'])
    .execute();
  for (const r of moved)
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'conversation',
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  return { conversations: moved.length };
};

/**
 * M15-S7: the website visitor ids their messages carried, of the threads of these Contacts (read before an erasure deletes the
 * identifier rows, so the unused website visits of those ids can go too). Empty on schema 107. Never logged.
 */
export async function siteVisitorIdsOfContacts(
  tx: TenantTx,
  contactIds: readonly string[],
): Promise<string[]> {
  if (contactIds.length === 0 || !(await websiteWhatsappReady(tx))) return [];
  const rows = await tx.db
    .selectFrom('conversation.conversation_identifier as i')
    .innerJoin('conversation.conversation as c', 'c.id', 'i.conversation_id')
    .select('i.site_visitor_id')
    .where('c.contact_id', 'in', [...contactIds])
    .where('i.site_visitor_id', 'is not', null)
    .execute();
  return rows.map((r) => r.site_visitor_id).filter((v): v is string => v !== null);
}

/**
 * The Conversation module's part of an erasure (runs as crm_app inside eraseContact, which holds the Contacts
 * locked). The erased Contacts' threads STAY (amendment E: the thread is the clinic's record) but lose everything
 * personal: message bodies and provider ids are nulled, the identifier rows and the joined visit (M16-06) are deleted, and the thread is detached
 * (contact_id null, identity_state 'detached'). Channel, status, Location, first-touch codes, direction and sent_at
 * stay. A second run finds nothing (the threads no longer name the erased ids). Restore never re-links and never
 * brings bodies back.
 */
// M15-IX group B (schema 115): the erasure's parts for staff notes and unsent uploads (here, not in notes.ts and
// attachments.ts, which build on this file)
/**
 * The erasure's part (inside conversationErasureHook): every note of these chats loses its text (marked deleted) and every
 * mention goes. Answers how many notes were cleared.
 */
async function clearNotesOf(c: ConversationCtx, conversationIds: readonly string[]): Promise<number> {
  if (conversationIds.length === 0) return 0;
  await c.tx.db
    .deleteFrom('conversation.note_mention')
    .where('conversation_id', 'in', [...conversationIds])
    .execute();
  const cleared = await c.tx.db
    .updateTable('conversation.note')
    .set({ body: null, deleted_at: c.clock.now() })
    .where('conversation_id', 'in', [...conversationIds])
    .where('deleted_at', 'is', null)
    .returning('id')
    .execute();
  return cleared.length;
}

/** The erasure's part: the unsent uploads of these chats go; answers their ids (the caller queues the file deletions). */
async function dropAttachmentsOf(tx: TenantTx, conversationIds: readonly string[]): Promise<string[]> {
  if (conversationIds.length === 0) return [];
  const gone = await tx.db
    .deleteFrom('conversation.attachment')
    .where('conversation_id', 'in', [...conversationIds])
    .returning('id')
    .execute();
  return gone.map((g) => g.id);
}

export const conversationErasureHook: ErasureHook = async (c, e) => {
  const none = { conversations: 0, message_bodies: 0, identifiers: 0, visits: 0, media: 0, notes: 0 };
  if (e.erasedIds.length === 0) return none;
  const threads = await c.tx.db
    .selectFrom('conversation.conversation')
    .select('id')
    .where('contact_id', 'in', e.erasedIds)
    .orderBy('id')
    .forUpdate()
    .execute();
  if (threads.length === 0) return none;
  const ids = threads.map((t) => t.id);
  const bodies = await c.tx.db
    .updateTable('conversation.message_stub')
    .set({ body: null, provider_message_id: null })
    .where('conversation_id', 'in', ids)
    .where((eb) => eb.or([eb('body', 'is not', null), eb('provider_message_id', 'is not', null)]))
    .returning('id')
    .execute();
  // M15-S111: a file's name and the saved media go with the person; each stored file is deleted by a work item queued here
  // (a file cannot be removed inside this transaction). A file still being fetched finds no status and deletes itself.
  let media = 0;
  if (await mediaReady(c.tx)) {
    const cleared = await c.tx.db
      .updateTable('conversation.message_stub')
      .set({
        attachment_name: null,
        media_status: null,
        media_mime: null,
        media_bytes: null,
        media_key: null,
      })
      .where('conversation_id', 'in', ids)
      .where((eb) => eb.or([eb('attachment_name', 'is not', null), eb('media_status', 'is not', null)]))
      .returning('id')
      .execute();
    // every message that had a file or was fetching one (review 2027-01-01: reading the old key raced with a fetch marking
    // it stored): a file may exist before its key is written, and deleting a file that is not there is harmless
    for (const r of cleared) await enqueueMediaDelete(c.tx, c.registry, c.clock, r.id, c.actor.correlationId);
    media = cleared.length;
    // M15-IX group B (schema 115): the links a provider could still fetch those files through go now, and the staff uploads not
    // sent yet go with their files (the same media_delete item: their key is `conversation-media/<id>` too)
    if (await notesReady(c.tx)) {
      await deleteMediaLinksOf(
        c.tx,
        cleared.map((r) => mediaKeyOf(r.id)),
      );
      for (const id of await dropAttachmentsOf(c.tx, ids)) {
        await enqueueMediaDelete(c.tx, c.registry, c.clock, id, c.actor.correlationId);
        media += 1;
      }
    }
  }
  // M15-IX group B: staff's notes on the person's chats lose their text, and their mentions go
  const notes = (await notesReady(c.tx)) ? await clearNotesOf(c, ids) : 0;
  const gone = await c.tx.db
    .deleteFrom('conversation.conversation_identifier')
    .where('conversation_id', 'in', ids)
    .returning('conversation_id')
    .execute();
  // M16-06: the website visit joined to a thread (pages, URL values, click ids) goes with the person
  const visits = await c.tx.db
    .deleteFrom('conversation.conversation_visit')
    .where('conversation_id', 'in', ids)
    .returning('conversation_id')
    .execute();
  const rows = await c.tx.db
    .updateTable('conversation.conversation')
    .set((eb) => ({
      contact_id: null,
      // the Inquiry belonged to the erased Contact too; keeping it would let a later link to someone else attach
      // that Inquiry (and its anonymised attribution) to the new Contact's thread, defeating conversation_subject_mismatch
      inquiry_id: null,
      identity_state: 'detached' as const,
      version: eb('version', '+', 1),
      updated_at: c.clock.now(),
    }))
    .where('id', 'in', ids)
    .returning(['id', 'version'])
    .execute();
  for (const r of rows)
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'conversation',
      entityId: r.id,
      entityVersion: r.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  return {
    conversations: rows.length,
    message_bodies: bodies.length,
    identifiers: gone.length,
    visits: visits.length,
    media,
    notes,
  };
};

/** The ids of these Contacts' threads (M12-21: the erasure finds the WhatsApp senders linked to them). Ids only. */
export async function conversationIdsOfContacts(
  tx: TenantTx,
  contactIds: readonly string[],
): Promise<string[]> {
  if (contactIds.length === 0) return [];
  const rows = await tx.db
    .selectFrom('conversation.conversation')
    .select('id')
    .where('contact_id', 'in', [...contactIds])
    .execute();
  return rows.map((r) => r.id);
}

/** Which of these threads are live and belong to nobody among these Contacts (someone else's, or held for staff). */
export async function threadsOfOthers(
  tx: TenantTx,
  conversationIds: readonly string[],
  contactIds: readonly string[],
): Promise<Set<string>> {
  if (conversationIds.length === 0) return new Set();
  const rows = await tx.db
    .selectFrom('conversation.conversation')
    .select(['id', 'contact_id'])
    .where('id', 'in', [...conversationIds])
    .where('identity_state', '<>', 'detached')
    .execute();
  return new Set(
    rows.filter((r) => r.contact_id === null || !contactIds.includes(r.contact_id)).map((r) => r.id),
  );
}

/**
 * How many of the tenant's Conversations are open: a number only (M11-08, the suspension impact preview). The platform's
 * lifecycle command receives this through the composition root; it never reads this module's tables itself.
 */
export async function countOpenConversations(tx: TenantTx): Promise<number> {
  const r = await tx.db
    .selectFrom('conversation.conversation')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('status', '=', 'open')
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}
