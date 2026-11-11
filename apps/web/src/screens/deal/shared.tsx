// Pieces shared by the Deal screens. Same folder conventions as screens/contact/shared.tsx.
// Message ids: `deals.<screen>.<part>`. Record words only through entityLabel()/label().
import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { RecordHeader, RecordPage } from '@/components/patterns/record-page';
import { formatMoney } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { useRecord } from '@/records/hooks';
import { RecordDetail } from '@/records/record-states';

export type Deal = components['schemas']['Deal'];

/**
 * The deal in the address (`:id`), read through useRecord. The API never answers 301 for a Deal (only Contacts can
 * be merged), so the merge branch of useRecord never fires here.
 */
export function useDealRecord(id: string) {
  return useRecord<Deal>({
    apiResource: 'deals',
    entity: 'deal',
    id,
    fetcher: (dealId) => api().GET('/v1/deals/{id}', { params: { path: { id: dealId } } }),
  });
}

/**
 * The amount as money, or undefined when the API left it out (a caller who may not read revenue gets neither
 * `amount_minor` nor `currency`). Never 0 and never blank for an omitted amount.
 */
export function amountOf(deal: Deal): string | undefined {
  const { amount_minor: amount, currency } = deal as { amount_minor?: number; currency?: string };
  return amount === undefined || currency === undefined ? undefined : formatMoney(amount, currency);
}

/** A deal has no name of its own, so the heading is the record word; the amount is the first detail below. */
export function DealHeader() {
  return <RecordHeader title={entityLabel('deal', 'one')} />;
}

/** Frame of the Parties and Linked records tabs: reads the deal first, then renders `children` once it has loaded. */
export function DealTab({ children }: { children: (deal: Deal) => ReactNode }) {
  const { id = '' } = useParams();
  const query = useDealRecord(id);
  return (
    <RecordDetail query={query}>
      {(deal) => (
        <RecordPage>
          <DealHeader />
          {children(deal)}
        </RecordPage>
      )}
    </RecordDetail>
  );
}
