// What "fill older leads" and "values waiting for a meaning" read and write (M16-07, A3b). API: GET
// /v1/tracking/unmapped-values (`tracking.manage`), POST /v1/tracking/fill/preview and POST/GET /v1/tracking/fill
// (`tracking.manage` and `inquiries.view` for every Location; the server decides, a 403 is "not offered"). Reads are TanStack
// Queries in memory (emptied with the rest of the client state, api/clear.ts). The waiting values are never copied anywhere:
// not into the address, the title, storage or a log. The query key of the waiting values holds the URL name (a word the
// business chose, like utm_campaign), never a value.
import { useMutation, useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { ApiError } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useWrite, type WriteHeaders } from '@/records/write';
import { pollEvery } from './fill-rules';
import { startRefusal } from './fill-words';
import { MAPS } from './meaning-data';

type S = components['schemas'];
export type Unmapped = S['TrackingUnmappedValues'];
export type Preview = S['TrackingFillPreview'];
export type FillState = S['TrackingFillState'];

export const FILL = 'tracking-fill';

/** The values of one URL name that no meaning matches yet, most leads first (at most 200). */
export function useUnmapped(name: string) {
  return useQuery({
    // under the meanings' key, so saving a meaning reads the list again
    queryKey: [MAPS, 'unmapped', name],
    enabled: name !== '',
    retry: false,
    // a value list is never kept for later: it is read again every time it is shown
    staleTime: 0,
    gcTime: 0,
    queryFn: async () =>
      unwrap(await api().GET('/v1/tracking/unmapped-values', { params: { query: { name } } })),
  });
}

/** Whether older leads are being filled; read again every few seconds while it runs, and not otherwise. */
export function useFillState(enabled = true) {
  return useQuery({
    queryKey: [FILL, 'state'],
    enabled,
    retry: false,
    staleTime: 0,
    refetchInterval: (q) => pollEvery(q.state.data?.state),
    queryFn: async () => unwrap(await api().GET('/v1/tracking/fill')),
  });
}

/** Counts what a fill would change. It stores nothing, so it may be asked again as often as a person wants. */
export function usePreviewFill() {
  return useMutation<Preview, ApiError>({
    mutationFn: async () => unwrap(await api().POST('/v1/tracking/fill/preview', { body: {} })),
  });
}

/** Starts the fill with the tag of the count the person saw. One Idempotency-Key per start. */
export function useStartFill(opts: { answers: (error: ApiError) => boolean }) {
  return useWrite<{ settings_tag: string }, FillState>({
    resource: FILL,
    send: (body, h: WriteHeaders) =>
      api().POST('/v1/tracking/fill', { params: { header: { 'Idempotency-Key': h.idempotencyKey } }, body }),
    place: () => null,
    messageFor: startRefusal,
    answers: opts.answers,
  });
}
