// The way from a settings page to the record a line is about (M6-16, M6-18). The pages show ids only, never a name,
// so a line that names a record gets a button or a link to it instead of an id to copy. The record's own screen checks
// what the viewer may read: nothing is shown or decided here.
//
//   * A booking has no page of its own: it opens in the Calendar, on its Location and day (the same way as the
//     Needs attention queue). The booking is read first, which is where a refusal shows up.
//   * Every other record type opens its own page (nav/paths.ts).
import { CalendarDays } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ENTITY_DEFAULTS, type EntityKey } from '@/nav/entities';
import { entityLabel } from '@/nav/labels';
import { recordPath } from '@/nav/paths';
import { useLocations } from '@/records/lookups';
import { lower, t } from '@/records/t';
import { useCalendarTarget } from './attention-data';
import { bookingWord } from './attention-words';

export const isRecordType = (value: string): value is EntityKey => value in ENTITY_DEFAULTS;

/** The record type as a lower-case word from the label catalogue; a type nobody knows is shown readably. */
export const recordTypeWord = (type: string): string =>
  isRecordType(type) ? lower(entityLabel(type, 'one')) : type.replace(/_/g, ' ');

/** "Open in calendar" for one booking. `describe` finishes the accessible name ("the booking on 5 Dec 2026"). */
export function OpenBooking({ bookingId, describe }: { bookingId: string; describe: string }) {
  const locations = useLocations();
  const target = useCalendarTarget();
  const navigate = useNavigate();
  const [opening, setOpening] = useState(false);
  const [failed, setFailed] = useState(false);
  const open = async () => {
    if (opening) return;
    setOpening(true);
    setFailed(false);
    try {
      const go = await target(bookingId, (id) => locations.zoneFor(id));
      void navigate(go.to, { state: go.state });
    } catch {
      setFailed(true);
      setOpening(false);
    }
  };
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        isPending={opening}
        aria-label={t('records.openBooking.named', 'Open in calendar, {what}', { what: describe })}
        onPress={() => void open()}
      >
        <Icon icon={CalendarDays} name="CalendarDays" className="size-4" />
        {t('records.openBooking', 'Open in calendar')}
      </Button>
      {failed ? (
        <p role="alert" className="basis-full text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {t(
            'records.openBooking.failed',
            'We could not open this {booking}. Check your connection and try again.',
            {
              booking: bookingWord(),
            },
          )}
        </p>
      ) : null}
    </>
  );
}

/** A link to the record a run is about. Nothing for a record type this screen cannot open. */
export function OpenRecord({ type, id, describe }: { type: string; id: string; describe: string }) {
  if (type === 'booking') return <OpenBooking bookingId={id} describe={describe} />;
  if (!isRecordType(type)) return null;
  return (
    <Link
      to={recordPath(type, id)}
      aria-label={t('records.openRecord.named', 'Open the {record}, {what}', {
        record: recordTypeWord(type),
        what: describe,
      })}
      className="inline-flex h-8 items-center rounded-[var(--radius-control)] px-2 text-[length:var(--text-sm)] font-medium text-[var(--color-accent)] outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus)]"
    >
      {t('records.openRecord', 'Open the {record}', { record: recordTypeWord(type) })}
    </Link>
  );
}
