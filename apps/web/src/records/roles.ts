// The roles of the workspace and the whole permission catalogue (UI1-13), the API's `GET /v1/roles` (needs
// `roles.manage`). One query key `['roles']`, so the Roles matrix and the Team role editor share one request.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';

export function useRoles(enabled = true) {
  return useQuery({
    queryKey: ['roles'],
    enabled,
    retry: false,
    staleTime: 60_000,
    queryFn: async () => unwrap(await api().GET('/v1/roles')),
  });
}
