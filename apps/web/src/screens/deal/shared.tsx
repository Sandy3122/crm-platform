// Pieces shared by the Deal screens. Same folder conventions as screens/contact/shared.tsx.
// Message ids: `deals.<screen>.<part>`. Record words only through entityLabel()/label().
import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { RecordHeader, RecordPage } from '@/components/patterns/record-page';
import { formatMoney, type Place } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { useContactName } from '@/records/contact-name';
import { statusVariant } from '@/records/display';
import { outcomeWord } from '@/records/filters';
import { useRecord } from '@/records/hooks';
import { useLocations } from '@/records/lookups';
import { RecordDetail } from '@/records/record-states';
import { t } from '@/records/t';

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
export function amountOf(deal: Deal, place?: Place | null): string | undefined {
  const { amount_minor: amount, currency } = deal as { amount_minor?: number; currency?: string };
  return amount === undefined || currency === undefined ? undefined : formatMoney(amount, currency, place);
}

/**
 * A deal has no name of its own, so the heading says what it is worth and whose it is: "AED 1,200.00 · Test
 * Contact One". The amount is left out when the API omitted it, the name until the contact read answers (and for
 * good if it is refused); with neither, the heading is the record word. The name is page content only (never the
 * document title or the address). The outcome sits beside it.
 */
export function DealHeader({ deal, actions }: { deal: Deal; actions?: ReactNode }) {
  const name = useContactName(deal.primary_contact_id);
  const locations = useLocations();
  const amount = amountOf(deal, locations.placeFor(deal.location_id));
  const word = entityLabel('deal', 'one');
  const title =
    amount && name
      ? t('deals.header.title', '{amount} · {name}', { amount, name })
      : (amount ?? (name ? t('deals.header.titleNoAmount', '{deal} · {name}', { deal: word, name }) : word));
  return (
    <RecordHeader
      title={title}
      status={{ label: outcomeWord(deal.outcome), variant: statusVariant(deal.outcome) }}
      actions={actions}
    />
  );
}

/** Frame of the Parties and Linked records tabs: reads the deal first, then renders `children` once it has loaded. */
export function DealTab({ children }: { children: (deal: Deal) => ReactNode }) {
  const { id = '' } = useParams();
  const query = useDealRecord(id);
  return (
    <RecordDetail query={query}>
      {(deal) => (
        <RecordPage>
          <DealHeader deal={deal} />
          {children(deal)}
        </RecordPage>
      )}
    </RecordDetail>
  );
}
