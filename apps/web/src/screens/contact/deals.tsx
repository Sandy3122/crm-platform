// /contacts/:id/deals: the Deals where this Contact is the primary contact. A row carries ids, an amount and
// dates; the amount may be omitted for people who may not read revenue, and then no amount is shown (not 0).
import { Handshake } from 'lucide-react';
import { api } from '@/api/client';
import { formatDate, formatMoney } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList, StatusBadge, statusWord } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { linkName } from '@/records/link-name';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { ContactTab, emptyTitle } from './shared';

function DealsOfContact({ contactId }: { contactId: string }) {
  const list = useCursorList({
    key: ['contacts', contactId, 'deals'],
    fetcher: (cursor) =>
      api().GET('/v1/contacts/{id}/deals', {
        params: { path: { id: contactId }, query: cursor ? { cursor } : {} },
      }),
  });
  const locations = useLocations();
  // amount and currency are left out by the API when the caller may not read revenue: the row then names the record
  const amount = (d: { amount_minor?: number; currency?: string; location_id: string | null }) =>
    d.amount_minor === undefined || d.currency === undefined
      ? undefined
      : formatMoney(d.amount_minor, d.currency, locations.placeFor(d.location_id));
  const created = (d: { created_at: string; location_id: string }) =>
    t('contacts.deals.created', 'Created {date}', {
      date: formatDate(d.created_at, locations.placeFor(d.location_id)),
    });
  return (
    <RelatedList
      title={entityLabel('deal', 'many')}
      list={list}
      rowKey={(d) => d.id}
      to={(d) => recordPath('deal', d.id)}
      primary={(d) => amount(d) ?? entityLabel('deal', 'one')}
      secondary={(d) => created(d)}
      // everything the row shows, in the order it shows it, then what tells rows apart
      linkName={(d) =>
        linkName(
          [amount(d) ?? entityLabel('deal', 'one'), created(d), statusWord(d.outcome)],
          [amount(d) ? lower(entityLabel('deal', 'one')) : undefined, locations.nameOf(d.location_id)],
        )
      }
      trailing={(d) => <StatusBadge status={d.outcome} />}
      empty={
        <EmptyPlace
          icon={Handshake}
          iconName="Handshake"
          title={emptyTitle('deal')}
          description={t(
            'contacts.deals.empty.description',
            '{things} where this {contact} is the main {contact} will appear here.',
            { things: entityLabel('deal', 'many'), contact: lower(entityLabel('contact', 'one')) },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <ContactTab>{(contact) => <DealsOfContact contactId={contact.id} />}</ContactTab>;
}
