// TanStack Query defaults for staff screens. Nothing is persisted (no persister, no browser storage): the
// cache lives in memory and clearClientState() empties it. Retries here are for reads that failed on the
// server or the network; the client already waited out 409 request_in_progress and 429 (client.ts).
import { QueryClient } from '@tanstack/react-query';
import { ApiError } from './errors';

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        retry: (failures, error) =>
          failures < 2 &&
          !(error instanceof ApiError && (error.status < 500 || error.code === 'tenant_maintenance')),
      },
      mutations: { retry: false },
    },
  });
}

export const queryClient = createQueryClient();
