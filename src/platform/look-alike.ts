// The one place that says whether a piece of typed or received text LOOKS LIKE an e-mail address or a phone number
// (PADR-101 section 36, amendment 3 in section 40). Used where text a person typed or a link carried would be kept and
// shown to many staff: a value typed into an automation condition (src/platform/automation/typed-value.ts) and, from
// M16-08b part 2 on, a URL value of a visit (src/modules/inquiry/visit.ts). A look-alike is refused, never stored.
//
// This is a guess on purpose: it errs towards refusing. It is not a validator of real addresses or numbers.

/** a character, `@`, a character: an e-mail address or a handle with a domain */
const AT = /[\s\S]@[\s\S]/;
/** 7 digits in a row: a phone, order or account number */
const PLAIN_RUN = /\d{7}/;
/** 9 or more digits with only spaces, `-`, `.`, `(`, `)` or `+` between them (or nothing between them) */
const DIGIT_CHAIN = /\d(?:[ \-.()+]*\d){8,}/g;
/** `+` or `00` in front of 7 or more digits: an international number written without separators */
const INTERNATIONAL = /(?<!\d)(?:\+|00)\d{7,}/;

/** invisible characters (zero-width, direction marks, BOM and the other format characters): never a separator */
const INVISIBLE = /\p{Cf}/gu;
/** a decimal digit of any script (Arabic-Indic, Persian, Devanagari ...) */
const ANY_DIGIT = /\p{Nd}/gu;
const ONE_DIGIT = /^\p{Nd}$/u;
/** what NFKC leaves of the look-alikes of `@` (full-width and small `@` already become `@`) */
const AT_LIKE = /[\uFF20\uFE6B]/g;

/** The ASCII digit of a decimal digit of any script: digits of one script are ten code points in a row. */
function asciiDigit(d: string): string {
  const cp = d.codePointAt(0) as number;
  let zero = cp;
  // walk back to the first digit of the run; runs of several scripts that touch keep their tens apart (`% 10`)
  while (zero > 0 && cp - zero < 9 && ONE_DIGIT.test(String.fromCodePoint(zero - 1))) zero -= 1;
  return String((cp - zero) % 10);
}

/**
 * The text as the patterns read it: NFKC (full-width forms become plain), invisible characters taken out, every
 * decimal digit of any script made 0-9, and the look-alikes of `@` made `@`. So `０５０`, `٠٥٠`, `۰۵۰`, `०५०` and a
 * number split by zero-width spaces are all read as the digits they are.
 */
export function lookAlikeForm(text: string): string {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .replace(AT_LIKE, '@')
    .replace(ANY_DIGIT, (d) => (d >= '0' && d <= '9' ? d : asciiDigit(d)));
}

export interface LookAlikeRules {
  /**
   * A plain run of digits (no `+`, no leading `00`, no separators) is allowed. Only where such numbers are normally
   * ids: a URL value, because Google and Meta campaign, ad group and ad ids are plain numbers of 10 to 18 digits
   * (amendment 3 to PADR-101). Everywhere else a run of 7 digits is refused.
   */
  plainNumbers?: boolean;
}

/** Whether the text holds something that looks like an e-mail address. */
export const looksLikeEmail = (text: string): boolean => AT.test(lookAlikeForm(text));

/** Whether the text holds something that looks like a phone number (see `LookAlikeRules` for plain digits). */
export function looksLikePhone(raw: string, rules: LookAlikeRules = {}): boolean {
  const text = lookAlikeForm(raw);
  if (INTERNATIONAL.test(text)) return true;
  if (!rules.plainNumbers) return PLAIN_RUN.test(text) || new RegExp(DIGIT_CHAIN.source).test(text);
  // plain digits allowed: only a chain WITH a separator between its digits is a phone number
  for (const m of text.matchAll(DIGIT_CHAIN)) if (/\D/.test(m[0])) return true;
  return false;
}

/** Whether the text looks like an e-mail address or a phone number. */
export const looksPersonal = (text: string, rules: LookAlikeRules = {}): boolean =>
  looksLikeEmail(text) || looksLikePhone(text, rules);
