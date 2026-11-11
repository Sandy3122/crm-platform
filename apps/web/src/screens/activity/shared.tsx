// Pieces shared by the Activity screens (API name: task; UI word via entityLabel('task')). Same folder
// conventions as screens/contact/shared.tsx. Message ids: `activities.<screen>.<part>`.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { codeLabel } from '@/lib/code-label';
import { useRecord } from '@/records/hooks';
import { t } from '@/records/t';

export type Activity = components['schemas']['Task'];

/** The states the list API accepts for `state` (enum of GET /v1/tasks). */
export const STATES = ['open', 'done', 'cancelled'] as const;
export type ActivityState = (typeof STATES)[number];

/** The activity in the address (`:id`). A task cannot be merged: the merge branch of useRecord never fires. */
export function useActivityRecord(id: string) {
  return useRecord<Activity>({
    apiResource: 'tasks',
    entity: 'task',
    id,
    fetcher: (taskId) => api().GET('/v1/tasks/{id}', { params: { path: { id: taskId } } }),
  });
}

/** The type code as words ("Call back"): the type is a free code with no definitions API yet. */
export const typeLabel = (activity: Activity): string => codeLabel(activity.type_code);

/** A title is optional: the type's words stand in for it, so a row or heading is never blank. */
export const activityTitle = (activity: Activity): string => activity.title || typeLabel(activity);

/**
 * A task with no Location (`location_id: null`) is tenant-wide: it belongs to every Location. Its times use the
 * zone fallback of records/lookups.ts (first Location's zone, else UTC), and this word stands where a Location
 * name would be.
 */
export const tenantWide = (): string => t('activities.location.tenantWide', 'All Locations');

/**
 * The name of the contact an activity is about, for the link text on the detail screen. A plain query under an
 * ids-only key, NOT useRecord: useRecord would move the address to a merged contact's survivor and take the person
 * off the activity, and would share the contact screen's cache key with a different data shape. The browser follows
 * a 301 itself, so a merged contact shows the survivor's name. Any failure (403, 404, 410, 500) leaves `name`
 * undefined and the link reads "Open contact": a missing nicety, never an error page.
 */
export function useContactName(contactId: string | null | undefined) {
  const query = useQuery({
    queryKey: ['contacts', contactId, 'name'],
    enabled: Boolean(contactId),
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      const contact = await unwrap(
        await api().GET('/v1/contacts/{id}', { params: { path: { id: contactId ?? '' } } }),
      );
      return contact.name;
    },
  });
  return query.data as string | undefined;
}
