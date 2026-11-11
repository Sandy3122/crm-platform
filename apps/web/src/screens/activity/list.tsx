// /activities: the Activities list (M1-18b), copied from screens/contact/list.tsx. The state filter is the API's
// `state` query: a labelled select kept in memory (component state and the query key), never in the address or
// storage. It sits OUTSIDE RecordList so it stays when a state has no rows, while loading or when refused, and
// the filter can always be undone. The API lists in its own order with no search or sort: sorting a column orders
// only the rows loaded so far.
import { ListChecks } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import type { Key } from 'react-aria-components';
import { api } from '@/api/client';
import type { ColumnDef } from '@/components/patterns/data-table';
import { RecordPage } from '@/components/patterns/record-page';
import { Select, SelectItem } from '@/components/ui/select';
import { formatDateTime } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, ListHeader, StatusBadge } from '@/records/display';
import { useCursorList } from '@/records/hooks';
import { LoadMoreTable, RowLink } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { type Activity, type ActivityState, activityTitle, STATES, tenantWide, typeLabel } from './shared';

const ALL = 'all';

function stateWord(state: ActivityState): string {
  switch (state) {
    case 'open':
      return t('status.open', 'Open');
    case 'done':
      return t('status.done', 'Done');
    case 'cancelled':
      return t('status.cancelled', 'Cancelled');
  }
}

export function Component() {
  const [state, setState] = useState<ActivityState | null>(null);
  const labelId = useId();
  const list = useCursorList({
    key: ['tasks', 'list', { state: state ?? ALL }],
    fetcher: (cursor) =>
      api().GET('/v1/tasks', {
        params: { query: { ...(cursor ? { cursor } : {}), ...(state ? { state } : {}) } },
      }),
  });
  const locations = useLocations();
  const columns = useMemo<ColumnDef<Activity>[]>(
    () => [
      {
        id: 'title',
        accessorFn: (a) => activityTitle(a),
        header: t('activities.list.col.title', 'Title'),
        cell: ({ row }) => (
          <RowLink to={recordPath('task', row.original.id)}>{activityTitle(row.original)}</RowLink>
        ),
      },
      {
        id: 'type',
        accessorFn: (a) => typeLabel(a),
        header: t('activities.list.col.type', 'Type'),
        cell: ({ row }) => typeLabel(row.original),
      },
      {
        id: 'state',
        accessorFn: (a) => a.state,
        header: t('activities.list.col.state', 'State'),
        cell: ({ row }) => <StatusBadge status={row.original.state} />,
      },
      {
        id: 'due',
        accessorFn: (a) => a.due_at ?? '',
        header: t('activities.list.col.due', 'Due'),
        cell: ({ row }) =>
          row.original.due_at ? (
            // in the Location's zone; a tenant-wide task (no Location) gets the lookup's fallback zone
            <span className="tabular-nums">
              {formatDateTime(row.original.due_at, locations.zoneFor(row.original.location_id))}
            </span>
          ) : (
            <span className="text-[var(--color-muted)]">{t('activities.due.none', 'No due date')}</span>
          ),
      },
      {
        id: 'location',
        accessorFn: (a) => (a.location_id ? (locations.nameOf(a.location_id) ?? '') : tenantWide()),
        header: t('activities.list.col.location', 'Location'),
        // no Location = tenant-wide; a Location the caller cannot list shows nothing
        cell: ({ row }) =>
          row.original.location_id ? (locations.nameOf(row.original.location_id) ?? null) : tenantWide(),
      },
    ],
    [locations],
  );
  const things = entityLabel('task', 'many');
  return (
    <RecordPage>
      <ListHeader
        title={things}
        description={t('activities.list.description', 'Calls and follow-ups across your Locations.')}
      />
      <div className="flex max-w-48 flex-col gap-1">
        <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {t('activities.list.filter.state', 'State')}
        </span>
        <Select
          aria-labelledby={labelId}
          selectedKey={state ?? ALL}
          onSelectionChange={(key: Key | null) => {
            setState(key === 'open' || key === 'done' || key === 'cancelled' ? key : null);
          }}
        >
          <SelectItem id={ALL}>{t('activities.list.filter.all', 'All states')}</SelectItem>
          {STATES.map((s) => (
            <SelectItem key={s} id={s}>
              {stateWord(s)}
            </SelectItem>
          ))}
        </Select>
      </div>
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={ListChecks}
            iconName="ListChecks"
            title={
              state
                ? t('activities.list.empty.state.title', 'No {state} {things}', {
                    state: lower(stateWord(state)),
                    things: lower(things),
                  })
                : t('activities.list.empty.title', 'No {things} yet', { things: lower(things) })
            }
            description={
              state
                ? t('activities.list.empty.state.description', 'Choose another state to see more {things}.', {
                    things: lower(things),
                  })
                : t(
                    'activities.list.empty.description',
                    'Calls and follow-ups you add or import will appear here. Adding them here is not available yet.',
                  )
            }
          />
        }
      >
        <LoadMoreTable
          label={things}
          list={list}
          columns={columns}
          getRowId={(a) => a.id}
          rowHref={(a) => recordPath('task', a.id)}
        />
      </RecordList>
    </RecordPage>
  );
}
