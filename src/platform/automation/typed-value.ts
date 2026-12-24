// A value typed into a workflow condition (M16-08b; PADR-101 section 36, amendment 3 in section 40). Conditions on
// ordinary text compare the record's value with a word the author typed ("UTM Campaign contains implants"). Such a word
// is kept in the definition, which every holder of `workflows.view` can read, so it is held to these rules:
//  * 1 to 200 characters after the outer spaces are taken off, no control character;
//  * never something that looks like an e-mail address or a phone number (`src/platform/look-alike.ts`, the one
//    helper for that); a plain run of digits is allowed only where the condition's target says so (a URL value);
//  * an `in` / `not_in` list holds 1 to 50 such values, no two the same.
// The error is a code only, never the value. Comparing ignores capital letters and outer spaces on both sides; the
// stored value is never changed.
import { type LookAlikeRules, looksPersonal } from '../look-alike.ts';

/** The longest value a person may type into a condition, in characters after trimming. */
export const TYPED_VALUE_MAX = 200;
/** The most values an `in` / `not_in` condition may list. */
export const VALUES_MAX = 50;

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export type TypedValueError = 'value_invalid' | 'value_too_long' | 'value_personal';

/** The form two texts are compared in: NFKC, outer spaces off, lower case (as the field index's canonical form). */
export const normalizeText = (v: string): string => v.normalize('NFKC').trim().toLowerCase();

/** What is wrong with one typed value, or null. Codes only. */
export function typedValueError(v: string, rules: LookAlikeRules = {}): TypedValueError | null {
  const t = v.trim();
  if (t.length === 0 || CONTROL.test(v)) return 'value_invalid';
  if ([...t].length > TYPED_VALUE_MAX) return 'value_too_long';
  if (looksPersonal(t, rules)) return 'value_personal';
  return null;
}

/** What is wrong with an `in` / `not_in` list as such (count, kind, repeats), or null. Each value is checked apart. */
export function valuesListError(values: unknown): 'values_invalid' | null {
  if (!Array.isArray(values) || values.length === 0 || values.length > VALUES_MAX) return 'values_invalid';
  if (values.some((v) => typeof v !== 'string')) return 'values_invalid';
  const seen = new Set((values as string[]).map(normalizeText));
  return seen.size === values.length ? null : 'values_invalid';
}
