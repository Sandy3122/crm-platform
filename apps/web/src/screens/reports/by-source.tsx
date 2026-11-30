// The funnel by first-touch source, two ways. Activity counts each step in the month it happened, so the sources add up
// to the funnel above. Cohort counts the enquiries created in the month and how many of them have booked and attended
// since, so those numbers grow as the group gets older. No drill-down here (the cells list has no source filter).
import { useId, useMemo, useState } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { LoadingState } from '@/components/patterns/states';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { useLocations } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { type ReportData, useSourceReport } from './data';
import { NothingComputed, PendingMark, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { groupByLocation, type SourceRowView } from './rows';
import { maturityWord, monthLabel, sourceWord, stepWord, unknownLocation } from './words';

type Basis = 'activity' | 'cohort';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const TEXT = 'border-b border-[var(--color-line)] px-3 py-2 text-start';

export function SourceSection({ range }: { range: MonthRange }) {
  const [basis, setBasis] = useState<Basis>('activity');
  const query = useSourceReport(range);
  const data: ReportData<SourceRowView> | undefined = query.data;
  const noteId = useId();
  return (
    <DashboardSection
      title={t('reports.source.title', 'Funnel by source')}
      subtitle={t('reports.source.subtitle', 'Where each {lead} first came from.', {
        lead: lower(entityLabel('inquiry', 'one')),
      })}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SegmentedControl
          aria-label={t('reports.source.basis', 'Count by')}
          aria-describedby={noteId}
          selectedKeys={[basis]}
          onSelectionChange={(keys) => {
            const next = [...keys][0];
            if (next === 'activity' || next === 'cohort') setBasis(next);
          }}
        >
          <SegmentedItem id="activity">{t('reports.source.byEvent', 'By event month')}</SegmentedItem>
          <SegmentedItem id="cohort">{t('reports.source.byCreated', 'By creation month')}</SegmentedItem>
        </SegmentedControl>
        <p id={noteId} className="min-w-0 text-[length:var(--text-xs)] text-[var(--color-muted)]">
          {basis === 'activity'
            ? t('reports.source.activityNote', 'Each step is counted in the month it happened.')
            : t(
                'reports.source.cohortNote',
                '{leads} are counted in the month they were created. Booked and attended grow as they get older.',
                { leads: entityLabel('inquiry', 'many') },
              )}
        </p>
      </div>
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <SourceTable rows={data.rows} basis={basis} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
    </DashboardSection>
  );
}

function SourceTable({ rows, basis }: { rows: SourceRowView[]; basis: Basis }) {
  const locations = useLocations();
  const groups = useMemo(() => groupByLocation(rows, locations.nameOf), [rows, locations.nameOf]);
  // wait for the Location names: a name that has not arrived yet must not read as a Location that is not listed
  if (locations.isLoading) return <LoadingState variant="table" rows={3} />;
  const activity = basis === 'activity';
  const caption = activity
    ? t('reports.source.captionEvent', 'By Location, month of the step and source')
    : t('reports.source.captionCohort', 'Cohorts by Location, month created and source');
  const columns = activity ? 7 : 6;
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">
            {activity ? t('reports.col.month', 'Month') : t('reports.col.created', 'Month created')}
          </TableHead>
          <TableHead scope="col">{t('reports.col.source', 'Source')}</TableHead>
          <TableHead scope="col" className="text-end">
            {stepWord('enquiries')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {stepWord('booked')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {stepWord('attended')}
          </TableHead>
          {activity ? (
            <>
              <TableHead scope="col" className="text-end">
                {t('reports.col.captured', '{leads} captured', { leads: entityLabel('inquiry', 'many') })}
              </TableHead>
              <TableHead scope="col" className="text-end">
                {t('reports.col.imported', '{leads} imported', { leads: entityLabel('inquiry', 'many') })}
              </TableHead>
            </>
          ) : (
            <TableHead scope="col" className="text-start">
              {t('reports.col.age', 'Age')}
            </TableHead>
          )}
        </TableRow>
      </TableHeader>
      {groups.map((group) => (
        <TableBody key={group.locationId}>
          <TableRow>
            <TableHead
              scope="rowgroup"
              colSpan={columns}
              className="h-9 bg-[var(--color-canvas)] font-semibold text-[var(--color-ink)]"
            >
              {group.name ?? unknownLocation()}
            </TableHead>
          </TableRow>
          {group.rows.map((row) => {
            const steps = activity ? row.activity : row.cohort;
            return (
              <TableRow key={`${row.period}|${row.source ?? ''}`} data-period={row.period}>
                <TableHead
                  scope="row"
                  className="h-auto whitespace-nowrap py-2 font-normal text-[var(--color-ink)]"
                >
                  {monthLabel(row.period)}
                  {row.pending ? <PendingMark /> : null}
                </TableHead>
                <td className={TEXT}>{sourceWord(row.source)}</td>
                <td className={NUM}>{num(steps.inquiries)}</td>
                <td className={NUM}>{num(steps.booked)}</td>
                <td className={NUM}>{num(steps.attended)}</td>
                {activity ? (
                  <>
                    <td className={NUM}>{num(row.captured.inquiries)}</td>
                    <td className={NUM}>{num(row.imported.inquiries)}</td>
                  </>
                ) : (
                  <td className={`${TEXT} whitespace-nowrap`}>{maturityWord(row.maturityMonths)}</td>
                )}
              </TableRow>
            );
          })}
        </TableBody>
      ))}
    </TableRegion>
  );
}
