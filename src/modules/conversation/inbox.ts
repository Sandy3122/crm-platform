// The staff inbox's assignment features (M15-IX group A; owner decisions 2027-01-01, PADR-109 being drafted), like the Gallabox
// inbox: teams a chat can be given to, a person's pinned chats, the business's chat tags, the last message's preview and the
// folder counts. Every read and write here runs after inboxReady (schema 114); the routes answer 503 below it.
//
// Rules:
//  * A team has a name (business configuration, 1-60 characters, unique per business without regard to case) and members:
//    active staff Memberships of the business (an operator never owns work, as for a person). Another business's team, member
//    or tag is unknown (RLS), so it answers like an unknown one (404).
//  * Giving a chat to a team: the team must have a member who may see the chat's Location (asked of the one permission point
//    through `mayView`); with a person too, the person must be a member of that team and may see the Location. Without a
//    person, the chat's person is cleared: it waits in the team.
//  * A pin is a person's own: it changes no version and writes no feed entry or audit row (nothing the business shares).
//  * Chat tags: a closed list per business (created, renamed, retired; never deleted); a retired tag cannot be added, and a chat
//    that carries it keeps it. Adding or removing one is idempotent and gives the chat a new version (a feed entry, ids only).
//  * The preview (PADR-109 reverses the M4-08 rule "a row never carries message text"): read live from the newest message row
//    by arrival (the index message_stub (tenant_id, conversation_id, created_at, id)); nothing is copied. A message that is not
//    text is its kind ("photo", "voice", "file", ...), never a file's name. The business switches it off with the tenant
//    parameter `inbox.message_preview` (on by default); off, no preview at all is sent. Its text goes to everyone who may see
//    the chat in a list (owner, 2027-01-01); the route audits a page that carries it (ids and a count).
//  * Counts: the chats the person may see (their `conversations.view` Locations; a held Contact's chats are left out unless the
//    person holds `retention_hold.view` for the whole business), each capped at COUNT_CAP. "Mentions" (M15-IX group B, schema
//    115): the chats with an unread mention of the person in a note; 0 below schema 115 and for a service client.

import { audit } from '../../platform/audit/index.ts';
import type { Clock } from '../../platform/clock/index.ts';
import { sql, type TenantTx } from '../../platform/db/index.ts';
import type { MessageContentKind } from '../../platform/db/schema.ts';
import { recordChange } from '../../platform/feed/index.ts';
import { ProblemError } from '../../platform/http/problems.ts';
import { isUuid } from '../../platform/ids.ts';
import {
  currentParameter,
  ParameterCatalogue,
  type ParameterTemplate,
  type ParameterVersion,
  setParameter,
} from '../../platform/parameters/index.ts';
import {
  type AssigneeCheck,
  type ConversationCtx,
  type ConversationRecord,
  getConversation,
  lockWithContact,
  log,
} from './commands.ts';
import { mediaReady } from './media.ts';
import { dropMentionsOf, unreadMentionOf } from './notes.ts';
import { inboxReady, notesReady } from './ready.ts';

const bad = (field: string, code: string): never => {
  throw new ProblemError('bad_request', { errors: [{ field, code }] });
};

export const NAME_MAX = 60;
/** The folder counts stop here: a count of COUNT_CAP means "COUNT_CAP or more". */
export const COUNT_CAP = 999;
/** The longest preview text a list row carries (the row is one line; the thread shows the whole message). */
export const PREVIEW_MAX = 120;

/** A name or a label: trimmed, 1-60 characters, no control characters; anything else is refused on `field`. */
function checkName(value: unknown, field: string): string {
  if (typeof value !== 'string') return bad(field, 'invalid');
  const v = value.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused
  if (v.length === 0 || v.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(v)) return bad(field, 'invalid');
  return v;
}

const isUnique = (e: unknown) => (e as { code?: string }).code === '23505';

/** Audit only (ids and codes, never a name): teams and tags are business configuration, not records with a feed. */
async function auditConfig(
  c: ConversationCtx,
  action: string,
  entityType: string,
  entityId: string,
  data: Record<string, string | number> = {},
): Promise<void> {
  await audit(c.tx, { ...c.actor, action, entityType, entityId, data });
}

/** An active staff Membership of this business (an operator's never owns work); another business's is not there. */
async function activeStaff(tx: TenantTx, membershipId: string, lock = false): Promise<boolean> {
  if (!isUuid(membershipId)) return false;
  let q = tx.db
    .selectFrom('iam.membership')
    .select('id')
    .where('id', '=', membershipId)
    .where('status', '=', 'active')
    .where('kind', '=', 'staff');
  if (lock) q = q.forShare();
  return (await q.executeTakeFirst()) !== undefined;
}

/** At most this many staff Memberships are checked for one "Assign to…" picker. */
export const ASSIGNABLE_MAX = 500;

/**
 * Who may be given one chat (the "Assign to…" and "Share with a team…" pickers): the active staff Memberships of the business
 * (never an operator) that may see the chat's Location, asked of the one permission point through `mayView`, and the teams with
 * at least one of them. Ids and team names only; the route adds the people's names after the transaction. At most
 * ASSIGNABLE_MAX staff are checked; `truncated` says there were more.
 */
export async function assignableFor(
  tx: TenantTx,
  locationId: string,
  mayView: AssigneeCheck,
  withTeams: boolean,
): Promise<{ people: string[]; teams: { id: string; name: string }[]; truncated: boolean }> {
  // one more than the cap, to tell the caller that some staff were not checked (never a silent cut-off)
  const found = await tx.db
    .selectFrom('iam.membership')
    .select('id')
    .where('status', '=', 'active')
    .where('kind', '=', 'staff')
    .orderBy('id')
    .limit(ASSIGNABLE_MAX + 1)
    .execute();
  const truncated = found.length > ASSIGNABLE_MAX;
  const staff = truncated ? found.slice(0, ASSIGNABLE_MAX) : found;
  // each person through the one permission point (no second grant query here)
  const people: string[] = [];
  for (const m of staff) if (await mayView(m.id, locationId)) people.push(m.id);
  const may = new Set(people);
  const teams = withTeams
    ? (await listTeams(tx))
        .filter((t) => t.memberIds.some((id) => may.has(id)))
        .map((t) => ({ id: t.id, name: t.name }))
    : [];
  return { people, teams, truncated };
}

// ---- teams ----------------------------------------------------------------------------------------------------------------------

export interface TeamRecord {
  id: string;
  name: string;
  version: number;
  memberIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

/** Every team of the business with its members (ids), by name. */
export async function listTeams(tx: TenantTx): Promise<TeamRecord[]> {
  const teams = await tx.db
    .selectFrom('conversation.team')
    .selectAll()
    .orderBy('name')
    .orderBy('id')
    .execute();
  if (teams.length === 0) return [];
  const members = await tx.db
    .selectFrom('conversation.team_member')
    .select(['team_id', 'membership_id'])
    .orderBy('membership_id')
    .execute();
  const by = new Map<string, string[]>();
  for (const m of members) by.set(m.team_id, [...(by.get(m.team_id) ?? []), m.membership_id]);
  return teams.map((t) => ({
    id: t.id,
    name: t.name,
    version: t.version,
    memberIds: by.get(t.id) ?? [],
    createdAt: new Date(t.created_at),
    updatedAt: new Date(t.updated_at),
  }));
}

/** One team; another business's and an unknown one are undefined. */
export async function getTeam(tx: TenantTx, id: string): Promise<TeamRecord | undefined> {
  if (!isUuid(id)) return undefined;
  return (await listTeams(tx)).find((t) => t.id === id);
}

async function teamOrNotFound(tx: TenantTx, id: string, lock = false) {
  if (!isUuid(id)) throw new ProblemError('not_found');
  let q = tx.db.selectFrom('conversation.team').selectAll().where('id', '=', id);
  if (lock) q = q.forUpdate();
  const t = await q.executeTakeFirst();
  if (!t) throw new ProblemError('not_found');
  return t;
}

export async function createTeam(c: ConversationCtx, input: { name: unknown }): Promise<TeamRecord> {
  const name = checkName(input.name, 'name');
  const now = c.clock.now();
  let id: string;
  try {
    id = (
      await c.tx.db
        .insertInto('conversation.team')
        .values({ name, created_at: now, updated_at: now })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id;
  } catch (e) {
    if (isUnique(e)) return bad('name', 'already_used');
    throw e;
  }
  await auditConfig(c, 'inbox.team_created', 'team', id);
  return (await getTeam(c.tx, id)) as TeamRecord;
}

/** A new name (PUT, like a contact tag's label). */
export async function renameTeam(
  c: ConversationCtx,
  id: string,
  input: { name: unknown },
): Promise<TeamRecord> {
  const cur = await teamOrNotFound(c.tx, id, true);
  const name = checkName(input.name, 'name');
  try {
    await c.tx.db
      .updateTable('conversation.team')
      .set({ name, version: cur.version + 1, updated_at: c.clock.now() })
      .where('id', '=', cur.id)
      .execute();
  } catch (e) {
    if (isUnique(e)) return bad('name', 'already_used');
    throw e;
  }
  await auditConfig(c, 'inbox.team_renamed', 'team', cur.id, { version: cur.version + 1 });
  return (await getTeam(c.tx, cur.id)) as TeamRecord;
}

/**
 * Deletes a team. An automatic-sharing rule that names it blocks (409 in_use, kind `auto_assign_rules`: change the rule first,
 * so the sharing never widens to everybody behind the admin's back). Chats given to it leave the team (each a new version and a
 * feed entry); their person stays. Members go with it.
 */
export async function deleteTeam(c: ConversationCtx, id: string): Promise<void> {
  const cur = await teamOrNotFound(c.tx, id, true);
  const rules = await sql<{ n: number }>`
    select count(*)::int as n from conversation.auto_assign_rule where team_id = ${cur.id}`.execute(c.tx.db);
  const n = rules.rows[0]?.n ?? 0;
  if (n > 0)
    throw new ProblemError('in_use', { usage: [{ kind: 'auto_assign_rules', count: n, action: 'block' }] });
  const moved = await c.tx.db
    .updateTable('conversation.conversation')
    .set((eb) => ({ assignee_team_id: null, version: eb('version', '+', 1), updated_at: c.clock.now() }))
    .where('assignee_team_id', '=', cur.id)
    .returning(['id', 'version'])
    .execute();
  for (const m of moved)
    await recordChange(c.tx, c.registry, c.clock, {
      entityType: 'conversation',
      entityId: m.id,
      entityVersion: m.version,
      op: 'updated',
      origin: c.origin,
      correlationId: c.actor.correlationId,
    });
  await c.tx.db.deleteFrom('conversation.team_member').where('team_id', '=', cur.id).execute();
  await c.tx.db.deleteFrom('conversation.team').where('id', '=', cur.id).execute();
  await auditConfig(c, 'inbox.team_deleted', 'team', cur.id, { conversations: moved.length });
}

/** Adds a person (idempotent). An unknown, inactive, operator or other business's Membership answers not_found. */
export async function addTeamMember(c: ConversationCtx, teamId: string, membershipId: string): Promise<void> {
  const team = await teamOrNotFound(c.tx, teamId);
  if (!(await activeStaff(c.tx, membershipId, true))) throw new ProblemError('not_found');
  const r = await c.tx.db
    .insertInto('conversation.team_member')
    .values({ team_id: team.id, membership_id: membershipId, added_at: c.clock.now() })
    .onConflict((oc) => oc.columns(['tenant_id', 'team_id', 'membership_id']).doNothing())
    .returning('membership_id')
    .executeTakeFirst();
  if (r) await auditConfig(c, 'inbox.team_member_added', 'team', team.id, { membership_id: membershipId });
}

/** Removes a person (idempotent: one who is not a member changes nothing). Their chats stay theirs. */
export async function removeTeamMember(
  c: ConversationCtx,
  teamId: string,
  membershipId: string,
): Promise<void> {
  const team = await teamOrNotFound(c.tx, teamId);
  if (!isUuid(membershipId)) throw new ProblemError('not_found');
  const r = await c.tx.db
    .deleteFrom('conversation.team_member')
    .where('team_id', '=', team.id)
    .where('membership_id', '=', membershipId)
    .returning('membership_id')
    .executeTakeFirst();
  if (r) await auditConfig(c, 'inbox.team_member_removed', 'team', team.id, { membership_id: membershipId });
}

/**
 * Gives the thread to a team (with a person of that team, or none), under the caller's expected version. The team must have
 * a member who may see the thread's Location, and a person must be one of its members who may see it (`assignee_cannot_view`
 * otherwise, on the field that failed). Checked after the lock, on the Location the thread has then.
 */
export async function assignConversationTeam(
  c: ConversationCtx,
  id: string,
  target: { teamId: string; membershipId: string | null },
  expectedVersion: number,
  mayView: AssigneeCheck,
): Promise<ConversationRecord> {
  const team = await teamOrNotFound(c.tx, target.teamId);
  const person = target.membershipId;
  if (person !== null && !(await activeStaff(c.tx, person, true))) throw new ProblemError('not_found');
  const cur = await lockWithContact(c, id, expectedVersion);
  const members = await c.tx.db
    .selectFrom('conversation.team_member as tm')
    .innerJoin('iam.membership as m', (j) => j.onRef('m.id', '=', 'tm.membership_id'))
    .select('tm.membership_id')
    .where('tm.team_id', '=', team.id)
    .where('m.status', '=', 'active')
    .where('m.kind', '=', 'staff')
    .orderBy('tm.membership_id')
    .execute();
  const ids = members.map((m) => m.membership_id);
  if (person !== null) {
    if (!ids.includes(person)) bad('membership_id', 'not_a_team_member');
    if (!(await mayView(person, cur.location_id))) bad('membership_id', 'assignee_cannot_view');
  } else {
    let anyone = false;
    for (const m of ids)
      if (await mayView(m, cur.location_id)) {
        anyone = true;
        break;
      }
    if (!anyone) bad('team_id', 'assignee_cannot_view');
  }
  const version = cur.version + 1;
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ assignee_team_id: team.id, assignee_membership_id: person, version, updated_at: c.clock.now() })
    .where('id', '=', cur.id)
    .execute();
  await log(c, 'conversation.assigned_team', cur.id, version, 'updated', {
    team_id: team.id,
    ...(person !== null ? { assignee_membership_id: person } : {}),
  });
  return (await getConversation(c.tx, cur.id)) as ConversationRecord;
}

// ---- a person who leaves -------------------------------------------------------------------------------------------------------

/** The audit action of a chat given back to its team's queue when its person's Membership ended (ids only). */
export const RELEASED_ACTION = 'conversation.released_on_removal';

/**
 * PADR-108 point 8: when a Membership ends, its OPEN chats go back to their team's queue: the person is cleared, the team is
 * kept, and nothing shares them again by itself (no work is queued). Each chat gets a new version (a feed entry, ids only) and
 * an audit row `conversation.released_on_removal` with the Membership's id. Runs inside the transaction that ends the
 * Membership; below schema 114 it does nothing. A closed chat keeps its person (the record of who had it); reopened, it counts
 * as unassigned because that Membership is no longer active. The person's team places, availability switch and automatic
 * turns are deleted in the same transaction (PADR-039). Answers how many chats were given back.
 */
export async function releaseChatsOf(c: ConversationCtx, membershipId: string): Promise<number> {
  if (!isUuid(membershipId) || !(await inboxReady(c.tx))) return 0;
  const rows = await c.tx.db
    .selectFrom('conversation.conversation')
    .select(['id', 'version', 'assignee_team_id'])
    .where('assignee_membership_id', '=', membershipId)
    .where('status', '=', 'open')
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const r of rows) {
    const version = r.version + 1;
    await c.tx.db
      .updateTable('conversation.conversation')
      .set({ assignee_membership_id: null, version, updated_at: c.clock.now() })
      .where('id', '=', r.id)
      .execute();
    await log(c, RELEASED_ACTION, r.id, version, 'updated', {
      membership_id: membershipId,
      ...(r.assignee_team_id !== null ? { team_id: r.assignee_team_id } : {}),
    });
  }
  // PADR-039: a person who rejoins comes back with nothing: no team places, no switch, no turns (same transaction)
  const left = await c.tx.db
    .deleteFrom('conversation.team_member')
    .where('membership_id', '=', membershipId)
    .returning('team_id')
    .execute();
  for (const l of left)
    await auditConfig(c, 'inbox.team_member_removed', 'team', l.team_id, { membership_id: membershipId });
  await c.tx.db
    .deleteFrom('conversation.agent_availability')
    .where('membership_id', '=', membershipId)
    .execute();
  await c.tx.db
    .deleteFrom('conversation.auto_assign_turn')
    .where('membership_id', '=', membershipId)
    .execute();
  // M15-IX group B (schema 115): nor any mention waiting for them
  if (await notesReady(c.tx)) await dropMentionsOf(c.tx, membershipId);
  return rows.length;
}

// ---- pins -----------------------------------------------------------------------------------------------------------------------

/** Pins the thread for this person (idempotent). The caller has checked that they may see it. */
export async function pinConversation(
  tx: TenantTx,
  clock: Clock,
  membershipId: string,
  conversationId: string,
): Promise<void> {
  await tx.db
    .insertInto('conversation.conversation_pin')
    .values({ membership_id: membershipId, conversation_id: conversationId, pinned_at: clock.now() })
    .onConflict((oc) => oc.columns(['tenant_id', 'membership_id', 'conversation_id']).doNothing())
    .execute();
}

export async function unpinConversation(
  tx: TenantTx,
  membershipId: string,
  conversationId: string,
): Promise<void> {
  await tx.db
    .deleteFrom('conversation.conversation_pin')
    .where('membership_id', '=', membershipId)
    .where('conversation_id', '=', conversationId)
    .execute();
}

/** Which of these threads this person pinned. */
export async function pinnedOf(tx: TenantTx, membershipId: string, ids: string[]): Promise<Set<string>> {
  const list = ids.filter(isUuid);
  if (list.length === 0 || !isUuid(membershipId)) return new Set();
  const rows = await tx.db
    .selectFrom('conversation.conversation_pin')
    .select('conversation_id')
    .where('membership_id', '=', membershipId)
    .where('conversation_id', 'in', list)
    .execute();
  return new Set(rows.map((r) => r.conversation_id));
}

// ---- chat tags ------------------------------------------------------------------------------------------------------------------

export interface ChatTagRecord {
  id: string;
  label: string;
  retired: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const toTag = (r: {
  id: string;
  label: string;
  retired: boolean;
  created_at: Date;
  updated_at: Date;
}): ChatTagRecord => ({
  id: r.id,
  label: r.label,
  retired: r.retired,
  createdAt: new Date(r.created_at),
  updatedAt: new Date(r.updated_at),
});

export async function listChatTags(tx: TenantTx): Promise<ChatTagRecord[]> {
  return (
    await tx.db.selectFrom('conversation.chat_tag').selectAll().orderBy('label').orderBy('id').execute()
  ).map(toTag);
}

async function tagOrNotFound(tx: TenantTx, id: string) {
  if (!isUuid(id)) throw new ProblemError('not_found');
  const r = await tx.db
    .selectFrom('conversation.chat_tag')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirst();
  if (!r) throw new ProblemError('not_found');
  return r;
}

export async function createChatTag(c: ConversationCtx, input: { label: unknown }): Promise<ChatTagRecord> {
  const label = checkName(input.label, 'label');
  const now = c.clock.now();
  try {
    const r = await c.tx.db
      .insertInto('conversation.chat_tag')
      .values({ label, created_at: now, updated_at: now })
      .returningAll()
      .executeTakeFirstOrThrow();
    await auditConfig(c, 'inbox.chat_tag_created', 'chat_tag', r.id);
    return toTag(r);
  } catch (e) {
    if (isUnique(e)) return bad('label', 'already_used');
    throw e;
  }
}

/** A new label, or retired / in use again. */
export async function updateChatTag(
  c: ConversationCtx,
  id: string,
  input: { label?: unknown; retired?: unknown },
): Promise<ChatTagRecord> {
  const cur = await tagOrNotFound(c.tx, id);
  const label = input.label === undefined ? undefined : checkName(input.label, 'label');
  if (input.retired !== undefined && typeof input.retired !== 'boolean') bad('retired', 'invalid');
  const retired = input.retired as boolean | undefined;
  try {
    const r = await c.tx.db
      .updateTable('conversation.chat_tag')
      .set({
        ...(label !== undefined ? { label } : {}),
        ...(retired !== undefined ? { retired } : {}),
        updated_at: c.clock.now(),
      })
      .where('id', '=', cur.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await auditConfig(c, 'inbox.chat_tag_changed', 'chat_tag', cur.id, {
      ...(retired !== undefined ? { retired: retired ? 1 : 0 } : {}),
    });
    return toTag(r);
  } catch (e) {
    if (isUnique(e)) return bad('label', 'already_used');
    throw e;
  }
}

/** Puts a tag on a thread (idempotent: one it carries changes nothing). A retired tag cannot be added (400 tag_id retired). */
export async function addConversationTag(c: ConversationCtx, id: string, tagId: string): Promise<void> {
  const tag = await tagOrNotFound(c.tx, tagId);
  const cur = await lockWithContact(c, id);
  const has = await c.tx.db
    .selectFrom('conversation.conversation_tag')
    .select('tag_id')
    .where('conversation_id', '=', cur.id)
    .where('tag_id', '=', tag.id)
    .executeTakeFirst();
  if (has) return;
  if (tag.retired) bad('tag_id', 'retired');
  await c.tx.db
    .insertInto('conversation.conversation_tag')
    .values({ conversation_id: cur.id, tag_id: tag.id, added_at: c.clock.now() })
    .execute();
  await bump(c, cur.id, cur.version, 'conversation.tag_added', tag.id);
}

/** Takes a tag off a thread (idempotent). */
export async function removeConversationTag(c: ConversationCtx, id: string, tagId: string): Promise<void> {
  const tag = await tagOrNotFound(c.tx, tagId);
  const cur = await lockWithContact(c, id);
  const r = await c.tx.db
    .deleteFrom('conversation.conversation_tag')
    .where('conversation_id', '=', cur.id)
    .where('tag_id', '=', tag.id)
    .returning('tag_id')
    .executeTakeFirst();
  if (r) await bump(c, cur.id, cur.version, 'conversation.tag_removed', tag.id);
}

async function bump(c: ConversationCtx, id: string, was: number, action: string, tagId: string) {
  const version = was + 1;
  await c.tx.db
    .updateTable('conversation.conversation')
    .set({ version, updated_at: c.clock.now() })
    .where('id', '=', id)
    .execute();
  await log(c, action, id, version, 'updated', { tag_id: tagId });
}

/** The tags (ids) of each thread of a page, in id order. */
export async function tagsOf(tx: TenantTx, ids: string[]): Promise<Map<string, string[]>> {
  const list = ids.filter(isUuid);
  const out = new Map<string, string[]>();
  if (list.length === 0) return out;
  const rows = await tx.db
    .selectFrom('conversation.conversation_tag')
    .select(['conversation_id', 'tag_id'])
    .where('conversation_id', 'in', list)
    .orderBy('conversation_id')
    .orderBy('tag_id')
    .execute();
  for (const r of rows) out.set(r.conversation_id, [...(out.get(r.conversation_id) ?? []), r.tag_id]);
  return out;
}

// ---- the preview ----------------------------------------------------------------------------------------------------------------

export const PREVIEW_KEY = 'inbox.message_preview';
/** 1 on (the default, owner 2027-01-01), 0 off */
export const PREVIEW_TEMPLATE: ParameterTemplate = { default: 1, min: 0, max: 1 };
export const previewParameters: ParameterCatalogue = new ParameterCatalogue().register({
  key: PREVIEW_KEY,
  platformMin: 0,
  platformMax: 1,
  unit: 'count',
});

/** Whether the list shows the last message (no version yet = on). */
export async function previewOn(tx: TenantTx): Promise<boolean> {
  const v = await currentParameter(tx, PREVIEW_KEY);
  return (v?.value ?? PREVIEW_TEMPLATE.default) === 1;
}

export async function setPreview(
  tx: TenantTx,
  clock: Clock,
  on: boolean,
  membershipId: string | null,
): Promise<ParameterVersion> {
  // one change at a time per business and key (the primary key refuses a lost race anyway)
  await sql`select pg_advisory_xact_lock(hashtextextended(platform.current_tenant_id()::text || ${PREVIEW_KEY}, 0))`.execute(
    tx.db,
  );
  return setParameter(tx, clock, previewParameters, {
    key: PREVIEW_KEY,
    value: on ? 1 : 0,
    mode: 'forward',
    template: PREVIEW_TEMPLATE,
    setByMembership: membershipId,
  });
}

/** What a list row shows of the last message: its kind, and for a text its first words. */
export interface Preview {
  kind:
    | 'text'
    | 'photo'
    | 'voice'
    | 'audio'
    | 'video'
    | 'file'
    | 'sticker'
    | 'location'
    | 'contact'
    | 'other';
  text?: string;
}

const KIND_OF: Partial<Record<MessageContentKind, Preview['kind']>> = {
  image: 'photo',
  sticker: 'sticker',
  voice: 'voice',
  audio: 'audio',
  video: 'video',
  document: 'file',
  location: 'location',
  contacts: 'contact',
  // a pressed reply button: its text is the message body
  reply: 'text',
};

/** One line: whitespace runs made one space, cut at PREVIEW_MAX without splitting a surrogate pair. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= PREVIEW_MAX) return flat;
  let cut = flat.slice(0, PREVIEW_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/**
 * The previews of a page of threads, from the newest message of each by arrival (one query, the arrival index): the kind,
 * and for a text its first words. The caller has checked that the person sees every thread of the page (a list row) and
 * asks previewOn first.
 */
export async function previewsOf(tx: TenantTx, ids: string[]): Promise<Map<string, Preview>> {
  const list = ids.filter(isUuid);
  const out = new Map<string, Preview>();
  if (list.length === 0) return out;
  const kinds = await mediaReady(tx);
  const rows = await sql<{
    conversation_id: string;
    body: string | null;
    content_kind: MessageContentKind | null;
  }>`
    select distinct on (conversation_id) conversation_id, body,
           ${kinds ? sql`content_kind` : sql`null::text`} as content_kind
      from conversation.message_stub
     where conversation_id in (${sql.join(list)})
     order by conversation_id, created_at desc, id desc`.execute(tx.db);
  for (const r of rows.rows) {
    const kind = r.content_kind === null ? 'text' : (KIND_OF[r.content_kind] ?? 'other');
    const text = kind === 'text' && r.body !== null ? oneLine(r.body) : undefined;
    out.set(r.conversation_id, text !== undefined && text.length > 0 ? { kind, text } : { kind });
  }
  return out;
}

// ---- folder counts --------------------------------------------------------------------------------------------------------------

export const FOLDERS = ['unassigned', 'mine', 'mentions', 'pinned', 'open', 'resolved'] as const;
export type Folder = (typeof FOLDERS)[number];
export type FolderCounts = Record<Folder, number>;

/**
 * The folder counts of one person: only the chats in `locations` (their `conversations.view` scope), a held Contact's chats
 * left out unless `heldVisible`. Each count stops at COUNT_CAP (a count never scans more than that many rows).
 */
export async function folderCounts(
  tx: TenantTx,
  q: { locations: 'all' | string[]; membershipId: string | null; heldVisible: boolean },
): Promise<FolderCounts> {
  const withMentions = await notesReady(tx);
  const zero: FolderCounts = { unassigned: 0, mine: 0, mentions: 0, pinned: 0, open: 0, resolved: 0 };
  if (q.locations !== 'all' && q.locations.length === 0) return zero;
  const scope = sql.join(
    [
      q.locations === 'all' ? sql`true` : sql`c.location_id in (${sql.join(q.locations)})`,
      q.heldVisible
        ? sql`true`
        : sql`(c.contact_id is null or not exists (
             select 1 from platform.retention_hold h
              where h.entity_type = 'contact' and h.record_id = c.contact_id and h.released_at is null))`,
    ],
    sql` and `,
  );
  const capped = (where: ReturnType<typeof sql>) =>
    sql<number>`(select count(*)::int from (
      select 1 from conversation.conversation c where ${scope} and ${where} limit ${COUNT_CAP}) x)`;
  const me = q.membershipId !== null && isUuid(q.membershipId) ? q.membershipId : null;
  const unassigned = sql`c.status = 'open' and (c.assignee_membership_id is null or not exists (
      select 1 from iam.membership am where am.id = c.assignee_membership_id and am.status = 'active'))`;
  const r = await sql<FolderCounts>`
    select ${capped(unassigned)} as unassigned,
           ${me === null ? sql`0` : capped(sql`c.status = 'open' and c.assignee_membership_id = ${me}`)} as mine,
           ${me === null || !withMentions ? sql`0` : capped(unreadMentionOf(me))} as mentions,
           ${
             me === null
               ? sql`0`
               : capped(
                   sql`exists (select 1 from conversation.conversation_pin p
                                where p.conversation_id = c.id and p.membership_id = ${me})`,
                 )
           } as pinned,
           ${capped(sql`c.status = 'open'`)} as open,
           ${capped(sql`c.status = 'closed'`)} as resolved`.execute(tx.db);
  const row = r.rows[0];
  if (!row) return zero;
  return {
    unassigned: Number(row.unassigned),
    mine: Number(row.mine),
    mentions: Number(row.mentions),
    pinned: Number(row.pinned),
    open: Number(row.open),
    resolved: Number(row.resolved),
  };
}
