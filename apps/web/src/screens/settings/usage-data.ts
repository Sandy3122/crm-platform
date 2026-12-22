// What the Usage and plan screen reads (M11-05). One read, GET /v1/usage (`usage.view`): the plan, every limit with
// this month's use, and this month's WhatsApp volume by category. Numbers and codes only: no name and no message
// text. The key holds no tenant or person; the cache is cleared on logout and tenant switch with the rest.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

export type Usage = components['schemas']['Usage'];

export const ROOT = 'usage';
export const AUTOMATIONS_PATH = '/settings/automations/workflows';

export function useUsage() {
  return useQuery({
    queryKey: [ROOT],
    queryFn: async () => unwrap(await api().GET('/v1/usage')),
    // a count of this month, read when the page opens or the person asks again; never served from an old copy
    staleTime: 0,
  });
}
