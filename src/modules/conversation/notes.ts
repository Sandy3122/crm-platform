// Internal notes on a chat, with @mentions (M15-IX group B, IX-8; owner 2027-01-01 "a full Gallabox-style inbox"). Staff-only: a
// note is never sent to the customer and never goes near the send path. Every read and write here runs after notesReady (schema
// 115); the routes answer 503 below it.
//
// Rules:
//  * A note has its author's text (1-4000 characters, trimmed; staff's words about a customer, personal data like a message body):
//    never in the feed, an event, the audit, an error or a log. The audit rows hold ids and counts only.
//  * A note names people by their Membership id (`mention_ids`, at most 20; the composer picks them, nothing is read out of the
//    text). Each must be an active staff member who may see the chat's Location, asked of the one permission point; anyone else is
//    refused 400 `mention_cannot_view` on `mention_ids`, and nothing is written. The author naming themselves is dropped.
//  * Only its author edits or deletes a note (403 otherwise). Deleting clears the text and the note's mentions; the row stays.
//  * A chat of an erased person (detached) takes no new note (409 conversation_closed); a resolved chat does (notes are internal).
//  * A note changes no version of the chat and writes no feed entry (nothing a partner program acts on).
//  * The Mentions folder: the chats where the person has an unread mention (note_mention.read_at null). Reading the chat's notes
//    does not clear it; the person marks them read (POST .../mentions/read).
//  * Erasure (commands.ts, conversationErasureHook): the erased person's chats lose every note text and every mention.
import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import { type AssigneeCheck, type ConversationCtx, lockWithContact } from './commands.ts';

export const NOTE_MAX = 4000;
export const MENTIONS_MAX = 20;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters (other than line breaks and tabs) are what is refused
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export interface NoteRecord {
  id: string;
  conversationId: string;
  authorMembershipId: string;
  body: string;
  createdAt: Date;
  editedAt: Date | null;
  mentionIds: string[];
  /** the mentioned people who have not read it yet */
  unreadIds: string[];
}

/** A note's text: a string, trimmed, 1-4000 characters, no control characters other than line breaks and tabs. */
function checkBody(value: unknown): string {
  if (typeof value !== 'string') return bad('body', 'invalid');
  const v = value.trim();
  if (v.length === 0 || v.length > NOTE_MAX || CONTROL.test(v)) return bad('body', 'invalid');
  return v;
}

/** The people a note names: unique, at most 20, each an active staff member who may see the Location. */
async function checkMentions(
  tx: TenantTx,
  value: unknown,
  author: string,
  locationId: string,
  mayView: AssigneeCheck,
): Promise<string[]> {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MENTIONS_MAX) return bad('mention_ids', 'invalid');
  const ids = [...new Set(value)].filter((v) => v !== author);
  for (const id of ids) {
    if (typeof id !== 'string' || !isUuid(id)) return bad('mention_ids', 'mention_cannot_view');
    const m = await tx.db
      .selectFrom('iam.membership')
      .select('id')
      .where('id', '=', id)
      .where('status', '=', 'active')
      .where('kind', '=', 'staff')
      .executeTakeFirst();
    if (!m || !(await mayView(id, locationId))) return bad('mention_ids', 'mention_cannot_view');
  }
  return ids as string[];
}

async function noteAudit(
  c: ConversationCtx,
  action: string,
  conversationId: string,
  data: Record<string, string | number>,
): Promise<void> {
  await audit(c.tx, { ...c.actor, action, entityType: 'conversation', entityId: conversationId, data });
}

/** The live notes of a chat, oldest first (the thread's order), a page after `after` (a note id). */
export async function listNotes(
  tx: TenantTx,
  conversationId: string,
  q: { after?: string; limit: number },
): Promise<NoteRecord[]> {
  if (!isUuid(conversationId) || (q.after !== undefined && !isUuid(q.after))) return [];
  let query = tx.db
    .selectFrom('conversation.note')
    .select(['id', 'conversation_id', 'author_membership_id', 'body', 'created_at', 'edited_at'])
    .where('conversation_id', '=', conversationId)
    .where('deleted_at', 'is', null)
    .orderBy('created_at')
    .orderBy('id')
    .limit(q.limit);
  const after = q.after;
  if (after !== undefined)
    query = query.where(
      sql<boolean>`(created_at, id) > (select n.created_at, n.id from conversation.note n
                                        where n.id = ${after} and n.conversation_id = ${conversationId})`,
    );
  const rows = await query.execute();
  if (rows.length === 0) return [];
  const mentions = await tx.db
    .selectFrom('conversation.note_mention')
    .select(['note_id', 'membership_id', 'read_at'])
    .where(
      'note_id',
      'in',
      rows.map((r) => r.id),
    )
    .orderBy('membership_id')
    .execute();
  return rows.map((r) => {
    const own = mentions.filter((m) => m.note_id === r.id);
    return {
      id: r.id,
      conversationId: r.conversation_id,
      authorMembershipId: r.author_membership_id,
      body: r.body ?? '',
      createdAt: new Date(r.created_at),
      editedAt: r.edited_at ? new Date(r.edited_at) : null,
      mentionIds: own.map((m) => m.membership_id),
      unreadIds: own.filter((m) => m.read_at === null).map((m) => m.membership_id),
    };
  });
}

/**
 * Adds a note by `author` (a staff Membership) to the chat, with its mentions, in the caller's transaction. The chat is locked
 * with its Contact (a running erasure blocks it; an erased person's chat takes no note). Answers the note's id.
 */
export async function createNote(
  c: ConversationCtx,
  conversationId: string,
  author: string,
  input: { body: unknown; mentionIds?: unknown },
  mayView: AssigneeCheck,
): Promise<string> {
  const body = checkBody(input.body);
  const cur = await lockWithContact(c, conversationId);
  if (cur.identity_state === 'detached') throw new ProblemError('conversation_closed');
  const mentioned = await checkMentions(c.tx, input.mentionIds, author, cur.location_id, mayView);
  const now = c.clock.now();
  const note = await c.tx.db
    .insertInto('conversation.note')
    .values({ conversation_id: cur.id, author_membership_id: author, body, created_at: now })
    .returning('id')
    .executeTakeFirstOrThrow();
  if (mentioned.length > 0)
    await c.tx.db
      .insertInto('conversation.note_mention')
      .values(
        mentioned.map((m) => ({
          note_id: note.id,
          membership_id: m,
          conversation_id: cur.id,
          created_at: now,
        })),
      )
      .execute();
  await noteAudit(c, 'conversation.note_added', cur.id, { note_id: note.id, mentions: mentioned.length });
  return note.id;
}

/** A live note of this chat, locked; another chat's, another business's, a deleted or unknown one is not_found. */
async function ownNote(c: ConversationCtx, conversationId: string, noteId: string, author: string) {
  if (!isUuid(noteId)) throw new ProblemError('not_found');
  const n = await c.tx.db
    .selectFrom('conversation.note')
    .select(['id', 'author_membership_id'])
    .where('id', '=', noteId)
    .where('conversation_id', '=', conversationId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst();
  if (!n) throw new ProblemError('not_found');
  // a note is its author's: nobody else edits or deletes it
  if (n.author_membership_id !== author) throw new ProblemError('forbidden');
  return n;
}

/** New text for the author's own note (its mentions stay). */
export async function editNote(
  c: ConversationCtx,
  conversationId: string,
  noteId: string,
  author: string,
  input: { body: unknown },
): Promise<void> {
  const body = checkBody(input.body);
  const cur = await lockWithContact(c, conversationId);
  if (cur.identity_state === 'detached') throw new ProblemError('conversation_closed');
  const n = await ownNote(c, cur.id, noteId, author);
  await c.tx.db
    .updateTable('conversation.note')
    .set({ body, edited_at: c.clock.now() })
    .where('id', '=', n.id)
    .execute();
  await noteAudit(c, 'conversation.note_edited', cur.id, { note_id: n.id });
}

/** The author deletes their note: the text and its mentions go; the row stays, marked deleted. */
export async function deleteNote(
  c: ConversationCtx,
  conversationId: string,
  noteId: string,
  author: string,
): Promise<void> {
  const cur = await lockWithContact(c, conversationId);
  const n = await ownNote(c, cur.id, noteId, author);
  await c.tx.db.deleteFrom('conversation.note_mention').where('note_id', '=', n.id).execute();
  await c.tx.db
    .updateTable('conversation.note')
    .set({ body: null, deleted_at: c.clock.now() })
    .where('id', '=', n.id)
    .execute();
  await noteAudit(c, 'conversation.note_deleted', cur.id, { note_id: n.id });
}

/** This person's unread mentions on the chat are read now. Answers how many. */
export async function markMentionsRead(
  tx: TenantTx,
  clock: Clock,
  conversationId: string,
  membershipId: string,
): Promise<number> {
  if (!isUuid(conversationId) || !isUuid(membershipId)) return 0;
  const r = await tx.db
    .updateTable('conversation.note_mention')
    .set({ read_at: clock.now() })
    .where('conversation_id', '=', conversationId)
    .where('membership_id', '=', membershipId)
    .where('read_at', 'is', null)
    .returning('note_id')
    .execute();
  return r.length;
}

/** Which of these chats have an unread mention of this person (a list row's flag). */
export async function mentionedIn(tx: TenantTx, membershipId: string, ids: string[]): Promise<Set<string>> {
  const list = ids.filter(isUuid);
  if (list.length === 0 || !isUuid(membershipId)) return new Set();
  const rows = await tx.db
    .selectFrom('conversation.note_mention')
    .select('conversation_id')
    .distinct()
    .where('membership_id', '=', membershipId)
    .where('read_at', 'is', null)
    .where('conversation_id', 'in', list)
    .execute();
  return new Set(rows.map((r) => r.conversation_id));
}

/** The SQL condition of the Mentions folder on `conversation.conversation` (alias `c`): an unread mention of this person. */
export const unreadMentionOf = (membershipId: string) =>
  sql<boolean>`exists (select 1 from conversation.note_mention nm
                         where nm.conversation_id = c.id and nm.membership_id = ${membershipId}
                           and nm.read_at is null)`;

/** PADR-039: a person whose Membership ends keeps no mentions (run in the removal's transaction). */
export async function dropMentionsOf(tx: TenantTx, membershipId: string): Promise<void> {
  if (!isUuid(membershipId)) return;
  await tx.db.deleteFrom('conversation.note_mention').where('membership_id', '=', membershipId).execute();
}
