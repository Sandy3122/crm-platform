// What was done, and who started it: stage changes, Referrer changes and tasks created, by Location, month and who
// started them (staff, an integration, an automation and the others, each apart). Messages are not counted. Tasks
// created can be about a day behind: the screen says so. No money is shown here.
import { useMemo } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { LoadingState } from '@/components/patterns/states';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { useLocations } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { type ReportData, useActivityByOriginReport } from './data';
import { Note, NothingComputed, PendingMark, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { groupByLocation } from './rows';
import type { OriginRowView } from './rows-ads';
import { monthLabel, unknownLocation } from './words';
import { activityOriginWord } from './words-ads';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const TEXT = 'border-b border-[var(--color-line)] px-3 py-2 text-start';
const COLUMNS = 5;

export function ActivityOriginSection({ range }: { range: MonthRange }) {
  const query = useActivityByOriginReport(range);
  const data: ReportData<OriginRowView> | undefined = query.data;
  return (
    <DashboardSection
      title={t('reports.origin.title', 'Changes by who started them')}
      subtitle={t(
        'reports.origin.subtitle',
        'Stage changes, referrer changes and {tasks} created, by who started them.',
        { tasks: lower(entityLabel('task', 'many')) },
      )}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <Note kind="tasks-late">
        {t(
          'reports.origin.tasksNote',
          '{tasks} created can be about a day behind. Messages are not counted.',
          {
            tasks: entityLabel('task', 'many'),
          },
        )}
      </Note>
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <OriginTable rows={data.rows} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
    </DashboardSection>
  );
}

function OriginTable({ rows }: { rows: OriginRowView[] }) {
  const locations = useLocations();
  const groups = useMemo(() => groupByLocation(rows, locations.nameOf), [rows, locations.nameOf]);
  // wait for the Location names: a name that has not arrived yet must not read as a Location that is not listed
  if (locations.isLoading) return <LoadingState variant="table" rows={3} />;
  const caption = t('reports.origin.caption', 'Changes and {tasks} by Location, month and who started them', {
    tasks: lower(entityLabel('task', 'many')),
  });
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('reports.col.month', 'Month')}</TableHead>
          <TableHead scope="col">{t('reports.origin.col.origin', 'Started by')}</TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.origin.col.stage', 'Stage changes')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.origin.col.referrer', 'Referrer changes')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.origin.col.tasks', '{tasks} created', { tasks: entityLabel('task', 'many') })}
          </TableHead>
        </TableRow>
      </TableHeader>
      {groups.map((group) => (
        <TableBody key={group.locationId}>
          <TableRow>
            <TableHead
              scope="rowgroup"
              colSpan={COLUMNS}
              className="h-9 bg-[var(--color-canvas)] font-semibold text-[var(--color-ink)]"
            >
              {group.name ?? unknownLocation()}
            </TableHead>
          </TableRow>
          {group.rows.map((row) => (
            <TableRow key={`${row.period}|${row.origin}`} data-period={row.period}>
              <TableHead
                scope="row"
                className="h-auto whitespace-nowrap py-2 font-normal text-[var(--color-ink)]"
              >
                {monthLabel(row.period)}
                {row.pending ? <PendingMark /> : null}
              </TableHead>
              <td className={TEXT} data-col="origin">
                {activityOriginWord(row.origin)}
              </td>
              <td className={NUM} data-col="stage">
                {num(row.stageChanges)}
              </td>
              <td className={NUM} data-col="referrer">
                {num(row.referrerChanges)}
              </td>
              <td className={NUM} data-col="tasks">
                {num(row.tasksCreated)}
              </td>
            </TableRow>
          ))}
        </TableBody>
      ))}
    </TableRegion>
  );
}
