// What the "sharing with ad platforms" panel reads and writes (M16-11a part 2). The key starts with `contacts` and holds the
// Contact's id only, so a save of any kind that refreshes `contacts` reads it again, and clearClientState() empties it with
// the rest of the query cache (api/clear.ts). Nothing here is kept outside memory.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { WriteHeaders } from '@/records/write';
import type { AdSharing, Choice } from './ad-sharing-rules';

export const adSharingKey = (contactId: string) => ['contacts', contactId, 'ad-sharing'] as const;

export const readAdSharing = async (contactId: string): Promise<AdSharing> => {
  const r = await api().GET('/v1/contacts/{id}/ad-sharing', { params: { path: { id: contactId } } });
  // the server names what this person may do here in `Allow`; no such header: unknown, and no button is drawn
  const allow = r.response.headers.get('allow');
  return { ...(await unwrap(r)), ...(allow === null ? {} : { can_record: /\bPOST\b/i.test(allow) }) };
};

/** No retry: a refusal (403, 404, 410) is final, and the panel draws nothing for those. */
export function useAdSharing(contactId: string) {
  return useQuery({
    queryKey: adSharingKey(contactId),
    retry: false,
    queryFn: () => readAdSharing(contactId),
  });
}

/** One record, added to the person's history. The server fences nothing with If-Match: it only adds a line. */
export const recordAdSharing = (contactId: string) => (body: { choice: Choice }, h: WriteHeaders) =>
  api().POST('/v1/contacts/{id}/ad-sharing', {
    params: { path: { id: contactId }, header: { 'Idempotency-Key': h.idempotencyKey } },
    body,
  });
