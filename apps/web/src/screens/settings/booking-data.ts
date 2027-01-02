// The lists of Settings > Workspace > Booking setup (M15-DEL-UI3): every booking service, every bookable resource (all
// Locations, and people with no fixed Location) and every resource type. One cache root, `scheduling`, so a save or a
// delete reads the calendar's lists again too. The services list is the calendar's own query (one request, one entry).
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { allPages, PAGE, type Resource, useServices } from '../calendar/data';

export type ResourceType = components['schemas']['ResourceType'];
export type { Resource, Service } from '../calendar/data';
export { useServices };

export const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';

/** A whole number typed in a field, inside the server's limits; null when it is not one. */
export function wholeNumber(text: string, min: number, max: number): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,4}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= min && n <= max ? n : null;
}

/** the cache root every scheduling read lives under (the calendar's too) */
export const SCHEDULING = 'scheduling';

/** GET /v1/scheduling/resources with no Location filter: what this person may see, every Location. */
export function useAllResources() {
  return useQuery({
    queryKey: [SCHEDULING, 'resources', 'all'],
    retry: false,
    queryFn: () =>
      allPages<Resource>(async (cursor) =>
        unwrap(
          await api().GET('/v1/scheduling/resources', {
            params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
          }),
        ),
      ),
  });
}

/** GET /v1/scheduling/resource-types. */
export function useResourceTypes() {
  return useQuery({
    queryKey: [SCHEDULING, 'resource-types'],
    retry: false,
    queryFn: () =>
      allPages<ResourceType>(async (cursor) =>
        unwrap(
          await api().GET('/v1/scheduling/resource-types', {
            params: { query: { limit: PAGE, ...(cursor ? { cursor } : {}) } },
          }),
        ),
      ),
  });
}
