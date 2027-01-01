// What the inbox notes, quick replies and uploads read and write (M15-IX group B). Query keys hold ids only (never a note's text,
// a shortcut or a file name) and start with `conversations` or the inbox-setup root, so clearClientState() empties them with
// the rest. Every write carries its own Idempotency-Key. All of it answers 503 `schema_out_of_range` below schema 115:
// `notReady` says so, and the screens show a calm "not available yet" instead of an error.
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';
import { POLL_MS } from './data';
import { INBOX_ROOT } from './inbox-data';

type S = components['schemas'];
export type Note = S['ConversationNote'];
export type QuickReply = S['QuickReply'];
export type Attachment = S['ConversationAttachment'];

const newKey = (): { 'Idempotency-Key': string } => ({ 'Idempotency-Key': crypto.randomUUID() });

/** The server is on an older schema: the feature is not there yet (a calm state, never an error). */
export const notReady = (error: unknown): boolean => error instanceof ApiError && error.status === 503;

/** The notes of one chat, oldest first. Every page is read (a chat has few), and again every POLL_MS while the tab is visible. */
export function useNotes(id: string) {
  const list = useCursorList<Note>({
    key: ['conversations', 'notes', id],
    poll: POLL_MS,
    fetcher: (cursor) =>
      api().GET('/v1/conversations/{id}/notes', {
        params: { path: { id }, query: { limit: 100, ...(cursor ? { cursor } : {}) } },
      }),
  });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = list;
  useEffect(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);
  return list;
}

export const addNote = (id: string, body: string, mentionIds: string[]) =>
  api().POST('/v1/conversations/{id}/notes', {
    params: { path: { id }, header: newKey() },
    body: { body, ...(mentionIds.length > 0 ? { mention_ids: mentionIds } : {}) },
  });
export const editNote = (id: string, noteId: string, body: string) =>
  api().PUT('/v1/conversations/{id}/notes/{note_id}', {
    params: { path: { id, note_id: noteId }, header: newKey() },
    body: { body },
  });
export const deleteNote = (id: string, noteId: string) =>
  api().DELETE('/v1/conversations/{id}/notes/{note_id}', {
    params: { path: { id, note_id: noteId }, header: newKey() },
  });
export const readMentions = (id: string) =>
  api().POST('/v1/conversations/{id}/mentions/read', { params: { path: { id }, header: newKey() } });

/** The file's bytes are the body, with the file's own type (no form, no name: the API never sees the file name). */
export const uploadAttachment = (id: string, file: File) =>
  api().POST('/v1/conversations/{id}/attachments', {
    params: { path: { id }, header: newKey() },
    body: file as unknown as string,
    bodySerializer: (b: unknown) => b as BodyInit,
    headers: { 'Content-Type': file.type },
  });

const quickKey = [INBOX_ROOT, 'quick-replies'] as const;

/** GET /v1/quick-replies, read when `enabled` (the list is opened), never with the thread. */
export function useQuickReplies(enabled: boolean) {
  return useQuery<QuickReply[]>({
    queryKey: quickKey,
    enabled,
    staleTime: 60_000,
    retry: false,
    queryFn: async () => (await unwrap(await api().GET('/v1/quick-replies'))).data,
  });
}

export const createQuickReply = (body: { shortcut: string; body: string; location_id: string | null }) =>
  api().POST('/v1/quick-replies', { params: { header: newKey() }, body });
export const updateQuickReply = (
  id: string,
  body: { shortcut: string; body: string; location_id: string | null },
) => api().PUT('/v1/quick-replies/{id}', { params: { path: { id }, header: newKey() }, body });
