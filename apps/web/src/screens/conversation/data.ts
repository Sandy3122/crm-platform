// What the inbox reads (M4-09), each one a TanStack Query under a key of ids and categories only: never a name, a number
// or message text (PADR-070 §7). The cache lives in memory and clearClientState() empties it with the rest of it.
// Every key starts with `conversations` (or `members`), so one invalidate reads the list, the thread and its messages again.
import { useQuery } from '@tanstack/react-query';
import { api, etagOf, unwrap } from '@/api/client';
import { ApiError, isForbidden } from '@/api/errors';
import type { components, paths } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';

type S = components['schemas'];
export type Conversation = S['Conversation'];
export type Message = S['ConversationMessage'];
export type Template = S['ConversationTemplateList']['data'][number];

/**
 * The inbox's one set of filters (the folder column), in the order they are drawn. `all` sends no filter; Held and Needs
 * reply are list flags, the others server folders (useConversations). Only the server folders have a count.
 */
export const FOLDERS = [
  'all',
  'unassigned',
  'mine',
  'needs_reply',
  'held',
  'mentions',
  'pinned',
  'open',
  'resolved',
] as const;
export type Folder = (typeof FOLDERS)[number];

const PAGE = 30;
/** The inbox is a live view: the list and the open thread are read again this often (ms) while the tab is visible. */
export const POLL_MS = 20_000;

/** The list filters that are not server folders: each sends exactly one boolean (`?held=true`, `?needs_reply=true`). */
const FLAG_FOLDERS = ['held', 'needs_reply'] as const;
type ServerFolder = NonNullable<
  NonNullable<paths['/v1/conversations']['get']['parameters']['query']>['folder']
>;

/**
 * The list of one folder of the inbox's one set of filters (M15-IX): `all` sends nothing, Held and Needs reply their one
 * boolean, every other folder `folder`, and a chat tag its id. The cursor stays in memory; the key holds codes and ids only.
 */
export function useConversations(folder: Folder, tagId: string | null = null, teamId: string | null = null) {
  return useCursorList<Conversation>({
    key: ['conversations', 'list', folder, tagId, teamId],
    poll: POLL_MS,
    fetcher: (cursor) =>
      api().GET('/v1/conversations', {
        params: {
          query: {
            limit: PAGE,
            ...(cursor ? { cursor } : {}),
            ...(folder === 'all'
              ? {}
              : (FLAG_FOLDERS as readonly string[]).includes(folder)
                ? { [folder]: true }
                : { folder: folder as ServerFolder }),
            ...(tagId ? { tag_id: tagId } : {}),
            ...(teamId ? { team_id: teamId } : {}),
          },
        },
      }),
  });
}

export interface ThreadRead {
  record: Conversation;
  /** the strong ETag of this version: `If-Match` on assign, unassign, resolve and reopen */
  etag: string | null;
}

export const threadKey = (id: string) => ['conversations', 'detail', id] as const;

/** One conversation. It never carries the name (follow `contact_id`); the screen keeps the name of the row that was chosen. */
export function useThread(id: string | null) {
  return useQuery<ThreadRead>({
    queryKey: threadKey(id ?? ''),
    enabled: id !== null,
    staleTime: 0,
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
    queryFn: async () => {
      const result = await api().GET('/v1/conversations/{id}', { params: { path: { id: id ?? '' } } });
      return { record: await unwrap(result), etag: etagOf(result.response) };
    },
  });
}

/**
 * The messages of one thread, asked newest first (`order=newest`: arrival order, the shared inbox's) and shown oldest on
 * top: `rows` is already reversed for display. "Load earlier messages" is the next cursor page, which is older still.
 */
export function useMessages(id: string | null) {
  const list = useCursorList<Message>({
    key: ['conversations', 'messages', id ?? ''],
    enabled: id !== null,
    poll: POLL_MS,
    fetcher: (cursor) =>
      api().GET('/v1/conversations/{id}/messages', {
        params: {
          path: { id: id ?? '' },
          query: { order: 'newest', limit: PAGE, ...(cursor ? { cursor } : {}) },
        },
      }),
  });
  return { ...list, rows: [...list.rows].reverse() };
}

/** The templates that may be sent on this thread, read when the template dialog opens (never with the thread). */
export function useTemplates(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['conversations', 'templates', id],
    enabled,
    staleTime: 0,
    gcTime: 0,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/conversations/{id}/templates', { params: { path: { id } } }))).data,
  });
}

/** The caller's own Membership id, from the session (an id only). Absent until the session carries it. */
export function useMyMembership() {
  return useQuery({
    queryKey: ['conversations', 'me'],
    staleTime: 5 * 60_000,
    queryFn: async () => (await unwrap(await api().GET('/v1/auth/session'))).membership_id ?? null,
  });
}

/** A person the inbox's "Assign to…" offers: `name` is their sign-in address. */
export interface AssignablePerson {
  id: string;
  name: string;
}

export interface AssignableTeam {
  id: string;
  name: string;
}

/**
 * Who this thread can be given to: GET /v1/conversations/{id}/assignable (needs `conversations.manage` at its Location, the
 * same right assigning needs, not `members.manage`). Only the people who may see the thread's Location, and the teams with one
 * of them. `available` is false when the call is refused or fails, or nobody is there, and the "Assign to…" control is then
 * not drawn at all (never a button that cannot work). The key holds the thread's id only.
 */
export function useAssignable(id: string) {
  const query = useQuery({
    queryKey: ['conversations', 'assignable', id],
    staleTime: 60_000,
    retry: false,
    queryFn: async () =>
      unwrap(await api().GET('/v1/conversations/{id}/assignable', { params: { path: { id } } })),
  });
  const members: AssignablePerson[] = (query.data?.people ?? []).flatMap((m) =>
    m.display_name ? [{ id: m.id, name: m.display_name }] : [],
  );
  const teams: AssignableTeam[] = query.data?.teams ?? [];
  return { members, teams, available: query.isSuccess && members.length > 0, failed: query.isError };
}

export interface Member {
  id: string;
  email: string;
}

/**
 * The business's active staff with their sign-in address: GET /v1/members (needs `members.manage`), for the admin screens
 * (Settings > Inbox setup, notification types). The inbox's "Assign to…" uses useAssignable. `available` is false when the
 * call is refused or fails.
 */
export function useMembers() {
  const query = useQuery<Member[]>({
    queryKey: ['members', 'assignees'],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async () => {
      const out: Member[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const result = await unwrap(
          await api().GET('/v1/members', {
            params: { query: { limit: 100, status: 'active', ...(cursor ? { cursor } : {}) } },
          }),
        );
        for (const m of result.data) if (m.email) out.push({ id: m.id, email: m.email });
        if (!result.next_cursor) break;
        cursor = result.next_cursor;
      }
      return out;
    },
  });
  return { members: query.data ?? [], available: query.isSuccess && (query.data?.length ?? 0) > 0 };
}

/**
 * True when the list answered "not yours": 403, or 404 (the same answer as a thread that is not there). An address
 * refusal (403 ip_not_allowed) is not this: it is shown as a failure with its own words.
 */
export const isRefused = (error: unknown): boolean =>
  error instanceof ApiError && (isForbidden(error) || error.status === 404);
