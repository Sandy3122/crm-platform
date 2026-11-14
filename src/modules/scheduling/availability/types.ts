// Availability input and output (M2-04, PADR-061). Plain data, no database, no clock.
//
// Shapes used everywhere in this folder:
// - LocalDate  "YYYY-MM-DD": a calendar day on the Location's local clock.
// - LocalTime  "HH:MM", 00:00 ... 23:59, plus "24:00" for the end of the day: local wall-clock time.
// - weekday    ISO weekday, 1 = Monday ... 7 = Sunday.
// - Instant    a UTC instant, as a Date or an ISO 8601 string with an offset ("...Z"). Output is always an ISO
//              string in UTC.
// Recurring hours are local wall-clock rules: they are expanded per local day with the Location's IANA zone,
// so 09:00-17:00 stays 09:00-17:00 on the local clock while the UTC offset changes with daylight saving.
// Every interval is half-open [start, end): intervals that only touch do not overlap.
// A rule must end after it starts on the same local day (no overnight rules; split them at 24:00).
import type { Holiday } from '../../../platform/locale/index.ts';

export type LocalDate = string;
export type LocalTime = string;
export type Instant = Date | string;

export interface OpeningHoursRule {
  weekday: number;
  opensAt: LocalTime;
  closesAt: LocalTime;
}

export interface WorkingHoursRule {
  weekday: number;
  startsAt: LocalTime;
  endsAt: LocalTime;
}

/** Inclusive range of local days. */
export interface LocalDayRange {
  firstDay: LocalDate;
  lastDay: LocalDate;
}

export interface BookingRules {
  /** Step between slot starts, minutes. Default 15. */
  slotGranularityMin: number;
  /** A slot starts no earlier than now + this, minutes. Default 0. */
  minNoticeMin: number;
  /** A slot starts no later than now + this many 24-hour days. Default 90. */
  maxDaysAhead: number;
}

export interface ResourceAvailability {
  id: string;
  /** Working hours at THIS Location only. None means no slots here. */
  workingHours: WorkingHoursRule[];
  breaks: WorkingHoursRule[];
  timeOff: LocalDayRange[];
}

/** Time a resource is already taken: bookings and active reservations, as the caller decides. */
export interface OccupiedInterval {
  resourceId: string;
  start: Instant;
  end: Instant;
}

/**
 * Service timing. Buffers are kept free of `occupied` time around the service but are not part of the slot.
 * Group capacity is NOT handled here: this function returns free resource time only. Joining an existing group
 * session that still has room is the caller's job (it knows the bookings and their attendee counts).
 */
export interface ServiceTiming {
  durationMin: number;
  bufferBeforeMin: number;
  bufferAfterMin: number;
  groupCapacity: number;
}

export interface AvailabilityInput {
  /** IANA time zone of the Location, e.g. "Asia/Dubai". */
  zone: string;
  /**
   * Public holidays of the Location: its locale settings, seeded from the country pack (`LocaleDefaults.holidays`),
   * then edited by the tenant. "MM-DD" repeats every year, "YYYY-MM-DD" is one day.
   */
  holidays: Holiday[];
  /** Local days to search, inclusive. */
  range: LocalDayRange;
  /** The current instant, from the platform clock. Never read here. */
  now: Instant;
  rules?: Partial<BookingRules>;
  locationOpeningHours: OpeningHoursRule[];
  locationClosures: LocalDayRange[];
  resources: ResourceAvailability[];
  occupied: OccupiedInterval[];
  service: ServiceTiming;
  /** Page cap over all resources. Default 500. */
  maxSlots?: number;
}

export interface FreeSlot {
  resourceId: string;
  /** UTC ISO string. */
  start: string;
  /** start + service duration (buffers not included), UTC ISO string. */
  end: string;
}

export interface AvailabilityResult {
  /** Sorted by start, then resource id. */
  slots: FreeSlot[];
  /** True when more slots existed than `maxSlots`. */
  truncated: boolean;
}
