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
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import type {
  ConversationChannel,
  ConversationIdentityState,
  ConversationStatus,
  MessageDirection,
  SourceCategory,
} from '../../platform/db/schema.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid, uuidv7 } from '../../platform/ids.ts';
import { type ContactCtx, type ErasureHook, lockContactShared, type MergeMover } from '../contact/index.ts';

/** Same shape as the Contact module's context, so one transaction context serves both modules' commands. */
export type ConversationCtx = ContactCtx;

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
const IDENTIFIER_MAX = 500;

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

interface Row {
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
}

const toMessage = (r: MessageRow): MessageStubRecord => ({
  id: r.id,
  conversationId: r.conversation_id,
  direction: r.direction,
  body: r.body,
  providerMessageId: r.provider_message_id,
  sentAt: new Date(r.sent_at),
  createdAt: new Date(r.created_at),
});

/** Feed entry (ids and version) and audit row (ids, codes and counts) for one change. No business event in M1. */
async function log(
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

/** An Inquiry of this Contact, locked FOR SHARE against a merge moving it; another Contact's: 422. */
async function lockInquiryOf(
  c: ConversationCtx,
  inquiryId: string,
  contactId: string | null,
): Promise<string> {
  const inq = isUuid(inquiryId)
    ? await c.tx.db
        .selectFrom('inquiry.inquiry')
        .select(['id', 'contact_id'])
        .where('id', '=', inquiryId)
        .forShare()
        .executeTakeFirst()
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
  flaggedForStaff?: boolean;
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
  const inquiryId =
    input.inquiryId === undefined || input.inquiryId === null
      ? null
      : await lockInquiryOf(c, input.inquiryId, contact?.id ?? null);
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
      })
      .execute();
  await log(c, 'conversation.created', id, 1, 'created', {
    channel: input.channel,
    identity_state: contact ? 'resolved' : 'held_for_staff',
  });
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
async function lockWithContact(c: ConversationCtx, id: string, expectedVersion?: number): Promise<Row> {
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
  if (input.inquiryId === null) inquiryId = null;
  else if (input.inquiryId !== undefined) inquiryId = await lockInquiryOf(c, input.inquiryId, contactId);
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
  await log(c, 'conversation.updated', cur.id, version, 'updated', relinked ? { linked: 1 } : {});
  return (await getConversation(c.tx, cur.id)) as ConversationRecord;
}

/**
 * Assigns the thread to a staff member, or clears it (null), under the caller's expected version (M4-08). The
 * Membership must be an active one of this tenant: another tenant's and an unknown one answer the same not_found.
 */
export async function assignConversation(
  c: ConversationCtx,
  id: string,
  membershipId: string | null,
  expectedVersion: number,
): Promise<ConversationRecord> {
  if (membershipId !== null) {
    const ok = isUuid(membershipId)
      ? await c.tx.db
          .selectFrom('iam.membership')
          .select('id')
          .where('id', '=', membershipId)
          .where('status', '=', 'active')
          .executeTakeFirst()
      : undefined;
    if (!ok) throw new ProblemError('not_found');
  }
  const cur = await lockWithContact(c, id, expectedVersion);
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ assignee_membership_id: membershipId, version, updated_at: c.clock.now() })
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

/**
 * The row, the thread's new version, its feed entry and its audit row (ids and the direction, never the body). With
 * `skipDuplicate` a provider id already stored in the tenant writes nothing and answers undefined (no failed statement,
 * so the caller's transaction stays usable); without it the same id is a stable 400.
 */
async function insertMessage(
  c: ConversationCtx,
  cur: Row,
  m: ReturnType<typeof checkMessage>,
  skipDuplicate: boolean,
): Promise<MessageStubRecord | undefined> {
  const messageId = uuidv7();
  const values = {
    id: messageId,
    conversation_id: cur.id,
    direction: m.direction,
    body: m.body,
    provider_message_id: m.providerId,
    sent_at: m.sentAt,
  };
  if (skipDuplicate) {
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
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ version, updated_at: c.clock.now() })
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
    data: { version, message_id: messageId, direction: m.direction },
  });
  const row = await c.tx.db
    .selectFrom('conversation.message_stub')
    .selectAll()
    .where('id', '=', messageId)
    .executeTakeFirstOrThrow();
  return toMessage(row as MessageRow);
}

/**
 * Logs one message on a thread: a manual entry, or a staff reply the route has handed to the send path (M4-08). The
 * thread is locked with its Contact (so a running erasure blocks it, and an erased Contact's thread takes no new
 * body). A closed or detached thread is refused (409 conversation_closed). The audit row holds ids and the direction,
 * never the body.
 */
export async function recordMessageStub(
  c: ConversationCtx,
  id: string,
  input: RecordMessageInput,
): Promise<MessageStubRecord> {
  const m = checkMessage(c, input);
  const cur = await lockWithContact(c, id);
  // a detached thread belongs to an erased person: it takes no new body
  if (cur.status === 'closed' || cur.identity_state === 'detached')
    throw new ProblemError('conversation_closed');
  return (await insertMessage(c, cur, m, false)) as MessageStubRecord;
}

/** The longest prefix of a text within the body limit that does not end inside a surrogate pair. */
function withinBodyLimit(text: string): string {
  if (text.length <= BODY_MAX) return text;
  const cut = text.slice(0, BODY_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export interface InboundMessageInput {
  body: string | null;
  providerMessageId: string;
  sentAt: Date;
}

/**
 * The inbox processor's history write (M4-08, through the inbound identity port): one inbound message on its thread,
 * inside the processing transaction. It never poisons the entry for something the patient did:
 *  * a provider id already stored adds nothing (a retried entry);
 *  * a resolved (closed) thread still gets the message: the patient wrote, staff must see it (the thread stays closed;
 *    reopening is the staff's choice);
 *  * a thread detached by an erasure takes no body and no row (the erased person's thread is not written to);
 *  * a text over the body limit is cut at the limit; a provider id over its limit is not kept.
 * Another tenant's thread or an unknown one is refused (not_found): RLS hides it, and nothing is written.
 */
export async function recordInboundMessage(
  c: ConversationCtx,
  id: string,
  input: InboundMessageInput,
): Promise<MessageStubRecord | undefined> {
  const providerId =
    typeof input.providerMessageId === 'string' &&
    input.providerMessageId.length > 0 &&
    input.providerMessageId.length <= PROVIDER_ID_MAX
      ? input.providerMessageId
      : null;
  const m = checkMessage(c, {
    direction: 'inbound',
    body: typeof input.body === 'string' ? withinBodyLimit(input.body) : null,
    providerMessageId: providerId,
    sentAt: input.sentAt,
  });
  const cur = await lockWithContact(c, id);
  if (cur.identity_state === 'detached') return undefined;
  return insertMessage(c, cur, m, true);
}

export interface MessageQuery {
  /** cursor: the last message of the previous page */
  after?: { sentAt: Date; id: string };
  limit: number;
  /** default `oldest` (time order); `newest` pages backwards from the latest message (M4-08 inbox) */
  order?: 'oldest' | 'newest';
}

/** A page of a thread's messages by time (sent_at, then id). Never filtered or searched on the body. */
export async function listMessages(
  tx: TenantTx,
  conversationId: string,
  q: MessageQuery,
): Promise<MessageStubRecord[]> {
  if (!isUuid(conversationId)) return [];
  const dir = q.order === 'newest' ? 'desc' : 'asc';
  const cmp = q.order === 'newest' ? '<' : '>';
  let query = tx.db
    .selectFrom('conversation.message_stub')
    .selectAll()
    .where('conversation_id', '=', conversationId)
    .orderBy('sent_at', dir)
    .orderBy('id', dir)
    .limit(q.limit);
  const after = q.after;
  if (after) {
    if (!isUuid(after.id)) return [];
    query = query.where((eb) =>
      eb.or([
        eb('sent_at', cmp, after.sentAt),
        eb.and([eb('sent_at', '=', after.sentAt), eb('id', cmp, after.id)]),
      ]),
    );
  }
  return (await query.execute()).map((r) => toMessage(r as MessageRow));
}

export interface LastMessage {
  direction: MessageDirection;
  sentAt: Date;
}

/** The latest message of each thread (one query for a page of threads); a thread with none is absent. */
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
    .select(['conversation_id', 'direction', 'sent_at'])
    .where('conversation_id', 'in', ids)
    .orderBy('conversation_id')
    .orderBy('sent_at', 'desc')
    .orderBy('id', 'desc')
    .execute();
  for (const r of rows) out.set(r.conversation_id, { direction: r.direction, sentAt: new Date(r.sent_at) });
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
  /** M4-08 inbox filters: the assignee (a Membership id), unassigned only, and "last message inbound, thread open" */
  assigneeMembershipId?: string;
  unassigned?: boolean;
  needsReply?: boolean;
}

/**
 * A page of threads in id order, filtered by ids and codes only. Holds are not applied here: the caller leaves out a
 * held Contact's threads for a viewer without retention_hold.view (the route does, with the viewer's grants).
 */
export async function listConversations(tx: TenantTx, q: ConversationQuery): Promise<ConversationRecord[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  for (const v of [q.after, q.contactId]) if (v !== undefined && !isUuid(v)) return [];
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
  if (q.unassigned) query = query.where('assignee_membership_id', 'is', null);
  if (q.needsReply)
    query = query
      .where('status', '=', 'open')
      .where(
        (eb) =>
          eb
            .selectFrom('conversation.message_stub as m')
            .select('m.direction')
            .whereRef('m.conversation_id', '=', 'conversation.conversation.id')
            .orderBy('m.sent_at', 'desc')
            .orderBy('m.id', 'desc')
            .limit(1),
        '=',
        'inbound',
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
 * The Conversation module's part of an erasure (runs as crm_app inside eraseContact, which holds the Contacts
 * locked). The erased Contacts' threads STAY (amendment E: the thread is the clinic's record) but lose everything
 * personal: message bodies and provider ids are nulled, the identifier rows are deleted, and the thread is detached
 * (contact_id null, identity_state 'detached'). Channel, status, Location, first-touch codes, direction and sent_at
 * stay. A second run finds nothing (the threads no longer name the erased ids). Restore never re-links and never
 * brings bodies back.
 */
export const conversationErasureHook: ErasureHook = async (c, e) => {
  const none = { conversations: 0, message_bodies: 0, identifiers: 0 };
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
  const gone = await c.tx.db
    .deleteFrom('conversation.conversation_identifier')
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
  return { conversations: rows.length, message_bodies: bodies.length, identifiers: gone.length };
};
