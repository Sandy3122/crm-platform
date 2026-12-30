// The pure rules of the page "WhatsApp > Website tracking" (M15-S7-5, PADR-105), without React or words so they run in plain
// node (website-tracking.test.ts). They mirror what the server checks (src/platform/inbound/site-id-pattern.ts, websites.ts) so a
// person is told before a send; the server still decides. Nothing here holds a visitor's value: a pattern, a storage name and
// the business's own WhatsApp numbers are settings, never what a visitor typed.
import type { components } from '@/api/schema.gen';

type S = components['schemas'];
export type Whatsapp = S['TrackingWebsiteWhatsapp'];
export type WhatsappWrite = S['TrackingWebsiteWhatsappWrite'];
export type WaMode = Whatsapp['mode'];
export type SiteIdSource = S['TrackingSiteIdPlace']['source'];
export type PatternProblem = NonNullable<S['TrackingPatternChecked']['problem']>;

/** The order the page offers them: the easy one first, the one for developers last. */
export const MODES: readonly WaMode[] = ['auto', 'site_id', 'marked'];
export const SOURCES: readonly SiteIdSource[] = ['local_storage', 'session_storage', 'cookie', 'global'];
/** every problem code the pattern check can answer (the words map in website-tracking-words.ts covers each) */
export const PATTERN_PROBLEMS: readonly PatternProblem[] = [
  'empty',
  'too_long',
  'not_allowed',
  'bad_set',
  'bad_count',
  'too_many_parts',
  'parts_not_apart',
  'too_short',
  'too_wide',
];

export const NUMBERS_MAX = 10;
export const NAME_MAX = 100;
export const PATTERN_MAX = 200;
export const SAMPLE_MAX = 4096;
/** Below this many signs a pattern's ids are "short" (a warning). Kept equal to `SITE_ID_SHORT_BELOW` of site-id-pattern.ts. */
export const SITE_ID_SHORT_BELOW = 8;

/**
 * Patterns offered by name. Kept equal to `SITE_ID_PRESETS` in src/platform/inbound/site-id-pattern.ts (the web app never
 * imports the server; website-tracking.test.ts reads that file and compares).
 */
export const PRESETS: readonly { readonly id: 'v_two_parts' | 'uuid'; readonly pattern: string }[] = [
  { id: 'v_two_parts', pattern: /* not-a-message */ '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b' },
  {
    id: 'uuid',
    pattern: /* not-a-message */ '\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b',
  },
];
export type PresetChoice = (typeof PRESETS)[number]['id'] | 'custom';

/** The preset a pattern is, or `custom`. */
export function presetOf(pattern: string): PresetChoice {
  return PRESETS.find((p) => p.pattern === pattern)?.id ?? 'custom';
}

/* ---- the form ---- */

export interface WaValues {
  mode: WaMode;
  /** the business's numbers, one to a line, as typed */
  numbers: string;
  source: SiteIdSource;
  name: string;
  pattern: string;
}

export const EMPTY_VALUES: WaValues = {
  mode: 'marked',
  numbers: '',
  source: 'local_storage',
  name: '',
  pattern: PRESETS[0]?.pattern ?? '',
};

export function valuesOf(w: Whatsapp): WaValues {
  return {
    mode: w.mode,
    numbers: w.numbers.join('\n'),
    source: w.site_id?.source ?? EMPTY_VALUES.source,
    name: w.site_id?.name ?? '',
    pattern: w.site_id?.pattern ?? EMPTY_VALUES.pattern,
  };
}

/** A WhatsApp number as WhatsApp takes it: digits only, with the country code, 7 to 15 digits. */
const NUMBER = /^[1-9][0-9]{6,14}$/;

export interface Numbers {
  numbers: string[];
  /** lines that are not a number (shown back to the person, so they can fix them) */
  bad: string[];
}

/**
 * The numbers of a text: one to a line (or separated by commas). A leading `+`, spaces, dashes, dots and brackets are
 * ignored, so "+971 50 123 4567" is read as 971501234567. Blanks and repeats drop out.
 */
export function parseNumbers(text: string): Numbers {
  const seen = new Set<string>();
  const bad: string[] = [];
  for (const raw of text.split(/[\n,;]+/)) {
    const line = raw.trim();
    if (line === '') continue;
    const digits = line.replace(/^\+/, '').replace(/[\s\-.()]/g, '');
    if (NUMBER.test(digits)) seen.add(digits);
    else bad.push(line);
  }
  return { numbers: [...seen], bad };
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const GLOBAL_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,4}$/;
const NO_GLOBAL_PART = new Set(['__proto__', 'prototype', 'constructor']);

export type NameCheck = 'ok' | 'required' | 'too_long' | 'format';

/** Whether `name` is a place of that kind the script may read (the server's `isSiteIdName`). */
export function checkName(source: SiteIdSource, text: string): NameCheck {
  if (text === '') return 'required';
  if (text.length > NAME_MAX) return 'too_long';
  switch (source) {
    case 'local_storage':
    case 'session_storage':
      return !CONTROL.test(text) && text.trim() === text ? 'ok' : 'format';
    case 'cookie':
      return COOKIE_NAME.test(text) ? 'ok' : 'format';
    default:
      return GLOBAL_PATH.test(text) && !text.split('.').some((p) => NO_GLOBAL_PART.has(p)) ? 'ok' : 'format';
  }
}

export type WaProblem =
  | { field: 'numbers'; kind: 'bad'; value: string }
  | { field: 'numbers'; kind: 'many' }
  | { field: 'name'; kind: Exclude<NameCheck, 'ok'> }
  | { field: 'pattern'; kind: 'required' | 'too_long' };

/**
 * What is wrong before a send. The numbers are always checked. The place of the id (name and pattern) is checked only in the
 * mode that uses it: the other modes keep it as it is, so a half-typed id place does not stop a save.
 */
export function checkValues(v: WaValues): WaProblem[] {
  const out: WaProblem[] = [];
  const { numbers, bad } = parseNumbers(v.numbers);
  const firstBad = bad[0];
  if (firstBad !== undefined) out.push({ field: 'numbers', kind: 'bad', value: firstBad });
  else if (numbers.length > NUMBERS_MAX) out.push({ field: 'numbers', kind: 'many' });
  if (v.mode === 'site_id') {
    const name = checkName(v.source, v.name);
    if (name !== 'ok') out.push({ field: 'name', kind: name });
    if (v.pattern.trim() === '') out.push({ field: 'pattern', kind: 'required' });
    else if (v.pattern.length > PATTERN_MAX) out.push({ field: 'pattern', kind: 'too_long' });
  }
  return out;
}

const samePlace = (a: WaValues, b: WaValues): boolean =>
  a.source === b.source && a.name === b.name && a.pattern === b.pattern;

/**
 * The change to send: only what the person changed. The place of the id goes whole (source, name, pattern) when any of its
 * three changed and a name is set; with the name empty and another mode it is left out. Null: nothing changed.
 */
export function patchOf(v: WaValues, base: WaValues): WhatsappWrite | null {
  const patch: WhatsappWrite = {};
  if (v.mode !== base.mode) patch.mode = v.mode;
  const was = parseNumbers(base.numbers).numbers;
  const now = parseNumbers(v.numbers).numbers;
  if (was.join(',') !== now.join(',')) patch.numbers = now;
  if (!samePlace(v, base) && (v.mode === 'site_id' || v.name !== '')) {
    patch.site_id = { source: v.source, name: v.name, pattern: v.pattern.trim() };
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/** After a 412 the person's own typing stays; a field they did not touch takes the newest value. */
export function mergeReloaded(typed: WaValues, base: WaValues, fresh: WaValues): WaValues {
  const pick = <K extends keyof WaValues>(k: K): WaValues[K] => (typed[k] === base[k] ? fresh[k] : typed[k]);
  return {
    mode: pick('mode'),
    numbers: pick('numbers'),
    source: pick('source'),
    name: pick('name'),
    pattern: pick('pattern'),
  };
}

/**
 * The field of the form a server field name belongs to (`whatsapp/site_id/name` is the `name` field), else null. The mode and the
 * source are choices that cannot be typed wrong: a refusal of them has no field to sit under and goes to the form message.
 */
export function placeField(serverField: string): string | null {
  const f = serverField.replace(/[./]/g, '/');
  if (f === 'whatsapp/numbers') return 'numbers';
  if (f === 'whatsapp/site_id/name' || f === 'whatsapp/site_id') return 'name';
  if (f === 'whatsapp/site_id/pattern') return 'pattern';
  return null;
}

/** The test link: the website's own address with a name the chat will carry. Nothing personal in it. */
export const testLink = (origin: string): string => `${origin.replace(/\/+$/, '')}/?utm_source=crm_test`;

/** Where each choice of the id's place is told apart on the page. */
export const nameExample = (source: SiteIdSource): string =>
  source === 'cookie' ? '_site_vid' : source === 'global' ? 'myTracker.visitorId' : 'visitor_id';

/** What the live check says about one moment: never seen, or seen. */
export const seen = (iso: string | null | undefined): boolean => typeof iso === 'string' && iso !== '';

/** The page's address parameter holding the chosen website: an id and nothing else. */
export const WEBSITE_PARAM = 'website';
export const TRACKING_PATH = '/integrations/website-tracking';
export const WHATSAPP_PATH = '/integrations/whatsapp';
