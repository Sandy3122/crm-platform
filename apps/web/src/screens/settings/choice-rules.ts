// The checks of the "managed list" forms (Settings > Lead settings), without React so they run in plain node
// (choice-rules.test.ts). They only save a round trip: the server's answer is final. The key pattern and the label
// length are the API's own (`api/openapi.yaml`, inquiry-stages, inquiry-sources, inquiry-lost-reasons).
export const KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
export const LABEL_MAX = 100;

export type KeyProblem = 'required' | 'pattern';
export type LabelProblem = 'required' | 'tooLong';

export function checkKey(key: string): KeyProblem | null {
  if (key.length === 0) return 'required';
  return KEY_PATTERN.test(key) ? null : 'pattern';
}

export function checkLabel(label: string): LabelProblem | null {
  const trimmed = label.trim();
  if (trimmed.length === 0) return 'required';
  return trimmed.length > LABEL_MAX ? 'tooLong' : null;
}

/**
 * A key suggested from a label: lower case, words joined by underscores, starting with a letter. The person can
 * change it; once the item is created the key can never change (the API never reuses a key).
 */
export function suggestKey(label: string): string {
  const base = label
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const startsWithLetter = /^[a-z]/.test(base) ? base : base ? `n_${base}` : '';
  return startsWithLetter.slice(0, 64).replace(/_+$/, '');
}

/** Active first (in the API's order), retired last: a retired item stays in the list for history. */
export function activeFirst<T extends { retired_at: string | null }>(rows: readonly T[]): T[] {
  return [...rows.filter((r) => !r.retired_at), ...rows.filter((r) => r.retired_at)];
}

/** The If-Match value for a row: the list carries the row's version, which the API accepts as a strong ETag. */
export const etagOfVersion = (version: number): string => `"${version}"`;
