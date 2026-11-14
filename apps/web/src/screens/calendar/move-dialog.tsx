// "Move to..." (M2-11): the way to move a booking with the keyboard or a single pointer, and the one every screen
// reader can use (WCAG 2.2, 2.5.7: dragging is never the only way). It opens from the Move button of the booking
// sheet, takes a date and a start time on the Location's slot step, and sends POST /v1/bookings/{id}/reschedule with
// exactly `{starts_at}` through the shared write (reschedule.ts): one key per submit, a second press does nothing.
//
// The free times shown are the Location's availability for the booking's service and its resource(s) on that day.
// Availability counts the booking's own place as taken, so a move that overlaps itself (15 minutes later on a
// 30-minute booking) is not listed. That is why the time field takes ANY time on the slot step: the reschedule call
// checks the new start itself and decides. There is no resource and no overbook choice: the route has neither.
// A refusal is shown in the dialog and takes focus, never only as a toast. A Location kept in Unite answers 422 to
// the availability call too: the same words show as soon as the dialog opens.
import { CircleAlert } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError, problemMessage } from '@/api/errors';
import { FormErrorSummary } from '@/components/patterns/form-pattern';
import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select, SelectItem } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { instantToZonedInput, type Place, zonedInputToInstant } from '@/lib/format';
import { useFallbackFocus } from '@/records/focus';
import { lower, t } from '@/records/t';
import { clockValue, FALLBACK_AXIS, isLocalDate, type MinuteRange, parseClock } from './calendar-math';
import { type Booking, useFreeStarts } from './data';
import { moveRefusal } from './refusal';
import { noSuchTimeWord, useReschedule } from './reschedule';
import { clockText, clockTextOf, dateText, timeRangeText } from './time-text';
import { bookingsWord, bookingWord } from './words';

export interface MovedTo {
  bookingId: string;
  /** the local date and the start, in minutes, on the Location's clock */
  date: string;
  startMin: number;
}

type Write = ReturnType<typeof useReschedule>;

function MoveForm({
  write,
  booking,
  serviceName,
  zone,
  place,
  step,
  axis,
  zoneNote,
  locationId,
  onClose,
  onMoved,
}: {
  write: Write;
  booking: Booking;
  serviceName: string;
  zone: string;
  place: Place;
  step: number;
  axis: MinuteRange;
  zoneNote: string | null;
  locationId: string;
  onClose: () => void;
  onMoved: (moved: MovedTo) => void;
}) {
  const local = instantToZonedInput(booking.starts_at, zone);
  const [date, setDate] = useState(local.slice(0, 10));
  const [time, setTime] = useState(local.slice(11));
  const [dateError, setDateError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const formRef = useRef<HTMLFormElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const freeId = useId();
  const timeLabelId = useId();
  // the write outlives the form (so Escape cannot lose a running move): only a refusal after this form opened counts
  const failuresAtOpen = useRef(write.failures);

  const free = useFreeStarts({
    enabled: true,
    locationId,
    serviceId: booking.service_id,
    resourceIds: booking.resource_ids,
    date: isLocalDate(date) ? date : null,
    zone,
  });
  const freeProblem = free.error instanceof ApiError ? free.error : null;
  const external = freeProblem?.code === 'field_owned_by_external_system';
  const bannerMessage =
    write.message ??
    notice ??
    (external && freeProblem
      ? (moveRefusal(freeProblem, { booking: bookingWord(), bookings: bookingsWord() }) ??
        problemMessage(freeProblem))
      : null);

  // a refusal, or a check of the form that failed: the first field to fix, else the message
  useEffect(() => {
    if (write.failures === failuresAtOpen.current && checks === 0) return;
    (formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]') ?? alertRef.current)?.focus();
  }, [write.failures, checks]);

  const submit = async () => {
    setNotice(null);
    const minutes = parseClock(time);
    const dateProblem = isLocalDate(date) ? null : t('calendar.move.dateRequired', 'Enter a date.');
    setDateError(dateProblem);
    if (dateProblem || minutes === null) {
      setChecks((n) => n + 1);
      return;
    }
    const startsAt = zonedInputToInstant(`${date}T${time}`, zone);
    if (!startsAt) {
      setNotice(noSuchTimeWord());
      setChecks((n) => n + 1);
      return;
    }
    const written = await write.submit({ id: booking.id, starts_at: startsAt });
    if (written) onMoved({ bookingId: booking.id, date, startMin: minutes });
  };

  const starts = free.data?.starts ?? [];
  // the start times of the grid on the Location's step, over the hours the calendar shows; the booking's own time and
  // any free time are always in the list, so the field can always show what it holds
  const options = useMemo(() => {
    const minutes = new Set<number>();
    for (let m = axis.from; m < axis.to; m += step) minutes.add(m);
    for (const v of [time, ...starts]) {
      const m = parseClock(v);
      if (m !== null) minutes.add(m);
    }
    return [...minutes].sort((a, b) => a - b).map((m) => ({ id: clockValue(m), label: clockText(m, place) }));
  }, [axis.from, axis.to, step, time, starts, place]);
  return (
    <form
      ref={formRef}
      noValidate
      aria-busy={write.pending}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          {t('calendar.move.title', 'Move {booking}', { booking: lower(bookingWord()) })}
        </DialogTitle>
        <DialogDescription>
          {/* each part on its own, so a right-to-left date beside a left-to-right time does not scramble */}
          <bdi>{serviceName}</bdi>
          {' · '}
          <bdi>{dateText(local.slice(0, 10), place, { weekday: 'long', year: true })}</bdi>
          {' · '}
          <bdi>{timeRangeText(booking.starts_at, booking.ends_at, place)}</bdi>
          {/* the times typed or chosen here are on the Location's clock */}
          {zoneNote ? <span className="mt-1 block">{zoneNote}</span> : null}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-4 px-6 pt-4">
        <FormErrorSummary ref={alertRef} message={bannerMessage} />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field
            label={t('calendar.move.date', 'Date')}
            type="date"
            value={date}
            isInvalid={!!dateError}
            errorMessage={dateError ?? ''}
            onChange={(v) => {
              setDate(v);
              setDateError(null);
            }}
          >
            <Input autoFocus />
          </Field>
          <div className="flex w-full flex-col gap-1">
            <span
              id={timeLabelId}
              className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]"
            >
              {t('calendar.move.time', 'Start time')}
            </span>
            <Select
              aria-labelledby={timeLabelId}
              selectedKey={time}
              onSelectionChange={(key) => key !== null && setTime(String(key))}
            >
              {options.map((o) => (
                <SelectItem key={o.id} id={o.id} textValue={o.label}>
                  <span className="tabular-nums">{o.label}</span>
                </SelectItem>
              ))}
            </Select>
          </div>
        </div>
        <section aria-labelledby={freeId} className="flex flex-col gap-2">
          <h3 id={freeId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
            {t('calendar.move.free', 'Free times')}
          </h3>
          {free.isPending && free.fetchStatus !== 'idle' ? (
            <p role="status" className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              {t('calendar.move.freeLoading', 'Loading free times…')}
            </p>
          ) : free.isError && !external ? (
            <p className="flex items-start gap-2 text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              {t(
                'calendar.move.freeFailed',
                'Free times could not be loaded. You can still choose a time above.',
              )}
            </p>
          ) : starts.length === 0 ? (
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              {t('calendar.move.freeNone', 'No free times to show. You can still choose a time above.')}
            </p>
          ) : (
            <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto p-0.5">
              {starts.map((hhmm) => (
                <Button
                  key={hhmm}
                  size="sm"
                  variant={hhmm === time ? 'default' : 'outline'}
                  aria-pressed={hhmm === time}
                  onPress={() => {
                    setTime(hhmm);
                  }}
                >
                  <span className="tabular-nums">{clockTextOf(hhmm, place)}</span>
                </Button>
              ))}
            </div>
          )}
          {free.data?.truncated ? (
            <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
              {t(
                'calendar.move.freeTruncated',
                'More free times exist. Choose a time above to try one that is not listed.',
              )}
            </p>
          ) : null}
        </section>
      </div>
      <DialogFooter>
        <Button variant="outline" onPress={onClose} isDisabled={write.pending}>
          {t('form.cancel', 'Cancel')}
        </Button>
        <Button type="submit" isPending={write.pending} isDisabled={external}>
          {({ isPending }) =>
            isPending ? (
              <>
                <Spinner decorative size="sm" tone="current" />
                {t('calendar.moving', 'Moving…')}
              </>
            ) : (
              t('calendar.move.submit', 'Move')
            )
          }
        </Button>
      </DialogFooter>
    </form>
  );
}

export function MoveDialog({
  open,
  booking,
  serviceName,
  zone,
  place,
  step,
  axis,
  zoneNote,
  locationId,
  onClose,
  onMoved,
  fallbackFocus,
}: {
  open: boolean;
  /** the booking as it was when the dialog opened (kept even if a refusal reads the list again) */
  booking: Booking | null;
  serviceName: string;
  zone: string;
  place: Place;
  step: number;
  /** the hours the calendar shows: the start times of the Start time field run over them (default: the usual working day) */
  axis?: MinuteRange;
  /** "Times are on Gulf Standard Time" when the Location's clock is not the viewer's, else null */
  zoneNote?: string | null;
  locationId: string | null;
  onClose: () => void;
  onMoved: (moved: MovedTo) => void;
  /** where focus goes when the booking's block is gone from the grid by the time the dialog closes */
  fallbackFocus: () => HTMLElement | null;
}) {
  const write = useReschedule();
  const reset = useRef(write.reset);
  reset.current = write.reset;
  useEffect(() => {
    if (open) reset.current(); // another booking, another time: start without the last refusal
  }, [open]);
  useFallbackFocus(open, fallbackFocus);
  return (
    <DialogContent
      isOpen={open}
      isDismissable={false}
      isKeyboardDismissDisabled={write.pending}
      onOpenChange={(next) => !next && !write.pending && onClose()}
    >
      {booking && locationId ? (
        <MoveForm
          key={booking.id}
          write={write}
          booking={booking}
          serviceName={serviceName}
          zone={zone}
          place={place}
          step={step}
          axis={axis ?? FALLBACK_AXIS}
          zoneNote={zoneNote ?? null}
          locationId={locationId}
          onClose={onClose}
          onMoved={onMoved}
        />
      ) : null}
    </DialogContent>
  );
}
