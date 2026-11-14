// What a person typed into the Contact search, as the API's search terms (M3-01). Pure: no browser, no request.

/** The API's smallest terms: a name prefix of 2 characters, the trailing 6 digits of a phone. */
export const MIN_NAME = 2;
export const MIN_PHONE_DIGITS = 6;
const PHONE_MAX = 20;
export interface Term {
  kind: 'name' | 'phone';
  value: string;
}

/** What the typed text is: nothing yet, too short for the kind it looks like, or a term the API can search for. */
export type Typed =
  | { kind: 'empty' }
  | { kind: 'short'; of: 'name' | 'phone' }
  | { kind: 'term'; term: Term };

/**
 * A letter anywhere makes it a name. Otherwise it is a phone number (digits, with `+`, spaces, dashes and brackets
 * allowed): sent as digits with a leading `+` kept, which the API takes (it ignores the `+` and spaces itself).
 */
export function classify(text: string): Typed {
  const trimmed = text.trim();
  if (trimmed === '') return { kind: 'empty' };
  if (/\p{L}/u.test(trimmed)) {
    const name = trimmed.replace(/\s+/g, ' ');
    return name.length >= MIN_NAME
      ? { kind: 'term', term: { kind: 'name', value: name } }
      : { kind: 'short', of: 'name' };
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < MIN_PHONE_DIGITS) return { kind: 'short', of: 'phone' };
  // the API matches the trailing digits and takes 40 characters: a longer run is cut from the front
  const kept = digits.slice(-PHONE_MAX);
  const plus = trimmed.startsWith('+') && kept.length === digits.length ? '+' : '';
  return { kind: 'term', term: { kind: 'phone', value: `${plus}${kept}` } };
}
