// The outcomes section: how the enquiries of each month ended, by Location. Total, open, won and lost, and the lost ones
// by why (a person closed it, the inactivity rule did, an automation did). The outcome is the one stored when the record
// was closed, so a renamed stage or a new rule version never changes a past number. No money is shown here.
import { useMemo } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { LoadingState } from '@/components/patterns/states';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { useLocations } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { type ReportData, useOutcomeReport } from './data';
import { NothingComputed, PendingMark, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { groupByLocation } from './rows';
import type { OutcomeRowView } from './rows-more';
import { monthLabel, unknownLocation } from './words';
import { ruleVersionsWord } from './words-more';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end align-top tabular-nums';
const COLUMNS = 8;

export function OutcomesSection({ range }: { range: MonthRange }) {
  const query = useOutcomeReport(range);
  const data: ReportData<OutcomeRowView> | undefined = query.data;
  return (
    <DashboardSection
      title={t('reports.outcomes.title', 'Outcomes by month')}
      subtitle={t('reports.outcomes.subtitle', 'How each {lead} ended, by the month it was created.', {
        lead: lower(entityLabel('inquiry', 'one')),
      })}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <OutcomesTable rows={data.rows} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
    </DashboardSection>
  );
}

function OutcomesTable({ rows }: { rows: OutcomeRowView[] }) {
  const locations = useLocations();
  const groups = useMemo(() => groupByLocation(rows, locations.nameOf), [rows, locations.nameOf]);
  // wait for the Location names: a name that has not arrived yet must not read as a Location that is not listed
  if (locations.isLoading) return <LoadingState variant="table" rows={3} />;
  const caption = t('reports.outcomes.caption', '{leads} by outcome, Location and month created', {
    leads: entityLabel('inquiry', 'many'),
  });
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('reports.col.created', 'Month created')}</TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.total', 'Total')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.open', 'Open')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.won', 'Won')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.lost', 'Lost')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.lostExplicit', 'Lost: closed by staff')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.lostInactivity', 'Lost: inactivity')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.outcomes.lostAutomation', 'Lost: automation')}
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
            <TableRow key={row.period} data-period={row.period}>
              <TableHead
                scope="row"
                className="h-auto whitespace-nowrap py-2 align-top font-normal text-[var(--color-ink)]"
              >
                {monthLabel(row.period)}
                {row.pending ? <PendingMark /> : null}
              </TableHead>
              <td className={NUM} data-col="total">
                {num(row.total)}
              </td>
              <td className={NUM} data-col="open">
                {num(row.open)}
              </td>
              <td className={NUM} data-col="won">
                {num(row.won)}
              </td>
              <td className={NUM} data-col="lost">
                {num(row.lost)}
              </td>
              <td className={NUM} data-col="explicit">
                {num(row.lostBy.explicit)}
              </td>
              <td className={NUM} data-col="inactivity">
                {num(row.lostBy.inactivity)}
                {row.lostBy.inactivity > 0 && row.ruleVersions.length > 0 ? (
                  <span className="block whitespace-nowrap text-[length:var(--text-xs)] text-[var(--color-muted)]">
                    {ruleVersionsWord(row.ruleVersions)}
                  </span>
                ) : null}
              </td>
              <td className={NUM} data-col="automation">
                {num(row.lostBy.automation)}
              </td>
            </TableRow>
          ))}
        </TableBody>
      ))}
    </TableRegion>
  );
}
