// Small lookups the record screens share. Each is one TanStack Query under a fixed key (no ids, no names in the
// key), kept in memory and emptied by clearClientState() with the rest of the query cache (api/clear.ts), so a
// tenant switch or logout never leaves another tenant's Locations or stages behind.
//
// A lookup never blocks a screen: while it loads, or if the call is refused (403) or fails, the screen shows the
// record without the looked-up words (a Location name is left out, a stage reads "Unknown stage") and the times
// use the fallback zone. Never an error page for a missing nicety.
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, unwrap } from '@/api/client';
import { buildLocationLookup, type LocationInfo, type LocationLookup } from './location-lookup';

/** Pages followed at most (200 per page): a tenant has a handful of Locations, so this is a safety cap only. */
const MAX_PAGES = 5;
const EMPTY = buildLocationLookup([]);

/** GET /v1/locations, all pages up to the cap. Key `['locations']`. */
export function useLocations(): LocationLookup & { isLoading: boolean; isError: boolean } {
  const query = useQuery({
    queryKey: ['locations'],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const all: LocationInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await unwrap(
          await api().GET('/v1/locations', {
            params: { query: { limit: 200, ...(cursor ? { cursor } : {}) } },
          }),
        );
        all.push(...result.data);
        if (!result.next_cursor) break;
        cursor = result.next_cursor;
      }
      return all;
    },
  });
  const lookup = useMemo(() => (query.data ? buildLocationLookup(query.data) : EMPTY), [query.data]);
  return { ...lookup, isLoading: query.isPending, isError: query.isError };
}

/**
 * GET /v1/inquiry-stages (retired stages included). Key `['inquiry-stages']`. A Lead row carries only its
 * `stage_id`; `stageName` turns it into the stage's label. The call needs `inquiries.view` or
 * `inquiry_settings.manage`: if it is refused, the id is unknown, so `stageName` returns undefined and the screen
 * says "Unknown stage" (a row has no stage code to fall back on).
 */
export function useInquiryStages() {
  const query = useQuery({
    queryKey: ['inquiry-stages'],
    staleTime: 5 * 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/inquiry-stages')).then((r) => r.data),
  });
  const byId = useMemo(() => new Map((query.data ?? []).map((s) => [s.id, s])), [query.data]);
  return {
    isLoading: query.isPending,
    isError: query.isError,
    stageName: (id: string | null | undefined): string | undefined => (id ? byId.get(id)?.label : undefined),
    /** the stage's category (open, won, lost), for a status badge */
    stageCategory: (id: string | null | undefined) => (id ? byId.get(id)?.category : undefined),
  };
}
