// Paying online (M17-14). One read, GET /v1/billing/online (`billing.pay`): the provider, the links being made or open,
// and automatic renewal. Three writes, each one request with its own Idempotency-Key: pay a due bundle, turn renewal on,
// turn it off. A 403 means this person may not pay: the screen then shows nothing of it. While a link or renewal is being
// made at the provider the read repeats every few seconds until it is ready. No card data ever reaches the CRM.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api, unwrap } from '@/api/client';
import { type BillingOnline, waiting } from './billing-online-rules';

export const ONLINE = 'billing-online';

export function useBillingOnline() {
  return useQuery<BillingOnline, ApiError>({
    queryKey: [ONLINE],
    queryFn: async () => unwrap(await api().GET('/v1/billing/online')),
    retry: (count, e) => !(e instanceof ApiError && e.status < 500) && count < 2,
    staleTime: 0,
    refetchInterval: (q) => (waiting(q.state.data) ? 3_000 : false),
  });
}

function useOnlineWrite<V>(send: (v: V) => Promise<unknown>) {
  const client = useQueryClient();
  return useMutation<unknown, ApiError, V>({
    mutationFn: send,
    onSettled: () => client.invalidateQueries({ queryKey: [ONLINE] }),
  });
}

export const usePay = () =>
  useOnlineWrite(async (bundleId: string) =>
    unwrap(
      await api().POST('/v1/billing/bundles/{bundle_id}/pay', {
        params: { path: { bundle_id: bundleId }, header: { 'Idempotency-Key': crypto.randomUUID() } },
      }),
    ),
  );

export const useRenewal = () =>
  useOnlineWrite(async (on: boolean) =>
    unwrap(
      on
        ? await api().POST('/v1/billing/renewal', {
            params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          })
        : await api().POST('/v1/billing/renewal/cancel', {
            params: { header: { 'Idempotency-Key': crypto.randomUUID() } },
          }),
    ),
  );
