// The Conversation module's entity types in the tenant export (M11-11, M12-04; PADR-030): threads, the messages on them,
// the advert each one came from and the website visit joined to it (M16-06). The provider's message ids do not go out. Pictures and voice notes were never downloaded,
// so there is no file to export: their message goes out without a text.
import { sql } from '../../platform/db/index.ts';
import { type ExportSource, tableSource } from '../../platform/export/index.ts';
import { threadOwners } from '../../platform/messaging/export-threads.ts';
import {
  type LoadCtx,
  type OwnersOf,
  type RestoreSink,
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
    columns: ['id', 'conversation_id', 'direction', 'body', 'sent_at', 'created_at', 'attempt_id'],
  }),
];

const src = (entity: string) => sourceOf(conversationExportSources, entity);
const THREAD = 'conversation.conversation';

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

export const conversationRestoreSinks: readonly RestoreSink[] = [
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
        })),
        ctx,
      );
    },
  },
];
