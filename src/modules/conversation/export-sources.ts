// The Conversation module's entity types in the tenant export (M11-11, M12-04; PADR-030): threads, the messages on them,
// the advert each one came from and the website visit joined to it (M16-06). The provider's message ids do not go out. Pictures and voice notes were never downloaded,
// so there is no file to export: their message goes out without a text.
// M15-IX group B (format 19): staff's internal notes, whom they mentioned, and the quick replies; group C: the "Sent by AI" mark
// of a message. A staff upload not sent yet and the links a provider fetches files through stay out (NOT_CLINIC_RECORDS).
import { sql } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { threadOwners } from '../../platform/messaging/export-threads.ts';
import {
  changedSince,
  keepingOut,
  type LoadCtx,
  type OwnersOf,
  type RestoreSink,
  ROLE_RESTORED_ACTION,
  sourceOf,
  tableSink,
} from '../../platform/restore/index.ts';

export const conversationExportSources: readonly ExportSource[] = [
  tableSource({
    entity: 'conversations',
    table: 'conversation.conversation',
    columns: [
      'id',
      'channel',
      'contact_id',
      'identity_state',
      'location_id',
      'inquiry_id',
      'first_touch',
      'flagged_for_staff',
      'status',
      'assignee_membership_id',
      'version',
      'created_at',
      'updated_at',
    ],
  }),
  tableSource({
    entity: 'conversation_identifiers',
    table: 'conversation.conversation_identifier',
    columns: [
      'conversation_id',
      'ctwa_clid',
      'meta_lead_id',
      'wa_source_url',
      'wa_headline',
      'raw_source_value',
      // M16-06a (format 12): the click time, the ad id and the ad type; an older export loads them as null (the click id then
      // ages from the thread's start)
      'clicked_at',
      'wa_ad_id',
      'wa_ad_type',
    ],
    key: [{ column: 'conversation_id', type: 'uuid' }],
  }),
  // M16-06a (format 12): the website visit joined to a thread, its click ids apart with their click time
  tableSource({
    entity: 'conversation_visits',
    table: 'conversation.conversation_visit',
    columns: ['conversation_id', 'visit', 'click_ids', 'clicked_at', 'joined_at'],
    key: [{ column: 'conversation_id', type: 'uuid' }],
  }),
  tableSource({
    entity: 'messages',
    table: 'conversation.message_stub',
    // M15-IX group C (format 19): `sent_by_ai`; an older export loads its messages unmarked
    columns: [
      'id',
      'conversation_id',
      'direction',
      'body',
      'sent_at',
      'created_at',
      'attempt_id',
      'sent_by_ai',
    ],
  }),
  // M15-IX group B (format 19): a note's text is staff's words about a customer, like a message body: in the export, never in a
  // log, the feed or the audit. A deleted note goes out as it is in the table (no text, marked deleted)
  tableSource({
    entity: 'conversation_notes',
    table: 'conversation.note',
    columns: [
      'id',
      'conversation_id',
      'author_membership_id',
      'body',
      'created_at',
      'edited_at',
      'deleted_at',
    ],
  }),
  tableSource({
    entity: 'conversation_note_mentions',
    table: 'conversation.note_mention',
    columns: ['note_id', 'membership_id', 'conversation_id', 'created_at', 'read_at'],
    key: [
      { column: 'note_id', type: 'uuid' },
      { column: 'membership_id', type: 'uuid' },
    ],
  }),
  tableSource({
    entity: 'quick_replies',
    table: 'conversation.quick_reply',
    columns: ['id', 'location_id', 'shortcut', 'body', 'created_by', 'version', 'created_at', 'updated_at'],
  }),
];

const src = (entity: string) => sourceOf(conversationExportSources, entity);
const THREAD = 'conversation.conversation';
const MEMBERSHIP = 'iam.membership';
/** never onto a thread an erasure emptied (its notes lost their text and their mentions with the person) */
const threadNotEmptied = sql<boolean>`exists (select 1 from conversation.conversation p
  where p.id = r.conversation_id and p.identity_state <> 'detached')`;

/** The earlier of two exported times: a message written before an erasure and stored after it is an old one. */
const earlier = (a: unknown, b: unknown): unknown =>
  new Date(String(a)).getTime() < new Date(String(b)).getTime() ? a : b;

const ownersByThread =
  (column: string) =>
  (exportRows: LoadCtx['exportRows']): OwnersOf => {
    const ownersOf = threadOwners(exportRows);
    return (row) => {
      const { createdAt, ...o } = ownersOf(row[column]);
      return { ...o, at: row.sent_at === undefined ? createdAt : earlier(row.sent_at, row.created_at) };
    };
  };

/**
 * Threads as shared units (M11-13). Restoring one sends nothing, changes no delivery status and queues no outbound work. A
 * thread of an erased Contact is skipped; on a move the source's assignee Membership is not carried.
 */
const threads = tableSink(src('conversations'), {
  stage: 5,
  erasedRefs: ['contact_id'],
  requires: [
    { column: 'contact_id', table: 'contact.contact' },
    { column: 'location_id', table: 'platform.location' },
    { column: 'inquiry_id', table: 'inquiry.inquiry' },
  ],
  clearOnMove: ['assignee_membership_id'],
  feed: 'conversation',
});

/** The messages, after the threads and the send attempts. Nothing is sent or queued, and no thread is changed. */
const messages = tableSink(src('messages'), {
  stage: 8,
  // same provider id: it is the same message
  skipAnyConflict: true,
  requires: [{ column: 'conversation_id', table: THREAD }],
});

/** Whose a note or a mention is: its thread's, at the time it was written (a note written after an erasure is a new one). */
const ownersByOwnTime = (exportRows: LoadCtx['exportRows']): OwnersOf => {
  const ownersOf = threadOwners(exportRows);
  return (row) => {
    const { createdAt, ...o } = ownersOf(row.conversation_id);
    return { ...o, at: row.created_at ?? createdAt };
  };
};

/**
 * M15-IX group B: staff's notes. They name their author (never empty), so they load in an in-place restore only: on a move the
 * people are invited again and the old clinic's notes stay behind, as saved views do. A note that is live wins (its edit or its
 * deletion since the export stays), and never onto a thread an erasure emptied.
 */
const notes = tableSink(src('conversation_notes'), {
  stage: 6,
  inPlaceOnly: true,
  requires: [
    { column: 'conversation_id', table: THREAD },
    { column: 'author_membership_id', table: MEMBERSHIP },
  ],
  where: threadNotEmptied,
});

/**
 * Who a note named. Only onto a note that is live now (deleting a note takes its mentions away) and for a person whose
 * Membership is active (a Membership that ends keeps no mentions, PADR-039). In place only, as the notes. `mentionSink` also
 * keeps out the mentions of a person whose Membership changed after the export (see there).
 */
const mentionWriter = tableSink(src('conversation_note_mentions'), {
  stage: 7,
  inPlaceOnly: true,
  requires: [
    { column: 'note_id', table: 'conversation.note' },
    { column: 'membership_id', table: MEMBERSHIP },
    { column: 'conversation_id', table: THREAD },
  ],
  where: sql<boolean>`${threadNotEmptied}
    and exists (select 1 from conversation.note n where n.id = r.note_id and n.deleted_at is null)
    and exists (select 1 from iam.membership m where m.id = r.membership_id and m.status = 'active')`,
});

/**
 * Isolation review L2, L3: an active Membership now can still have been removed and reactivated after the export (the removal
 * dropped its mentions), or had its access narrowed. An audit row about the Membership that the export does not hold says
 * something changed since, so its mentions stay out, the way role assignments do (time-free: by audit id, no clock compared).
 */
function mentionSink(): RestoreSink {
  const source = src('conversation_note_mentions');
  return keepingOut({ ...mentionWriter, owners: ownersByOwnTime }, source, {
    async keepOut(tx, rows, ctx) {
      // the role given back earlier in this same run (stage 1) is the restore's own row, not a change of the business
      const changed = await changedSince(
        tx,
        ctx,
        'membership',
        rows.map((r) => String(r.membership_id)),
        undefined,
        [ROLE_RESTORED_ACTION],
      );
      return (r) => changed.has(String(r.membership_id));
    },
  });
}

/**
 * M15-IX group B: the quick replies, set-up with a natural key (a shortcut per Location): one the business has under the same
 * shortcut now wins. A reply deleted since the export stays deleted. On a move the maker is not carried.
 */
function quickReplySink(): RestoreSink {
  const source = src('quick_replies');
  return keepingOut(
    tableSink(source, {
      stage: 1,
      skipAnyConflict: true,
      requires: [
        { column: 'location_id', table: 'platform.location' },
        { column: 'created_by', table: MEMBERSHIP },
      ],
      clearOnMove: ['created_by'],
    }),
    source,
    {
      async keepOut(tx, rows, ctx) {
        const deleted = await changedSince(
          tx,
          ctx,
          'quick_reply',
          rows.map((r) => String(r.id)),
          'inbox.quick_reply_deleted',
        );
        return (r) => deleted.has(String(r.id));
      },
    },
  );
}

export const conversationRestoreSinks: readonly RestoreSink[] = [
  { ...notes, owners: ownersByOwnTime },
  mentionSink(),
  quickReplySink(),
  {
    ...threads,
    owners: ownersByThread('id'),
    // an export before format 3 does not hold where the thread came from
    load: (tx, rows, ctx) =>
      threads.load(
        tx,
        rows.map((r) => ({ ...r, first_touch: r.first_touch ?? {} })),
        ctx,
      ),
  },
  {
    ...tableSink(src('conversation_identifiers'), {
      stage: 6,
      // never back onto a thread an erasure emptied
      where: sql<boolean>`exists (select 1 from conversation.conversation p
        where p.id = r.conversation_id and p.identity_state <> 'detached')`,
    }),
    owners: ownersByThread('conversation_id'),
  },
  {
    // M16-06a: after the threads, never onto a thread an erasure emptied. Nothing is joined, filled on a Lead or sent
    ...tableSink(src('conversation_visits'), {
      stage: 6,
      where: sql<boolean>`exists (select 1 from conversation.conversation p
        where p.id = r.conversation_id and p.identity_state <> 'detached')`,
    }),
    owners: ownersByThread('conversation_id'),
  },
  {
    ...messages,
    owners: ownersByThread('conversation_id'),
    async load(tx, rows, ctx) {
      const now = await sql<{ emptied: string[]; attempts: string[] }>`
        select coalesce((select array_agg(c.id::text) from conversation.conversation c
                          where c.identity_state = 'detached'
                            and c.id = any(${rows.map((r) => r.conversation_id)}::uuid[])), '{}') as emptied,
               coalesce((select array_agg(a.id::text) from inbound.message_attempt a
                          where a.id = any(${rows.flatMap((r) => r.attempt_id ?? [])}::uuid[])), '{}') as attempts`.execute(
        tx.db,
      );
      const emptied = new Set(now.rows[0]?.emptied);
      const attempts = new Set(now.rows[0]?.attempts);
      return messages.load(
        tx,
        rows.map((r) => ({
          ...r,
          body: emptied.has(String(r.conversation_id)) ? null : r.body,
          attempt_id: attempts.has(String(r.attempt_id)) ? r.attempt_id : null,
          // an export before format 19 does not hold the mark
          sent_by_ai: r.sent_by_ai ?? false,
        })),
        ctx,
      );
    },
  },
];
