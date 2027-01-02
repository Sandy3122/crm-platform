// The inbox search (M15-IX-5; PADR-109 points 5 to 7, owner 2027-01-01): the customer's name, phone and message text, as a
// bounded scan in PostgreSQL under row-level security. PADR-080 measured that GIN and trigram indexes cannot be used by the
// application role under RLS, so this is ILIKE over a bounded set, never an index the planner cannot take:
//  * only the caller's `conversations.view` Locations (the list's scope); the held rule is the route's, as for the list;
//  * a name or a phone through the Contact only where the caller holds `contacts.view` (the row shows the name only there),
//    an active Contact; a phone also as the chat's own WhatsApp number (a chat nobody is known for yet is found by it);
//  * message text only for a STAFF member (a service client never matches or gets text), and only of the last `windowDays`;
//  * at least `minChars` characters (an ops-console platform setting, read live), the search statement timeout, 50 a page;
//  * LIKE wildcards in the words are escaped: `%` and `_` match themselves.
// The words are never logged, stored, put in a URL or in an audit row: the route audits the ids of the page and a count.
// The next step when it is slow (point 7: p95 above 1 s, or more than 1% timeouts for one business over a week) is a PADR-080
// token table for message words behind this same function.

import { sql, type TenantTx } from '../../platform/db/index.ts';
import { isUuid } from '../../platform/ids.ts';
import { SEARCH_STATEMENT_TIMEOUT_MS } from '../../platform/search/index.ts';

export const SEARCH_PAGE_MAX = 50;
/** The longest snippet of a message a staff member's hit carries (the row is one line; the thread shows the whole message). */
export const SNIPPET_MAX = 80;
/** Longer words are refused by the route's schema: a search is a few words, never a pasted message. */
export const SEARCH_TEXT_MAX = 200;

export type SearchMatch = 'name' | 'phone' | 'message';

export interface InboxSearchQuery {
  /** the words as typed, already NFKC-normalised and trimmed by the route, at least the minimum length */
  text: string;
  /** the caller's `conversations.view` reach */
  locations: 'all' | string[];
  /** the caller's `contacts.view` reach: a name or a phone of the Contact matches only there */
  contactLocations: 'all' | string[];
  /**
   * where message text is searched too: a staff member only (a service client: `[]`). With the business's preview on, every
   * Location of `locations`; with it off, only where the caller may read message bodies (PADR-109 point 5)
   */
  textLocations: 'all' | string[];
  /** the oldest message arrival the text scan reads (the platform clock's now less the window) */
  since: Date;
  minChars: number;
  /** the last id of the previous page: newest first, so the next page has smaller ids */
  before?: string;
  limit: number;
}

export interface InboxSearchHit {
  id: string;
  on: SearchMatch[];
}

/** `%`, `_` and the escape character itself match as written (PostgreSQL's LIKE escapes with a backslash by default). */
export const likeEscape = (words: string): string => words.replace(/[\\%_]/g, '\\$&');

/** The digits of a phone as typed ("+971 50-123", "(050) 123"), or null when the words are not a phone at all. */
export function phoneDigits(text: string, minChars: number): string | null {
  if (!/^[+\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, '');
  return digits.length >= minChars ? digits : null;
}

const within = (column: ReturnType<typeof sql.ref>, scope: 'all' | string[]) =>
  scope === 'all' ? sql<boolean>`true` : sql<boolean>`${column} in (${sql.join(scope)})`;

/**
 * One page of hits, newest chat first (ids are time-ordered), with what each matched. Runs under the search statement timeout.
 * One more than `limit` is read, so the caller can tell whether a next page exists.
 */
export async function searchConversations(tx: TenantTx, q: InboxSearchQuery): Promise<InboxSearchHit[]> {
  if (q.locations !== 'all' && q.locations.length === 0) return [];
  if (q.before !== undefined && !isUuid(q.before)) return [];
  const limit = Math.min(Math.max(q.limit, 1), SEARCH_PAGE_MAX) + 1;
  const pattern = `%${likeEscape(q.text)}%`;
  const digits = phoneDigits(q.text, q.minChars);
  const contacts = q.contactLocations;
  const byContact = !(contacts !== 'all' && contacts.length === 0);

  // the name and the phone of an active Contact the caller may see (contacts.view where it lives; no Location: tenant-wide)
  const nameMatch = byContact
    ? sql<boolean>`exists (select 1 from contact.contact k
         where k.id = c.contact_id and k.status = 'active' and ${within(sql.ref('k.location_id'), contacts)}
           and k.name ilike ${pattern})`
    : sql<boolean>`false`;
  const phoneMatch =
    digits === null
      ? sql<boolean>`false`
      : sql<boolean>`(${
          byContact
            ? sql<boolean>`exists (select 1 from contact.contact k
                 join contact.contact_point_link l on l.contact_id = k.id
                 join contact.contact_point p on p.id = l.contact_point_id
                where k.id = c.contact_id and k.status = 'active' and ${within(sql.ref('k.location_id'), contacts)}
                  and p.kind = 'phone' and regexp_replace(p.value, '[^0-9]', '', 'g') like ${`%${digits}%`})`
            : sql<boolean>`false`
        } or (${
          // the chat's WhatsApp number: for a chat with no Contact yet, or a Contact the caller may see (else a number could
          // be guessed digit by digit through chats of Contacts the caller may not see)
          byContact
            ? sql<boolean>`c.contact_id is null or exists (select 1 from contact.contact k
                 where k.id = c.contact_id and ${within(sql.ref('k.location_id'), contacts)})`
            : sql<boolean>`c.contact_id is null`
        }) and exists (select 1 from inbound.whatsapp_conversation w
                where w.conversation_id = c.id and regexp_replace(w.contact_wa_id, '[^0-9]', '', 'g') like ${`%${digits}%`}))`;
  // message text of the window, through the arrival index (tenant_id, conversation_id, created_at, id): one chat at a time
  const textMatch =
    q.textLocations === 'all' || q.textLocations.length > 0
      ? sql<boolean>`${within(sql.ref('c.location_id'), q.textLocations)} and exists (select 1 from conversation.message_stub m
         where m.conversation_id = c.id and m.created_at >= ${q.since} and m.body ilike ${pattern})`
      : sql<boolean>`false`;

  await sql`select pg_catalog.set_config('statement_timeout', ${String(SEARCH_STATEMENT_TIMEOUT_MS)}, true)`.execute(
    tx.db,
  );
  const rows = await sql<{ id: string; by_name: boolean; by_phone: boolean; by_text: boolean }>`
    select id, by_name, by_phone, by_text from (
      select c.id, ${nameMatch} as by_name, ${phoneMatch} as by_phone, ${textMatch} as by_text
        from conversation.conversation c
       where ${within(sql.ref('c.location_id'), q.locations)}
         ${q.before !== undefined ? sql`and c.id < ${q.before}` : sql``}
    ) x
     where by_name or by_phone or by_text
     order by id desc
     limit ${limit}`.execute(tx.db);
  return rows.rows.map((r) => ({
    id: r.id,
    on: [
      ...(r.by_name ? (['name'] as const) : []),
      ...(r.by_phone ? (['phone'] as const) : []),
      ...(r.by_text ? (['message'] as const) : []),
    ],
  }));
}

/**
 * The snippets of the page's text hits (staff only): the newest message of the window that holds the words, cut to at most
 * SNIPPET_MAX characters around the first place they appear. Built live from the message row, never stored.
 */
export async function snippetsOf(
  tx: TenantTx,
  ids: readonly string[],
  text: string,
  since: Date,
): Promise<Map<string, string>> {
  const list = ids.filter(isUuid);
  const out = new Map<string, string>();
  if (list.length === 0) return out;
  const rows = await sql<{ conversation_id: string; body: string }>`
    select distinct on (conversation_id) conversation_id, body
      from conversation.message_stub
     where conversation_id in (${sql.join(list)}) and created_at >= ${since} and body ilike ${`%${likeEscape(text)}%`}
     order by conversation_id, created_at desc, id desc`.execute(tx.db);
  for (const r of rows.rows) out.set(r.conversation_id, snippet(r.body, text));
  return out;
}

/** At most SNIPPET_MAX characters of `body` around the first place of `words` (case ignored), on one line, with "…" where cut. */
export function snippet(body: string, words: string): string {
  const flat = [...body.replace(/\s+/g, ' ').trim()];
  if (flat.length <= SNIPPET_MAX) return flat.join('');
  const lower = flat.map((ch) => ch.toLowerCase());
  const needle = [...words.replace(/\s+/g, ' ').toLowerCase()];
  let at = 0;
  for (let i = 0; i + needle.length <= lower.length; i++)
    if (needle.every((ch, j) => lower[i + j] === ch)) {
      at = i;
      break;
    }
  // room for the two ellipses; the words start about a third of the way in, so some of what comes before them shows
  const room = SNIPPET_MAX - 2;
  let start = Math.max(0, at - Math.floor((room - needle.length) / 3));
  if (start + room > flat.length) start = Math.max(0, flat.length - room);
  const end = Math.min(flat.length, start + room);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).join('')}${end < flat.length ? '…' : ''}`;
}
