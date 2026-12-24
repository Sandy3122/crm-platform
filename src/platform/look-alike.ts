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

export interface LookAlikeRules {
  /**
   * A plain run of digits (no `+`, no leading `00`, no separators) is allowed. Only where such numbers are normally
   * ids: a URL value, because Google and Meta campaign, ad group and ad ids are plain numbers of 10 to 18 digits
   * (amendment 3 to PADR-101). Everywhere else a run of 7 digits is refused.
   */
  plainNumbers?: boolean;
}

/** Whether the text holds something that looks like an e-mail address. */
export const looksLikeEmail = (text: string): boolean => AT.test(text);

/** Whether the text holds something that looks like a phone number (see `LookAlikeRules` for plain digits). */
export function looksLikePhone(text: string, rules: LookAlikeRules = {}): boolean {
  if (INTERNATIONAL.test(text)) return true;
  if (!rules.plainNumbers) return PLAIN_RUN.test(text) || new RegExp(DIGIT_CHAIN.source).test(text);
  // plain digits allowed: only a chain WITH a separator between its digits is a phone number
  for (const m of text.matchAll(DIGIT_CHAIN)) if (/\D/.test(m[0])) return true;
  return false;
}

/** Whether the text looks like an e-mail address or a phone number. */
export const looksPersonal = (text: string, rules: LookAlikeRules = {}): boolean =>
  looksLikeEmail(text) || looksLikePhone(text, rules);
