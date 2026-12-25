// Settings > Integrations > Needs attention (M3-13): the work the Unite sync leaves for staff. API:
// GET /v1/integrations/unite/attention (`integrations.view`) and POST .../{id}/resolve (`integrations.manage`; the
// buttons show for everyone and a refusal is said in words, like the other Settings pages).
//
// Tabs group the ten kinds in plain words (Missing in Unite, Needs a decision, Possible rebooking, Unknown status,
// Other); the open and resolved lists are one control. Each row says what happened, names the booking by its Unite
// ID, links to the booking's day in the Calendar, and offers only the actions that fit its kind (attention-rules.ts):
// "It is gone in Unite" cancels the booking in the CRM, so it asks first. Items carry ids and codes only, so no name and
// no PIN is ever shown. After a resolve the row moves to Resolved and focus goes to the next row.
//
// Designed states: loading (skeleton), empty, 403, error with a retry, a refused resolve (in the row), and a resolve
// someone else already did (the list is read again and a note says so).
//
// One more tab, "Leads not added yet" (`?tab=leads`, M16-07): the leads that did not arrive, from incoming webhooks, Facebook
// Pages and website forms (screens/integrations/incoming-stuck.tsx, loaded only when the tab opens). It is not a Unite
// kind: the Open/Resolved control and the Location filter belong to the Unite items, so they are hidden there and set back
// to Open and All Locations when the tab opens, so the Unite counts are never shaped by a choice nobody can see.
import { useQueryClient } from '@tanstack/react-query';
import { CalendarDays, CircleAlert, ListChecks } from 'lucide-react';
import { type Key, lazy, Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { LoadingState } from '@/components/patterns/states';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { Select, SelectItem } from '@/components/ui/select';
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/tabs';
import { toast } from '@/components/ui/toast';
import { formatDateTime, type Place } from '@/lib/format';
import { ConfirmDialog } from '@/records/confirm-dialog';
import { EmptyPlace } from '@/records/display';
import { LoadMoreFooter } from '@/records/load-more-table';
import { useLocations } from '@/records/lookups';
import { RecordList } from '@/records/record-states';
import { num, t } from '@/records/t';
import { useMetaEntries, useWebhookEntries } from '../integrations/incoming-data';
import { LEADS_TAB } from '../integrations/incoming-rules';
import { leadsTitle } from '../integrations/incoming-words';
import {
  type AttentionItem,
  goneWords,
  type ItemState,
  isAlreadyDone,
  refreshList,
  useAttention,
  useCalendarTarget,
  useResolve,
} from './attention-data';
import {
  countByTab,
  hasDeadline,
  inTab,
  isOverdue,
  needsConfirm,
  type Resolution,
  resolutionsFor,
  TABS,
  type TabId,
  tabFromParam,
} from './attention-rules';
import {
  actionLabel,
  bookingWord,
  goneConfirm,
  goneDescription,
  goneDone,
  goneKeep,
  gonePending,
  goneTitle,
  itemSays,
  itemTitle,
  resolvedWord,
  tabWord,
} from './attention-words';
import { SettingsPage } from './frame';
import { IdText } from './unite-parts';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const ALL_LOCATIONS = 'all';

function Row({
  item,
  place,
  locationName,
  zoneOf,
  onSettled,
  onGone,
}: {
  item: AttentionItem;
  place: Place;
  locationName: string | undefined;
  zoneOf: (locationId: string) => string;
  /** the item was resolved: the page moves focus before the row goes */
  onSettled: (id: string, resolution: Resolution) => void;
  /** the API said another person already dealt with it */
  onGone: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const target = useCalendarTarget();
  const { write, refusal } = useResolve(item);
  const [confirming, setConfirming] = useState(false);
  /** the action being sent: only its button spins, the others in the row wait */
  const [pressed, setPressed] = useState<Resolution | null>(null);
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const open = item.state === 'open';
  const overdue = hasDeadline(item) && isOverdue(item.due_at, Date.now());
  const when = (iso: string) => formatDateTime(iso, place);

  const resolve = async (resolution: Resolution) => {
    setPressed(resolution);
    const done = await write.submit({ resolution });
    if (done) {
      setConfirming(false);
      onSettled(item.id, resolution);
      return;
    }
    const error = refusal.current;
    if (isAlreadyDone(error) || error?.status === 400) {
      setConfirming(false);
      if (isAlreadyDone(error)) onGone();
      void refreshList(queryClient);
    }
  };

  const openCalendar = async () => {
    if (!item.booking_id || opening) return;
    setOpening(true);
    setOpenFailed(false);
    try {
      const go = await target(item.booking_id, zoneOf);
      void navigate(go.to, { state: go.state });
    } catch {
      setOpenFailed(true);
      setOpening(false);
    }
  };

  const named = (action: string) =>
    t('attention.action.for', '{action}, {booking} {id}', {
      action,
      booking: bookingWord(),
      id: item.appointment_id,
    });

  return (
    <li
      data-item-id={item.id}
      data-kind={item.kind}
      data-state={item.state}
      tabIndex={-1}
      className="flex flex-col gap-2 border-b border-[var(--color-line)] py-4 outline-none last:border-b-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[color:var(--color-focus)]"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 className="font-medium text-[var(--color-ink)]">{itemTitle(item)}</h2>
        {overdue ? (
          <Badge variant="warning" className="gap-1">
            <Icon icon={CircleAlert} name="CircleAlert" className="size-3.5" />
            {t('attention.overdue', 'Overdue')}
          </Badge>
        ) : null}
      </div>
      <p className="text-[length:var(--text-sm)] text-[var(--color-ink)]">{itemSays(item)}</p>
      <dl className="flex flex-wrap gap-x-6 gap-y-1">
        <div className="flex items-baseline gap-1.5">
          <dt className={QUIET}>{t('attention.fact.uniteId', 'ID in Unite')}</dt>
          <dd>
            <IdText>{item.appointment_id}</IdText>
          </dd>
        </div>
        {locationName ? (
          <div className="flex items-baseline gap-1.5">
            <dt className={QUIET}>{t('attention.fact.location', 'Location')}</dt>
            <dd className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {locationName}
            </dd>
          </div>
        ) : null}
        {hasDeadline(item) && item.due_at ? (
          <div className="flex items-baseline gap-1.5">
            <dt className="sr-only">{t('attention.fact.due', 'Due')}</dt>
            <dd className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
              {t('attention.checkBefore', 'Check before {when}', { when: when(item.due_at) })}
            </dd>
          </div>
        ) : null}
        <div className="flex items-baseline gap-1.5">
          <dt className={QUIET}>{t('attention.fact.raised', 'Raised')}</dt>
          <dd className={QUIET}>{when(item.created_at)}</dd>
        </div>
      </dl>
      {open ? null : (
        <p data-resolved className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
          {resolvedWord(item.kind, item.resolution)}
          {item.resolved_at ? (
            <span className={`${QUIET} font-normal`}> · {when(item.resolved_at)}</span>
          ) : null}
        </p>
      )}
      <div aria-busy={write.pending} className="flex flex-wrap items-center gap-2 pt-1">
        {open
          ? resolutionsFor(item.kind).map((resolution) => (
              <Button
                key={resolution}
                size="sm"
                variant="outline"
                isPending={write.pending && pressed === resolution && !confirming}
                isDisabled={write.pending && pressed !== resolution}
                aria-label={named(actionLabel(item.kind, resolution))}
                onPress={() => (needsConfirm(resolution) ? setConfirming(true) : void resolve(resolution))}
              >
                {actionLabel(item.kind, resolution)}
              </Button>
            ))
          : null}
        {item.booking_id ? (
          <Button
            size="sm"
            variant="ghost"
            isPending={opening}
            aria-label={named(t('attention.openCalendar', 'Open in calendar'))}
            onPress={() => void openCalendar()}
          >
            <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
            {t('attention.openCalendar', 'Open in calendar')}
          </Button>
        ) : null}
      </div>
      {openFailed ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {t(
            'attention.calendarFailed',
            'We could not open this {booking}. Check your connection and try again.',
            {
              booking: bookingWord(),
            },
          )}
        </p>
      ) : null}
      {write.message && !confirming ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {write.message}
        </p>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onClose={() => {
          write.reset();
          setConfirming(false);
        }}
        title={goneTitle()}
        description={goneDescription()}
        confirmLabel={goneConfirm()}
        pendingLabel={gonePending()}
        cancelLabel={goneKeep()}
        destructive
        write={write}
        onConfirm={() => void resolve('confirmed_gone')}
      />
    </li>
  );
}

function LocationFilter({
  value,
  options,
  onChange,
}: {
  value: string;
  options: { id: string; name: string }[];
  onChange: (id: string) => void;
}) {
  const labelId = useId();
  return (
    <div className="flex min-w-40 flex-1 flex-col gap-1 sm:w-56 sm:flex-none">
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {t('attention.filter.location', 'Location')}
      </span>
      <Select
        aria-labelledby={labelId}
        selectedKey={value}
        onSelectionChange={(key: Key | null) => {
          if (typeof key === 'string') onChange(key);
        }}
      >
        <SelectItem id={ALL_LOCATIONS}>{t('attention.filter.allLocations', 'All Locations')}</SelectItem>
        {options.map((o) => (
          <SelectItem key={o.id} id={o.id}>
            {o.name}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

// the leads that did not arrive live in one place, this page's "Leads not added yet" tab; the list loads only when it is open
const StuckLeads = lazy(() =>
  import('../integrations/incoming-stuck').then((m) => ({ default: m.StuckLeads })),
);

export function Component() {
  const [state, setState] = useState<ItemState>('open');
  // the tab is in the address (`?tab=`, a tab id and nothing else) so another screen can link to one tab
  const [params, setParams] = useSearchParams();
  const leadsTab = params.get('tab') === LEADS_TAB;
  const tab = tabFromParam(params.get('tab'));
  const setTab = (next: TabId | typeof LEADS_TAB) =>
    setParams(next === 'all' ? {} : { tab: next }, { replace: true });
  const webhookLeads = useWebhookEntries();
  const metaLeads = useMetaEntries();
  const leadsCount =
    webhookLeads.data && metaLeads.data ? webhookLeads.data.total + metaLeads.data.total : null;
  const [locationId, setLocationId] = useState<string>(ALL_LOCATIONS);
  const [note, setNote] = useState<string | null>(null);
  const lookup = useLocations();
  const list = useAttention(state, locationId === ALL_LOCATIONS ? null : locationId);
  // the controls are hidden on the leads tab: no choice made earlier may shape the Unite counts unseen
  useEffect(() => {
    if (!leadsTab) return;
    setState('open');
    setLocationId(ALL_LOCATIONS);
  }, [leadsTab]);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusNext = useRef<string | null>(null);

  const counts = useMemo(() => countByTab(list.rows), [list.rows]);
  const rows = useMemo(() => list.rows.filter((r) => inTab(r.kind, tab)), [list.rows, tab]);
  const complete = list.status === 'success' && !list.hasNextPage;

  // a tab with nothing in the pages read so far may have items on a later page: read on, so "empty" is never a guess
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = list;
  useEffect(() => {
    if (
      list.status === 'success' &&
      rows.length === 0 &&
      hasNextPage &&
      !isFetchingNextPage &&
      !isFetchNextPageError
    ) {
      void fetchNextPage();
    }
  }, [list.status, rows.length, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);

  // after an item is resolved, focus goes to the row that took its place, or to the heading when none is left
  useEffect(() => {
    const id = focusNext.current;
    if (!id) return;
    if (id === 'heading') {
      focusNext.current = null;
      headingRef.current?.focus();
      return;
    }
    const row = rows.some((r) => r.id === id)
      ? listRef.current?.querySelector<HTMLElement>(`[data-item-id="${id}"]`)
      : null;
    if (row) {
      focusNext.current = null;
      (row.querySelector<HTMLElement>('button') ?? row).focus();
    }
  }, [rows]);

  const settle = (id: string, resolution: Resolution) => {
    const at = rows.findIndex((r) => r.id === id);
    const next = rows[at + 1] ?? rows[at - 1];
    focusNext.current = next && next.id !== id ? next.id : 'heading';
    setNote(null);
    toast(resolution === 'confirmed_gone' ? goneDone() : t('attention.done.resolved', 'Item resolved'));
  };

  const locationOptions = [...lookup.byId.values()].map((l) => ({ id: l.id, name: l.name }));
  const zoneOf = (id: string) => lookup.zoneFor(id);
  const open = state === 'open';

  const empty = (
    <EmptyPlace
      icon={ListChecks}
      iconName="ListChecks"
      title={
        open
          ? t('attention.empty.open.title', 'Nothing needs attention')
          : t('attention.empty.resolved.title', 'Nothing resolved yet')
      }
      description={
        open
          ? t(
              'attention.empty.open.description',
              'Items appear here when Unite and the CRM do not match on a {booking}.',
              { booking: bookingWord() },
            )
          : t('attention.empty.resolved.description', 'Items you have dealt with appear here.')
      }
    />
  );

  return (
    <SettingsPage
      title={t('attention.title', 'Needs attention')}
      headingRef={headingRef}
      description={
        leadsTab
          ? t(
              'attention.leads.description',
              '{leads} that came in through an incoming webhook, a Facebook Page or a website form and were not added. Check each one.',
              { leads: leadsTitle() },
            )
          : t(
              'attention.description',
              'Items where Unite and the CRM do not match. Check each one and say what to do.',
            )
      }
      {...(complete && !leadsTab ? { count: list.rows.length } : {})}
    >
      <div className={leadsTab ? 'hidden' : 'flex flex-wrap items-end gap-3'}>
        <SegmentedControl
          aria-label={t('attention.filter.state', 'Show')}
          selectedKeys={[state]}
          onSelectionChange={(keys) => {
            const next = [...keys][0];
            if (next === 'open' || next === 'resolved') {
              setState(next);
              setNote(null);
            }
          }}
        >
          <SegmentedItem id="open">{t('attention.state.open', 'Open')}</SegmentedItem>
          <SegmentedItem id="resolved">{t('attention.state.resolved', 'Resolved')}</SegmentedItem>
        </SegmentedControl>
        {locationOptions.length > 1 ? (
          <LocationFilter
            value={locationId}
            options={locationOptions}
            onChange={(id) => {
              setLocationId(id);
              setNote(null);
            }}
          />
        ) : null}
      </div>
      {note && !leadsTab ? (
        <p
          role="status"
          data-state="already-done"
          className="rounded-[var(--radius-control)] border border-[var(--color-line)] bg-[var(--color-surface)] px-3 py-2 text-[length:var(--text-sm)] text-[var(--color-ink)]"
        >
          {note}
        </p>
      ) : null}
      <Tabs
        selectedKey={leadsTab ? LEADS_TAB : tab}
        onSelectionChange={(key) => setTab(key === LEADS_TAB ? LEADS_TAB : (key as TabId))}
      >
        <TabList aria-label={t('attention.tabs', 'Kind of item')} className="flex-wrap">
          {TABS.map((id) => (
            <Tab key={id} id={id}>
              {tabWord(id)}
              {complete ? (
                <>
                  {' '}
                  <bdi data-count={id} className="tabular-nums">
                    {num(counts[id])}
                  </bdi>
                </>
              ) : null}
            </Tab>
          ))}
          <Tab id={LEADS_TAB}>
            {t('attention.tab.leads', '{leads} not added yet', { leads: leadsTitle() })}
            {leadsCount !== null ? (
              <>
                {' '}
                <bdi data-count={LEADS_TAB} className="tabular-nums">
                  {num(leadsCount)}
                </bdi>
              </>
            ) : null}
          </Tab>
        </TabList>
        {/* keyed: the panel's DOM id follows its key, and the selected tab's aria-controls must find it */}
        <TabPanel key={leadsTab ? LEADS_TAB : tab} id={leadsTab ? LEADS_TAB : tab}>
          {leadsTab ? (
            <Suspense fallback={<LoadingState variant="card" rows={3} />}>
              <StuckLeads sourceId={null} />
            </Suspense>
          ) : (
            <RecordList query={list} isEmpty={rows.length === 0 && !hasNextPage} padded={false} empty={empty}>
              <ul ref={listRef} aria-label={t('attention.list', 'Items')} className="flex flex-col">
                {rows.map((item) => (
                  <Row
                    key={item.id}
                    item={item}
                    place={lookup.placeFor(item.location_id)}
                    locationName={lookup.nameOf(item.location_id)}
                    zoneOf={zoneOf}
                    onSettled={settle}
                    onGone={() => setNote(goneWords())}
                  />
                ))}
              </ul>
              <LoadMoreFooter list={list} showCount={false} />
            </RecordList>
          )}
        </TabPanel>
      </Tabs>
    </SettingsPage>
  );
}
