// /deals: the Deals list (M1-18b), copied from screens/activity/list.tsx. The outcome filter is the API's `outcome`
// query: a labelled select kept in memory (component state and the query key as a category), never in the address
// or storage, and sent only once chosen. It sits OUTSIDE RecordList so it stays when an outcome has no rows and
// can always be undone. The API lists in its own order with no search or sort: sorting a column orders only the
// rows loaded so far.
// The first column is the created date and is the link, so the row starts on the left like every other list. The
// amount is the last column: money in the deal's own currency, right-aligned with tabular numbers. A caller who
// may not read revenue gets deals with no amount: then the Amount column is not drawn at all (no blank, no 0).
// The link's name carries the amount and the Location, so rows with the same date are still told apart.
import { Handshake } from 'lucide-react';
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
  focusFirstFilter,
  type Outcome,
  OutcomeFilter,
  outcomeWord,
} from '@/records/filters';
import { useCursorList } from '@/records/hooks';
import { linkName } from '@/records/link-name';
import { LoadMoreTable, RowLink } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { amountOf, type Deal } from './shared';

const ALL = 'all';

export function Component() {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const filtersRef = useRef<HTMLDivElement>(null);
  const list = useCursorList({
    key: ['deals', 'list', { outcome: outcome ?? ALL }],
    fetcher: (cursor) =>
      api().GET('/v1/deals', {
        params: { query: { ...(cursor ? { cursor } : {}), ...(outcome ? { outcome } : {}) } },
      }),
  });
  const locations = useLocations();
  const things = entityLabel('deal', 'many');
  const deal = entityLabel('deal', 'one');
  const showAmount = list.rows.some((d) => amountOf(d, locations.placeFor(d.location_id)) !== undefined);
  const columns = useMemo<ColumnDef<Deal>[]>(() => {
    const created: ColumnDef<Deal> = {
      id: 'created',
      accessorFn: (d) => d.created_at,
      header: t('deals.list.col.created', 'Created'),
      cell: ({ row }) => {
        const zone = locations.placeFor(row.original.location_id);
        const date = formatDate(row.original.created_at, zone);
        return (
          // the date is the visible text and starts the row; the name starts with it and adds the amount and Location
          <RowLink
            to={recordPath('deal', row.original.id)}
            className="tabular-nums"
            aria-label={linkName(
              [date],
              [
                lower(deal),
                amountOf(row.original, locations.placeFor(row.original.location_id)),
                locations.nameOf(row.original.location_id),
              ],
            )}
          >
            {date}
          </RowLink>
        );
      },
    };
    const outcomeColumn: ColumnDef<Deal> = {
      id: 'outcome',
      accessorFn: (d) => d.outcome,
      header: t('deals.list.col.outcome', 'Outcome'),
      cell: ({ row }) => <StatusBadge status={row.original.outcome} />,
    };
    const location: ColumnDef<Deal> = {
      id: 'location',
      accessorFn: (d) => locations.nameOf(d.location_id) ?? '',
      header: t('deals.list.col.location', 'Location'),
      // not drawn on a phone, so Created, Outcome and Amount fit without a sideways scroll
      meta: { hideBelowSm: true },
      // a Location the caller cannot list shows nothing
      cell: ({ row }) => locations.nameOf(row.original.location_id) ?? null,
    };
    // numbers at the end of the row, right-aligned (DESIGN_SYSTEM.md section 3); not drawn at all without revenue
    const amount: ColumnDef<Deal> = {
      id: 'amount',
      accessorFn: (d) => (d as { amount_minor?: number }).amount_minor ?? 0,
      header: t('deals.list.col.amount', 'Amount'),
      meta: { align: 'end' },
      cell: ({ row }) => (
        <span className="tabular-nums">
          {amountOf(row.original, locations.placeFor(row.original.location_id))}
        </span>
      ),
    };
    return showAmount ? [created, outcomeColumn, location, amount] : [created, outcomeColumn, location];
  }, [locations, showAmount, deal]);
  return (
    <RecordPage>
      <ListHeader
        title={things}
        description={t('deals.list.description', 'Value and outcome of each {deal} across your Locations.', {
          deal: lower(deal),
        })}
      />
      <div ref={filtersRef} className="flex flex-wrap items-end gap-4">
        <OutcomeFilter value={outcome} onChange={setOutcome} />
      </div>
      <RecordList
        query={list}
        isEmpty={list.rows.length === 0}
        padded={false}
        empty={
          <EmptyPlace
            icon={Handshake}
            iconName="Handshake"
            action={
              outcome ? (
                <ClearFiltersButton
                  filters={1}
                  onPress={() => {
                    setOutcome(null);
                    focusFirstFilter(filtersRef.current);
                  }}
                />
              ) : undefined
            }
            title={
              outcome
                ? t('deals.list.empty.outcome.title', 'No {outcome} {things}', {
                    outcome: lower(outcomeWord(outcome)),
                    things: lower(things),
                  })
                : t('deals.list.empty.title', 'No {things} yet', { things: lower(things) })
            }
            description={
              outcome
                ? t('deals.list.empty.outcome.description', 'Choose another outcome to see more {things}.', {
                    things: lower(things),
                  })
                : t('deals.list.empty.description', '{things} you open from a {lead} appear here.', {
                    things,
                    lead: lower(entityLabel('inquiry', 'one')),
                  })
            }
          />
        }
      >
        <LoadMoreTable
          label={things}
          list={list}
          columns={columns}
          getRowId={(d) => d.id}
          rowHref={(d) => recordPath('deal', d.id)}
        />
      </RecordList>
    </RecordPage>
  );
}
