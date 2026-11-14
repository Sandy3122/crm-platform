// Unite status codes and their platform meaning (PADR-027, 05b:240-275; consolidated 05e:107; PADR-079 decision 5).
// The mapping belongs to the platform, not to a tenant. The raw code is always stored beside the mapped status.
// An unknown code never changes a status: the last one stays, a staff item opens and operations is alerted.

/** The seven codes PADR-027 lists. The vendor has not confirmed the list is complete (Q-015 item 8). */
export const UNITE_STATUS_CODES = ['AAC', 'YTC', 'CNR', 'ACF', 'APH', 'NSW', 'CVI'] as const;
export type UniteStatusCode = (typeof UNITE_STATUS_CODES)[number];

export type AttendeeStatus = 'booked' | 'confirmed' | 'attended' | 'no_show' | 'cancelled';
export type BookingStatus = 'booked' | 'cancelled';

export interface MappedStatus {
  attendee: AttendeeStatus;
  booking: BookingStatus;
  /** CNR: the patient was asked to confirm and has not answered: a confirmation-attempt record is opened. */
  confirmationAttempt: boolean;
}

const MAP: Record<UniteStatusCode, MappedStatus> = {
  // awaiting: booked, not confirmed
  AAC: { attendee: 'booked', booking: 'booked', confirmationAttempt: false },
  YTC: { attendee: 'booked', booking: 'booked', confirmationAttempt: false },
  CNR: { attendee: 'booked', booking: 'booked', confirmationAttempt: true },
  ACF: { attendee: 'confirmed', booking: 'booked', confirmationAttempt: false },
  // the visit happened: the booking is held, never cancelled by a later status
  APH: { attendee: 'attended', booking: 'booked', confirmationAttempt: false },
  NSW: { attendee: 'no_show', booking: 'booked', confirmationAttempt: false },
  // CVI carries no reason (05b:272); the booking is cancelled with the attendee
  CVI: { attendee: 'cancelled', booking: 'cancelled', confirmationAttempt: false },
};

export type StatusMapping =
  | { known: true; code: UniteStatusCode; mapped: MappedStatus }
  | { known: false; code: string; keepLast: true; needsAttention: true };

export function isKnownStatusCode(code: string): code is UniteStatusCode {
  return Object.hasOwn(MAP, code);
}

/** Map a raw code. Whitespace and case are not guessed: Unite sends upper-case codes, anything else is unknown. */
export function mapUniteStatus(code: string): StatusMapping {
  if (isKnownStatusCode(code)) return { known: true, code, mapped: MAP[code] };
  return { known: false, code, keepLast: true, needsAttention: true };
}
