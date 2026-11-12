// /companies: the Companies list (M1-18b), copied from screens/contact/list.tsx. The only filter is the API's
// `include_archived`: a switch kept in memory (component state and the query key as a boolean), never in the
// address or storage. The switch sits OUTSIDE RecordList so it stays when the list is empty, loading or refused
// and the filter can always be undone. The API lists in id order with no search or sort: sorting a column orders
// only the rows loaded so far.
import { Building2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { api } from '@/api/client';
import type { ColumnDef } from '@/components/patterns/data-table';
import { RecordPage } from '@/components/patterns/record-page';
import { Switch } from '@/components/ui/switch';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, ListHeader, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { LoadMoreTable, RowLink } from '@/records/load-more-table';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { NewCompanyButton } from './actions';
import type { Company } from './shared';

export function Component() {
  const [includeArchived, setIncludeArchived] = useState(false);
  const list = useCursorList({
    key: ['companies', 'list', { includeArchived }],
    fetcher: (cursor) =>
      api().GET('/v1/companies', {
        params: {
          query: { ...(cursor ? { cursor } : {}), ...(includeArchived ? { include_archived: true } : {}) },
        },
      }),
  });
  const columns = useMemo<ColumnDef<Company>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (c) => c.name,
        header: t('companies.list.col.name', 'Name'),
        cell: ({ row }) => <RowLink to={recordPath('company', row.original.id)}>{row.original.name}</RowLink>,
      },
      {
        id: 'status',
        accessorFn: (c) => c.status,
        header: t('companies.list.col.status', 'Status'),
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
    ],
    [],
  );
  const things = entityLabel('company', 'many');
  return (
    <RecordPage>
      <ListHeader
        actions={<NewCompanyButton />}
        title={things}
        description={t('companies.list.description', 'Organisations your {contacts} belong to.', {
          contacts: lower(entityLabel('contact', 'many')),
        })}
      />
      <Switch isSelected={includeArchived} onChange={setIncludeArchived}>
        {t('companies.list.archived', 'Show archived')}
      </Switch>
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Building2}
            iconName="Building2"
            title={
              includeArchived
                ? t('companies.list.empty.archived.title', 'No {things}', { things: lower(things) })
                : t('companies.list.empty.title', 'No {things} yet', { things: lower(things) })
            }
            description={t(
              'companies.list.empty.description',
              '{things} you add or import will appear here.',
              { things },
            )}
          />
        }
      >
        <LoadMoreTable
          label={things}
          list={list}
          columns={columns}
          getRowId={(c) => c.id}
          rowHref={(c) => recordPath('company', c.id)}
        />
      </RecordList>
    </RecordPage>
  );
}
