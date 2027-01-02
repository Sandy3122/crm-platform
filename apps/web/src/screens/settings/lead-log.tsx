// Settings > Data > Lead log (M15-L5, redone in M15-L6 like an API log). API: GET /v1/lead-log and POST /v1/lead-log/search
// (`integrations.view`); Send again and Dismiss in the log details (`integrations.manage`, where the entry allows them).
// Everything that came in is listed, newest first, 25 to a page: website and server forms, incoming webhooks, Meta ad forms,
// every WhatsApp message and delivery status, and website tracking visits still waiting for their chat. The Result filter
// narrows it (made, linked, no lead needed, failed, refused, spam...).
// A row: the type, the date and time, the result with the HTTP status we answered, and a one-line message (a plain summary,
// then the start of what arrived without a value: field names, a landing page, Meta ids), with the UTM source and campaign
// when there is one. It never shows a name, phone number or e-mail: those are in the log details, under the log's rules.
//
// Privacy: the filters are codes in component state, never in the address. The search text is in component state too and
// travels only in a POST body; its query key holds a run number, never the text, and its answer leaves memory when the
// search is closed. A "See in Lead log" link sends a filter in the router state (codes and an id, no name).
//
// Responsive: the page is a size container. Below 48rem the table turns into stacked cards (type, time, result and
// message stay; View is a full-width 44px button) and the filters fold behind a "Filters" button; the search box stays.
//
// Designed states: loading, empty (with and without a filter or a search), error with Try again, refused (403), data as of
// with Read again, a page that fails to load with its own error.
import { ChevronLeft, ChevronRight, ListX, RefreshCw, Search, SlidersHorizontal, X } from 'lucide-react';
import { type FormEvent, useEffect, useId, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { DataAsOf } from '@/components/patterns/dashboard-section';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { inputClass } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { EmptyPlace } from '@/records/display';
import { NONE, SelectField } from '@/records/form-fields';
import { textLink } from '@/records/link-style';
import { num, t } from '@/records/t';
import { QUIET, QueryBody, Region } from '../ads/parts';
import { SettingsPage } from './frame';
import { PAGE, useLeadLog, useLeadLogSearch } from './lead-log-data';
import { ResultBadge, SourceCell } from './lead-log-parts';
import {
  filterCount,
  filterFromState,
  hasDetail,
  isFiltered,
  type LeadLogFilter,
  type LeadLogRow,
  NO_FILTER,
  pageSpan,
  RANGES,
  type Range,
  RESULTS,
  SOURCE_KINDS,
  searchText,
  trackingLine,
} from './lead-log-rules';
import { LeadLogSheet } from './lead-log-sheet';
import {
  agoWords,
  isolate,
  keptWords,
  openLeadWords,
  pageWords,
  payloadStart,
  resultName,
  searchHelpWords,
  searchShortWords,
  showingWords,
  sourceKindName,
  summaryWords,
  totalWords,
  when,
} from './lead-log-words';

const rangeName = (days: Range): string => t('leadLog.range', 'Last {days} days', { days: num(days) });

/** Below 48rem of the page's width a row is a card: a two-column grid, the message and the actions full width. */
const CARD = {
  table: '@max-3xl:block',
  body: '@max-3xl:flex @max-3xl:flex-col @max-3xl:gap-3',
  row: 'align-top @max-3xl:grid @max-3xl:grid-cols-[minmax(0,1fr)_auto] @max-3xl:gap-x-3 @max-3xl:gap-y-2 @max-3xl:rounded-[var(--radius-panel)] @max-3xl:border @max-3xl:border-[var(--color-line)] @max-3xl:bg-[var(--color-surface)] @max-3xl:p-3',
  cell: '@max-3xl:block @max-3xl:border-0 @max-3xl:p-0',
};

function Row({ r, onSee }: { r: LeadLogRow; onSee: (id: string) => void }) {
  const start = payloadStart(r);
  const from = trackingLine(r.tracking);
  return (
    <TableRow data-log-row={r.id} className={CARD.row}>
      <TableCell className={cn('min-w-40', CARD.cell, '@max-3xl:col-start-1 @max-3xl:row-start-1')}>
        <SourceCell source={r.source} />
      </TableCell>
      <TableCell className={cn('whitespace-nowrap', CARD.cell, '@max-3xl:col-span-2 @max-3xl:row-start-2')}>
        <time dateTime={r.at} className="block text-[var(--color-ink)]">
          {when(r.at)}
        </time>
        <span className={QUIET}>{agoWords(r.at)}</span>
      </TableCell>
      <TableCell
        className={cn(CARD.cell, '@max-3xl:col-start-2 @max-3xl:row-start-1 @max-3xl:justify-self-end')}
      >
        <ResultBadge short result={r.result} http={r.summary?.http_status ?? null} />
      </TableCell>
      <TableCell className={cn('w-full max-w-0 @max-3xl:max-w-none', CARD.cell, '@max-3xl:col-span-2')}>
        <p className="line-clamp-2 text-[var(--color-ink)] @3xl:line-clamp-1" data-log-summary>
          {summaryWords(r)}
        </p>
        {start ? (
          <p
            dir="ltr"
            title={start}
            className="truncate font-mono text-[length:var(--text-xs)] text-[var(--color-muted)] rtl:text-end"
            data-log-start
          >
            {start}
          </p>
        ) : null}
        {from ? (
          <Badge variant="outline" className="mt-1 max-w-full gap-1 text-[var(--color-ink)]" data-log-utm>
            <span className="text-[var(--color-muted)]">{t('leadLog.row.utm', 'UTM')}</span>
            <bdi dir="ltr" className="truncate">
              {from}
            </bdi>
          </Badge>
        ) : null}
      </TableCell>
      <TableCell className={cn('whitespace-nowrap', CARD.cell, '@max-3xl:col-span-2')}>
        <div className="flex items-center justify-end gap-2 @max-3xl:flex-row-reverse @max-3xl:justify-between">
          {r.lead_id ? (
            <Link
              to={recordPath('inquiry', r.lead_id)}
              className={cn(textLink, 'inline-flex items-center @max-3xl:min-h-11 pointer-coarse:min-h-11')}
              data-lead-link
            >
              {openLeadWords()}
            </Link>
          ) : null}
          {hasDetail(r) ? (
            <Button
              variant="outline"
              size="sm"
              className="@max-3xl:h-11 @max-3xl:flex-1 pointer-coarse:h-11"
              aria-label={t('leadLog.row.see', 'See details: {source}, {when}', {
                source: sourceKindName(r.source.kind),
                when: isolate(when(r.at)),
              })}
              onPress={() => onSee(r.id)}
            >
              {t('leadLog.row.view', 'View')}
            </Button>
          ) : null}
        </div>
      </TableCell>
    </TableRow>
  );
}

function Filters({
  id,
  open,
  filter,
  set,
}: {
  id: string;
  open: boolean;
  filter: LeadLogFilter;
  set: (change: Partial<LeadLogFilter>) => void;
}) {
  const box = 'w-full @md:w-48';
  return (
    <section
      id={id}
      aria-label={t('leadLog.filters', 'Filters')}
      className={cn('flex-wrap items-end gap-3', open ? 'flex' : 'hidden @3xl:flex')}
    >
      <div className={box}>
        <SelectField
          name="source_kind"
          label={t('leadLog.filter.type', 'Type')}
          value={filter.sourceKind || NONE}
          options={[
            { id: NONE, label: t('leadLog.filter.allTypes', 'All types') },
            ...SOURCE_KINDS.map((k) => ({ id: k, label: sourceKindName(k) })),
          ]}
          onChange={(v) => set({ sourceKind: v === NONE ? '' : (v as LeadLogFilter['sourceKind']) })}
        />
      </div>
      <div className={box}>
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
      <div className={box}>
        <SelectField
          name="days"
          label={t('leadLog.filter.days', 'Period')}
          value={String(filter.days)}
          options={RANGES.map((d) => ({ id: String(d), label: rangeName(d) }))}
          onChange={(v) => set({ days: Number(v) as Range })}
        />
      </div>
      {filter.sourceId ? (
        <div className="flex flex-wrap items-center gap-2" data-source-filter>
          <span className="text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {t('leadLog.filter.oneSource', 'One source only')}
          </span>
          <Button variant="outline" size="sm" onPress={() => set({ sourceId: '' })}>
            {t('leadLog.filter.allOfThem', 'Show all sources')}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

export function Component() {
  const location = useLocation();
  const [filter, setFilter] = useState<LeadLogFilter>(() => filterFromState(location.state));
  const [seeing, setSeeing] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  /** the search that runs: its text stays here and in the POST body only */
  const [searching, setSearching] = useState<{ q: string; run: number } | null>(null);
  const [pageIndex, setPageIndex] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  /** a search of one sign was asked for: it searches nothing, and says so */
  const [tooShort, setTooShort] = useState(false);
  const searchId = useId();
  const filtersId = useId();
  const helpId = useId();

  const plain = useLeadLog(filter, searching === null);
  const found = useLeadLogSearch(filter, searching?.q ?? null, searching?.run ?? 0);
  const list = searching ? found : plain;
  const pages = list.data?.pages ?? [];
  const rows = pages[pageIndex]?.data ?? [];
  const first = pages[0] as { total?: number | null } | undefined;
  const total = first?.total ?? null;
  const span = pageSpan(pageIndex, PAGE, rows.length);
  const filtered = isFiltered(filter) || searching !== null;
  const count = filterCount(filter);
  const label = t('leadLog.table', '{lead} log', { lead: entityLabel('inquiry', 'one') });

  // a new filter or search starts at the first page
  // biome-ignore lint/correctness/useExhaustiveDependencies: the page goes back to 1 when what is listed changes
  useEffect(() => setPageIndex(0), [filter, searching]);

  const set = (change: Partial<LeadLogFilter>) => setFilter((f) => ({ ...f, ...change }));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = searchText(typed);
    setTooShort(q === null && typed.trim().length > 0 && typed.trim().length < 2);
    if (q === null && typed.trim().length > 0 && typed.trim().length < 2) return;
    setSearching(q ? { q, run: (searching?.run ?? 0) + 1 } : null);
  };
  const clearSearch = () => {
    setTyped('');
    setTooShort(false);
    setSearching(null);
  };
  // refused (403) or failed: only that state shows under the page title, nothing to search, filter or read again
  const blocked = list.status === 'error';
  const canNext = pageIndex + 1 < pages.length || list.hasNextPage;
  const next = async () => {
    if (pageIndex + 1 >= pages.length) {
      const r = await list.fetchNextPage();
      if (r.isError) return;
    }
    setPageIndex((i) => i + 1);
  };

  return (
    <SettingsPage
      wide
      title={t('leadLog.title', '{lead} log', { lead: entityLabel('inquiry', 'one') })}
      description={t(
        'leadLog.description',
        'Everything that came in, and what became of it, newest first. The list shows no names, phone numbers or e-mail addresses.',
      )}
    >
      <div className="@container flex min-w-0 flex-col gap-4">
        {blocked ? null : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <h2
                  className="text-[length:var(--text-lg)] font-semibold text-[var(--color-ink)]"
                  data-log-total
                >
                  {total === null ? label : totalWords(total)}
                </h2>
                <p className={QUIET}>{keptWords()}</p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {list.dataUpdatedAt > 0 ? <DataAsOf value={new Date(list.dataUpdatedAt)} /> : null}
                <Button variant="outline" isPending={list.isFetching} onPress={() => void list.refetch()}>
                  <Icon icon={RefreshCw} name="RefreshCw" className="size-4" />
                  {t('leadLog.refresh', 'Read again')}
                </Button>
              </div>
            </div>

            <search aria-label={t('leadLog.search', 'Search the log')}>
              <form onSubmit={submit} className="flex flex-wrap items-start gap-2">
                <label htmlFor={searchId} className="sr-only">
                  {t('leadLog.search', 'Search the log')}
                </label>
                <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
                  <div className="relative">
                    <Icon
                      icon={Search}
                      name="Search"
                      className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[var(--color-muted)]"
                    />
                    <input
                      id={searchId}
                      type="search"
                      autoComplete="off"
                      spellCheck={false}
                      maxLength={100}
                      value={typed}
                      onChange={(e) => {
                        setTyped(e.target.value);
                        if (tooShort) setTooShort(false);
                      }}
                      aria-describedby={helpId}
                      aria-invalid={tooShort || undefined}
                      placeholder={t('leadLog.search.placeholder', 'Phone, name or campaign')}
                      className={cn(
                        inputClass,
                        'ps-9 focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]',
                      )}
                    />
                  </div>
                  <p
                    id={helpId}
                    className={tooShort ? 'text-[length:var(--text-sm)] text-[var(--color-danger)]' : QUIET}
                    aria-live="polite"
                  >
                    {tooShort ? searchShortWords() : searchHelpWords()}
                  </p>
                </div>
                <Button type="submit" variant="outline" className="h-[var(--row-height)] pointer-coarse:h-11">
                  {t('leadLog.search.go', 'Search')}
                </Button>
                {searching ? (
                  <Button
                    variant="ghost"
                    className="h-[var(--row-height)] pointer-coarse:h-11"
                    onPress={clearSearch}
                  >
                    <Icon icon={X} name="X" className="size-4" />
                    {t('leadLog.search.clear', 'Clear search')}
                  </Button>
                ) : null}
                <Button
                  variant="outline"
                  className="@3xl:hidden h-[var(--row-height)] pointer-coarse:h-11"
                  aria-expanded={filtersOpen}
                  aria-controls={filtersId}
                  onPress={() => setFiltersOpen((o) => !o)}
                >
                  <Icon icon={SlidersHorizontal} name="SlidersHorizontal" className="size-4" />
                  {count > 0
                    ? t('leadLog.filtersOn', 'Filters ({count, number})', { count })
                    : t('leadLog.filters', 'Filters')}
                </Button>
              </form>
            </search>

            <Filters id={filtersId} open={filtersOpen} filter={filter} set={set} />
          </>
        )}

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
                      'Try another search, type, result or period, or show everything.',
                    )
                  : t(
                      'leadLog.empty.description',
                      'Entries appear here when a form, an incoming webhook, a Meta ad form, a WhatsApp chat or your website tracking sends something in. Try a longer period to look further back.',
                    )
              }
              action={
                filtered ? (
                  <Button
                    variant="outline"
                    onPress={() => {
                      clearSearch();
                      setFilter(NO_FILTER);
                    }}
                  >
                    {t('leadLog.clear', 'Show everything')}
                  </Button>
                ) : undefined
              }
            />
          }
        >
          <Region label={label}>
            <Table className={CARD.table}>
              <TableCaption className="sr-only">{label}</TableCaption>
              <TableHeader className="@max-3xl:hidden">
                <TableRow>
                  <TableHead scope="col">{t('leadLog.col.type', 'Type')}</TableHead>
                  <TableHead scope="col">{t('leadLog.col.when', 'Date and time')}</TableHead>
                  <TableHead scope="col">{t('leadLog.col.status', 'Status')}</TableHead>
                  <TableHead scope="col">{t('leadLog.col.message', 'Response message')}</TableHead>
                  <TableHead scope="col" className="text-end">
                    {t('leadLog.col.actions', 'Actions')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody className={CARD.body}>
                {rows.map((r) => (
                  <Row key={r.id} r={r} onSee={setSeeing} />
                ))}
              </TableBody>
            </Table>
          </Region>
          <nav
            aria-label={t('leadLog.pages', 'Pages of the log')}
            className="flex flex-wrap items-center justify-between gap-3 pt-3"
          >
            <p aria-live="polite" className={QUIET} data-log-showing>
              {showingWords(span.first, span.last, total)}
            </p>
            {list.isFetchNextPageError ? (
              <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
                {t('records.loadMoreFailed', 'We could not load more. Check your connection and try again.')}
              </p>
            ) : null}
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                className="pointer-coarse:h-11"
                isDisabled={pageIndex === 0}
                onPress={() => setPageIndex((i) => Math.max(0, i - 1))}
              >
                <Icon icon={ChevronLeft} name="ChevronLeft" className="size-4" />
                {t('leadLog.prev', 'Previous')}
              </Button>
              <span
                className="tabular-nums text-[length:var(--text-sm)] text-[var(--color-ink)]"
                data-log-page
              >
                {pageWords(pageIndex + 1)}
              </span>
              <Button
                variant="outline"
                className="pointer-coarse:h-11"
                isDisabled={!canNext}
                isPending={list.isFetchingNextPage}
                onPress={() => void next()}
              >
                {t('leadLog.next', 'Next')}
                <Icon icon={ChevronRight} name="ChevronRight" className="size-4" />
              </Button>
            </div>
          </nav>
        </QueryBody>
      </div>
      <LeadLogSheet id={seeing} onClose={() => setSeeing(null)} />
    </SettingsPage>
  );
}
