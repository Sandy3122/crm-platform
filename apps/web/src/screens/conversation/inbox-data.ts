// The reads and writes of the inbox's set-up (M15-IX group A): folder counts, teams, chat tags, pins, the business's
// inbox settings and each person's availability. Ids and counts only; no name of a customer, no message text.
// Every write carries its own Idempotency-Key (one per press); the callers re-read what they changed.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { POLL_MS } from './data';

type S = components['schemas'];
export type Team = S['Team'];
export type ChatTag = S['ConversationTag'];
export type Counts = S['ConversationCounts'];
export type InboxSettings = S['InboxSettings'];
export type Availability = S['AgentAvailability'];

/** The folders of the inbox's left column, in the order they are drawn. `all` sends no folder. */
export const FOLDERS = ['all', 'unassigned', 'mine', 'mentions', 'pinned', 'open', 'resolved'] as const;
export type Folder = (typeof FOLDERS)[number];

export const INBOX_ROOT = 'inbox-setup';
const newKey = (): { 'Idempotency-Key': string } => ({ 'Idempotency-Key': crypto.randomUUID() });

/** GET /v1/conversations/counts: the folders' counts for the caller's own Locations (capped). */
export function useCounts() {
  return useQuery<Counts>({
    queryKey: ['conversations', 'counts'],
    refetchInterval: POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/conversations/counts')),
  });
}

/** GET /v1/teams: every team with its members' ids. */
export function useTeams() {
  return useQuery<Team[]>({
    queryKey: [INBOX_ROOT, 'teams'],
    staleTime: 60_000,
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/teams'))).data,
  });
}

/** GET /v1/conversation-tags: the business's closed list of chat tags, retired ones too. */
export function useChatTags() {
  return useQuery<ChatTag[]>({
    queryKey: [INBOX_ROOT, 'chat-tags'],
    staleTime: 60_000,
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/conversation-tags'))).data,
  });
}

/** GET /v1/inbox/settings: the preview switch and one automatic-sharing rule per Location. */
export function useInboxSettings() {
  return useQuery<InboxSettings>({
    queryKey: [INBOX_ROOT, 'settings'],
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/inbox/settings')),
  });
}

/** GET /v1/inbox/availability: a manager sees everyone's switch, anybody else only their own. */
export function useAvailability() {
  return useQuery<Availability[]>({
    queryKey: [INBOX_ROOT, 'availability'],
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/inbox/availability'))).data,
  });
}

/* ---- writes: each answers the openapi-fetch result, the caller turns a refusal into words ---- */

export const pin = (id: string, on: boolean) =>
  on
    ? api().PUT('/v1/conversations/{id}/pin', { params: { path: { id }, header: newKey() } })
    : api().DELETE('/v1/conversations/{id}/pin', { params: { path: { id }, header: newKey() } });

export const tagChat = (id: string, tagId: string, on: boolean) =>
  on
    ? api().PUT('/v1/conversations/{id}/tags/{tag_id}', {
        params: { path: { id, tag_id: tagId }, header: newKey() },
      })
    : api().DELETE('/v1/conversations/{id}/tags/{tag_id}', {
        params: { path: { id, tag_id: tagId }, header: newKey() },
      });

export const createTeam = (name: string) =>
  api().POST('/v1/teams', { params: { header: newKey() }, body: { name } });
export const renameTeam = (id: string, name: string) =>
  api().PUT('/v1/teams/{id}', { params: { path: { id }, header: newKey() }, body: { name } });
export const deleteTeam = (id: string) =>
  api().DELETE('/v1/teams/{id}', { params: { path: { id }, header: newKey() } });
export const teamMember = (id: string, membershipId: string, on: boolean) =>
  on
    ? api().PUT('/v1/teams/{id}/members/{membership_id}', {
        params: { path: { id, membership_id: membershipId }, header: newKey() },
      })
    : api().DELETE('/v1/teams/{id}/members/{membership_id}', {
        params: { path: { id, membership_id: membershipId }, header: newKey() },
      });

export const createChatTag = (label: string) =>
  api().POST('/v1/conversation-tags', { params: { header: newKey() }, body: { label } });
export const updateChatTag = (id: string, body: { label?: string; retired?: boolean }) =>
  api().PUT('/v1/conversation-tags/{id}', { params: { path: { id }, header: newKey() }, body });

export const setPreview = (on: boolean) =>
  api().PUT('/v1/inbox/settings/message-preview', {
    params: { header: newKey() },
    body: { message_preview: on },
  });
export const setSharing = (locationId: string, mode: 'off' | 'round_robin', teamId: string | null) =>
  api().PUT('/v1/inbox/auto-assign/{location_id}', {
    params: { path: { location_id: locationId }, header: newKey() },
    body: { mode, team_id: teamId },
  });
export const setAvailable = (membershipId: string, available: boolean) =>
  api().PUT('/v1/inbox/availability/{membership_id}', {
    params: { path: { membership_id: membershipId }, header: newKey() },
    body: { available },
  });
