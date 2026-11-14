// Phone numbers (PADR-053, PADR-012): read in the Location's default country, kept as E.164, searched by the
// last digits. Local forms of one number (050..., +971 50..., 00971...) all give the same E.164.
import { type CountryCode, parsePhoneNumberFromString } from 'libphonenumber-js/min';

export interface NormalizedPhone {
  e164: string;
  /** The digits of the number, last digit first. A prefix of this matches "the last N digits" (N >= 6). */
  reversedDigits: string;
}

export const MIN_LAST_DIGITS = 6;

export function reverseDigits(input: string): string {
  return [...input.replace(/\D/g, '')].reverse().join('');
}

/** E.164 and the reversed digits, or null when the text is not a valid number for that country. */
export function normalizePhone(raw: string, defaultCountry: string): NormalizedPhone | null {
  // a number written with "+" and its country code needs no default country
  const international = raw.trim().startsWith('+');
  if (!international && !/^[A-Z]{2}$/.test(defaultCountry)) return null;
  const parsed = parsePhoneNumberFromString(
    raw,
    /^[A-Z]{2}$/.test(defaultCountry) ? (defaultCountry as CountryCode) : undefined,
  );
  if (!parsed?.isValid()) return null;
  return { e164: parsed.number, reversedDigits: reverseDigits(parsed.number) };
}

/** The reversed prefix to look up for a last-digits search, or null when it is too short (under 6 digits). */
export function lastDigitsKey(digits: string): string | null {
  const reversed = reverseDigits(digits);
  return reversed.length >= MIN_LAST_DIGITS ? reversed : null;
}

/**
 * A stored E.164 number shown the way people in that country write it (the pack's phone country decides:
 * "050 123 4567" for a UAE number read in AE, "+971 50 123 4567" when it is shown in another country).
 * Returns the E.164 text unchanged when it cannot be read.
 */
export function formatPhone(e164: string, displayCountry: string): string {
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return e164;
  return parsed.country === displayCountry ? parsed.formatNational() : parsed.formatInternational();
}

/** An E.164 number as `971-501234567` (country code, a dash, the national number), or null when it cannot be read. */
export function countryDashNumber(e164: string): string | null {
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return null;
  return `${parsed.countryCallingCode}-${parsed.nationalNumber}`;
}
