// The checks of the custom-field forms (Settings > Customisation > Custom fields, UI1-12), without React so they run in
// plain node (custom-field-rules.test.ts). They only save a round trip: the server's answer is final. The key pattern,
// the label length and the option limits are the API's own (`api/openapi.yaml`, custom-field-definitions).
export const FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
export const FIELD_LABEL_MAX = 120;
export const OPTION_MAX = 100;

export type FieldKeyProblem = 'required' | 'pattern';

export function checkFieldKey(key: string): FieldKeyProblem | null {
  if (key.length === 0) return 'required';
  return FIELD_KEY_PATTERN.test(key) ? null : 'pattern';
}

/** A code suggested from a label: lower case, words joined by underscores, starting with a letter, at most 40. */
export function suggestFieldKey(label: string): string {
  const base = label
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const startsWithLetter = /^[a-z]/.test(base) ? base : base ? `n_${base}` : '';
  return startsWithLetter.slice(0, 40).replace(/_+$/, '');
}

/** The choices typed one per line: trimmed, empty lines dropped. */
export function optionLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export type OptionsProblem = 'none' | 'tooMany' | 'tooLong' | 'twice';

/** The first problem with typed choices, or null. `existing` are the labels the field already has (for an edit). */
export function checkOptions(
  lines: readonly string[],
  existing: readonly string[] = [],
  needOne = false,
): OptionsProblem | null {
  if (needOne && lines.length + existing.length === 0) return 'none';
  if (lines.length + existing.length > OPTION_MAX) return 'tooMany';
  const seen = new Set(existing.map((l) => l.toLocaleLowerCase()));
  for (const l of lines) {
    if (l.length > FIELD_LABEL_MAX) return 'tooLong';
    const k = l.toLocaleLowerCase();
    if (seen.has(k)) return 'twice';
    seen.add(k);
  }
  return null;
}
