// The rules of the signup pages (M11-16 part C), kept apart from the screen so they can be tested without a browser:
// what makes the details complete, how each refusal is read, the country names, and how long to wait.
import { ApiError } from '@/api/errors';

export type DetailsField = 'clinic' | 'email' | 'country';
export interface Details {
  clinic: string;
  email: string;
  country: string;
}
/** `required`: nothing entered or chosen. `invalid`: an address that cannot be one. */
export type DetailsProblems = Partial<Record<DetailsField, 'required' | 'invalid'>>;

// the same shape check as sign-in: the server is the judge, this only catches a typo before a round trip
const EMAIL = /^[^\s@]+@[^\s@]+$/;
export const CODE = /^[0-9]{6}$/;

/** What is missing before the code can be asked for. An empty object means the details are complete. */
export function checkDetails(d: Details, offered: readonly string[]): DetailsProblems {
  const problems: DetailsProblems = {};
  if (!d.clinic.trim()) problems.clinic = 'required';
  if (!d.email.trim()) problems.email = 'required';
  else if (!EMAIL.test(d.email.trim())) problems.email = 'invalid';
  if (!d.country || !offered.includes(d.country)) problems.country = 'required';
  return problems;
}

/** What goes to the server: trimmed, nothing else changed. */
export const clean = (d: Details) => ({
  clinic_name: d.clinic.trim(),
  email: d.email.trim(),
  country: d.country,
});

/** The digits of what was typed or pasted, at most six: a pasted "123 456" still works. */
export const digitsOnly = (text: string): string => text.replace(/\D/g, '').slice(0, 6);

export type StartFailure =
  | { kind: 'not_offered'; others: { field: string; code: string }[] } // the country is no longer on the server's list; `others`: what else came with it
  | { kind: 'fields'; fields: { field: string; code: string }[] }
  | { kind: 'rate_limited'; retryAfterS: number | null }
  | { kind: 'offline' }
  | { kind: 'other'; error: ApiError };

/** How the answer to "send me a code" is read. */
export function readStartFailure(e: unknown): StartFailure {
  if (!(e instanceof ApiError)) return { kind: 'offline' };
  if (e.status === 429) return { kind: 'rate_limited', retryAfterS: e.retryAfter };
  if (e.status === 400) {
    if (e.fieldErrors.some((f) => f.field === 'country' && f.code === 'not_offered'))
      return {
        kind: 'not_offered',
        others: e.fieldErrors.filter((f) => !(f.field === 'country' && f.code === 'not_offered')),
      };
    if (e.fieldErrors.length) return { kind: 'fields', fields: e.fieldErrors };
  }
  return { kind: 'other', error: e };
}

export type ServerCodes = Partial<Record<DetailsField, string>>;
const API_FIELD: Record<string, DetailsField> = { clinic_name: 'clinic', email: 'email', country: 'country' };

/**
 * Which of the form's fields the server refused, with its code, and whether something is left that no field shows
 * (it then goes in the summary above the form). Every error code on `country`, not only `not_offered`, is shown on it.
 */
export function serverCodes(f: StartFailure | null): { codes: ServerCodes; leftover: boolean } {
  const codes: ServerCodes = {};
  if (f?.kind === 'not_offered') codes.country = 'not_offered';
  let leftover = false;
  const rest = f?.kind === 'fields' ? f.fields : f?.kind === 'not_offered' ? f.others : [];
  for (const { field, code } of rest) {
    const own = API_FIELD[field];
    if (own) codes[own] ??= code;
    else leftover = true;
  }
  return { codes, leftover };
}

export type VerifyFailure =
  | { kind: 'not_offered' } // the country was refused at the last step (the list changed meanwhile)
  | { kind: 'refused' } // wrong, used or expired: the server gives one answer for all three
  | { kind: 'rate_limited'; retryAfterS: number | null }
  | { kind: 'offline' }
  | { kind: 'other'; error: ApiError };

export function readVerifyFailure(e: unknown): VerifyFailure {
  if (!(e instanceof ApiError)) return { kind: 'offline' };
  if (e.status === 401) return { kind: 'refused' };
  if (e.status === 400 && e.fieldErrors.some((f) => f.field === 'country' && f.code === 'not_offered'))
    return { kind: 'not_offered' };
  if (e.status === 429) return { kind: 'rate_limited', retryAfterS: e.retryAfter };
  return { kind: 'other', error: e };
}

/** Whole seconds to wait; minutes from a minute on, hours from two hours on (the daily limit), always rounded up. A missing or odd value gives null. */
export function waitFor(
  seconds: number | null,
): { value: number; unit: 'second' | 'minute' | 'hour' } | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return { value: Math.ceil(seconds), unit: 'second' };
  if (seconds < 2 * 3600) return { value: Math.ceil(seconds / 60), unit: 'minute' };
  return { value: Math.ceil(seconds / 3600), unit: 'hour' }; // the daily limit: until the next UTC day
}

/** "30 seconds", "12 minutes", in the person's language. */
export function waitWords(seconds: number | null, locale: string): string | null {
  const w = waitFor(seconds);
  if (!w) return null;
  return new Intl.NumberFormat(locale, { style: 'unit', unit: w.unit, unitDisplay: 'long' }).format(w.value);
}

/** The name of a country in the person's language, from the browser; the code itself when the browser has none. */
export function countryName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** The select's options: the server's codes only (the client holds no country list), named and sorted for the reader. */
export function countryOptions(codes: readonly string[], locale: string): { id: string; label: string }[] {
  const seen = new Set<string>();
  const options: { id: string; label: string }[] = [];
  for (const raw of codes) {
    const id = raw.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    options.push({ id, label: countryName(id, locale) });
  }
  return options.sort((a, b) => a.label.localeCompare(b.label, locale));
}
