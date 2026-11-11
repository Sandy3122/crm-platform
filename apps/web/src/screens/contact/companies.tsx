// /contacts/:id/companies: the Companies a Contact belongs to. The API does not page this list (`{data}` only,
// no cursor), so useCursorList is used with a fetcher that ignores the cursor; there is never a "Load more".
import { Building2 } from 'lucide-react';
import { api } from '@/api/client';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { lower, t } from '@/records/t';
import { ContactTab, emptyTitle } from './shared';

function CompaniesOfContact({ contactId }: { contactId: string }) {
  const list = useCursorList({
    key: ['contacts', contactId, 'companies'],
    fetcher: () => api().GET('/v1/contacts/{id}/companies', { params: { path: { id: contactId } } }),
  });
  return (
    <RelatedList
      title={entityLabel('company', 'many')}
      list={list}
      rowKey={(c) => c.id}
      to={(c) => recordPath('company', c.id)}
      primary={(c) => c.name}
      trailing={(c) => <StatusBadge status={c.status} />}
      paged={false}
      empty={
        <EmptyPlace
          icon={Building2}
          iconName="Building2"
          title={emptyTitle('company')}
          description={t(
            'contacts.companies.empty.description',
            '{things} this {contact} belongs to will appear here.',
            { things: entityLabel('company', 'many'), contact: lower(entityLabel('contact', 'one')) },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <ContactTab>{(contact) => <CompaniesOfContact contactId={contact.id} />}</ContactTab>;
}
