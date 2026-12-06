// The writes behind the People section of the booking sheet (M2-12), each through the one submit path (records/write.ts):
// one Idempotency-Key per submit, a second press while one runs does nothing, and every booking read (the sheet's
// detail and the calendar's lists, key prefix `bookings`) is read again after it, so "n of capacity" on the block and
// in the sheet follow. The booking routes take no If-Match, so `precondition: 'none'`.
//
// useWrite keeps a refusal as words only. These screens must branch on the code (the last person, a full session), so
// each `send` keeps the refusal as an ApiError in a ref, built from the same response the shared path reads.
// The booking's id rides in the body the hook sees (so the key keeper cannot hand one booking's key to another) and
// is taken out again before sending.
import { type RefObject, useRef } from 'react';
import { api } from '@/api/client';
import { type ApiError, apiErrorFrom } from '@/api/errors';
import type { components } from '@/api/schema.gen';
import { useWrite } from '@/records/write';
import { type AttendeeAction, attendeeRefusal } from './attendee-rules';
import type { Booking } from './data';
import { bookingWord } from './words';

type Attendance = components['schemas']['BookingAttendance'];

/** The last refusal as the API sent it, for the screen to branch on; the words themselves stay in useWrite. */
function useRefusal() {
  const last = useRef<ApiError | null>(null);
  const keep = async <R extends { error?: unknown; response: Response }>(result: R): Promise<R> => {
    last.current = result.response.ok ? null : await apiErrorFrom(result.response, result.error);
    return result;
  };
  return { last, keep };
}

/** Who cancelled, as the API's code. `rebooked` is set by the platform only and is never offered. */
export type CancelCode = components['schemas']['BookingCancel']['reason_code'] & string;

/** Confirm, mark attended, mark no-show (nothing in the body), or take one person off the booking (who cancelled). */
export function useAttendeeAction(bookingId: string) {
  const { last, keep } = useRefusal();
  const write = useWrite<
    { id: string; attendeeId: string; action: AttendeeAction; reasonCode?: CancelCode },
    Attendance
  >({
    resource: 'bookings',
    precondition: 'none',
    place: () => null,
    send: async (body, headers) => {
      last.current = null;
      const params = {
        path: { id: bookingId, attendeeId: body.attendeeId },
        header: { 'Idempotency-Key': headers.idempotencyKey },
      };
      switch (body.action) {
        case 'confirm':
          return keep(await api().POST('/v1/bookings/{id}/attendees/{attendeeId}/confirm', { params }));
        case 'attended':
          return keep(await api().POST('/v1/bookings/{id}/attendees/{attendeeId}/attended', { params }));
        case 'no_show':
          return keep(await api().POST('/v1/bookings/{id}/attendees/{attendeeId}/no-show', { params }));
        case 'cancel':
          return keep(
            await api().POST('/v1/bookings/{id}/attendees/{attendeeId}/cancel', {
              params,
              body: body.reasonCode ? { reason_code: body.reasonCode } : undefined,
            }),
          );
      }
    },
  });
  return { write, refusal: last };
}

/** Add a person. With `reason` the over-capacity request is sent (a different body, so a new key). */
export function useAddAttendee(bookingId: string) {
  const { last, keep } = useRefusal();
  const write = useWrite<{ id: string; contactId: string; reason?: string }, Booking>({
    resource: 'bookings',
    precondition: 'none',
    place: () => null,
    send: async (body, headers) => {
      last.current = null;
      return keep(
        await api().POST('/v1/bookings/{id}/attendees', {
          params: { path: { id: bookingId }, header: { 'Idempotency-Key': headers.idempotencyKey } },
          body: { contact_id: body.contactId, ...(body.reason ? { overbook: { reason: body.reason } } : {}) },
        }),
      );
    },
  });
  return { write, refusal: last };
}

/** Cancel the booking, with the reason (1 to 300 characters) and who cancelled. */
export function useCancelBooking(bookingId: string) {
  const { last, keep } = useRefusal();
  const write = useWrite<{ id: string; reason: string; reasonCode: CancelCode }, Booking>({
    resource: 'bookings',
    precondition: 'none',
    place: () => null,
    send: async (body, headers) => {
      last.current = null;
      return keep(
        await api().POST('/v1/bookings/{id}/cancel', {
          params: { path: { id: bookingId }, header: { 'Idempotency-Key': headers.idempotencyKey } },
          body: { reason: body.reason, reason_code: body.reasonCode },
        }),
      );
    },
  });
  return { write, refusal: last };
}

/**
 * The message to show for the last refusal: this screen's own words when it has them, else the shared ones. Null when
 * nothing was refused (a ref keeps the last refusal, so the hook's message decides whether there is one to show).
 */
export function refusalText(
  write: { message: string | null },
  refusal: RefObject<ApiError | null>,
  overbook = false,
): string | null {
  if (!write.message) return null;
  const error = refusal.current;
  return (error && attendeeRefusal(error, { overbook, booking: bookingWord() })) ?? write.message;
}
