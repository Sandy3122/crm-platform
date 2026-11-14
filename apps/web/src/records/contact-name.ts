// The name of the contact a record is about, for the link text on a detail screen (Activity, Lead, Deal).
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';

/**
 * A plain query under an ids-only key, NOT useRecord: useRecord would move the address to a merged contact's
 * survivor and take the person off the record they were on, and would share the contact screen's cache key with a
 * different data shape. The browser follows a 301 itself, so a merged contact shows the survivor's name. Any
 * failure (403, 404, 410, 500) leaves `name` undefined and the link reads "Open contact": a missing nicety, never
 * an error page. One read per detail screen, never one per list row.
 */
export function useContactNameQuery(contactId: string | null | undefined) {
  return useQuery({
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
}

export function useContactName(contactId: string | null | undefined) {
  return useContactNameQuery(contactId).data as string | undefined;
}
