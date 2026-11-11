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
export function formatDate(iso: string, zone: string | null | undefined): string {
  const d = toDate(iso);
  if (!d) return '';
  return new Intl.DateTimeFormat(locale(), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: safeZone(zone),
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
export function formatDateTime(
  iso: string,
  zone: string | null | undefined,
  viewerZone: string = browserZone(),
): string {
  const d = toDate(iso);
  if (!d) return '';
  const timeZone = safeZone(zone);
  const foreign = canonicalZone(timeZone) !== canonicalZone(safeZone(viewerZone));
  return new Intl.DateTimeFormat(locale(), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(foreign ? { timeZoneName: 'short' as const } : {}),
    timeZone,
  }).format(d);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A calendar date (YYYY-MM-DD) with no time zone: formatted as UTC so the day can never move. */
export function formatDateOnly(value: string): string {
  const m = DATE_ONLY.exec(value);
  if (!m) return '';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return '';
  return new Intl.DateTimeFormat(locale(), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
}

/** An amount in minor units (fils, paise, cents) as money in its currency, with the currency's own decimals. */
export function formatMoney(amountMinor: number, currency: string): string {
  let code = currency.toUpperCase();
  let nf: Intl.NumberFormat;
  try {
    nf = new Intl.NumberFormat(locale(), { style: 'currency', currency: code });
  } catch {
    // not an ISO code the runtime knows: show the number with 2 decimals and the code beside it
    return `${new Intl.NumberFormat(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amountMinor / 100)} ${code}`;
  }
  const digits = nf.resolvedOptions().maximumFractionDigits ?? 2;
  code = nf.resolvedOptions().currency ?? code;
  return nf.format(amountMinor / 10 ** digits);
}
