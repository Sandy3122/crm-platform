// Pieces shared by the Company screens (same folder conventions as screens/contact/shared.tsx).
// Message ids: `companies.<screen>.<part>`. Record words only through entityLabel()/label().
import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { api } from '@/api/client';
import type { components } from '@/api/schema.gen';
import { RecordHeader, RecordPage } from '@/components/patterns/record-page';
import { useRecord } from '@/records/hooks';
import { RecordDetail } from '@/records/record-states';

export type Company = components['schemas']['Company'];

/**
 * The company in the address (`:id`), read through useRecord. The API never answers 301 for a Company (only
 * Contacts can be merged), so the merge branch of useRecord simply never fires here.
 */
export function useCompanyRecord(id: string) {
  return useRecord<Company>({
    apiResource: 'companies',
    entity: 'company',
    id,
    fetcher: (companyId) => api().GET('/v1/companies/{id}', { params: { path: { id: companyId } } }),
  });
}

/** The name on the record page is page content (never the document title or the address). */
export function CompanyHeader({ company }: { company: Company }) {
  return <RecordHeader title={company.name} />;
}

/**
 * Frame of the Company tab screen: reads the company first. `children` is rendered only after the company has
 * loaded, and must be a component (it owns the hooks of its own list).
 */
export function CompanyTab({ children }: { children: (company: Company) => ReactNode }) {
  const { id = '' } = useParams();
  const query = useCompanyRecord(id);
  return (
    <RecordDetail query={query}>
      {(company) => (
        <RecordPage>
          <CompanyHeader company={company} />
          {children(company)}
        </RecordPage>
      )}
    </RecordDetail>
  );
}
