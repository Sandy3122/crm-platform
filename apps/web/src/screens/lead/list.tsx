// /leads: the Leads list (API: Inquiries; M1-18b, upgraded in UI1-06). The outcome is a row of tabs (All / Open / Won /
// Lost, the API's `outcome` query) and the stage and source filters (`stage_id`, `source_category`) sit in a Filters
// panel with Reset and Apply (records/list-controls.tsx). All are kept in memory (component state and the query key as
// an id or a category), never in the address or storage, and each is sent only once chosen. They sit OUTSIDE
// RecordList so they stay when a filter has no rows and can always be undone. The API lists in its own
// order with no search or sort: sorting a column orders only the rows loaded so far.
// No "New lead" button here: a Lead belongs to a Contact (the API needs `contact_id`) and there is no Contact search
// to pick one, so a Lead is created from its Contact's screen (screens/lead/actions.tsx `NewLeadButton`).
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
import { ClearFiltersButton, FilterSelect, focusFirstFilter, type Outcome } from '@/records/filters';
import { useCursorList } from '@/records/hooks';
import { createdDetail, linkName } from '@/records/link-name';
import { FilterPanel, loadedPill, OutcomeTabs } from '@/records/list-controls';
import { LoadMoreTable, RowLink } from '@/records/load-more-table';
import { unknownStage, useLocations, useStages } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { useSavedViews } from '@/records/saved-views';
import { lower, t } from '@/records/t';
import { BulkStageButton } from './bulk-stage';
import { SaveViewButton } from './save-view';
import { type Lead, SOURCE_CATEGORIES, type SourceCategory, sourceLabel } from './shared';
import { fromView, sameFilters } from './views';

const ALL = 'all';

/** The filters of the panel: ids and categories only, never search text. */
interface PanelFilters {
  stageId: string | null;
  source: SourceCategory | null;
}
const NO_FILTERS: PanelFilters = { stageId: null, source: null };

export function Component() {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // `applied` is what the list asks the API for; `draft` is what the panel's selects show until Apply
  const [applied, setApplied] = useState<PanelFilters>(NO_FILTERS);
  const [draft, setDraft] = useState<PanelFilters>(NO_FILTERS);
  const [panelOpen, setPanelOpen] = useState(false);
  const { stageId, source } = applied;
  const filtersRef = useRef<HTMLDivElement>(null);
  // bulk change of stage (UI1-10): the selected rows; the table is keyed so a finished job clears the selection
  const [selected, setSelected] = useState<Lead[]>([]);
  const [tableKey, setTableKey] = useState(0);
  // saved views (UI1-07): a view is "selected" while the applied filters equal its filters, so it needs no state of its own
  const views = useSavedViews('inquiry');
  const current = { stageId, source, outcome };
  const savedViews = views.data ?? [];
  const matching = savedViews.find((v) => sameFilters(fromView(v), current));
  const pickView = (viewId: string | null) => {
    const view = savedViews.find((v) => v.id === viewId);
    const f = view ? fromView(view) : { stageId: null, source: null, outcome: null };
    const next = { stageId: f.stageId, source: f.source };
    setOutcome(f.outcome);
    setApplied(next);
    setDraft(next);
  };
  const list = useCursorList({
    key: ['inquiries', 'list', { stage: stageId ?? ALL, outcome: outcome ?? ALL, source: source ?? ALL }],
    fetcher: (cursor) =>
      api().GET('/v1/inquiries', {
        params: {
          query: {
            ...(cursor ? { cursor } : {}),
            ...(stageId ? { stage_id: stageId } : {}),
            ...(outcome ? { outcome } : {}),
            ...(source ? { source_category: source } : {}),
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
  const appliedCount = (stageId !== null ? 1 : 0) + (source !== null ? 1 : 0);
  const filtered = appliedCount > 0 || outcome !== null;
  const resetAll = () => {
    setApplied(NO_FILTERS);
    setDraft(NO_FILTERS);
    setOutcome(null);
  };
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
      <OutcomeTabs
        value={outcome}
        onChange={setOutcome}
        count={list.status === 'success' ? loadedPill(list.rows.length, list.hasNextPage) : undefined}
      >
        <div ref={filtersRef}>
          <FilterPanel
            open={panelOpen}
            onOpenChange={(open) => {
              if (open) setDraft(applied);
              setPanelOpen(open);
            }}
            appliedCount={appliedCount}
            actions={
              <div className="flex flex-wrap items-end gap-3">
                {savedViews.length > 0 ? (
                  <FilterSelect
                    label={t('leads.views.pick', 'View')}
                    allLabel={t('leads.views.all', 'All {leads}', { leads: lower(things) })}
                    value={matching?.id ?? null}
                    options={savedViews.map((v) => ({ id: v.id, label: v.name }))}
                    onChange={pickView}
                  />
                ) : null}
                {filtered && !matching ? <SaveViewButton filters={current} /> : null}
              </div>
            }
            onApply={() => {
              setApplied(draft);
              setPanelOpen(false);
              focusFirstFilter(filtersRef.current);
            }}
            onReset={() => {
              resetAll();
            }}
          >
            {stages.stages.length > 0 ? (
              <FilterSelect
                label={t('leads.list.filter.stage', 'Stage')}
                allLabel={t('leads.list.filter.stage.all', 'All stages')}
                value={draft.stageId}
                options={stages.stages.map((s) => ({ id: s.id, label: s.label }))}
                onChange={(next) => setDraft((d) => ({ ...d, stageId: next }))}
              />
            ) : null}
            <FilterSelect
              label={t('leads.list.filter.source', 'Source')}
              allLabel={t('leads.list.filter.source.all', 'All sources')}
              value={draft.source}
              options={SOURCE_CATEGORIES.map((c) => ({ id: c, label: sourceLabel(c) }))}
              onChange={(next) =>
                setDraft((d) => ({ ...d, source: SOURCE_CATEGORIES.find((c) => c === next) ?? null }))
              }
            />
          </FilterPanel>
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
                    filters={3} // the tabs, Stage and Source: always more than one, so the button says "Clear filters"
                    onPress={() => {
                      resetAll();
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
            key={tableKey}
            selectable
            onSelectionChange={setSelected}
            bulkActions={
              <BulkStageButton
                ids={selected.map((l) => l.id)}
                onFinished={() => {
                  setSelected([]);
                  setTableKey((n) => n + 1);
                }}
              />
            }
            label={things}
            list={list}
            columns={columns}
            getRowId={(l) => l.id}
            rowHref={(l) => recordPath('inquiry', l.id)}
          />
        </RecordList>
      </OutcomeTabs>
    </RecordPage>
  );
}
