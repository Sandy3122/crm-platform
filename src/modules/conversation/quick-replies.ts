// Quick replies (M15-IX group B, IX-9): the business's canned texts, set up in Settings and put into the composer with "/" and
// their shortcut. Plain text: the platform has no text-variable helper for free text (template variables are the template's own,
// filled by the send path from the template registry), so `{{first_name}}` is sent as typed. Inserting one only fills the
// composer: sending still goes through the one send path, with its 24-hour window and template rules.
//
// Rules: a shortcut is lowercase letters, digits, "-" and "_" (1-32, starting with a letter or digit), unique per business and
// Location (400 `already_used`); a reply is for every Location (location_id null) or one Location of the business (another
// business's or an unknown Location is 404). Texts are business configuration, never logged; the audit holds ids only. Every read
// and write runs after notesReady (schema 115).
import { audit } from '../../platform/audit/index.ts';
import type { TenantTx } from '../../platform/db/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import type { ConversationCtx } from './commands.ts';

export const QUICK_REPLY_MAX = 4096;
/** at most this many quick replies per business (a composer menu, not a library) */
export const QUICK_REPLIES_MAX = 500;
const SHORTCUT = /^[a-z0-9][a-z0-9_-]{0,31}$/;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters (other than line breaks and tabs) are what is refused
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};
const isUnique = (e: unknown) => (e as { code?: string }).code === '23505';

export interface QuickReplyRecord {
  id: string;
  locationId: string | null;
  shortcut: string;
  body: string;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

const toRecord = (r: {
  id: string;
  location_id: string | null;
  shortcut: string;
  body: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}): QuickReplyRecord => ({
  id: r.id,
  locationId: r.location_id,
  shortcut: r.shortcut,
  body: r.body,
  version: r.version,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

function checkShortcut(v: unknown): string {
  if (typeof v !== 'string') return bad('shortcut', 'invalid');
  const s = v.trim().toLowerCase();
  if (!SHORTCUT.test(s)) return bad('shortcut', 'invalid');
  return s;
}

function checkBody(v: unknown): string {
  if (typeof v !== 'string') return bad('body', 'invalid');
  if (v.trim().length === 0 || v.length > QUICK_REPLY_MAX || CONTROL.test(v)) return bad('body', 'invalid');
  return v;
}

/** A Location of this business (RLS), or 404 like an unknown one. */
async function checkLocation(tx: TenantTx, v: unknown): Promise<string | null> {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !isUuid(v)) throw new ProblemError('not_found');
  const l = await tx.db.selectFrom('platform.location').select('id').where('id', '=', v).executeTakeFirst();
  if (!l) throw new ProblemError('not_found');
  return l.id;
}

/** The business's quick replies for these Locations (and the ones for every Location), by shortcut. */
export async function listQuickReplies(
  tx: TenantTx,
  locations: 'all' | readonly string[],
): Promise<QuickReplyRecord[]> {
  let q = tx.db
    .selectFrom('conversation.quick_reply')
    .select(['id', 'location_id', 'shortcut', 'body', 'version', 'created_at', 'updated_at'])
    .orderBy('shortcut')
    .orderBy('id')
    .limit(QUICK_REPLIES_MAX);
  if (locations !== 'all') {
    const ids = locations.filter(isUuid);
    q = q.where((eb) =>
      ids.length === 0
        ? eb('location_id', 'is', null)
        : eb.or([eb('location_id', 'is', null), eb('location_id', 'in', ids)]),
    );
  }
  return (await q.execute()).map(toRecord);
}

async function replyOrNotFound(tx: TenantTx, id: string) {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const r = await tx.db
    .selectFrom('conversation.quick_reply')
    .select(['id', 'location_id', 'shortcut', 'body', 'version', 'created_at', 'updated_at'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  if (!r) throw new ProblemError('not_found');
  return r;
}

export async function createQuickReply(
  c: ConversationCtx,
  input: { shortcut: unknown; body: unknown; locationId?: unknown },
  createdBy: string | null,
): Promise<QuickReplyRecord> {
  const shortcut = checkShortcut(input.shortcut);
  const body = checkBody(input.body);
  const locationId = await checkLocation(c.tx, input.locationId);
  const count = await c.tx.db
    .selectFrom('conversation.quick_reply')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirst();
  if (Number(count?.n ?? 0) >= QUICK_REPLIES_MAX) bad('shortcut', 'too_many');
  const now = c.clock.now();
  try {
    const r = await c.tx.db
      .insertInto('conversation.quick_reply')
      .values({
        shortcut,
        body,
        location_id: locationId,
        created_by: createdBy,
        created_at: now,
        updated_at: now,
      })
      .returning(['id', 'location_id', 'shortcut', 'body', 'version', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();
    await audit(c.tx, {
      ...c.actor,
      action: 'inbox.quick_reply_created',
      entityType: 'quick_reply',
      entityId: r.id,
      data: {},
    });
    return toRecord(r);
  } catch (e) {
    if (isUnique(e)) return bad('shortcut', 'already_used');
    throw e;
  }
}

/** A new shortcut, text or Location (only what the body names). */
export async function updateQuickReply(
  c: ConversationCtx,
  id: string,
  input: { shortcut?: unknown; body?: unknown; locationId?: unknown },
): Promise<QuickReplyRecord> {
  const cur = await replyOrNotFound(c.tx, id);
  const shortcut = input.shortcut === undefined ? undefined : checkShortcut(input.shortcut);
  const body = input.body === undefined ? undefined : checkBody(input.body);
  const locationId = input.locationId === undefined ? undefined : await checkLocation(c.tx, input.locationId);
  try {
    const r = await c.tx.db
      .updateTable('conversation.quick_reply')
      .set({
        ...(shortcut !== undefined ? { shortcut } : {}),
        ...(body !== undefined ? { body } : {}),
        ...(locationId !== undefined ? { location_id: locationId } : {}),
        version: cur.version + 1,
        updated_at: c.clock.now(),
      })
      .where('id', '=', cur.id)
      .returning(['id', 'location_id', 'shortcut', 'body', 'version', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();
    await audit(c.tx, {
      ...c.actor,
      action: 'inbox.quick_reply_changed',
      entityType: 'quick_reply',
      entityId: cur.id,
      data: { version: r.version },
    });
    return toRecord(r);
  } catch (e) {
    if (isUnique(e)) return bad('shortcut', 'already_used');
    throw e;
  }
}

export async function deleteQuickReply(c: ConversationCtx, id: string): Promise<void> {
  const cur = await replyOrNotFound(c.tx, id);
  await c.tx.db.deleteFrom('conversation.quick_reply').where('id', '=', cur.id).execute();
  await audit(c.tx, {
    ...c.actor,
    action: 'inbox.quick_reply_deleted',
    entityType: 'quick_reply',
    entityId: cur.id,
    data: {},
  });
}
