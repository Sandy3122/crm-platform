// The one write behind both ways to move a booking (M2-11): the Move dialog and the drag. POST
// /v1/bookings/{id}/reschedule with a body of exactly `{starts_at}`, through the one submit path (records/write.ts):
// one Idempotency-Key per submit, a second press while it runs does nothing, the bookings are read again after it.
// The booking routes take no If-Match, so `precondition: 'none'`. There is no resource change and no overbook field
// in this route, so none is offered. The booking's id rides in the body the hook sees (so the key keeper cannot reuse
// one booking's key for another's identical start time) and is taken out again before sending.
import { api } from '@/api/client';
import { t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Booking } from './data';
import { moveRefusal } from './refusal';
import { bookingsWord, bookingWord } from './words';

export function useReschedule() {
  return useWrite<{ id: string; starts_at: string }, Booking>({
    resource: 'bookings',
    precondition: 'none',
    // the free times of the days around a moved booking have changed too
    also: [['scheduling', 'availability']],
    place: () => null,
    messageFor: (error) => moveRefusal(error, { booking: bookingWord(), bookings: bookingsWord() }),
    send: (body, headers) =>
      api().POST('/v1/bookings/{id}/reschedule', {
        params: { path: { id: body.id }, header: { 'Idempotency-Key': headers.idempotencyKey } },
        body: { starts_at: body.starts_at },
      }),
  });
}

/** The words for a start time that does not exist on the Location's clock (the hour a clock change skips). One text for the drag and the dialog. */
export const noSuchTimeWord = (): string =>
  t(
    'calendar.move.noSuchTime',
    'That time does not exist on that day, because the clocks change. Pick another time.',
  );
