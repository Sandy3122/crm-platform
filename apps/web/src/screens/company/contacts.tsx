// /companies/:id/contacts: the Contacts linked to a Company. The API's row is `{ company_id, contact_id, role }`:
// there is NO name, so a row cannot say who the contact is. It shows the Contact word (and the role as words when
// there is one) and links to the Contact's own screen. This is an API gap: when the row carries a display name,
// show it as `primary`. No per-row Contact read (it would be up to a page of requests).
// The list is cursor-paged here (unlike a Contact's Companies), so the cursor is passed on.
import { Users } from 'lucide-react';
import { api } from '@/api/client';
import { codeLabel } from '@/lib/code-label';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, RelatedList } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { lower, t } from '@/records/t';
import { CompanyTab } from './shared';

function ContactsOfCompany({ companyId }: { companyId: string }) {
  const list = useCursorList({
    key: ['companies', companyId, 'contacts'],
    fetcher: (cursor) =>
      api().GET('/v1/companies/{id}/contacts', {
        params: { path: { id: companyId }, query: cursor ? { cursor } : {} },
      }),
  });
  const company = lower(entityLabel('company', 'one'));
  return (
    <RelatedList
      title={entityLabel('contact', 'many')}
      list={list}
      rowKey={(link) => link.contact_id}
      to={(link) => recordPath('contact', link.contact_id)}
      primary={() => entityLabel('contact', 'one')}
      secondary={(link) => (link.role ? codeLabel(link.role) : undefined)}
      empty={
        <EmptyPlace
          icon={Users}
          iconName="Users"
          title={t('companies.contacts.empty.title', 'No {things} for this {company} yet', {
            things: lower(entityLabel('contact', 'many')),
            company,
          })}
          description={t(
            'companies.contacts.empty.description',
            '{things} linked to this {company} will appear here.',
            { things: entityLabel('contact', 'many'), company },
          )}
        />
      }
    />
  );
}

export function Component() {
  return <CompanyTab>{(company) => <ContactsOfCompany companyId={company.id} />}</CompanyTab>;
}
