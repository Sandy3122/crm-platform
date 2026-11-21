// Data hooks for the record screens. Every read goes through the generated API client and TanStack Query
// (PADR-070); the cache lives in memory and is emptied by clearClientState(). Query keys hold the resource name
// and ids or categories only: never a name, a phone, an e-mail or any search text (PADR-070 §7).
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { unwrap } from '@/api/client';
import { ApiError } from '@/api/errors';
import type { EntityKey } from '@/nav/entities';
import { listPath } from '@/nav/paths';
import { type RecordRead, readRecord } from './read';

type ApiResult<T> = { data?: T; error?: unknown; response: Response };

export type { RecordRead };

/**
 * Reads one record. If it was merged, the API answers 301 and the browser follows to the survivor; this notices
 * that, takes the survivor's id and moves the address to it (replacing the dead entry in the history, keeping the
 * tab), carrying a flag in the navigation state so the screen can say what happened.
 *
 * `apiResource` is the name in the API path (`contacts`, `inquiries`); `entity` is the record type, from which the
 * screen's path comes out of the navigation config (nav/paths.ts: `contact` is `/contacts`, `inquiry` is `/leads`),
 * so there is no path string to keep in step by hand.
 *
 * The data also holds `etag`, the version the next edit sends as `If-Match` (read.ts).
 */
export function useRecord<T>(opts: {
  apiResource: string;
  entity: EntityKey;
  id: string;
  fetcher: (id: string) => Promise<ApiResult<T>>;
}) {
  const { apiResource, entity, id, fetcher } = opts;
  const screenPath = listPath(entity);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const query = useQuery<RecordRead<T>>({
    queryKey: [apiResource, id],
    queryFn: () => readRecord(apiResource, id, fetcher),
  });
  const survivorId = query.data?.survivorId ?? null;
  useEffect(() => {
    if (!survivorId) return;
    // keep the tab the person was on (`/contacts/:old/deals` goes to `/contacts/:survivor/deals`)
    const base = `${screenPath}/${id}`;
    const rest = pathname.startsWith(base) ? pathname.slice(base.length) : '';
    const tab = /^\/[a-z-]+$/.test(rest) ? rest : '';
    void navigate(`${screenPath}/${survivorId}${tab}`, { replace: true, state: { merged: true } });
  }, [survivorId, id, screenPath, pathname, navigate]);
  return query;
}

interface CursorPage<T> {
  data: T[];
  next_cursor?: string | null;
}

/**
 * A cursor-paged list. The cursor is opaque and stays in memory (TanStack Query), never in the address.
 * `key` may hold filters that are ids or categories; never search text.
 *
 * A page that arrives after a redirect is an error, never rows: a merged Contact's sub-lists answer 301 to the
 * survivor's list, and showing the survivor's rows under the old id would mix up whose they are. Screens of a
 * record's tabs therefore read the record first (useRecord follows the merge and moves the address) and pass
 * `enabled` only once it has loaded.
 * A list the API does not page (`{data}` only) works too: its fetcher ignores the cursor and `next_cursor` is absent.
 */
export function useCursorList<T>(opts: {
  key: readonly unknown[];
  fetcher: (cursor: string | null) => Promise<ApiResult<CursorPage<T>>>;
  enabled?: boolean;
  /** read the list again this often (ms) while the tab is visible; a hidden tab waits and a focus reads it again */
  poll?: number;
}) {
  const query = useInfiniteQuery({
    queryKey: opts.key,
    enabled: opts.enabled ?? true,
    ...(opts.poll
      ? { refetchInterval: opts.poll, refetchIntervalInBackground: false, staleTime: opts.poll / 2 }
      : {}),
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const result = await opts.fetcher(pageParam);
      if (result.response.redirected) throw new ApiError({ status: 502, code: 'merge_redirect_unreadable' });
      return unwrap(result);
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });
  const rows = query.data?.pages.flatMap((page) => page.data) ?? [];
  return { ...query, rows };
}
