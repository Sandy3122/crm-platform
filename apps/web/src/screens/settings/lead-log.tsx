// Settings > Data > Lead log (M15-L5). API: GET /v1/lead-log (`integrations.view`); Send again and Dismiss in the side sheet
// (`integrations.manage`, shown where the entry allows them). Every way a lead tried to come in: made, linked to an open
// lead, waiting, failed, refused or dropped as spam, newest first, 50 at a time, for the last 7, 30 or 90 days.
// A row shows the time, the source, the result in words with an icon and the reason, whether the customer was new, and
// "Open lead" where the person may see that lead. It never shows a name, phone number or e-mail: the values are in the sheet,
// and only to people who may see every customer.
//
// Filters are codes only and live in component state, never in the address. A "See in Lead log" link from another page
// sends one in the router state (a source kind, a source id or a result: codes and an id, no name).
//
// Designed states: loading, empty (with and without a filter), error with Try again, refused (403), data as of with a Read
// again button, load more with its own error, saving (in the sheet).
import { ListX, RefreshCw } from 'lucide-react';
import { useState } from 'react';
import { Link, useLocation } from 'react-router';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace } from '@/records/display';
import { NONE, SelectField } from '@/records/form-fields';
import { textLink } from '@/records/link-style';
import { LoadMoreFooter } from '@/records/load-more-table';
import { lower, num, t } from '@/records/t';
import { QUIET, QueryBody, Region } from '../ads/parts';
import { SettingsPage } from './frame';
import { useLeadLog } from './lead-log-data';
import { ResultBadge, SourceCell } from './lead-log-parts';
import {
  filterFromState,
  hasDetail,
  isFiltered,
  type LeadLogFilter,
  type LeadLogRow,
  NO_FILTER,
  RANGES,
  type Range,
  RESULTS,
  SOURCE_KINDS,
} from './lead-log-rules';
import { LeadLogSheet } from './lead-log-sheet';
import {
  countWords,
  customerWords,
  isolate,
  openLeadWords,
  reasonWords,
  resultName,
  sourceKindName,
  when,
} from './lead-log-words';

const rangeName = (days: Range): string => t('leadLog.range', 'Last {days} days', { days: num(days) });

function Row({ r, onSee }: { r: LeadLogRow; onSee: (id: string) => void }) {
  const customer = customerWords(r.customer_new);
  const label = isolate(when(r.at));
  return (
    <TableRow data-log-row={r.id}>
      <TableCell className="whitespace-nowrap">
        <time dateTime={r.at}>{when(r.at)}</time>
      </TableCell>
      <TableCell className="min-w-44">
        <SourceCell source={r.source} />
      </TableCell>
      <TableCell className="min-w-56">
        <div className="flex flex-col items-start gap-1">
          <ResultBadge result={r.result} />
          {r.kind === 'count' ? (
            <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {countWords(r.result, r.count)}
            </span>
          ) : null}
          {r.reason ? (
            <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {reasonWords(r.reason, r.result)}
            </span>
          ) : null}
        </div>
      </TableCell>
      <TableCell className="whitespace-nowrap">{customer ?? <span className={QUIET}>—</span>}</TableCell>
      <TableCell className="whitespace-nowrap">
        {r.lead_id ? (
          <Link to={recordPath('inquiry', r.lead_id)} className={textLink} data-lead-link>
            {openLeadWords()}
          </Link>
        ) : (
          <span className={QUIET}>—</span>
        )}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {hasDetail(r) ? (
          <Button
            variant="ghost"
            size="sm"
            aria-label={t('leadLog.row.see', 'See details: {source}, {when}', {
              source: sourceKindName(r.source.kind),
              when: label,
            })}
            onPress={() => onSee(r.id)}
          >
            {t('leadLog.row.seeShort', 'Details')}
          </Button>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

export function Component() {
  const location = useLocation();
  const [filter, setFilter] = useState<LeadLogFilter>(() => filterFromState(location.state));
  const [seeing, setSeeing] = useState<string | null>(null);
  const list = useLeadLog(filter);
  const filtered = isFiltered(filter);
  const label = t('leadLog.table', '{lead} log', { lead: entityLabel('inquiry', 'one') });
  const set = (change: Partial<LeadLogFilter>) => setFilter((f) => ({ ...f, ...change }));

  return (
    <SettingsPage
      wide
      title={t('leadLog.title', '{lead} log', { lead: entityLabel('inquiry', 'one') })}
      description={t(
        'leadLog.description',
        'Every way a {lead} tried to come in, and what became of it, newest first. It shows no names, phone numbers or e-mail addresses in the list.',
        { lead: lower(entityLabel('inquiry', 'one')) },
      )}
    >
      <section aria-label={t('leadLog.filters', 'Filters')} className="flex flex-wrap items-end gap-4">
        <div className="w-52">
          <SelectField
            name="source_kind"
            label={t('leadLog.filter.source', 'Source')}
            value={filter.sourceKind || NONE}
            options={[
              { id: NONE, label: t('leadLog.filter.allSources', 'All sources') },
              ...SOURCE_KINDS.map((k) => ({ id: k, label: sourceKindName(k) })),
            ]}
            onChange={(v) => set({ sourceKind: v === NONE ? '' : (v as LeadLogFilter['sourceKind']) })}
          />
        </div>
        <div className="w-52">
          <SelectField
            name="result"
            label={t('leadLog.filter.result', 'Result')}
            value={filter.result || NONE}
            options={[
              { id: NONE, label: t('leadLog.filter.allResults', 'All results') },
              ...RESULTS.map((r) => ({ id: r, label: resultName(r) })),
            ]}
            onChange={(v) => set({ result: v === NONE ? '' : (v as LeadLogFilter['result']) })}
          />
        </div>
        <div className="w-44">
          <SelectField
            name="days"
            label={t('leadLog.filter.days', 'Period')}
            value={String(filter.days)}
            options={RANGES.map((d) => ({ id: String(d), label: rangeName(d) }))}
            onChange={(v) => set({ days: Number(v) as Range })}
          />
        </div>
        {filter.sourceId ? (
          <div className="flex items-center gap-2" data-source-filter>
            <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
              {t('leadLog.filter.oneSource', 'One source only')}
            </span>
            <Button variant="outline" size="sm" onPress={() => set({ sourceId: '' })}>
              {t('leadLog.filter.allOfThem', 'Show all sources')}
            </Button>
          </div>
        ) : null}
        <div className="ms-auto flex flex-wrap items-center gap-3">
          {list.dataUpdatedAt > 0 ? <DataAsOf value={new Date(list.dataUpdatedAt)} /> : null}
          <Button variant="outline" isPending={list.isFetching} onPress={() => void list.refetch()}>
            <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
            {t('leadLog.refresh', 'Read again')}
          </Button>
        </div>
      </section>
      <QueryBody
        resource={t('leadLog.thisPage', 'the {lead} log', { lead: entityLabel('inquiry', 'one') })}
        query={list}
        isEmpty={list.rows.length === 0}
        loading="table"
        rows={6}
        empty={
          <EmptyPlace
            icon={ListX}
            iconName="ListX"
            title={
              filtered
                ? t('leadLog.empty.filtered', 'Nothing matches this filter.')
                : t('leadLog.empty.title', 'No entries in this period')
            }
            description={
              filtered
                ? t(
                    'leadLog.empty.filtered.help',
                    'Try another source, result or period, or show everything.',
                  )
                : t(
                    'leadLog.empty.description',
                    'Entries appear here when a form, an incoming webhook, a Meta ad form or a WhatsApp chat sends a {lead}. Try a longer period to look further back.',
                    { lead: lower(entityLabel('inquiry', 'one')) },
                  )
            }
            action={
              filtered ? (
                <Button variant="outline" onPress={() => setFilter(NO_FILTER)}>
                  {t('leadLog.clear', 'Show everything')}
                </Button>
              ) : undefined
            }
          />
        }
      >
        <Region label={label}>
          <Table>
            <TableCaption className="sr-only">{label}</TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('leadLog.col.time', 'Time')}</TableHead>
                <TableHead scope="col">{t('leadLog.col.source', 'Source')}</TableHead>
                <TableHead scope="col">{t('leadLog.col.result', 'Result')}</TableHead>
                <TableHead scope="col">{t('leadLog.col.customer', 'Customer')}</TableHead>
                <TableHead scope="col">{entityLabel('inquiry', 'one')}</TableHead>
                <TableHead scope="col">
                  <span className="sr-only">{t('leadLog.col.actions', 'Actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.rows.map((r) => (
                <Row key={r.id} r={r} onSee={setSeeing} />
              ))}
            </TableBody>
          </Table>
        </Region>
        <LoadMoreFooter list={list} />
      </QueryBody>
      <LeadLogSheet id={seeing} onClose={() => setSeeing(null)} />
    </SettingsPage>
  );
}
