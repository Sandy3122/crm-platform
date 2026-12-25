// The pure rules of the page Meaning of values (M16-07, A3a), without React or words so they run in plain node
// (meaning-rules.test.ts). They mirror what the server checks (src/modules/inquiry/tracking.ts) so a person is told before a
// send; the server still decides. A meaning says: when a URL value is exactly, or starts with, a text, set this field to
// this option. A source rule says which source category a website lead has.

export const PATTERN_MAX = 500;

export type MapMatch = 'exact' | 'starts_with';
export type RuleMatch = 'present' | MapMatch;
export type Category =
  | 'meta_ads'
  | 'whatsapp_ad'
  | 'google_ads'
  | 'website'
  | 'referral'
  | 'walk_in'
  | 'phone'
  | 'organic_social'
  | 'other';

/** The ids after one row moved one place up (-1) or down (1); null when it cannot move (an end of the list, or not there). */
export function moved(ids: readonly string[], id: string, by: -1 | 1): string[] | null {
  const from = ids.indexOf(id);
  const to = from + by;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  next[from] = ids[to] as string;
  next[to] = id;
  return next;
}

/** What is wrong with the text of a pattern: nothing typed, or more than the server takes. */
export function patternProblem(text: string): 'required' | 'long' | null {
  const trimmed = text.trim();
  if (trimmed === '') return 'required';
  return [...trimmed].length > PATTERN_MAX ? 'long' : null;
}

/* ---- the form of a meaning or a rule ---- */

export type FormKind = 'map' | 'rule';

/** What either form holds: the first four are the same for both; a meaning has a field and an option, a rule a source. */
export interface Values {
  urlName: string;
  match: RuleMatch;
  pattern: string;
  caseSensitive: boolean;
  /** '' until a field is chosen */
  fieldId: string;
  optionId: string;
  category: Category | '';
}

export const emptyValues = (kind: FormKind): Values => ({
  urlName: '',
  match: kind === 'map' ? 'starts_with' : 'exact',
  pattern: '',
  caseSensitive: false,
  fieldId: '',
  optionId: '',
  category: '',
});

/** The values of a saved meaning or rule (the API's field names to the form's). */
export const valuesOf = (r: {
  url_name: string;
  match: RuleMatch;
  pattern: string | null;
  case_sensitive: boolean;
  field_id?: string;
  option_id?: string;
  category?: Category;
}): Values => ({
  urlName: r.url_name,
  match: r.match,
  pattern: r.pattern ?? '',
  caseSensitive: r.case_sensitive,
  fieldId: r.field_id ?? '',
  optionId: r.option_id ?? '',
  category: r.category ?? '',
});

/** The checks a form makes before it sends: by server field name, with a short code for the words. */
export function check(kind: FormKind, v: Values, clickId = false): Record<string, string> {
  const out: Record<string, string> = {};
  if (v.urlName === '') out.url_name = 'required';
  // a click id can only be asked "is it there" (the server refuses anything else)
  if (clickId && v.match !== 'present') out.match = 'present_only';
  const p = v.match === 'present' ? null : patternProblem(v.pattern);
  if (p) out.pattern = p;
  if (kind === 'rule') {
    if (v.category === '') out.category = 'required';
  } else if (v.fieldId === '') out.field_id = 'required';
  else if (v.optionId === '') out.option_id = 'required';
  return out;
}

/** The text a pattern has when sent: `null` exactly when the match is "is there". */
const sentPattern = (v: Values): string | null => (v.match === 'present' ? null : v.pattern.trim());

/** Only what the person changed since the version they started from; null when nothing changed. */
export function patchOf(
  kind: FormKind,
  next: Values,
  base: Values,
): Record<string, string | boolean | null> | null {
  const patch: Record<string, string | boolean | null> = {};
  if (next.urlName !== base.urlName) patch.url_name = next.urlName;
  if (next.match !== base.match) patch.match = next.match;
  if (sentPattern(next) !== sentPattern(base)) patch.pattern = sentPattern(next);
  if (next.caseSensitive !== base.caseSensitive) patch.case_sensitive = next.caseSensitive;
  if (kind === 'rule') {
    if (next.category !== base.category) patch.category = next.category;
  } else {
    if (next.fieldId !== base.fieldId) patch.field_id = next.fieldId;
    if (next.optionId !== base.optionId) patch.option_id = next.optionId;
  }
  return Object.keys(patch).length === 0 ? null : patch;
}

/**
 * After "Reload" (a 412: somebody saved first): what the person typed stays, and a field they did not touch takes the newest
 * value. `base` is the version they started from, `latest` the one just read. A field and its option go together: a new field
 * clears the option, so the typed (empty) option is kept with it.
 */
export function mergeReloaded(typed: Values, base: Values, latest: Values): Values {
  const pick = <K extends keyof Values>(key: K): Values[K] => {
    const same =
      typeof base[key] === 'string'
        ? String(typed[key]).trim() === String(base[key]).trim()
        : typed[key] === base[key];
    return same ? latest[key] : typed[key];
  };
  const fieldId = pick('fieldId');
  // an option belongs to its field: when the field took the colleague's new one, the option comes with it, even if an option
  // of the old field was typed (it would not fit the new field)
  const fieldFromLatest = typed.fieldId === base.fieldId && latest.fieldId !== base.fieldId;
  const optionId = fieldFromLatest ? latest.optionId : pick('optionId');
  return {
    urlName: pick('urlName'),
    match: pick('match'),
    pattern: pick('pattern'),
    caseSensitive: pick('caseSensitive'),
    fieldId,
    optionId,
    category: pick('category'),
  };
}
