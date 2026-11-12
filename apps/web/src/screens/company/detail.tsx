// /companies/:id: the Company overview (M1-18b), copied from screens/contact/detail.tsx: useRecord inside
// RecordDetail (loading, error, 403, 404, 410), a header, then sections. The API sends name, status and custom
// fields only (no Location, no dates). The header carries Edit, Archive and Restore (actions.tsx). Custom fields have no definitions API yet, so their key is their label.
import type { ReactNode } from 'react';
import { useParams } from 'react-router';
import { RecordBody, RecordPage, RecordSection } from '@/components/patterns/record-page';
import { entityLabel } from '@/nav/labels';
import { FieldList, StatusBadge } from '@/records/display';
import { RecordDetail } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { CompanyRecordHeader } from './actions';
import { type Company, useCompanyRecord } from './shared';

function displayValue(value: unknown): ReactNode | null {
  if (value === null || value === '') return null;
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? t('records.yes', 'Yes') : t('records.no', 'No');
  return JSON.stringify(value);
}

function Overview({ company }: { company: Company }) {
  const customFields = Object.entries(company.custom_fields ?? {});
  return (
    <RecordPage>
      <CompanyRecordHeader company={company} />
      <RecordBody>
        <RecordSection title={t('companies.detail.details', 'Details')}>
          <FieldList
            fields={[
              {
                key: 'status',
                label: t('companies.detail.status', 'Status'),
                value: <StatusBadge status={company.status} />,
              },
            ]}
          />
          {company.status === 'archived' ? (
            <p className="mt-3 text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t(
                'companies.detail.archived.note',
                'This {company} is archived and accepts no new {contacts}.',
                {
                  company: lower(entityLabel('company', 'one')),
                  contacts: lower(entityLabel('contact', 'many')),
                },
              )}
            </p>
          ) : null}
        </RecordSection>
        {customFields.length > 0 ? (
          <RecordSection title={t('companies.detail.custom', 'Other details')}>
            <FieldList
              fields={customFields.map(([key, value]) => ({
                key,
                label: key, // field definitions have no API yet: the key is the only label available
                value: displayValue(value),
              }))}
            />
          </RecordSection>
        ) : null}
      </RecordBody>
    </RecordPage>
  );
}

export function Component() {
  const { id = '' } = useParams();
  const query = useCompanyRecord(id);
  return <RecordDetail query={query}>{(company) => <Overview company={company} />}</RecordDetail>;
}
