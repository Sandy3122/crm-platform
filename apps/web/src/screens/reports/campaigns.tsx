// /reports, section "Campaigns" (M16-09, web part). How many leads each campaign, source or medium brought, and how far
// they got: leads, qualified, booked, visited and customers, with a total row first. API: GET /v1/reports/campaigns/groups
// (the choice fields a business gave a URL value a meaning for) and GET /v1/reports/campaigns (`reports.view`). The months
// of the page apply; a Location can be chosen when the business has more than one. Numbers are read off the table: a chart
// would say nothing the table does not. What the options do not hold (no meaning yet, no value, hidden from this person)
// is said in plain words under the table. Designed states: loading, busy (one automatic retry, then a button), refused
// (the page's usual "not permitted"), no grouping yet, no leads, a grouping that is gone, an index being rebuilt, and
// "qualified" while no stage is marked. Only counts are shown: the API sends no click id, visitor id, page or value.
import { lazy, type ReactNode, Suspense, useId, useState } from 'react';
import { Link } from 'react-router';
import { ApiError } from '@/api/errors';
import { DashboardSection } from '@/components/patterns/dashboard-section';
import { ErrorState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Select, SelectItem } from '@/components/ui/select';
import { TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { EmptyPlace } from '@/records/display';
import { textLink } from '@/records/link-style';
import { useLocations } from '@/records/lookups';
import { lower, num, t } from '@/records/t';
import { MEANING_PATH } from '../ads/rules';
import { useCampaignGroups, useCampaignReport } from './campaigns-data';
import {
  type CampaignRowView,
  chooseGroup,
  isBusy,
  isEmptyReport,
  isRebuilding,
  leftOut,
  type RowKind,
  readsAfterNo,
  visibleRows,
} from './campaigns-rules';
import { Note, ReportBody, TableRegion } from './parts';
import type { MonthRange } from './range';

// M16-16: what each campaign cost, typed by the business; its own chunk, loaded with the table
const CampaignCosts = lazy(() => import('./campaign-costs'));

const NUM = 'border-b border-[var(--color-line)] px-3 py-2 text-end tabular-nums';
const ALL = '__all__';
const STAGES_PAGE = '/settings/lead-settings/stages';

const leads = (): string => lower(entityLabel('inquiry', 'many'));

function Picker({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: { id: string; name: string }[];
  onChange: (id: string) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex min-w-40 flex-1 flex-col gap-1 sm:w-56 sm:flex-none">
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {label}
      </span>
      <Select
        aria-labelledby={labelId}
        selectedKey={value}
        onSelectionChange={(key) => {
          if (typeof key === 'string') onChange(key);
        }}
      >
        {options.map((o) => (
          <SelectItem key={o.id} id={o.id}>
            {o.name}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** The name of a left-out row. "No {group}" only when the group's name reads well after "No", else "No value". */
const leftOutName = (kind: RowKind, group: string): string => {
  switch (kind) {
    case 'not_mapped':
      return t('reports.campaigns.notMapped', 'Not matched yet');
    case 'no_value':
      return readsAfterNo(group)
        ? t('reports.campaigns.noGroup', 'No {group}', { group: group.trim().toLocaleLowerCase() })
        : t('reports.campaigns.noValue', 'No value');
    default:
      return t('reports.campaigns.held', 'Hidden from you');
  }
};

function rowLabel(r: CampaignRowView, group: string): ReactNode {
  if (r.kind !== 'option') return leftOutName(r.kind, group);
  return (
    <>
      <bdi>{r.label}</bdi>
      {r.retired ? (
        <Badge variant="secondary" className="ms-2 align-middle">
          {t('settings.choice.retired', 'Retired')}
        </Badge>
      ) : null}
    </>
  );
}

const noteWords = (kind: RowKind, group: string): string => {
  const name = leftOutName(kind, group);
  switch (kind) {
    case 'not_mapped':
      return t(
        'reports.campaigns.note.notMapped',
        '{name}: {leads} that came with a value you have not matched to a choice.',
        { name, leads: leads() },
      );
    case 'no_value':
      return t(
        'reports.campaigns.note.noValue',
        '{name}: {leads} that came with none of the values this grouping uses, and those of people who were erased.',
        { name, leads: leads() },
      );
    default:
      return t(
        'reports.campaigns.note.held',
        '{name}: {leads} of held records you may not see. They are in the total.',
        { name, leads: leads() },
      );
  }
};

/**
 * The Qualified cell. While no stage is marked it is a dash; the words for it are said once, in the total row, and the
 * dash of the other rows is hidden from assistive technology so a reader is not told the same sentence on every row.
 */
function Cells({ r, marked, said }: { r: CampaignRowView; marked: boolean; said: boolean }) {
  return (
    <>
      <td className={NUM}>{num(r.leads)}</td>
      <td className={NUM}>
        {marked ? (
          num(r.qualified)
        ) : (
          <>
            <span aria-hidden="true">—</span>
            {said ? (
              <span className="sr-only">
                {t('reports.campaigns.notMarked', 'Not counted: no stage is marked as qualified.')}
              </span>
            ) : null}
          </>
        )}
      </td>
      <td className={NUM}>{num(r.booked)}</td>
      <td className={NUM}>{num(r.visited)}</td>
      <td className={NUM}>{num(r.customers)}</td>
    </>
  );
}

const STICKY = 'sticky start-0 bg-[var(--color-surface)]';

export function CampaignSection({ range }: { range: MonthRange }) {
  const groups = useCampaignGroups();
  const locations = useLocations();
  const [chosen, setChosen] = useState<string | null>(null);
  const [location, setLocation] = useState(ALL);
  const fieldId = groups.data ? chooseGroup(groups.data, chosen) : null;
  const group = groups.data?.find((g) => g.field_id === fieldId);
  const query = useCampaignReport(range, fieldId, location === ALL ? null : location);
  const data = query.data;
  const locationOptions = [...locations.byId.values()].map((l) => ({ id: l.id, name: l.name }));

  return (
    <DashboardSection
      title={t('reports.campaigns.title', 'Campaigns')}
      subtitle={t('reports.campaigns.subtitle', 'Where your {leads} came from and how far they got.', {
        leads: leads(),
      })}
      isRefreshing={query.isFetching && query.status === 'success'}
      {...(data?.dataAsOf ? { dataAsOf: data.dataAsOf } : {})}
    >
      {groups.status === 'success' && groups.data.length === 0 ? (
        <EmptyPlace
          title={t('reports.campaigns.noGroups.title', 'Nothing to group by yet')}
          description={t(
            'reports.campaigns.noGroups.description',
            'A grouping appears here once a URL value has a meaning.',
          )}
          action={
            <Link to={MEANING_PATH} className={textLink}>
              {t('reports.campaigns.meaningLink', 'Give values a meaning')}
            </Link>
          }
        />
      ) : groups.status !== 'success' ? (
        <ReportBody query={groups} isEmpty={false}>
          {null}
        </ReportBody>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <Picker
              label={t('reports.campaigns.groupBy', 'Group by')}
              value={fieldId ?? ''}
              options={groups.data.map((g) => ({ id: g.field_id, name: g.label }))}
              onChange={setChosen}
            />
            {locationOptions.length > 1 ? (
              <Picker
                label={t('reports.campaigns.location', 'Location')}
                value={location}
                options={[
                  { id: ALL, name: t('reports.campaigns.allLocations', 'All Locations') },
                  ...locationOptions,
                ]}
                onChange={setLocation}
              />
            ) : null}
          </div>
          {query.status === 'pending' && query.failureCount > 0 ? (
            <p
              role="status"
              data-state="busy"
              className="text-[length:var(--text-sm)] text-[var(--color-muted)]"
            >
              {t('reports.campaigns.busy', 'The report is busy. Trying again.')}
            </p>
          ) : query.status === 'error' && query.error instanceof ApiError && isBusy(query.error.status) ? (
            <ErrorState
              title={t('reports.campaigns.busy.title', 'The report is busy')}
              description={t(
                'reports.campaigns.busy.help',
                'Other reports are running. Try again in a moment.',
              )}
              onRetry={() => void query.refetch()}
            />
          ) : query.status === 'error' &&
            query.error instanceof ApiError &&
            isRebuilding(query.error.status, query.error.code) ? (
            <ErrorState
              title={t(
                'reports.campaigns.rebuilding.title',
                'The numbers for this grouping are being prepared',
              )}
              description={t('reports.campaigns.rebuilding.help', 'Come back in a few minutes.')}
              onRetry={() => void query.refetch()}
            />
          ) : (
            <ReportBody
              query={query}
              isEmpty={data !== undefined && (data.omitted || isEmptyReport(data.total))}
              empty={
                data?.omitted ? (
                  <EmptyPlace
                    title={t('reports.campaigns.omitted.title', 'This grouping is not available')}
                    description={t(
                      'reports.campaigns.omitted.description',
                      'It is gone, or you may not see it. Choose another one.',
                    )}
                  />
                ) : (
                  <EmptyPlace
                    title={t('reports.campaigns.empty.title', 'No {leads} in these months', {
                      leads: leads(),
                    })}
                    description={t('reports.empty.description', 'Choose other months to look at.')}
                  />
                )
              }
            >
              {data && group ? (
                <>
                  <TableRegion label={t('reports.campaigns.caption', 'By {group}', { group: group.label })}>
                    <TableCaption className="mt-0 mb-2 text-start">
                      {t('reports.campaigns.caption', 'By {group}', { group: group.label })}
                    </TableCaption>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col" className={STICKY}>
                          {group.label}
                        </TableHead>
                        <TableHead scope="col" className="text-end">
                          {entityLabel('inquiry', 'many')}
                        </TableHead>
                        <TableHead scope="col" className="text-end">
                          {t('reports.campaigns.col.qualified', 'Qualified')}
                        </TableHead>
                        <TableHead scope="col" className="text-end">
                          {t('reports.campaigns.col.booked', 'Booked')}
                        </TableHead>
                        <TableHead scope="col" className="text-end">
                          {t('reports.campaigns.col.visited', 'Visited')}
                        </TableHead>
                        <TableHead scope="col" className="text-end">
                          {t('reports.campaigns.col.customers', 'Customers')}
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      <TableRow data-row="total" className="font-semibold">
                        <TableHead scope="row" className={`${STICKY} h-auto py-2 text-[var(--color-ink)]`}>
                          {t('reports.campaigns.total', 'Total')}
                        </TableHead>
                        <Cells
                          r={{ ...data.total, kind: 'option', optionId: null, label: null, retired: false }}
                          marked={data.qualifiedMarked}
                          said
                        />
                      </TableRow>
                      {visibleRows(data.rows).map((r) => (
                        <TableRow key={`${r.kind}|${r.optionId ?? ''}`} data-row={r.kind}>
                          <TableHead
                            scope="row"
                            className={`${STICKY} h-auto py-2 font-normal text-[var(--color-ink)]`}
                          >
                            {rowLabel(r, group.label)}
                          </TableHead>
                          <Cells r={r} marked={data.qualifiedMarked} said={false} />
                        </TableRow>
                      ))}
                    </TableBody>
                  </TableRegion>
                  <div className="mt-3 flex flex-col gap-1">
                    <Note kind="campaign-numbers">
                      {t(
                        'reports.campaigns.note.numbers',
                        'Each number counts on its own, so Booked can be higher than Qualified. Customers: {leads} in a won stage today.',
                        { leads: leads() },
                      )}
                    </Note>
                    {!data.qualifiedMarked ? (
                      <Note kind="campaign-unmarked">
                        {t(
                          'reports.campaigns.note.unmarked',
                          'Mark a stage as qualified to fill the Qualified column.',
                        )}{' '}
                        <Link to={STAGES_PAGE} className="underline underline-offset-2">
                          {t('reports.campaigns.note.stages', 'Open stages')}
                        </Link>
                      </Note>
                    ) : null}
                    {leftOut(data.rows).map((k) => (
                      <Note key={k} kind={`campaign-${k}`}>
                        {noteWords(k, group.label)}
                        {k === 'not_mapped' ? (
                          <>
                            {' '}
                            <Link to={MEANING_PATH} className={textLink}>
                              {t('reports.campaigns.meaningLink', 'Give values a meaning')}
                            </Link>
                          </>
                        ) : null}
                      </Note>
                    ))}
                  </div>
                  <Suspense fallback={null}>
                    <CampaignCosts
                      fieldId={group.field_id}
                      group={group.label}
                      range={range}
                      options={data.rows.filter((r) => r.kind === 'option')}
                      qualifiedMarked={data.qualifiedMarked}
                      allLocations={location === ALL}
                    />
                  </Suspense>
                </>
              ) : null}
            </ReportBody>
          )}
        </>
      )}
    </DashboardSection>
  );
}
