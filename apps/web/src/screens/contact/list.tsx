// /contacts: the Contacts list (M1-18b). The pattern for the other record types' lists: a heading that is always
// drawn, then RecordList (loading, error, not permitted, empty) around LoadMoreTable (rows, links, load more).
// The API lists active Contacts in id order with no search or sort, so sorting a column orders only the rows
// loaded so far (see records/load-more-table.tsx).
import { Users } from 'lucide-react';
import { useMemo } from 'react';
import { api } from '@/api/client';
import type { ColumnDef } from '@/components/patterns/data-table';
import { RecordPage } from '@/components/patterns/record-page';
import { Badge } from '@/components/ui/badge';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { minorBadge } from '@/records/age-group';
import { EmptyPlace, ListHeader } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { LoadMoreTable, RowLink } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { NewContactButton } from './actions';
import { type Contact, primaryPoint } from './shared';

export function Component() {
  const list = useCursorList({
    key: ['contacts', 'list'],
    fetcher: (cursor) => api().GET('/v1/contacts', { params: { query: cursor ? { cursor } : {} } }),
  });
  const locations = useLocations();
  const columns = useMemo<ColumnDef<Contact>[]>(
    () => [
      {
        id: 'name',
        accessorFn: (c) => c.name,
        header: t('contacts.list.col.name', 'Name'),
        cell: ({ row }) => (
          <span className="inline-flex items-center gap-2">
            <RowLink to={recordPath('contact', row.original.id)}>{row.original.name}</RowLink>
            {(() => {
              const minor = minorBadge(row.original.is_minor);
              return minor ? <Badge variant={minor.variant}>{minor.label}</Badge> : null;
            })()}
          </span>
        ),
      },
      {
        id: 'contact_point',
        accessorFn: (c) => primaryPoint(c)?.display ?? '',
        header: t('contacts.list.col.point', 'Phone or e-mail'),
        enableSorting: false,
        // the server's `display`, never formatted here; dir="auto" keeps digits in reading order in right-to-left
        cell: ({ row }) => <span dir="auto">{primaryPoint(row.original)?.display}</span>,
      },
      {
        id: 'location',
        accessorFn: (c) => locations.nameOf(c.location_id) ?? '',
        header: t('contacts.list.col.location', 'Location'),
        cell: ({ row }) => locations.nameOf(row.original.location_id) ?? null,
      },
    ],
    [locations],
  );
  const things = entityLabel('contact', 'many');
  return (
    <RecordPage>
      <ListHeader
        actions={<NewContactButton />}
        title={things}
        description={t('contacts.list.description', 'People you work with, across your Locations.')}
      />
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Users}
            iconName="Users"
            title={t('contacts.list.empty.title', 'No {things} yet', { things: lower(things) })}
            description={t(
              'contacts.list.empty.description',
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
          rowHref={(c) => recordPath('contact', c.id)}
        />
      </RecordList>
    </RecordPage>
  );
}
