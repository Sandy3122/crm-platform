// Lost leads: how many leads were lost, by the reason staff chose or the workflow that closed them, by Location and by
// the month the lead was created. Only leads that are lost now are counted. The answer carries the reason's code; the
// screen shows the clinic's own label for it (the lost-reasons lookup), or the code as it is when the lookup does not
// know it (a refused lookup, a code that is gone). A workflow reads "Closed by a workflow (version 2)": its id is never
// shown. No money is shown here.
import { useMemo } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { LoadingState } from '@/components/patterns/states';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { useLocations, useLostReasons } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { type ReportData, useLostReasonsReport } from './data';
import { Note, NothingComputed, PendingMark, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { groupByLocation } from './rows';
import type { LostRowView } from './rows-ads';
import { monthLabel, unknownLocation } from './words';
import { lostWhyWord } from './words-ads';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const TEXT = 'border-b border-[var(--color-line)] px-3 py-2 text-start';
const COLUMNS = 3;

export function LostSection({ range }: { range: MonthRange }) {
  const query = useLostReasonsReport(range);
  const data: ReportData<LostRowView> | undefined = query.data;
  return (
    <DashboardSection
      title={t('reports.lost.title', 'Lost {leads}', { leads: lower(entityLabel('inquiry', 'many')) })}
      subtitle={t('reports.lost.subtitle', 'Why {leads} were lost, by the month they were created.', {
        leads: lower(entityLabel('inquiry', 'many')),
      })}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <Note kind="scope">
        {t('reports.lost.note', 'Only {leads} that are lost now are counted.', {
          leads: lower(entityLabel('inquiry', 'many')),
        })}
      </Note>
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <LostTable rows={data.rows} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
    </DashboardSection>
  );
}

function LostTable({ rows }: { rows: LostRowView[] }) {
  const locations = useLocations();
  const reasons = useLostReasons();
  const groups = useMemo(() => groupByLocation(rows, locations.nameOf), [rows, locations.nameOf]);
  // wait for the Location names and the reason labels: a name that has not arrived yet must not read as a Location that
  // is not listed, nor a label as a bare code. A refused or failed reasons lookup is not waited for: the code shows.
  if (locations.isLoading || reasons.isLoading) return <LoadingState variant="table" rows={3} />;
  const caption = t('reports.lost.caption', 'Lost {leads} by reason, Location and month created', {
    leads: lower(entityLabel('inquiry', 'many')),
  });
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t('reports.col.created', 'Month created')}</TableHead>
          <TableHead scope="col">{t('reports.lost.col.reason', 'Reason')}</TableHead>
          <TableHead scope="col" className="text-end">
            {t('reports.lost.col.lost', 'Lost')}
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
            <TableRow
              key={`${row.period}|${row.why.kind}|${row.why.kind === 'reason' ? row.why.key : row.why.kind === 'workflow' ? `${row.why.id}|${row.why.version}` : ''}`}
              data-period={row.period}
            >
              <TableHead
                scope="row"
                className="h-auto whitespace-nowrap py-2 font-normal text-[var(--color-ink)]"
              >
                {monthLabel(row.period)}
                {row.pending ? <PendingMark /> : null}
              </TableHead>
              <td className={TEXT} data-col="reason">
                {lostWhyWord(row.why, reasons.labelOfKey)}
              </td>
              <td className={NUM} data-col="lost">
                {num(row.lost)}
              </td>
            </TableRow>
          ))}
        </TableBody>
      ))}
    </TableRegion>
  );
}
