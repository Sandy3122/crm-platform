// Where leads came from (ads): the funnel by the first ad a lead came from (campaign, ad set and ad), by Location and
// month, counted two ways like the funnel by source. Ids are shown in full, as they are (staff need the whole id to find
// the ad in Meta's Ads Manager); an ad Meta named at read time (M7-15) shows its name above its id. When Meta could not
// be asked, the note says so and ads show ids only. A lead no ad tagged is "Organic or untagged". No money is shown here.
import { useId, useMemo, useState } from 'react';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { LoadingState } from '@/components/patterns/states';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { useLocations } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { type AttributionReportData, useAttributionReport } from './data';
import { Note, NothingComputed, PendingMark, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';
import { groupByLocation } from './rows';
import { type AttributionRowView, isUntagged } from './rows-ads';
import { monthLabel, stepWord, unknownLocation } from './words';
import { levelNotKnownWord, untaggedWord } from './words-ads';

type Basis = 'activity' | 'cohort';

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const TEXT = 'border-b border-[var(--color-line)] px-3 py-2 text-start';
const COLUMNS = 7;

export function AttributionSection({ range }: { range: MonthRange }) {
  const [basis, setBasis] = useState<Basis>('activity');
  const query = useAttributionReport(range);
  const data: AttributionReportData | undefined = query.data;
  const anyName = data?.rows.some((r) => r.adName !== null) === true;
  const noteId = useId();
  return (
    <DashboardSection
      title={t('reports.ads.title', 'Funnel by ad')}
      subtitle={t('reports.ads.subtitle', 'The first ad each {lead} came from, by campaign, ad set and ad.', {
        lead: lower(entityLabel('inquiry', 'one')),
      })}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      <Note kind="ids">
        {data?.adNamesUnavailable
          ? t(
              'reports.ads.namesUnavailable',
              'Ad names could not be read from Meta just now, so ads are shown by their ids.',
            )
          : anyName
            ? t(
                'reports.ads.namesNote',
                'Campaigns and ad sets are shown by their ids. Ads show their name from Meta when it has one.',
              )
            : t('reports.ads.idsNote', 'Campaigns, ad sets and ads are shown by their ids.')}
      </Note>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <SegmentedControl
          aria-label={t('reports.ads.basis', 'Count by')}
          aria-describedby={noteId}
          selectedKeys={[basis]}
          onSelectionChange={(keys) => {
            const next = [...keys][0];
            if (next === 'activity' || next === 'cohort') setBasis(next);
          }}
        >
          <SegmentedItem id="activity">{t('reports.ads.byEvent', 'By event month')}</SegmentedItem>
          <SegmentedItem id="cohort">{t('reports.ads.byCreated', 'By creation month')}</SegmentedItem>
        </SegmentedControl>
        <p id={noteId} className="min-w-0 text-[length:var(--text-xs)] text-[var(--color-muted)]">
          {basis === 'activity'
            ? t('reports.ads.activityNote', 'Each step is counted in the month it happened.')
            : t(
                'reports.ads.cohortNote',
                '{leads} are counted in the month they were created. Booked and attended grow as they get older.',
                { leads: entityLabel('inquiry', 'many') },
              )}
        </p>
      </div>
      <ReportBody query={query} isEmpty={data?.rows.length === 0}>
        {data ? <AttributionTable rows={data.rows} basis={basis} /> : null}
      </ReportBody>
      {query.status === 'success' && !data?.dataAsOf ? <NothingComputed /> : null}
    </DashboardSection>
  );
}

/** An id of Meta, as it is, keeping its own direction inside a right-to-left line. */
function IdCell({ id }: { id: string | null }) {
  return <td className={TEXT}>{id === null ? levelNotKnownWord() : <bdi>{id}</bdi>}</td>;
}

/** An ad: its name from Meta when known, with its id under it (staff still need the id in Ads Manager). */
function AdCell({ id, name }: { id: string | null; name: string | null }) {
  if (id === null || name === null) return <IdCell id={id} />;
  return (
    <td className={TEXT}>
      {/* a long name wraps inside a capped width, so the counts stay in view; the whole name is still shown */}
      <div className="[max-inline-size:var(--container-xs)] [overflow-wrap:anywhere]">
        <bdi className="block text-[var(--color-ink)]">{name}</bdi>
        <bdi className="block text-[length:var(--text-xs)] text-[var(--color-muted)]">{id}</bdi>
      </div>
    </td>
  );
}

function AttributionTable({ rows, basis }: { rows: AttributionRowView[]; basis: Basis }) {
  const locations = useLocations();
  const groups = useMemo(() => groupByLocation(rows, locations.nameOf), [rows, locations.nameOf]);
  // wait for the Location names: a name that has not arrived yet must not read as a Location that is not listed
  if (locations.isLoading) return <LoadingState variant="table" rows={3} />;
  const activity = basis === 'activity';
  const caption = activity
    ? t('reports.ads.captionEvent', 'By Location, month of the step, campaign, ad set and ad')
    : t('reports.ads.captionCohort', 'Cohorts by Location, month created, campaign, ad set and ad');
  return (
    <TableRegion label={caption}>
      <TableCaption className="mt-0 mb-2 text-start">{caption}</TableCaption>
      <TableHeader>
        <TableRow>
          <TableHead scope="col">
            {activity ? t('reports.col.month', 'Month') : t('reports.col.created', 'Month created')}
          </TableHead>
          <TableHead scope="col">{t('reports.ads.col.campaign', 'Campaign id')}</TableHead>
          <TableHead scope="col">{t('reports.ads.col.adset', 'Ad set id')}</TableHead>
          <TableHead scope="col">{t('reports.ads.col.ad', 'Ad')}</TableHead>
          <TableHead scope="col" className="text-end">
            {stepWord('enquiries')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {stepWord('booked')}
          </TableHead>
          <TableHead scope="col" className="text-end">
            {stepWord('attended')}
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
          {group.rows.map((row) => {
            const steps = activity ? row.activity : row.cohort;
            return (
              <TableRow
                key={`${row.period}|${row.campaignId ?? ''}|${row.adsetId ?? ''}|${row.adId ?? ''}`}
                data-period={row.period}
              >
                <TableHead
                  scope="row"
                  className="h-auto whitespace-nowrap py-2 font-normal text-[var(--color-ink)]"
                >
                  {monthLabel(row.period)}
                  {row.pending ? <PendingMark /> : null}
                </TableHead>
                {isUntagged(row) ? (
                  <td className={TEXT} colSpan={3} data-untagged="true">
                    {untaggedWord()}
                  </td>
                ) : (
                  <>
                    <IdCell id={row.campaignId} />
                    <IdCell id={row.adsetId} />
                    <AdCell id={row.adId} name={row.adName} />
                  </>
                )}
                <td className={NUM}>{num(steps.inquiries)}</td>
                <td className={NUM}>{num(steps.booked)}</td>
                <td className={NUM}>{num(steps.attended)}</td>
              </TableRow>
            );
          })}
        </TableBody>
      ))}
    </TableRegion>
  );
}
