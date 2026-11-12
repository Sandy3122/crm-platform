// /leads: the Leads list (API: Inquiries; M1-18b), copied from screens/activity/list.tsx. The stage and outcome
// filters are the API's `stage_id` and `outcome` queries: labelled selects kept in memory (component state and the
// query key as an id or a category), never in the address or storage, and each sent only once chosen. They sit
// OUTSIDE RecordList so they stay when a filter has no rows and can always be undone. The API lists in its own
// order with no search or sort: sorting a column orders only the rows loaded so far.
// A row carries ids only (no contact name), so the list reads no contact. The stage name comes from the stages
// lookup; if that is refused the row says "Unknown stage" and the stage filter is not offered.
import { Target } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import { api } from '@/api/client';
import type { ColumnDef } from '@/components/patterns/data-table';
import { RecordPage } from '@/components/patterns/record-page';
import { formatDate } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace, ListHeader, StatusBadge } from '@/records/display';
import {
  ClearFiltersButton,
  FilterSelect,
  focusFirstFilter,
  type Outcome,
  OutcomeFilter,
} from '@/records/filters';
import { useCursorList } from '@/records/hooks';
import { createdDetail, linkName } from '@/records/link-name';
import { LoadMoreTable, RowLink } from '@/records/load-more-table';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { type Lead, sourceLabel } from './shared';

const ALL = 'all';

export function Component() {
  const [stageId, setStageId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const list = useCursorList({
    key: ['inquiries', 'list', { stage: stageId ?? ALL, outcome: outcome ?? ALL }],
    fetcher: (cursor) =>
      api().GET('/v1/inquiries', {
        params: {
          query: {
            ...(cursor ? { cursor } : {}),
            ...(stageId ? { stage_id: stageId } : {}),
            ...(outcome ? { outcome } : {}),
          },
        },
      }),
  });
  const stages = useStages();
  const locations = useLocations();
  const lead = entityLabel('inquiry', 'one');
  const things = entityLabel('inquiry', 'many');
  const columns = useMemo<ColumnDef<Lead>[]>(
    () => [
      {
        id: 'stage',
        accessorFn: (l) => stages.nameOf(l.stage_id) ?? unknownStage(),
        header: t('leads.list.col.stage', 'Stage'),
        cell: ({ row }) => {
          const stage = stages.nameOf(row.original.stage_id) ?? unknownStage();
          return (
            // the stage is the visible text; the name starts with it and adds the date and Location so rows are told apart
            <RowLink
              to={recordPath('inquiry', row.original.id)}
              aria-label={linkName(
                [stage],
                [
                  lower(lead),
                  createdDetail(
                    formatDate(row.original.created_at, locations.placeFor(row.original.location_id)),
                  ),
                  locations.nameOf(row.original.location_id),
                ],
              )}
            >
              {stage}
            </RowLink>
          );
        },
      },
      {
        id: 'outcome',
        accessorFn: (l) => l.outcome,
        header: t('leads.list.col.outcome', 'Outcome'),
        cell: ({ row }) => <StatusBadge status={row.original.outcome} />,
      },
      {
        id: 'source',
        accessorFn: (l) => sourceLabel(l.first_touch.source_category),
        header: t('leads.list.col.source', 'Source'),
        cell: ({ row }) => sourceLabel(row.original.first_touch.source_category),
      },
      {
        id: 'location',
        accessorFn: (l) => locations.nameOf(l.location_id) ?? '',
        header: t('leads.list.col.location', 'Location'),
        // a Location the caller cannot list shows nothing
        cell: ({ row }) => locations.nameOf(row.original.location_id) ?? null,
      },
      {
        id: 'created',
        accessorFn: (l) => l.created_at,
        header: t('leads.list.col.created', 'Created'),
        cell: ({ row }) => (
          <span className="tabular-nums">
            {formatDate(row.original.created_at, locations.placeFor(row.original.location_id))}
          </span>
        ),
      },
    ],
    [locations, stages.nameOf, lead],
  );
  const filtered = stageId !== null || outcome !== null;
  // Do not show a row as "Unknown stage" for the moment the stages are still loading: wait for both
  const gate = {
    status: list.status === 'success' && stages.isLoading ? ('pending' as const) : list.status,
    error: list.error,
    refetch: list.refetch,
  };
  return (
    <RecordPage>
      <ListHeader
        title={things}
        description={t('leads.list.description', 'Stage and outcome of each {lead} across your Locations.', {
          lead: lower(entityLabel('inquiry', 'one')),
        })}
      />
      <div ref={filtersRef} className="flex flex-wrap items-end gap-4">
        {stages.stages.length > 0 ? (
          <FilterSelect
            label={t('leads.list.filter.stage', 'Stage')}
            allLabel={t('leads.list.filter.stage.all', 'All stages')}
            value={stageId}
            options={stages.stages.map((s) => ({ id: s.id, label: s.label }))}
            onChange={setStageId}
          />
        ) : null}
        <OutcomeFilter value={outcome} onChange={setOutcome} />
      </div>
      <RecordList
        query={gate}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Target}
            iconName="Target"
            action={
              filtered ? (
                <ClearFiltersButton
                  filters={stages.stages.length > 0 ? 2 : 1}
                  onPress={() => {
                    setStageId(null);
                    setOutcome(null);
                    focusFirstFilter(filtersRef.current);
                  }}
                />
              ) : undefined
            }
            title={
              filtered
                ? t('leads.list.empty.filtered.title', 'No {things} match these filters', {
                    things: lower(things),
                  })
                : t('leads.list.empty.title', 'No {things} yet', { things: lower(things) })
            }
            description={
              filtered
                ? t(
                    'leads.list.empty.filtered.description',
                    'Change or clear a filter to see more {things}.',
                    {
                      things: lower(things),
                    },
                  )
                : t('leads.list.empty.description', '{things} appear here as they come in.', { things })
            }
          />
        }
      >
        <LoadMoreTable
          label={things}
          list={list}
          columns={columns}
          getRowId={(l) => l.id}
          rowHref={(l) => recordPath('inquiry', l.id)}
        />
      </RecordList>
    </RecordPage>
  );
}
