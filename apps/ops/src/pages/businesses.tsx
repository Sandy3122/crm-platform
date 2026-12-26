// Businesses (M17-06): every business we run, with its own facts and counts only (PADR-102 point 8). Filters and the page
// live in the address (codes only); the search text stays in this page's memory and goes to the server in a POST body, never
// in a URL. The server filters and pages. Every role reads the list; New business and New test business show only to owner
// and support. A business the server could not read shows as a row with its id and "Could not be read".

import { type BusinessOptions, type BusinessPage, businesses } from '@ops/api/businesses';
import { PageStates } from '@ops/components/page-states';
import { Badge } from '@ops/components/tone-badge';
import {
  BUSINESS_STATES,
  type BusinessFilters,
  businessActionsFor,
  filtersToParams,
  hasFilters,
  NO_FILTERS,
  PAGE_SIZE,
  parseFilters,
  stateTone,
  withFilter,
} from '@ops/lib/business-filters';
import { countryName, dateWord, kindWord, modeWord, planWord, stateWord } from '@ops/lib/business-words';
import { t } from '@ops/lib/t';
import { useTitle } from '@ops/lib/use-title';
import { canOpen } from '@ops/nav/menu';
import { session } from '@ops/session/store';
import { Building2, ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { type FormEvent, useEffect, useState, useSyncExternalStore } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Select, SelectItem } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

/** the first column stays in view while the table scrolls sideways (phone width) */
const STICKY = 'sticky start-0 z-[1] bg-[var(--color-surface)]';
/** the end of a business id (its random part; the start is a time), enough to tell rows apart at a glance */
const shortId = (id: string) => `…${id.slice(-8)}`;

type Load = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; page: BusinessPage };
const ANY = 'any';

export function BusinessesPage() {
  const me = useSyncExternalStore(session.subscribe, session.get);
  const [params, setParams] = useSearchParams();
  const filters = parseFilters(params);
  const key = filtersToParams(filters).toString();
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [options, setOptions] = useState<BusinessOptions | null>(null);
  // what is typed, and the search that was sent (both in memory only, never in the address)
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [attempt, setAttempt] = useState(0);
  const navigate = useNavigate();
  const allowed = canOpen(me?.role, 'businesses');
  const actions = businessActionsFor(me?.role);
  useTitle(t('ops.businesses.title', 'Businesses'));

  useEffect(() => {
    if (!allowed) return;
    businesses.options().then(setOptions, () => setOptions(null));
  }, [allowed]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` is the filters' stable form; attempt is Try again
  useEffect(() => {
    if (!allowed) return;
    let live = true;
    setLoad({ kind: 'loading' });
    businesses.list(parseFilters(new URLSearchParams(key)), q).then(
      (page) => live && setLoad({ kind: 'ready', page }),
      () => live && setLoad({ kind: 'error' }),
    );
    return () => {
      live = false;
    };
  }, [key, q, allowed, attempt]);

  const go = (next: BusinessFilters) => setParams(filtersToParams(next));
  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    setQ(search.trim());
    if (filters.page !== 1) go(withFilter(filters, {}));
  };

  const heading = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-[length:var(--text-2xl)] font-semibold text-[var(--color-ink)]">
        {t('ops.businesses.title', 'Businesses')}
      </h1>
      {allowed && (actions.create || actions.createTest) ? (
        <div className="flex flex-wrap gap-2">
          {actions.createTest ? (
            <Button variant="outline" onPress={() => navigate('/businesses/new-test')}>
              {t('ops.businesses.newTest', 'New test business')}
            </Button>
          ) : null}
          {actions.create ? (
            <Button onPress={() => navigate('/businesses/new')}>
              {t('ops.businesses.new', 'New business')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (!allowed)
    return (
      <div className="mx-auto flex max-w-6xl flex-col gap-6">
        {heading}
        <PageStates state={{ kind: 'forbidden' }} />
      </div>
    );

  const total = load.kind === 'ready' ? load.page.total : null;
  const more = load.kind === 'ready' && load.page.more;
  const shown = load.kind === 'ready' ? load.page.items.length : 0;

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      {heading}

      <div className="flex flex-col gap-3">
        <search>
          <form onSubmit={submitSearch} className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-[16rem] flex-1 flex-col gap-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
              {t('ops.businesses.search.label', 'Search by business name or id')}
              <span className="relative flex items-center">
                <Icon
                  icon={Search}
                  name="Search"
                  className="pointer-events-none absolute start-3 size-4 text-[var(--color-muted)]"
                />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  maxLength={200}
                  className="h-[var(--row-height)] w-full rounded-[var(--radius-control)] border border-[color:var(--color-control-border)] bg-[var(--color-surface)] ps-9 pe-3 text-[length:var(--text-base)] text-[var(--color-ink)] outline-none focus-visible:outline-2 focus-visible:outline-[color:var(--color-focus)]"
                />
              </span>
            </label>
            <Button type="submit" variant="outline" className="h-[var(--row-height)]">
              {t('ops.businesses.search.submit', 'Search')}
            </Button>
          </form>
        </search>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <Select
            aria-label={t('ops.businesses.filter.state', 'State')}
            selectedKey={filters.state ?? ANY}
            onSelectionChange={(k) =>
              go(withFilter(filters, { state: k === ANY ? null : (k as BusinessFilters['state']) }))
            }
          >
            <SelectItem id={ANY}>{t('ops.businesses.filter.anyState', 'Any state')}</SelectItem>
            {BUSINESS_STATES.map((s) => (
              <SelectItem key={s} id={s}>
                {stateWord(s)}
              </SelectItem>
            ))}
          </Select>
          <Select
            aria-label={t('ops.businesses.filter.plan', 'Plan')}
            selectedKey={filters.plan ?? ANY}
            onSelectionChange={(k) => go(withFilter(filters, { plan: k === ANY ? null : String(k) }))}
          >
            <SelectItem id={ANY}>{t('ops.businesses.filter.anyPlan', 'Any plan')}</SelectItem>
            {(options?.plans ?? []).map((p) => (
              <SelectItem key={p} id={p}>
                {planWord(p)}
              </SelectItem>
            ))}
          </Select>
          <Select
            aria-label={t('ops.businesses.filter.country', 'Country')}
            selectedKey={filters.country ?? ANY}
            onSelectionChange={(k) => go(withFilter(filters, { country: k === ANY ? null : String(k) }))}
          >
            <SelectItem id={ANY}>{t('ops.businesses.filter.anyCountry', 'Any country')}</SelectItem>
            {(options?.countries ?? []).map((c) => (
              <SelectItem key={c.code} id={c.code}>
                {countryName(c.code)}
              </SelectItem>
            ))}
          </Select>
          <Select
            aria-label={t('ops.businesses.filter.decision', 'Needs a decision')}
            selectedKey={filters.decisionDue === null ? ANY : String(filters.decisionDue)}
            onSelectionChange={(k) =>
              go(withFilter(filters, { decisionDue: k === ANY ? null : k === 'true' }))
            }
          >
            <SelectItem id={ANY}>{t('ops.businesses.filter.anyDecision', 'Any decision status')}</SelectItem>
            <SelectItem id="true">{t('ops.businesses.filter.decisionDue', 'Needs a decision')}</SelectItem>
            <SelectItem id="false">{t('ops.businesses.filter.noDecision', 'No decision due')}</SelectItem>
          </Select>
        </div>
      </div>

      {load.kind === 'loading' ? <PageStates state={{ kind: 'loading' }} /> : null}
      {load.kind === 'error' ? (
        <PageStates
          state={{
            kind: 'error',
            description: t(
              'ops.businesses.error',
              'The list could not be loaded. Check your connection and try again.',
            ),
            onRetry: () => setAttempt((n) => n + 1),
          }}
        />
      ) : null}
      {load.kind === 'ready' && load.page.items.length === 0 ? (
        hasFilters(filters, q) ? (
          <div className="flex flex-col items-start gap-3">
            <PageStates
              state={{
                kind: 'empty',
                title: t('ops.businesses.noMatch.title', 'No business matches'),
                description: t('ops.businesses.noMatch.description', 'Change the search or the filters.'),
                icon: <Icon icon={Search} name="Search" />,
              }}
            />
            <Button
              variant="outline"
              onPress={() => {
                setSearch('');
                setQ('');
                go(NO_FILTERS);
              }}
            >
              {t('ops.businesses.clear', 'Clear search and filters')}
            </Button>
          </div>
        ) : (
          <PageStates
            state={{
              kind: 'empty',
              title: t('ops.businesses.empty.title', 'No businesses yet'),
              description: t(
                'ops.businesses.empty.description',
                'Businesses appear here once they are created, here or with the create-tenant command.',
              ),
              icon: <Icon icon={Building2} name="Building2" />,
            }}
          />
        )
      ) : null}

      {load.kind === 'ready' && load.page.items.length > 0 ? (
        <>
          <section
            aria-labelledby="businesses-caption"
            className="overflow-x-auto rounded-[var(--radius-panel)] border border-[var(--color-line)] bg-[var(--color-surface)]"
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling table region must be reachable by keyboard
            tabIndex={0}
          >
            <Table>
              <caption id="businesses-caption" className="sr-only">
                {total === null
                  ? t('ops.businesses.captionPage', 'Businesses, page {page}', { page: filters.page })
                  : t('ops.businesses.caption', '{count, plural, one {# business} other {# businesses}}', {
                      count: total,
                    })}
              </caption>
              <TableHeader>
                <TableRow>
                  {/* the business column stays in view while a narrow screen scrolls the rest sideways */}
                  <TableHead scope="col" className={STICKY}>
                    {t('ops.businesses.col.name', 'Business')}
                  </TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.state', 'State')}</TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.decision', 'Decision')}</TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.country', 'Country')}</TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.mode', 'Mode')}</TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.plan', 'Plan')}</TableHead>
                  <TableHead scope="col" className="text-end">
                    {t('ops.businesses.col.seats', 'Staff seats')}
                  </TableHead>
                  <TableHead scope="col" className="text-end">
                    {t('ops.businesses.col.locations', 'Locations')}
                  </TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.bundleEnds', 'Bundle ends')}</TableHead>
                  <TableHead scope="col">{t('ops.businesses.col.created', 'Created')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {load.page.items.map((b) =>
                  b.readable ? (
                    <TableRow key={b.id} data-business={b.id}>
                      <th
                        scope="row"
                        className={`${STICKY} border-b border-[var(--color-line)] px-3 py-2 text-start font-medium`}
                      >
                        <Link
                          to={`/businesses/${b.id}`}
                          className="text-[var(--color-accent)] underline-offset-4 hover:underline"
                        >
                          {b.name}
                        </Link>
                        {b.kind === 'sandbox' ? (
                          <Badge variant="secondary" className="ms-2">
                            {kindWord(b.kind)}
                          </Badge>
                        ) : null}
                        <span className="block whitespace-nowrap font-mono text-xs font-normal text-[var(--color-muted)]">
                          <bdi dir="ltr">{shortId(b.id)}</bdi>
                        </span>
                      </th>
                      <TableCell>
                        <Badge variant={stateTone(b.state)}>{stateWord(b.state)}</Badge>
                      </TableCell>
                      <TableCell>
                        {b.decisionDue ? (
                          <Badge variant="warning">{t('ops.businesses.decisionDue', 'Due')}</Badge>
                        ) : (
                          <span className="text-[var(--color-muted)]">
                            {t('ops.businesses.noDecisionShort', 'None')}
                          </span>
                        )}
                      </TableCell>
                      <TableCell>{countryName(b.countryCode)}</TableCell>
                      <TableCell>{modeWord(b.mode)}</TableCell>
                      <TableCell>{planWord(b.planCode)}</TableCell>
                      <TableCell className="text-end tabular-nums">{b.staffSeatsUsed}</TableCell>
                      <TableCell className="text-end tabular-nums">{b.locationsUsed}</TableCell>
                      <TableCell>{dateWord(b.bundleEndsOn)}</TableCell>
                      <TableCell>{dateWord(b.createdAt)}</TableCell>
                    </TableRow>
                  ) : (
                    <TableRow key={b.id} data-business={b.id} data-unreadable="">
                      <th
                        scope="row"
                        className={`${STICKY} border-b border-[var(--color-line)] px-3 py-2 text-start font-medium`}
                      >
                        <Link
                          to={`/businesses/${b.id}`}
                          dir="ltr"
                          className="font-mono text-[var(--color-accent)] underline-offset-4 hover:underline"
                        >
                          {shortId(b.id)}
                        </Link>
                      </th>
                      <TableCell>
                        <Badge variant={stateTone(b.state)}>{stateWord(b.state)}</Badge>
                      </TableCell>
                      <TableCell colSpan={8} className="text-[var(--color-muted)]">
                        {t(
                          'ops.businesses.unreadable',
                          'Could not be read just now. Open it, or try again later.',
                        )}
                      </TableCell>
                    </TableRow>
                  ),
                )}
              </TableBody>
            </Table>
          </section>
          <nav
            aria-label={t('ops.businesses.pages', 'Pages')}
            className="flex flex-wrap items-center justify-between gap-3 text-[length:var(--text-sm)] text-[var(--color-muted)]"
          >
            <bdi>
              {total === null
                ? t('ops.businesses.pageOnly', 'Page {page}', { page: filters.page })
                : t('ops.businesses.range', '{from}–{to} of {total}', {
                    from: (filters.page - 1) * PAGE_SIZE + 1,
                    to: (filters.page - 1) * PAGE_SIZE + shown,
                    total,
                  })}
            </bdi>
            <span className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                isDisabled={filters.page <= 1}
                onPress={() => go({ ...filters, page: filters.page - 1 })}
              >
                <Icon icon={ChevronLeft} name="ChevronLeft" className="size-4" />
                {t('ops.businesses.previous', 'Previous')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                isDisabled={!more}
                onPress={() => go({ ...filters, page: filters.page + 1 })}
              >
                {t('ops.businesses.next', 'Next')}
                <Icon icon={ChevronRight} name="ChevronRight" className="size-4" />
              </Button>
            </span>
          </nav>
        </>
      ) : null}
    </div>
  );
}
