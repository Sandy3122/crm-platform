// Requests from platform operators to look into this workspace (M10-09), the API's `GET /v1/operator-access-requests`
// and `POST .../{id}/approve|deny|revoke` (all need `operator_access.manage`). One query key, so a decision made on
// the screen and a list read again after a refusal share one cached list. A decision answers the request after the
// decision, which replaces its row at once; a refusal reads the list again, so the screen agrees with the server (a
// request that another admin already decided answers 409 `operator_access_not_open`). Nothing is kept outside memory.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

export type OperatorAccessRequest = components['schemas']['OperatorAccessRequest'];
type RequestList = components['schemas']['OperatorAccessRequestList'];
export type Decision = 'approve' | 'deny' | 'revoke';

export const OPERATOR_ACCESS_KEY = ['operator-access-requests'] as const;

export function useOperatorAccessRequests() {
  return useQuery({
    queryKey: OPERATOR_ACCESS_KEY,
    retry: false,
    queryFn: async () => unwrap(await api().GET('/v1/operator-access-requests')),
  });
}

export function useDecideOperatorAccess() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, decision }: { id: string; decision: Decision }) => {
      const params = { path: { id }, header: { 'Idempotency-Key': crypto.randomUUID() } };
      switch (decision) {
        case 'approve':
          return unwrap(await api().POST('/v1/operator-access-requests/{id}/approve', { params }));
        case 'deny':
          return unwrap(await api().POST('/v1/operator-access-requests/{id}/deny', { params }));
        case 'revoke':
          return unwrap(await api().POST('/v1/operator-access-requests/{id}/revoke', { params }));
      }
    },
    onSuccess: (updated) => {
      queryClient.setQueryData<RequestList>(OPERATOR_ACCESS_KEY, (list) =>
        list ? { ...list, data: list.data.map((r) => (r.id === updated.id ? updated : r)) } : list,
      );
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: OPERATOR_ACCESS_KEY });
    },
  });
}
