// /contacts/:id/deals: the Deals where this Contact is the primary contact. A row carries ids, an amount and
// dates; the amount may be omitted for people who may not read revenue, and then no amount is shown (not 0).
import { Handshake } from 'lucide-react';
import { api } from '@/api/client';
import { formatDate, formatMoney } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { recordLinkName } from '@/records/link-name';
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
  return (
    <RelatedList
      title={entityLabel('deal', 'many')}
      list={list}
      rowKey={(d) => d.id}
      to={(d) => recordPath('deal', d.id)}
      primary={(d) =>
        // amount and currency are left out by the API when the caller may not read revenue
        d.amount_minor === undefined || d.currency === undefined
          ? entityLabel('deal', 'one')
          : formatMoney(d.amount_minor, d.currency)
      }
      secondary={(d) =>
        t('contacts.deals.created', 'Created {date}', {
          date: formatDate(d.created_at, locations.zoneFor(d.location_id)),
        })
      }
      linkName={(d) =>
        recordLinkName({
          record: entityLabel('deal', 'one'),
          label:
            d.amount_minor === undefined || d.currency === undefined
              ? undefined
              : formatMoney(d.amount_minor, d.currency),
          date: formatDate(d.created_at, locations.zoneFor(d.location_id)),
          location: locations.nameOf(d.location_id),
        })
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
