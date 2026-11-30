// The funnel section: enquiries, bookings and attendance by Location and month. Each Location is a group of rows
// (one per month). A count above zero is a button that opens the records behind it (drill.tsx); a zero is plain text.
// No money is shown here, whatever an answer holds (rows.ts only carries the known columns).
import { useMemo } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { LoadingState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useLocations } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import type { CellRef, ReportData } from './data';
import { useFunnelReport } from './data';
import { NothingComputed, PendingMark, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { type FunnelRowView, groupByLocation, STEPS, type Step, stepCount } from './rows';
import { monthLabel, stepWord, unknownLocation } from './words';

export type OpenCell = (cell: CellRef, trigger: HTMLElement) => void;

const COLUMNS = 1 + STEPS.length;

export function FunnelSection({ range, onOpen }: { range: MonthRange; onOpen: OpenCell }) {
  const query = useFunnelReport(range);
  const data: ReportData<FunnelRowView> | undefined = query.data;
  return (
    <DashboardSection
      title={t('reports.funnel.title', 'Funnel by month')}
      subtitle={t('reports.funnel.subtitle', 'What happened in each Location, month by month.')}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <FunnelTable rows={data.rows} onOpen={onOpen} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
    </DashboardSection>
  );
}

function FunnelTable({ rows, onOpen }: { rows: FunnelRowView[]; onOpen: OpenCell }) {
  const locations = useLocations();
  const groups = useMemo(() => groupByLocation(rows, locations.nameOf), [rows, locations.nameOf]);
  // wait for the Location names: a name that has not arrived yet must not read as a Location that is not listed
  if (locations.isLoading) return <LoadingState variant="table" rows={3} />;
  const caption = t('reports.funnel.caption', 'Enquiries, bookings and attendance by Location and month');
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('reports.col.month', 'Month')}</TableHead>
          {STEPS.map((step) => (
            <TableHead key={step} scope="col" className="text-end">
              {stepWord(step)}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      {groups.map((group) => {
        const place = group.name ?? unknownLocation();
        return (
          <TableBody key={group.locationId}>
            <TableRow>
              <TableHead
                scope="rowgroup"
                colSpan={COLUMNS}
                className="h-9 bg-[var(--color-canvas)] font-semibold text-[var(--color-ink)]"
              >
                {place}
              </TableHead>
            </TableRow>
            {group.rows.map((row) => (
              <TableRow key={row.period} data-period={row.period}>
                <TableHead
                  scope="row"
                  className="h-auto whitespace-nowrap py-2 font-normal text-[var(--color-ink)]"
                >
                  {monthLabel(row.period)}
                  {row.pending ? <PendingMark /> : null}
                </TableHead>
                {STEPS.map((step) => (
                  <CountCell
                    key={step}
                    step={step}
                    row={row}
                    place={place}
                    open={(trigger) =>
                      onOpen({ locationId: row.locationId, period: row.period, step }, trigger)
                    }
                  />
                ))}
              </TableRow>
            ))}
          </TableBody>
        );
      })}
    </TableRegion>
  );
}

function CountCell({
  step,
  row,
  place,
  open,
}: {
  step: Step;
  row: FunnelRowView;
  place: string;
  open: (trigger: HTMLElement) => void;
}) {
  const n = stepCount(row, step);
  return (
    <td className="border-b border-[var(--color-line)] px-3 py-1 text-end tabular-nums" data-step={step}>
      {n > 0 ? (
        <Button
          variant="link"
          size="sm"
          className="h-auto min-h-8 px-1 tabular-nums"
          aria-label={t('reports.drill.open', '{count} {step}, {place}, {month}. Show the records.', {
            count: num(n),
            step: lower(stepWord(step)),
            place,
            month: monthLabel(row.period),
          })}
          onPress={(e) => open(e.target as HTMLElement)}
        >
          {num(n)}
        </Button>
      ) : (
        <span className="px-1">{num(n)}</span>
      )}
    </td>
  );
}
