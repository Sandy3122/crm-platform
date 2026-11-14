// The side sheet that opens from a block (M2-10): the booking, read only. The header comes from the booking the grid
// already holds, so it is there at once; the attendees come from GET /v1/bookings/{id}.
//
// Who the booking is for: that answer carries only contact ids (null when the caller may not see the Contact).
// Each id is resolved through the Contact read the record screens already use (records/contact-name.ts: the
// permission-checked GET /v1/contacts/{id}, an ids-only query key), and the name links to the Contact screen. The
// names exist only inside this page: never in the address, the document title, browser storage or logs. At most
// ten are listed, then "and n more". A person the caller cannot see (null id, or a refused or failed read) reads
// "Person you can't see", with their status. The sheet shows no cancel reason: it is staff-entered text.
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { type Place, safeZone } from '@/lib/format';
import { recordPath } from '@/nav/paths';
import { useContactNameQuery } from '@/records/contact-name';
import { FieldList } from '@/records/display';
import { RecordProblem } from '@/records/record-states';
import { num, t } from '@/records/t';
import { localDateOf } from './calendar-math';
import { type Booking, type BookingDetail, useBookingDetail } from './data';
import { dateText, timeRangeText } from './time-text';
import { ATTENDEE_ORDER, attendeeStatusWord, bookingWord, cancelledWord } from './words';

/** How many people are named; the rest are counted. */
export const MAX_NAMED = 10;

type Attendee = BookingDetail['attendees'][number];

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

const hidden = () => t('calendar.attendee.hidden', "Person you can't see");

/** One person on the booking: the Contact's name as a link, or the neutral words, and their status. */
function AttendeeRow({ attendee }: { attendee: Attendee }) {
  const contactId = attendee.contact_id;
  const read = useContactNameQuery(contactId);
  let who: ReactNode;
  if (!contactId) {
    who = <span className="text-[color:var(--color-muted)]">{hidden()}</span>;
  } else if (read.isPending) {
    who = <Skeleton className="inline-block h-4 w-32 align-middle" />;
  } else if (read.data) {
    who = (
      <Link
        to={recordPath('contact', contactId)}
        className="rounded-[var(--radius-control)] text-[color:var(--color-accent)] underline underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
      >
        {read.data}
      </Link>
    );
  } else {
    who = <span className="text-[color:var(--color-muted)]">{hidden()}</span>;
  }
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-1.5">
      <span className="min-w-0 break-words">{who}</span>
      <span className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
        {attendeeStatusWord(attendee.status)}
      </span>
    </li>
  );
}

function Attendees({ attendees }: { attendees: Attendee[] }) {
  if (attendees.length === 0) return null;
  const named = attendees.slice(0, MAX_NAMED);
  const more = attendees.length - named.length;
  return (
    <section aria-labelledby="calendar-people" className="mt-6 flex flex-col gap-1">
      <h3 id="calendar-people" className="text-[length:var(--text-xs)] text-[color:var(--color-muted)]">
        {t('calendar.sheet.people', 'People')}
      </h3>
      <ul className="flex flex-col divide-y divide-[var(--color-line)] text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
        {named.map((a) => (
          <AttendeeRow key={a.id} attendee={a} />
        ))}
      </ul>
      {more > 0 ? (
        <p className="text-[length:var(--text-sm)] text-[color:var(--color-muted)]">
          {t('calendar.sheet.more', 'and {count} more', { count: num(more) })}
        </p>
      ) : null}
    </section>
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
  const cancelled = booking?.status === 'cancelled';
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
    const counts = ATTENDEE_ORDER.map((s) => ({
      s,
      n: d.attendees.filter((a) => a.status === s).length,
    })).filter((c) => c.n > 0);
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
      counts.length > 0
        ? {
            key: 'attendeeStatus',
            label: t('calendar.sheet.attendeeStatus', 'Attendance'),
            value: counts.map((c) => `${attendeeStatusWord(c.s)} ${c.n}`).join(' · '),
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
        {detail.isPending ? (
          <SheetSkeleton />
        ) : detail.isError ? (
          <RecordProblem error={detail.error} onRetry={() => void detail.refetch()} />
        ) : (
          <>
            <FieldList fields={fields} className="sm:grid-cols-1" />
            <Attendees attendees={detail.data.attendees} />
          </>
        )}
      </div>
      <SheetFooter>
        <Button variant="outline" onPress={onClose}>
          {t('calendar.sheet.close', 'Close')}
        </Button>
        {onMove && booking?.status === 'booked' ? (
          <Button onPress={onMove}>{t('calendar.sheet.move', 'Move')}</Button>
        ) : null}
      </SheetFooter>
    </SheetContent>
  );
}
