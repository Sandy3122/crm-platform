// What the Billing screen reads (M11-16). One read, GET /v1/billing (`billing.view`): the bundle running today (else
// the one that ended last, else the next one), the renewal recorded after it, and the invoice records, newest first.
// Dates, amounts and numbers only: no name and no message text. The key holds no tenant or person; the cache is
// cleared on logout and tenant switch with the rest.
import { useQuery } from '@tanstack/react-query';
import { api, unwrap } from '@/api/client';
import type { components } from '@/api/schema.gen';

export type Billing = components['schemas']['Billing'];
export type BillingBundle = components['schemas']['BillingBundle'];
export type BillingInvoice = components['schemas']['BillingInvoice'];

export const ROOT = 'billing';

export function useBilling() {
  return useQuery({
    queryKey: [ROOT],
    queryFn: async () => unwrap(await api().GET('/v1/billing')),
    // days left and the payment state change when the operator records something; read when the page opens or the
    // person asks again, never served from an old copy
    staleTime: 0,
  });
}
