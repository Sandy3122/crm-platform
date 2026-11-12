// Saved views (UI1-07), the API's `/v1/saved-views`: a NAME plus a filter spec, never rows. Running a view means
// calling the list route with its filters, so every viewer sees only what their own permissions allow. What a view can
// hold is set by the API: only an entity type's built-in filters (ids and fixed words) and one custom field. The API
// cannot store COLUMNS (visible, hidden, order) or a default view yet; that needs a contract change first.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

export type SavedView = components['schemas']['SavedView'];
export type SavedViewEntity = SavedView['entity_type'];

/** The views the person may use for one entity type: their own and every shared one. */
export function useSavedViews(entity: SavedViewEntity, enabled = true) {
  return useQuery({
    queryKey: ['saved-views', entity],
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: async () =>
      (await unwrap(await api().GET('/v1/saved-views', { params: { query: { entity_type: entity } } }))).data,
  });
}
