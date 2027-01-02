// What the Lead log reads and writes (M15-L5). API: GET /v1/lead-log, GET /v1/lead-log/{id}, POST .../send-again and
// .../dismiss (`integrations.view` to read, `integrations.manage` to act). Every read is a TanStack Query in memory (emptied
// with the rest of the client state, api/clear.ts) under a key that holds codes and one id only: never a name or a value.
// The open entry is read with gcTime 0, so its fields leave memory when the sheet closes. Every write goes through useWrite:
// one Idempotency-Key per submit, and the list is read again after it.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { useCursorList } from '@/records/hooks';
import { useWrite, type WriteHeaders } from '@/records/write';
import { type LeadLogFilter, type LeadLogRow, queryOf } from './lead-log-rules';

type S = components['schemas'];

export const ROOT = 'lead-log';
const PAGE = 50;

/** The log, newest first, 50 at a time. The key holds the filter codes and nothing else. */
export function useLeadLog(filter: LeadLogFilter) {
  return useCursorList<LeadLogRow>({
    key: [ROOT, 'list', filter.sourceKind, filter.sourceId, filter.result, filter.days],
    fetcher: (cursor) =>
      api().GET('/v1/lead-log', {
        params: { query: { ...queryOf(filter, Date.now()), limit: PAGE, ...(cursor ? { cursor } : {}) } },
      }),
  });
}

/** One entry. Kept in memory only while the sheet is open. */
export function useLeadLogDetail(id: string | null) {
  return useQuery({
    queryKey: [ROOT, 'detail', id],
    enabled: id !== null,
    retry: false,
    gcTime: 0,
    queryFn: async () => unwrap(await api().GET('/v1/lead-log/{id}', { params: { path: { id: id ?? '' } } })),
  });
}

type Result<W> = Promise<{ data?: W; error?: unknown; response: Response }>;
const plain = (h: WriteHeaders) => ({ 'Idempotency-Key': h.idempotencyKey });

export const sendAgain =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<S['LeadLogSendAgain']> =>
    api().POST('/v1/lead-log/{id}/send-again', { params: { path: { id }, header: plain(h) } });

export const dismiss =
  (id: string) =>
  (_: Record<string, never>, h: WriteHeaders): Result<S['LeadLogDismiss']> =>
    api().POST('/v1/lead-log/{id}/dismiss', { params: { path: { id }, header: plain(h) } });

/** One action on one entry. After it the list and the open entry are read again. */
export function useLeadLogWrite<W>(opts: {
  recordId: string;
  send: (body: Record<string, never>, h: WriteHeaders) => Result<W>;
  messageFor: (status: number) => string | null;
}) {
  return useWrite<Record<string, never>, W>({
    resource: ROOT,
    recordId: opts.recordId,
    precondition: 'none',
    // another person already dealt with it, or it is gone: the list is read again
    goneOn404: true,
    // the sources' own lists show the same entries
    also: [['lead-sources']],
    place: () => null,
    send: opts.send,
    messageFor: (error) => opts.messageFor(error.status),
  });
}
