// Dates, times and money for record screens (M1-18b). Every call names its time zone: the Location's IANA zone
// from the Locations lookup (records/lookups.ts). The browser's own zone is never used silently, so two staff in
// different cities see the same clinic time. The language comes from the active locale (Lingui).
//
// - formatDate / formatDateTime: an instant (ISO 8601 with offset, as the API sends `created_at` and friends).
//   formatDateTime adds a short zone name when the Location's zone is not the viewer's.
// - formatDateOnly: a calendar date with no time (`date_of_birth`, YYYY-MM-DD): never shifted by any zone.
// - formatMoney: `amount_minor` plus an ISO 4217 code; the number of decimals comes from the currency (AED and
//   INR 2, JPY 0, KWD 3), never from an assumption of 2.
// Pure and DOM-free so it runs in plain node (format.test.ts). Imports i18n from @lingui/core, not lib/i18n.ts,
// which loads a catalogue and reads localStorage.
import { i18n } from '@lingui/core';

const FALLBACK_LOCALE = 'en';
const locale = (): string => i18n.locale || FALLBACK_LOCALE;

/**
 * Where a record belongs: its Location's IANA zone and its regional formats (M1-19). A formatter that is given a
 * place writes the day first in India and the UAE and groups lakhs in India; given only a zone string, it keeps the
 * active language's own format, as before.
 */
export interface Place {
  timeZone?: string | null;
  /** BCP 47 tag from the Location's locale settings (en-IN, en-AE). Only its REGION is used, never its language. */
  formatLocale?: string | null;
}
export type ZoneArg = string | Place | null | undefined;

const zoneOf = (arg: ZoneArg): string | null | undefined =>
  typeof arg === 'object' && arg ? arg.timeZone : arg;

/**
 * The language stays the one the person chose (an Arabic screen stays Arabic); the region comes from the Location,
 * so "en" + a Location in India reads as en-IN and "ar" + a Location in the UAE as ar-AE. A missing or unreadable
 * format tag changes nothing. Checked for English only (the other catalogues are empty): other languages may group
 * digits by their own rule (hi-AE groups lakhs), so look again when one ships.
 */
export function localeFor(arg: ZoneArg | Place): string {
  const base = locale();
  const tag = typeof arg === 'object' && arg ? arg.formatLocale : null;
  if (!tag) return base;
  try {
    const region = new Intl.Locale(tag).region;
    return region ? new Intl.Locale(base, { region }).toString() : base;
  } catch {
    return base;
  }
}

/** The zone if the runtime knows it, else UTC (a bad or missing Location zone must not crash a screen). */
export function safeZone(zone: string | null | undefined): string {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

function toDate(iso: string): Date | null {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** An instant as a date in `zone`, for example "10 Mar 2030". Empty string if the value is unreadable. */
export function formatDate(iso: string, zone: ZoneArg): string {
  const d = toDate(iso);
  if (!d) return '';
  return new Intl.DateTimeFormat(localeFor(zone), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: safeZone(zoneOf(zone)),
  }).format(d);
}

/** The zone's one canonical name, so "Asia/Calcutta" and "Asia/Kolkata" compare equal. */
function canonicalZone(zone: string): string {
  return new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
}

/** The zone of the browser (read when called, so a test or a changed system clock is respected). */
function browserZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * An instant as date and 24-hour time in `zone`. Empty string if the value is unreadable.
 * When `zone` is not the viewer's own zone the time carries a short zone name ("14:30 GMT+4"), so a call-centre
 * agent in another city never reads a clinic time as their own (DESIGN_SYSTEM.md section 7); in the viewer's
 * zone there is no suffix. The viewer zone is the browser's unless a caller passes one (tests do).
 */
export function formatDateTime(iso: string, zone: ZoneArg, viewerZone: string = browserZone()): string {
  const d = toDate(iso);
  if (!d) return '';
  const timeZone = safeZone(zoneOf(zone));
  const foreign = canonicalZone(timeZone) !== canonicalZone(safeZone(viewerZone));
  return new Intl.DateTimeFormat(localeFor(zone), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    // a GMT offset, not the abbreviation: IST and GST each name more than one zone. UTC keeps its own name.
    ...(foreign ? { timeZoneName: timeZone === 'UTC' ? ('short' as const) : ('shortOffset' as const) } : {}),
    timeZone,
  }).format(d);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A calendar date (YYYY-MM-DD) with no time zone: formatted as UTC so the day can never move. */
export function formatDateOnly(value: string, place?: Place | null): string {
  const m = DATE_ONLY.exec(value);
  if (!m) return '';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return '';
  return new Intl.DateTimeFormat(localeFor(place), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

/** An amount in minor units (fils, paise, cents) as money in its currency, with the currency's own decimals. */
export function formatMoney(amountMinor: number, currency: string, place?: Place | null): string {
  let code = currency.toUpperCase();
  let nf: Intl.NumberFormat;
  const tag = localeFor(place);
  try {
    nf = new Intl.NumberFormat(tag, { style: 'currency', currency: code });
  } catch {
    // not an ISO code the runtime knows: show the number with 2 decimals and the code beside it
    return `${new Intl.NumberFormat(tag, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amountMinor / 100)} ${code}`;
  }
  const digits = nf.resolvedOptions().maximumFractionDigits ?? 2;
  code = nf.resolvedOptions().currency ?? code;
  return nf.format(amountMinor / 10 ** digits);
}

/* ---- what a person types (forms, M1-18c2): the reverse of formatMoney and formatDateTime ---- */

/** How many decimals the currency has (the ISO 4217 exponent: AED and INR 2, JPY 0, KWD 3), as formatMoney shows it. */
export function currencyDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat(locale(), {
        style: 'currency',
        currency: currency.toUpperCase(),
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    return 2; // an unknown code is shown with 2 decimals (formatMoney), so it is typed with 2
  }
}

const ARABIC_INDIC = /[٠-٩۰-۹]/g;
const MAX_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

/** The active language's own decimal and grouping characters (a person types in them). */
function numberSeparators(): { decimal: string; group: string } {
  const parts = new Intl.NumberFormat(locale()).formatToParts(1234567.5);
  return {
    decimal: parts.find((p) => p.type === 'decimal')?.value ?? '.',
    group: parts.find((p) => p.type === 'group')?.value ?? ',',
  };
}

export type MoneyInput =
  | { ok: true; minor: number }
  | { ok: false; reason: 'empty' | 'format' | 'negative' | 'decimals' | 'too_big' };

/**
 * An amount typed in major units ("2,500.50") as whole minor units (250050) for the API's `amount_minor`. Done on
 * the digits as text, never by multiplying a float (1.15 * 100 is 114.99999999999999). Reads the active language's
 * decimal and grouping characters and Arabic-Indic digits. More decimals than the currency has is refused, not
 * rounded (trailing zeros past the exponent are fine). Anything the API cannot hold (negative, above the largest
 * safe integer) is refused.
 */
export function parseMoneyInput(text: string, currency: string): MoneyInput {
  const trimmed = text
    .replace(ARABIC_INDIC, (ch) => String(ch.charCodeAt(0) - (ch.charCodeAt(0) >= 0x06f0 ? 0x06f0 : 0x0660)))
    .trim();
  if (trimmed === '') return { ok: false, reason: 'empty' };
  if (/^[-−]/.test(trimmed)) return { ok: false, reason: 'negative' };
  const { decimal, group } = numberSeparators();
  let plain = trimmed.replace(/[\s  ]/g, '');
  if (group !== decimal) plain = plain.replaceAll(group, '');
  if (decimal !== '.') plain = plain.replaceAll(decimal, '.');
  const m = /^(\d*)(?:\.(\d*))?$/.exec(plain);
  if (!m || ((m[1] ?? '') === '' && (m[2] ?? '') === '')) return { ok: false, reason: 'format' };
  const digits = currencyDigits(currency);
  const whole = m[1] ?? '';
  let fraction = m[2] ?? '';
  if (fraction.length > digits) {
    if (/[1-9]/.test(fraction.slice(digits))) return { ok: false, reason: 'decimals' };
    fraction = fraction.slice(0, digits);
  }
  const minor = BigInt(`${whole || '0'}${fraction.padEnd(digits, '0')}`);
  if (minor > MAX_MINOR) return { ok: false, reason: 'too_big' };
  return { ok: true, minor: Number(minor) };
}

/** Minor units as the text of an amount field: the currency's decimals, the active language's decimal character, no grouping. */
export function moneyInputValue(amountMinor: number, currency: string): string {
  const digits = currencyDigits(currency);
  if (digits === 0) return String(amountMinor);
  const padded = String(amountMinor).padStart(digits + 1, '0');
  return `${padded.slice(0, -digits)}${numberSeparators().decimal}${padded.slice(-digits)}`;
}

const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** The clock of `zone` at an instant, as UTC milliseconds of the same wall time (so the difference is the zone's offset). */
function wallClockAsUtc(ms: number, zone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms));
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
}

/** An instant as the value of a `datetime-local` field ("2030-03-11T10:30", no seconds) on the clock of `zone`. */
export function instantToZonedInput(iso: string, zone: string | null | undefined): string {
  const d = toDate(iso);
  if (!d) return '';
  return new Date(wallClockAsUtc(d.getTime(), safeZone(zone))).toISOString().slice(0, 16);
}

/**
 * What a person typed in a `datetime-local` field, read on the clock of `zone` (the Location's, never the
 * browser's), as the ISO instant the API takes. Null for nothing, something unreadable, or a time that does not
 * exist in that zone (the hour clocks skip forward).
 */
export function zonedInputToInstant(local: string, zone: string | null | undefined): string | null {
  const m = LOCAL_INPUT.exec(local);
  if (!m) return null;
  const tz = safeZone(zone);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // the offset at the guess, then at the answer: right even when the two sides of a clock change differ
  const first = wall - (wallClockAsUtc(wall, tz) - wall);
  const instant = wall - (wallClockAsUtc(first, tz) - first);
  const iso = new Date(instant).toISOString();
  // a date that rolled over (30 February) or a time in the skipped hour does not read back as what was typed
  return instantToZonedInput(iso, tz) === local ? iso : null;
}

/** The zone's name in words ("Gulf Standard Time"), for a form that says whose clock a time is on. */
export function zoneLabel(zone: string | null | undefined, at: Date = new Date()): string {
  const tz = safeZone(zone);
  const name = new Intl.DateTimeFormat(locale(), { timeZone: tz, timeZoneName: 'long' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName')?.value;
  return name ?? tz;
}

/** A weekday by its ISO number (1 = Monday to 7 = Sunday), in the language of the page. 1 January 2024 was a Monday. */
export function weekdayName(isoDay: number, style: 'long' | 'short' = 'long'): string {
  return new Intl.DateTimeFormat(locale(), { weekday: style, timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, 0, isoDay)),
  );
}

/** A list in words in the active language: "08:00 and 18:30", "Mon, Wed and Fri". */
export function listWords(items: readonly string[]): string {
  return new Intl.ListFormat(locale(), { style: 'long', type: 'conjunction' }).format(items);
}

/** The place in an IANA zone name: "Asia/Dubai" is "Dubai", "America/Los_Angeles" is "Los Angeles". */
export function zoneCity(zone: string | null | undefined): string {
  const tz = safeZone(zone);
  const last = tz.split('/').pop() ?? tz;
  return last.replaceAll('_', ' ');
}

/** The zone's offset name at an instant ("GMT+4", "GMT+5:30"), so "Dubai time (GMT+4)" is the whole of it. */
export function zoneOffset(zone: string | null | undefined, at: Date = new Date()): string {
  const tz = safeZone(zone);
  const name = new Intl.DateTimeFormat(locale(), { timeZone: tz, timeZoneName: 'short' })
    .formatToParts(at)
    .find((p) => p.type === 'timeZoneName')?.value;
  return name ?? tz;
}
