// The side sheet that opens from a block (M2-10): the booking. The header comes from the booking the grid already holds,
// so it is there at once; the attendees come from GET /v1/bookings/{id}. Cancelled bookings are read only. On a booked
// one the People section (people.tsx, M2-12) confirms, marks attended or no-show, removes and adds people.
//
// Who the booking is for: that answer carries only contact ids (null when the caller may not see the Contact).
// Each id is resolved through the Contact read the record screens already use (records/contact-name.ts: the
// permission-checked GET /v1/contacts/{id}, an ids-only query key), and the name links to the Contact screen. The
// names exist only inside this page: never in the address, the document title, browser storage or logs. At most
// ten are listed, then "and n more". A person the caller cannot see (null id, or a refused or failed read) reads
// "Person you can't see", with their status. The sheet shows no cancel reason: it is staff-entered text.
import { useRef, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { type Place, safeZone } from '@/lib/format';
import { FieldList } from '@/records/display';
import { RecordProblem } from '@/records/record-states';
import { lower, t } from '@/records/t';
import { attendanceLine } from './attendee-rules';
import { localDateOf } from './calendar-math';
import { CancelBookingDialog } from './cancel-booking-dialog';
import { type Booking, useBookingDetail } from './data';
import { People } from './people';
import { SyncBadge, SyncDestination } from './sync-badge';
import { syncHelp, syncKind } from './sync-state';
import { dateText, timeRangeText } from './time-text';
import { ATTENDEE_ORDER, attendeeStatusWord, bookingWord, cancelledWord } from './words';

function SheetSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      data-state="loading"
      data-variant="record"
      className="flex flex-col gap-4"
    >
      <span className="sr-only">{t('states.loading', 'Loading')}</span>
      {['a', 'b', 'c'].map((k) => (
        <div key={k} className="flex flex-col gap-2">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      ))}
    </div>
  );
}

export function BookingSheet({
  open,
  booking,
  serviceName,
  resourceNames,
  locationName,
  place,
  zoneNote,
  onClose,
  onMove,
}: {
  open: boolean;
  /** the booking as the grid has it (kept while the sheet slides out, so it never empties before it is gone) */
  booking: Booking | null;
  serviceName: string;
  resourceNames: string[];
  locationName: string | undefined;
  place: Place;
  /** "Times are on Gulf Standard Time" when the Location's clock is not the viewer's, else null */
  zoneNote: string | null;
  onClose: () => void;
  /** the Move button (a booked booking only): opens "Move..." (move-dialog.tsx), the keyboard way to reschedule */
  onMove?: () => void;
}) {
  const detail = useBookingDetail(booking?.id ?? null);
  // cancelling is one way, so either copy saying "cancelled" settles it: the detail is the newer one (after a cancel from
  // this sheet the grid's copy is still "booked" until its list is read again), the grid's the one already on screen
  const cancelled = detail.data?.status === 'cancelled' || booking?.status === 'cancelled';
  const [announcement, setAnnouncement] = useState({ text: '', n: 0 });
  const [cancelOpen, setCancelOpen] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const announce = (text: string) => setAnnouncement((a) => ({ text, n: a.n + 1 }));
  // the day and the time range each on their own, so a right-to-left date beside a left-to-right range keeps its order
  const day = booking
    ? dateText(localDateOf(booking.starts_at, safeZone(place.timeZone)), place, {
        weekday: 'long',
        year: true,
      })
    : '';
  const range = booking ? timeRangeText(booking.starts_at, booking.ends_at, place) : '';

  const fields = (() => {
    if (!detail.data) return [];
    const d = detail.data;
    const attendance = attendanceLine(
      d.attendees.map((a) => a.status),
      ATTENDEE_ORDER,
      attendeeStatusWord,
      cancelled,
    );
    const sync = d.sync_state ?? booking?.sync_state;
    const overbooked = d.attendees.filter((a) => a.overbooked).length;
    return [
      {
        key: 'status',
        label: t('calendar.sheet.status', 'Status'),
        value: (
          <Badge variant={cancelled ? 'secondary' : 'outline'}>
            {cancelled ? cancelledWord() : t('calendar.status.booked', 'Booked')}
          </Badge>
        ),
      },
      syncKind(sync)
        ? {
            key: 'sync',
            label: t('calendar.sheet.sync', 'Unite'),
            value: (
              <span className="flex flex-col items-start gap-1">
                <SyncBadge state={sync} />
                <span className="text-[length:var(--text-sm)] font-normal text-[color:var(--color-muted)]">
                  {syncHelp(syncKind(sync) ?? 'needs_attention', lower(bookingWord()))}
                </span>
                <SyncDestination state={sync} />
              </span>
            ),
          }
        : null,
      zoneNote ? { key: 'zone', label: t('calendar.sheet.zone', 'Time zone'), value: zoneNote } : null,
      locationName
        ? { key: 'location', label: t('calendar.sheet.location', 'Location'), value: locationName }
        : null,
      {
        key: 'resources',
        label: t('calendar.sheet.resources', 'Resources'),
        value: resourceNames.length > 0 ? resourceNames.join(', ') : null,
      },
      {
        key: 'attendees',
        label: t('calendar.sheet.attendees', 'Attendees'),
        value:
          d.capacity > 1 ? (
            <bdi>
              {t('calendar.sheet.attendees.group', '{count} of {capacity}', {
                count: d.attendee_count,
                capacity: d.capacity,
              })}
            </bdi>
          ) : (
            String(d.attendee_count)
          ),
      },
      attendance !== ''
        ? {
            key: 'attendeeStatus',
            label: t('calendar.sheet.attendeeStatus', 'Attendance'),
            value: attendance,
          }
        : null,
      overbooked > 0
        ? {
            key: 'overbooked',
            label: t('calendar.sheet.overbooked', 'Over capacity'),
            value: String(overbooked),
          }
        : null,
    ].filter((f): f is NonNullable<typeof f> => f !== null);
  })();

  return (
    <SheetContent
      isOpen={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      className="w-full"
    >
      <SheetHeader>
        <p className="text-[length:var(--text-xs)] font-medium text-[color:var(--color-muted)]">
          {bookingWord()}
        </p>
        <SheetTitle className="text-[length:var(--text-xl)] font-semibold">{serviceName}</SheetTitle>
        <SheetDescription className="text-[length:var(--text-sm)] text-[color:var(--color-ink)]">
          <bdi>{day}</bdi>, <bdi>{range}</bdi>
        </SheetDescription>
      </SheetHeader>
      <div className="flex-1 p-6">
        {/* inside the sheet: the page behind it is hidden from screen readers while it is open */}
        <p role="status" aria-live="polite" className="sr-only">
          {announcement.text}
          {announcement.n % 2 === 1 ? '\u00a0' : ''}
        </p>
        {detail.isPending ? (
          <SheetSkeleton />
        ) : detail.isError ? (
          <RecordProblem error={detail.error} onRetry={() => void detail.refetch()} />
        ) : (
          <>
            <FieldList fields={fields} className="sm:grid-cols-1" />
            <People
              key={detail.data.id}
              bookingId={detail.data.id}
              attendees={detail.data.attendees}
              capacity={detail.data.capacity}
              editable={!cancelled}
              place={place}
              announce={announce}
              onCancelBooking={() => setCancelOpen(true)}
            />
          </>
        )}
      </div>
      <SheetFooter>
        <Button ref={closeRef} variant="outline" onPress={onClose}>
          {t('calendar.sheet.close', 'Close')}
        </Button>
        {detail.data && !cancelled ? (
          <Button variant="outline" onPress={() => setCancelOpen(true)}>
            {t('calendar.sheet.cancel', 'Cancel {booking}', { booking: lower(bookingWord()) })}
          </Button>
        ) : null}
        {onMove && !cancelled ? <Button onPress={onMove}>{t('calendar.sheet.move', 'Move')}</Button> : null}
      </SheetFooter>
      {detail.data ? (
        <CancelBookingDialog
          open={cancelOpen}
          bookingId={detail.data.id}
          fallbackFocus={() => closeRef.current}
          onClose={() => setCancelOpen(false)}
          onCancelled={() => {
            setCancelOpen(false);
            announce(t('calendar.people.cancelledDone', '{booking} cancelled', { booking: bookingWord() }));
            closeRef.current?.focus();
          }}
        />
      ) : null}
    </SheetContent>
  );
}
