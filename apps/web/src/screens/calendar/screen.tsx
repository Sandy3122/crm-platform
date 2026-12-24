// /calendar: the day and week views (M2-10). One Location at a time. Day view: one column per bookable resource of
// the Location. Week view: seven days for ONE chosen resource. On a phone or tablet only one resource is shown, chosen
// with the same select. Times are on the Location's clock (labelled when that is not the viewer's), the axis follows
// the Location's opening hours, closures show as labelled closed days, and every choice here (Location, view, date,
// resource, "Show cancelled") lives in memory only: nothing about it reaches the address or browser storage.
//
// What the screen does NOT do: hide anything by permission (the browser has no permission list; the API refuses with
// 403 and the screen shows the standard "no access" state) or decide who owns a Location (no client flag exists; the
// Unite guard answers 422 on writes, which arrive with M2-11).

import { CalendarDays, CalendarX2, ChevronLeft, ChevronRight, Clock, TriangleAlert } from 'lucide-react';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Key } from 'react-aria-components';
import { useLocation } from 'react-router';
import { ApiError } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { RecordPage } from '@/components/patterns/record-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { SegmentedControl, SegmentedItem } from '@/components/ui/segmented-control';
import { Select, SelectItem } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { instantToZonedInput, type Place, safeZone, zoneLabel } from '@/lib/format';
import { cn } from '@/lib/utils';
import { label } from '@/nav/labels';
import { EmptyPlace, ListHeader } from '@/records/display';
import { chooseLocation as rememberLocation, useChosenLocation } from '@/records/location-choice';
import { useLocationsQuery } from '@/records/lookups';
import { RecordProblem } from '@/records/record-states';
import { t } from '@/records/t';
import type { BlockView } from './booking-block';
import { BookingSheet } from './booking-sheet';
import {
  addDays,
  axisRange,
  closureOn,
  FALLBACK_AXIS,
  isLocalDate,
  type LocalDate,
  localDateOf,
  openRanges,
  parseClock,
  placeOnDay,
  rangeInstants,
  sameZone,
  serviceColours,
  toPercent,
  weekDays,
} from './calendar-math';
import { dateOf, isoOf, useMediaQuery, useNow } from './clock';
import {
  type Booking,
  type Resource,
  type Service,
  useBookings,
  useClosures,
  useOpeningHours,
  useResources,
  useServices,
  useSlotStep,
} from './data';
import { useBlockDrag } from './drag';
import { CalendarGrid, CalendarSkeleton, type GridColumn } from './grid';
import { MoveDialog, type MovedTo } from './move-dialog';
import { noSuchTimeWord, useReschedule } from './reschedule';
import { syncKind, syncLabel } from './sync-state';
import { clockText, clockTextOf, dateText, rangeTitle, timeRangeText } from './time-text';
import {
  bookingWord,
  closedLabel,
  emptyDayWord,
  emptyWeekWord,
  newHeldWord,
  unknownServiceWord,
} from './words';

type View = 'day' | 'week';

const viewerZone = (): string => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A select with its label above, like the filters of the record lists. */
function LabelledSelect({
  title,
  value,
  options,
  onChange,
  className,
}: {
  title: string;
  value: string | null;
  options: { id: string; label: string }[];
  onChange: (id: string) => void;
  className?: string;
}) {
  const labelId = useId();
  return (
    <div className={cn('flex min-w-40 flex-1 flex-col gap-1 sm:w-52 sm:flex-none', className)}>
      <span id={labelId} className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {title}
      </span>
      <Select
        aria-labelledby={labelId}
        selectedKey={value}
        onSelectionChange={(key: Key | null) => {
          const next = options.find((o) => o.id === key);
          if (next) onChange(next.id);
        }}
      >
        {options.map((o) => (
          <SelectItem key={o.id} id={o.id}>
            {o.label}
          </SelectItem>
        ))}
      </Select>
    </div>
  );
}

/** The first refusal (403 first, so the "no access" state wins), else the first failure. Only what the grid cannot be drawn without is asked. */
function firstProblem(errors: unknown[]): unknown {
  const present = errors.filter((e) => e !== null && e !== undefined);
  return present.find((e) => e instanceof ApiError && e.status === 403) ?? present[0];
}

interface Model {
  columns: GridColumn[];
  axis: { from: number; to: number };
  legend: { id: string; name: string; colour: number }[];
  placedCount: number;
  allClosed: boolean;
}

/** Everything the grid draws, worked out from what was read. Pure of state; the clock and the zone come in. */
function buildModel(input: {
  view: View;
  days: LocalDate[];
  today: LocalDate;
  nowMinOfToday: number | null;
  zone: string;
  place: Place;
  resources: Resource[];
  shownResources: Resource[];
  weekResource: Resource | null;
  bookings: Booking[];
  services: Map<string, Service>;
  colours: Map<string, number>;
  hours: { weekday: number; from: string; to: string }[];
  closures: { first_day: string; last_day: string; category: string }[];
  showOther: boolean;
}): Model {
  const { view, days, zone, place, services, colours } = input;
  const resourceName = new Map(input.resources.map((r) => [r.id, r.name]));
  const known = new Set(input.resources.map((r) => r.id));

  type ColSpec = { key: string; date: LocalDate; resource: Resource | null; other?: true };
  const specs: ColSpec[] =
    view === 'day'
      ? [
          ...input.shownResources.map((r) => ({ key: r.id, date: days[0] as LocalDate, resource: r })),
          ...(input.showOther
            ? [{ key: 'other', date: days[0] as LocalDate, resource: null, other: true as const }]
            : []),
        ]
      : days.map((d) => ({ key: d, date: d, resource: input.weekResource }));

  const bookingsOf = (spec: ColSpec): Booking[] => {
    if (spec.other) return input.bookings.filter((b) => !b.resource_ids.some((id) => known.has(id)));
    const id = spec.resource?.id;
    return input.bookings.filter((b) => (id ? b.resource_ids.includes(id) : true));
  };

  const perColumn = specs.map((spec) => ({ spec, placed: placeOnDay(bookingsOf(spec), spec.date, zone) }));
  const openByDay = days.map((d) => openRanges(d, input.hours));
  const axis = axisRange(
    openByDay,
    perColumn.flatMap((c) => c.placed),
  );
  const hoursKnown = input.hours.length > 0;

  const used = new Map<string, { id: string; name: string; colour: number }>();
  const columns: GridColumn[] = perColumn.map(({ spec, placed }) => {
    const closure = closureOn(spec.date, input.closures);
    const open = openRanges(spec.date, input.hours);
    const closed = !!closure || (hoursKnown && open.length === 0);
    const blocks: BlockView[] = placed.map((p) => {
      const b = p.item;
      const svc = services.get(b.service_id);
      const cancelled = b.status === 'cancelled';
      const serviceName = svc?.name ?? unknownServiceWord();
      const colour = svc && !cancelled ? (colours.get(svc.id) ?? null) : null;
      if (svc && colour !== null) used.set(svc.id, { id: svc.id, name: svc.name, colour });
      const startText = clockTextOf(instantToZonedInput(b.starts_at, zone).slice(11), place);
      const timeRange = timeRangeText(b.starts_at, b.ends_at, place);
      const group =
        b.capacity > 1
          ? t('calendar.block.group', '{count} of {capacity}', {
              count: b.attendee_count,
              capacity: b.capacity,
            })
          : null;
      const names = b.resource_ids.map((id) => resourceName.get(id)).filter((n): n is string => !!n);
      const pos = toPercent(p.startMin, p.endMin, axis);
      const kind = syncKind(b.sync_state);
      const sync = kind ? { kind, label: syncLabel(kind) } : null;
      const name = [
        serviceName,
        timeRange,
        names.join(', ') || null,
        group,
        cancelled ? t('calendar.cancelled', 'Cancelled') : null,
        sync?.label ?? null,
        p.clippedStart ? t('calendar.block.continuesFrom', 'continues from the day before') : null,
        p.clippedEnd ? t('calendar.block.continuesOn', 'continues the next day') : null,
      ]
        .filter(Boolean)
        .join(', ');
      return {
        key: `${spec.key}:${b.id}`,
        bookingId: b.id,
        serviceName,
        timeRange,
        startText,
        fullText: [
          serviceName,
          timeRange,
          names.join(', '),
          group,
          cancelled ? t('calendar.cancelled', 'Cancelled') : null,
          sync?.label ?? null,
        ]
          .filter(Boolean)
          .join(' · '),
        group,
        cancelled,
        sync,
        colour,
        accessibleName: name,
        clippedStart: p.clippedStart,
        clippedEnd: p.clippedEnd,
        top: pos.start,
        height: pos.size,
        lane: p.lane,
        lanes: p.lanes,
        startMin: p.startMin,
        endMin: p.endMin,
        draggable: !cancelled && !p.clippedStart && !p.clippedEnd && !spec.other,
      };
    });
    const isToday = spec.date === input.today;
    const dayHeading = dateText(spec.date, place, { weekday: 'short' });
    return {
      key: spec.key,
      title:
        view === 'day'
          ? spec.other
            ? t('calendar.column.other', 'Other resources')
            : (spec.resource?.name ?? '')
          : dayHeading,
      note:
        view === 'week' && isToday ? (
          <span className="text-[length:var(--text-xs)] font-medium text-[color:var(--color-accent)]">
            {t('calendar.today', 'Today')}
          </span>
        ) : undefined,
      label:
        view === 'day'
          ? `${spec.other ? t('calendar.column.other', 'Other resources') : (spec.resource?.name ?? '')}, ${dateText(spec.date, place, { weekday: 'long', year: true })}`
          : `${dateText(spec.date, place, { weekday: 'long', year: true })}${isToday ? `, ${t('calendar.today', 'Today')}` : ''}`,
      open,
      closedLabel: closed ? closedLabel(closure) : null,
      nowMin: isToday ? input.nowMinOfToday : null,
      blocks,
    };
  });
  return {
    columns,
    axis,
    legend: [...used.values()].sort((a, b) => a.name.localeCompare(b.name)),
    placedCount: perColumn.reduce((n, c) => n + c.placed.length, 0),
    allClosed: columns.length > 0 && columns.every((c) => c.closedLabel !== null),
  };
}

export function Component() {
  const locationsQ = useLocationsQuery();
  const chosenLocation = useChosenLocation();
  const [view, setView] = useState<View>('day');
  // "Open in calendar" from a Lead's booking names the day in the navigation state (never in the address)
  const arrival = useLocation().state as { date?: unknown } | null;
  const [pickedDate, setPickedDate] = useState<LocalDate | null>(() =>
    typeof arrival?.date === 'string' && isLocalDate(arrival.date) ? arrival.date : null,
  );
  const [showCancelled, setShowCancelled] = useState(false);
  const [pickedResource, setPickedResource] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const regionRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const now = useNow();
  const oneResource = useMediaQuery('(max-width: 1023px)');
  // touch and other coarse pointers scroll the grid and do not drag: they use the Move dialog (M2-11)
  const coarse = useMediaQuery('(pointer: coarse)');
  const [moveOpen, setMoveOpen] = useState(false);
  const moveRef = useRef<Booking | null>(null);
  // after a move: what a screen reader hears, which block takes focus, and a refusal that came from this screen
  const [announcement, setAnnouncement] = useState('');
  const [focusId, setFocusId] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [noticeTick, setNoticeTick] = useState(0);
  // which move the alert is about (drag only): the alert says what was not moved and where to
  const [failedMove, setFailedMove] = useState<{ service: string; when: string } | null>(null);
  const bannerRef = useRef<HTMLDivElement>(null);
  const lastMoved = useRef<string | null>(null);
  const reschedule = useReschedule();

  const locations = locationsQ.data ?? [];
  const location = locations.find((l) => l.id === chosenLocation) ?? locations[0] ?? null;
  const locationId = location?.id ?? null;
  const zone = safeZone(location?.time_zone);
  const place: Place = { timeZone: zone, formatLocale: location?.format_locale ?? null };
  const nowIso = isoOf(now);
  const today = localDateOf(nowIso, zone);
  const date = pickedDate ?? today;
  const days = view === 'week' ? weekDays(date) : [date];
  const first = days[0] ?? date;
  const last = days[days.length - 1] ?? date;
  const range = rangeInstants(first, last, zone);

  const servicesQ = useServices();
  const resourcesQ = useResources(locationId);
  const hoursQ = useOpeningHours(locationId);
  const closuresQ = useClosures(locationId);
  const resources = resourcesQ.data?.rows ?? [];
  const chosen = resources.find((r) => r.id === pickedResource) ?? resources[0] ?? null;
  const bookingsQ = useBookings({
    locationId: view === 'week' && !chosen ? null : locationId,
    range,
    resourceId: view === 'week' ? (chosen?.id ?? null) : null,
    includeCancelled: showCancelled,
  });

  // Resources and bookings are what the grid cannot be drawn without: a failure of either is a hard stop (a refusal
  // wins). Services, opening hours and closures only add detail: if one fails the grid is drawn without it (the
  // service reads "Unknown service", the default hours show, nothing is marked closed) and a notice says so.
  const essential = [resourcesQ, bookingsQ];
  const detail = [servicesQ, hoursQ, closuresQ];
  const problem = firstProblem(essential.map((q) => q.error));
  const detailFailed = detail.some((q) => q.isError);
  const loaded =
    detail.every((q) => !q.isPending) &&
    (essential.every((q) => q.isSuccess) || (resourcesQ.isSuccess && resources.length === 0));

  // the line above the grid is said by the one live region that is always on the page, and leaves it with the line
  const newHeld = loaded && !!bookingsQ.data?.newHeld;
  useEffect(() => {
    setAnnouncement((said) => (newHeld ? newHeldWord() : said === newHeldWord() ? '' : said));
  }, [newHeld]);

  const services = useMemo(
    () => new Map((servicesQ.data?.rows ?? []).map((s) => [s.id, s])),
    [servicesQ.data],
  );
  const colours = useMemo(() => serviceColours([...services.keys()]), [services]);
  const bookings = useMemo(
    () => (bookingsQ.data?.rows ?? []).filter((b) => showCancelled || b.status === 'booked'),
    [bookingsQ.data, showCancelled],
  );
  const shownResources = oneResource ? (chosen ? [chosen] : []) : resources;
  const known = useMemo(() => new Set(resources.map((r) => r.id)), [resources]);
  const showOther =
    view === 'day' && !oneResource && bookings.some((b) => !b.resource_ids.some((id) => known.has(id)));

  const slotStep = useSlotStep(locationId);
  const nowLocal = instantToZonedInput(nowIso, zone);
  const model =
    loaded && resources.length > 0
      ? buildModel({
          view,
          days,
          today,
          nowMinOfToday: parseClock(nowLocal.slice(11)),
          zone,
          place,
          resources,
          shownResources,
          weekResource: chosen,
          bookings,
          services,
          colours,
          hours: hoursQ.data?.rows ?? [],
          closures: closuresQ.data?.rows ?? [],
          showOther,
        })
      : null;

  const movedWords = (date: LocalDate, startMin: number): string =>
    t('calendar.moved', 'Moved to {when}', {
      when: `${dateText(date, place, { weekday: 'long', year: true })}, ${clockText(startMin, place)}`,
    });

  /** The drag's move: ask the server, announce the result. A refusal shows as the banner above the grid. */
  const drag = useBlockDrag({
    view,
    firstDay: first,
    zone,
    place,
    axis: model?.axis ?? FALLBACK_AXIS,
    step: slotStep,
    regionRef,
    enabled: !coarse && !!model && !reschedule.pending && !sheetOpen && !moveOpen,
    commit: async ({ bookingId, date, startMin, startsAt }) => {
      lastMoved.current = bookingId;
      setLocalNotice(null);
      const moved = bookings.find((b) => b.id === bookingId);
      setFailedMove({
        service: (moved && services.get(moved.service_id)?.name) || bookingWord(),
        when:
          view === 'week'
            ? `${dateText(date, place, { weekday: 'short' })}, ${clockText(startMin, place)}`
            : clockText(startMin, place),
      });
      if (!startsAt) {
        setLocalNotice(noSuchTimeWord());
        setNoticeTick((n) => n + 1);
        return false;
      }
      setAnnouncement(t('calendar.moving', 'Moving…'));
      const written = await reschedule.submit({ id: bookingId, starts_at: startsAt });
      if (!written) {
        setAnnouncement('');
        return false;
      }
      setFailedMove(null);
      setAnnouncement(movedWords(date, startMin));
      setFocusId(bookingId);
      return true;
    },
  });

  // another day, week, view or Location: the alert about the last drag no longer belongs to what is on screen
  const resetWrite = useRef(reschedule.reset);
  resetWrite.current = reschedule.reset;
  // biome-ignore lint/correctness/useExhaustiveDependencies: these three values are the trigger; the body reads none of them
  useEffect(() => {
    resetWrite.current();
    setLocalNotice(null);
    setFailedMove(null);
  }, [date, view, locationId]);

  // a refusal (from the server or from this screen) takes focus, so it is read and found, never only a toast
  useEffect(() => {
    if (reschedule.failures > 0 || noticeTick > 0) bannerRef.current?.focus();
  }, [reschedule.failures, noticeTick]);

  // after a move: focus goes to the moved block once the grid has been drawn again; a booking that left the days on
  // screen (moved to another day from the dialog) leaves it on the grid
  useEffect(() => {
    if (!focusId || sheetOpen || moveOpen) return;
    const region = regionRef.current;
    const block = region?.querySelector<HTMLElement>(`[data-booking-id="${CSS.escape(focusId)}"]`);
    if (block) {
      block.focus();
      setFocusId(null);
    } else if (region && !bookingsQ.isFetching) {
      region.focus();
      setFocusId(null);
    }
  });

  const retry = () => {
    for (const q of [...essential, ...detail]) if (q.isError) void q.refetch();
  };

  const chooseLocation = (id: string) => {
    rememberLocation(id);
    setPickedResource(null);
    setSelectedId(null);
    setSheetOpen(false);
    setMoveOpen(false);
  };

  const step = (n: number) => setPickedDate(addDays(date, n * (view === 'week' ? 7 : 1)));
  const refusal = reschedule.message ?? localNotice;
  const bannerMessage =
    refusal && failedMove
      ? `${t('calendar.move.notMoved', '{service} was not moved to {when}.', failedMove)} ${refusal}`
      : refusal;
  const selected = bookings.find((b) => b.id === selectedId) ?? null;
  const selectedRef = useRef<Booking | null>(null);
  if (selected) selectedRef.current = selected;

  /* ---- what goes under the heading ---- */
  let body: ReactNode;
  if (locationsQ.isPending) {
    body = <CalendarSkeleton columns={oneResource ? 1 : 4} />;
  } else if (locationsQ.isError) {
    body = <RecordProblem error={locationsQ.error} onRetry={() => void locationsQ.refetch()} />;
  } else if (!location) {
    body = (
      <EmptyPlace
        icon={CalendarDays}
        iconName="CalendarDays"
        title={t('calendar.noLocations.title', 'No Locations yet')}
        description={t(
          'calendar.noLocations.description',
          'Locations are set up in Settings. Their calendars appear here.',
        )}
      />
    );
  } else if (problem) {
    body = <RecordProblem error={problem} onRetry={retry} />;
  } else if (!loaded) {
    body = <CalendarSkeleton columns={view === 'week' ? 7 : oneResource ? 1 : 4} />;
  } else if (resources.length === 0) {
    body = (
      <EmptyPlace
        icon={CalendarDays}
        iconName="CalendarDays"
        title={t('calendar.noResources.title', 'No resources at this Location')}
        description={t(
          'calendar.noResources.description',
          'Resources of this Location appear here once they are set up.',
        )}
      />
    );
  } else if (model) {
    const hoursKnown = (hoursQ.data?.rows.length ?? 0) > 0;
    const hoursFailed = hoursQ.isError;
    const truncated = bookingsQ.data?.truncated || resourcesQ.data?.truncated;
    body = (
      <>
        {truncated ? (
          <p
            role="status"
            className="flex items-start gap-2 text-[length:var(--text-sm)] text-[color:var(--color-warning)]"
          >
            <Icon icon={TriangleAlert} name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
            {t('calendar.truncated', 'Not everything is shown. Choose a shorter range or one resource.')}
          </p>
        ) : null}
        {detailFailed ? (
          <p
            role="status"
            data-state="degraded"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[length:var(--text-sm)] text-[color:var(--color-warning)]"
          >
            <span className="flex items-start gap-2">
              <Icon icon={TriangleAlert} name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
              {t(
                'calendar.degraded',
                'Some details could not be loaded, so names, hours or closed days may be missing.',
              )}
            </span>
            <Button variant="ghost" size="sm" onPress={retry}>
              {t('calendar.degraded.retry', 'Try again')}
            </Button>
          </p>
        ) : null}
        {model.placedCount === 0 && !model.allClosed && !bookingsQ.isPlaceholderData ? (
          <div
            role="status"
            data-state="empty"
            className="flex items-center gap-3 rounded-[var(--radius-panel)] border border-[color:var(--color-line)] bg-[var(--color-surface)] px-4 py-3"
          >
            <Icon
              icon={CalendarX2}
              name="CalendarX2"
              className="size-5 shrink-0 text-[color:var(--color-muted)]"
            />
            <div>
              <p className="text-[length:var(--text-base)] font-medium text-[color:var(--color-ink)]">
                {view === 'week' ? emptyWeekWord() : emptyDayWord()}
              </p>
            </div>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
          {model.legend.length > 0 ? (
            <ul
              aria-label={t('calendar.legend', 'Services shown')}
              className="flex flex-wrap items-center gap-x-4 gap-y-1"
            >
              {model.legend.map((s) => (
                <li key={s.id} className="flex items-center gap-1.5 text-[color:var(--color-ink)]">
                  <span
                    aria-hidden
                    className="size-3 shrink-0 rounded-[calc(var(--radius-control)/2)] border border-[color:var(--color-control-border)]"
                    style={{ backgroundColor: `var(--color-svc-${s.colour + 1})` }}
                  />
                  {s.name}
                </li>
              ))}
            </ul>
          ) : null}
          <span>
            {hoursFailed
              ? null
              : hoursKnown
                ? t('calendar.hint.hours', 'Hatched hours are outside opening hours.')
                : t('calendar.hint.noHours', 'No opening hours are set, so {from} to {to} is shown.', {
                    from: clockText(FALLBACK_AXIS.from, place),
                    to: clockText(FALLBACK_AXIS.to, place),
                  })}
          </span>
        </div>
        {bannerMessage ? (
          // laid over the page, not in the flow: the alert appears after a drop and must not push the grid down (a
          // layout shift under the pointer and the focused block). Opaque, so the text keeps its contrast over the grid.
          <div className="pointer-events-none fixed inset-x-4 bottom-4 z-40 mx-auto max-w-2xl">
            <div className="pointer-events-auto rounded-[var(--radius-control)] bg-[var(--color-surface)] shadow-[var(--shadow-float)]">
              <FormErrorSummary
                ref={bannerRef}
                message={bannerMessage}
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onPress={() => {
                      reschedule.reset();
                      setLocalNotice(null);
                      setFailedMove(null);
                      setFocusId(lastMoved.current);
                    }}
                  >
                    {t('calendar.move.dismiss', 'Dismiss')}
                  </Button>
                }
              />
            </div>
          </div>
        ) : null}
        <CalendarGrid
          drag={drag}
          regionRef={regionRef}
          columns={model.columns}
          axis={model.axis}
          place={place}
          hoursKnown={hoursKnown}
          columnWidth={view === 'week' ? 'day' : 'resource'}
          regionLabel={t('calendar.region', 'Calendar grid, {title}', {
            title: rangeTitle(first, last, place),
          })}
          onOpen={(id, element) => {
            opener.current = element;
            setSelectedId(id);
            setSheetOpen(true);
          }}
        />
      </>
    );
  }

  const differs = location ? !sameZone(zone, viewerZone()) : false;
  const zoneName = location ? zoneLabel(zone, dateOf(now)) : '';
  const zoneNote = differs
    ? t('calendar.zone', 'Times are on {zone} ({id}).', { zone: zoneName, id: zone })
    : null;
  const toolbar =
    location && !locationsQ.isPending ? (
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end gap-3">
          <LabelledSelect
            title={t('calendar.location', 'Location')}
            value={location.id}
            options={locations.map((l) => ({ id: l.id, label: l.name }))}
            onChange={chooseLocation}
          />
          {view === 'week' || oneResource ? (
            <LabelledSelect
              title={t('calendar.resource', 'Resource')}
              value={chosen?.id ?? null}
              options={resources.map((r) => ({ id: r.id, label: r.name }))}
              onChange={setPickedResource}
            />
          ) : null}
          <SegmentedControl
            aria-label={t('calendar.view', 'View')}
            selectedKeys={[view]}
            onSelectionChange={(keys) => {
              const next = [...keys][0];
              if (next === 'day' || next === 'week') setView(next);
            }}
          >
            <SegmentedItem id="day">{t('calendar.view.day', 'Day')}</SegmentedItem>
            <SegmentedItem id="week">{t('calendar.view.week', 'Week')}</SegmentedItem>
          </SegmentedControl>
          <div className="flex items-end gap-1.5">
            <Button
              variant="outline"
              size="icon"
              className="h-[var(--row-height)] w-[var(--row-height)]"
              aria-label={
                view === 'week'
                  ? t('calendar.prev.week', 'Previous week')
                  : t('calendar.prev.day', 'Previous day')
              }
              onPress={() => step(-1)}
            >
              <Icon icon={ChevronLeft} name="ChevronLeft" className="size-4" />
            </Button>
            <Button variant="outline" className="h-[var(--row-height)]" onPress={() => setPickedDate(null)}>
              {t('calendar.today', 'Today')}
            </Button>
            <Button
              variant="outline"
              size="icon"
              className="h-[var(--row-height)] w-[var(--row-height)]"
              aria-label={
                view === 'week' ? t('calendar.next.week', 'Next week') : t('calendar.next.day', 'Next day')
              }
              onPress={() => step(1)}
            >
              <Icon icon={ChevronRight} name="ChevronRight" className="size-4" />
            </Button>
          </div>
          <Input
            type="date"
            aria-label={t('calendar.goTo', 'Go to date')}
            value={date}
            className="w-auto min-w-40"
            onChange={(e) => {
              // an empty or half-typed field sends nothing; a real date moves the calendar
              if (isLocalDate(e.target.value) && e.target.value >= '1900-01-01')
                setPickedDate(e.target.value);
            }}
          />
          <Switch isSelected={showCancelled} onChange={setShowCancelled} className="h-[var(--row-height)]">
            {t('calendar.showCancelled', 'Show cancelled')}
          </Switch>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
          <h2
            aria-live="polite"
            className="text-[length:var(--text-xl)] font-semibold text-[color:var(--color-ink)]"
          >
            {rangeTitle(first, last, place)}
          </h2>
          {zoneNote ? (
            <p className="flex items-center gap-1.5 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              <Icon icon={Clock} name="Clock" className="size-4 shrink-0" />
              {zoneNote}
            </p>
          ) : null}
        </div>
      </div>
    ) : null;

  const sheetBooking = selectedRef.current;
  return (
    <RecordPage>
      <ListHeader title={label({ id: 'nav.calendar', message: 'Calendar' })} />
      {toolbar}
      {newHeld ? (
        <p
          data-state="new-held"
          className="flex items-start gap-2 text-[length:var(--text-sm)] text-[color:var(--color-warning)]"
        >
          <Icon icon={TriangleAlert} name="TriangleAlert" className="mt-0.5 size-4 shrink-0" />
          {newHeldWord()}
        </p>
      ) : null}
      {body}
      <BookingSheet
        open={sheetOpen && !!sheetBooking}
        booking={sheetBooking}
        serviceName={
          sheetBooking ? (services.get(sheetBooking.service_id)?.name ?? unknownServiceWord()) : ''
        }
        resourceNames={(sheetBooking?.resource_ids ?? [])
          .map((id) => resources.find((r) => r.id === id)?.name)
          .filter((n): n is string => !!n)}
        locationName={location?.name}
        place={place}
        zoneNote={zoneNote}
        onMove={() => {
          // the sheet gives way to the dialog; Cancel or a finished move puts focus back on the block
          moveRef.current = sheetBooking;
          setSheetOpen(false);
          setMoveOpen(true);
        }}
        onClose={() => {
          setSheetOpen(false);
          const el = opener.current;
          // the sheet gives focus back to the block; if the block was redrawn meanwhile, the grid takes it
          window.setTimeout(() => {
            if (el?.isConnected) el.focus();
            else regionRef.current?.focus();
          }, 0);
        }}
      />
      <MoveDialog
        open={moveOpen}
        booking={moveRef.current}
        serviceName={
          moveRef.current ? (services.get(moveRef.current.service_id)?.name ?? unknownServiceWord()) : ''
        }
        zone={zone}
        place={place}
        step={slotStep}
        axis={model?.axis ?? FALLBACK_AXIS}
        zoneNote={zoneNote}
        locationId={locationId}
        fallbackFocus={() => regionRef.current}
        onClose={() => {
          setMoveOpen(false);
          setFocusId(moveRef.current?.id ?? null);
        }}
        onMoved={(moved: MovedTo) => {
          setMoveOpen(false);
          setAnnouncement(movedWords(moved.date, moved.startMin));
          setFocusId(moved.bookingId);
        }}
      />
      {/* what a screen reader hears after a move, and when new bookings may be missing; always on the page so the first announcement is read */}
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </RecordPage>
  );
}
