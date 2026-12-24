// Text that PostgreSQL can store (M16-04). A website or a server may send any JavaScript string, but `jsonb` refuses
// `\u0000` and half of a surrogate pair, and `text` refuses `\u0000`: one such character in one answer made the whole form
// fail (500) and the lead was lost. A form answer is repaired (the character becomes U+FFFD), never refused; a visit item
// with such a character is dropped (visit-envelope.ts), because a changed click id or URL value would be wrong data.
// Nothing here logs.

// biome-ignore lint/suspicious/noControlCharactersInRegex: the NUL character is exactly what is replaced
const NUL = /\u0000/g;
// with the `u` flag a surrogate in a class matches only when it is NOT part of a pair
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the NUL character is exactly what is looked for
const HAS_NUL = /\u0000/;
const HAS_LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const REPLACEMENT = '\uFFFD';

/**
 * The text with every `\u0000` and every half surrogate pair replaced (by U+FFFD, or by `replacement`, one UTF-16 unit, so
 * the length stays the same).
 */
export function wellFormed(text: string, replacement: string = REPLACEMENT): string {
  if (!HAS_NUL.test(text) && !HAS_LONE_SURROGATE.test(text)) return text;
  return text.replace(NUL, replacement).replace(LONE_SURROGATE, replacement);
}

/** Whether the text can be stored as it is (no `\u0000`, no half surrogate pair). */
export const isWellFormed = (text: string): boolean => !HAS_NUL.test(text) && !HAS_LONE_SURROGATE.test(text);
