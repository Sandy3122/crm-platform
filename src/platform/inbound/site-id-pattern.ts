// The pattern of a website's own visitor id (M15-S7, PADR-105 decision 4). A business whose website already puts its own
// visitor id in the WhatsApp message (another tracker runs beside ours) writes the shape of that id once, per website. The
// worker then looks for it in EVERY incoming message, so the pattern may never be able to run long: this is a small language,
// not a full regular expression, checked and compiled here, in one place (the settings write, the public settings answer, the
// "test this pattern" route and the inbox all use it).
//
// What a pattern may hold. Every sign it can match is one of `A-Z a-z 0-9 . _ : -`, the signs the database and the visit
// reader accept in a stored id (current.sql: `site_visitor_id ~ '^[A-Za-z0-9._:-]{6,100}$'`):
//   * plain signs: letters, digits, `_`, `-` and `:`; and `\.` for a dot (`\-` `\_` `\:` also mean themselves);
//   * `\b` (a word boundary), `\d` (a digit), `\w` (a letter, digit or `_`);
//   * a set `[...]` of those signs, ranges of the same kind (`a-z`, `A-Z`, `0-9`), `\d` and `\w`; never `[^...]`;
//   * after a sign or a set: a count `{m}`, `{m,n}`, `{m,}` or `?`, with n at most 64 (`{m,}` means `{m,64}`).
// Never: any other sign (`/ @ = # % ~ , ; ! & ' " < >` and the rest), groups, `|`, `*`, `+`, an unescaped `.`, `^`, `$`, back
// references, look-arounds, flags, spaces or control signs.
// Bounds: at most 200 characters, 32 parts, 8 parts with a count that varies; a match is 6 to 100 signs long.
//
// Why it cannot run long: a regular expression backtracks badly when a part of varying length can give back signs that the
// parts after it take (`[a-z]{1,64}[a-z]{1,64}`, or `a{1,6}[ab]{5}b` repeated). Here every varying part that has another
// varying part after it must be followed directly (`\b` aside) by a FIXED part that shares no sign with it, as the `_` in
// `\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\b`. That varying run can then only end where its signs end, so from one start it has at most
// one length that lets the match go on: the work per start is bounded by the sum of the counts (at most 100), and the inbox
// reads at most 4,096 characters of a message. The last varying part may be followed by anything: it backtracks at most its
// own count. No dependency is needed (a native RE2 module was weighed and left out).
//
// Nothing here logs: a sample message and a found id are personal.

/** The most characters a pattern may have. */
export const SITE_ID_PATTERN_MAX = 200;
/** A website visitor id is this long at least, and at most SITE_ID_MAX. */
export const SITE_ID_MIN = 6;
export const SITE_ID_MAX = 100;
/** The most a count may allow (`{m,}` is `{m,64}`). */
const COUNT_MAX = 64;
const PARTS_MAX = 32;
const VARYING_MAX = 8;
/** How much of a message the inbox reads for an id (WhatsApp texts are at most 4,096 characters). */
export const SITE_ID_TEXT_MAX = 4096;
/** The most candidates taken from one message (as the codes, TAP_CODES_PER_MESSAGE). */
export const SITE_ID_CANDIDATES_MAX = 3;

/** Patterns offered by name on the settings page; the business may also write its own. */
export const SITE_ID_PRESETS: readonly { readonly id: string; readonly pattern: string }[] = [
  // "v_" + a time in base 36 + "_" + up to 9 signs of base 36, lower case (the shape of the first customer's tracker)
  { id: 'v_two_parts', pattern: '\\bv_[0-9a-z]{6,}_[0-9a-z]{1,9}\\b' },
  { id: 'uuid', pattern: '\\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\b' },
];

/** Why a pattern was refused: a code, never the pattern. */
export type SiteIdPatternProblem =
  | 'empty'
  | 'too_long'
  | 'not_allowed'
  | 'bad_set'
  | 'bad_count'
  | 'too_many_parts'
  | 'parts_not_apart'
  | 'too_short'
  | 'too_wide';

/**
 * Review L6 (audit L1): a pattern that is allowed but weak, shown as a warning on the setup page (never a refusal; the owner's rule
 * is to warn). `short_ids`: it accepts ids of fewer than 8 signs, which a stranger can guess. `digits_only`: it accepts an id of
 * digits alone, so a phone number or an order number in a message may be taken for one.
 */
export type SiteIdPatternWarning = 'short_ids' | 'digits_only';
/** fewer signs than this: `short_ids` */
export const SITE_ID_SHORT_BELOW = 8;

export interface CompiledSiteIdPattern {
  /** the expression as JavaScript reads it (counts closed, signs escaped); what the script receives */
  readonly source: string;
  readonly minLength: number;
  readonly maxLength: number;
  /** what the setup page warns about (empty for both presets) */
  readonly warnings: readonly SiteIdPatternWarning[];
}

export type SiteIdPatternResult =
  | { readonly ok: true; readonly compiled: CompiledSiteIdPattern }
  | { readonly ok: false; readonly problem: SiteIdPatternProblem };

/** Plain signs that may be written as they are. */
const PLAIN = /^[A-Za-z0-9_\-:]$/;
/** Signs that may be written with a backslash and then mean themselves (`\.` is the only way to write a dot). */
const ESCAPABLE = new Set(['.', '-', '_', ':']);
/** Every sign a pattern may match: the signs of a stored id (the database check and the visit reader). */
const ID_SIGN = /^[A-Za-z0-9._:-]$/;

type Part =
  | { kind: 'boundary' }
  | { kind: 'set'; signs: Set<string>; source: string; min: number; max: number };

const range = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => String.fromCharCode(from + i));
const DIGITS = range(48, 57);
const WORD = [...DIGITS, ...range(65, 90), ...range(97, 122), '_'];
const kindOf = (c: string): 'digit' | 'upper' | 'lower' | undefined =>
  /[0-9]/.test(c) ? 'digit' : /[A-Z]/.test(c) ? 'upper' : /[a-z]/.test(c) ? 'lower' : undefined;
/** A sign written so that JavaScript reads it as itself, with or without the `u` flag (only syntax signs get a backslash). */
const SYNTAX = new Set(['^', '$', '\\', '.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '/']);
const asSign = (c: string, inSet = false): string => (SYNTAX.has(c) || (inSet && c === '-') ? `\\${c}` : c);

class Refused extends Error {
  readonly problem: SiteIdPatternProblem;
  constructor(problem: SiteIdPatternProblem) {
    super(problem);
    this.problem = problem;
  }
}
const no = (p: SiteIdPatternProblem): never => {
  throw new Refused(p);
};

/** The set `[...]` starting at `i` (after the `[`): its signs, its source and where it ends. */
function readSet(text: string, i: number): { signs: Set<string>; source: string; next: number } {
  const signs = new Set<string>();
  const out: string[] = [];
  if (text[i] === '^') no('bad_set');
  let j = i;
  while (j < text.length && text[j] !== ']') {
    let c = text[j] as string;
    if (c === '\\') {
      const e = text[j + 1];
      if (e === 'd' || e === 'w') {
        for (const s of e === 'd' ? DIGITS : WORD) signs.add(s);
        out.push(`\\${e}`);
        j += 2;
        continue;
      }
      if (e === undefined || !ESCAPABLE.has(e)) no('bad_set');
      c = e as string;
      j += 2;
    } else {
      if (!PLAIN.test(c)) no('bad_set');
      j += 1;
    }
    // a range a-z, A-Z or 0-9 of one kind, in order
    if (text[j] === '-' && text[j + 1] !== undefined && text[j + 1] !== ']') {
      const to = text[j + 1] as string;
      const k = kindOf(c);
      if (!k || kindOf(to) !== k || to < c) no('bad_set');
      for (const s of range(c.charCodeAt(0), to.charCodeAt(0))) signs.add(s);
      out.push(`${c}-${to}`);
      j += 2;
      continue;
    }
    signs.add(c);
    out.push(asSign(c, true));
  }
  if (j >= text.length || signs.size === 0) no('bad_set');
  // a guard: what the set may match never leaves the signs of a stored id
  for (const sign of signs) if (!ID_SIGN.test(sign)) no('bad_set');
  return { signs, source: `[${out.join('')}]`, next: j + 1 };
}

/** A count after a part, if there is one: `{m}`, `{m,n}`, `{m,}` or `?`. */
function readCount(text: string, i: number): { min: number; max: number; next: number } {
  if (text[i] === '?') return { min: 0, max: 1, next: i + 1 };
  if (text[i] !== '{') return { min: 1, max: 1, next: i };
  const m = /^\{(\d{1,2})(?:(,)(\d{1,2})?)?\}/.exec(text.slice(i));
  if (!m) return no('bad_count');
  const min = Number(m[1]);
  const max = m[2] === undefined ? min : m[3] === undefined ? COUNT_MAX : Number(m[3]);
  if (min > COUNT_MAX || max > COUNT_MAX || max < min || max === 0) no('bad_count');
  return { min, max, next: i + m[0].length };
}

function parse(text: string): Part[] {
  const parts: Part[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    let signs: Set<string>;
    let source: string;
    if (c === '\\') {
      const e = text[i + 1];
      if (e === 'b') {
        parts.push({ kind: 'boundary' });
        i += 2;
        continue;
      }
      if (e === 'd' || e === 'w') {
        signs = new Set(e === 'd' ? DIGITS : WORD);
        source = `\\${e}`;
      } else if (e !== undefined && ESCAPABLE.has(e)) {
        signs = new Set([e]);
        source = asSign(e);
      } else {
        return no('not_allowed');
      }
      i += 2;
    } else if (c === '[') {
      const s = readSet(text, i + 1);
      signs = s.signs;
      source = s.source;
      i = s.next;
    } else if (PLAIN.test(c)) {
      signs = new Set([c]);
      source = asSign(c);
      i += 1;
    } else {
      return no('not_allowed');
    }
    const n = readCount(text, i);
    i = n.next;
    if (n.min !== n.max || n.min !== 1) source += n.min === n.max ? `{${n.min}}` : `{${n.min},${n.max}}`;
    parts.push({ kind: 'set', signs, source, min: n.min, max: n.max });
    if (parts.length > PARTS_MAX) no('too_many_parts');
  }
  return parts;
}

const disjoint = (a: Set<string>, b: Set<string>): boolean => {
  for (const s of a) if (b.has(s)) return false;
  return true;
};

/**
 * Every varying part that has another varying part after it is followed directly (`\b` skipped) by a fixed part that shares
 * no sign with it, so the varying run can only end where its own signs end (one length per start).
 */
function apart(parts: Part[]): boolean {
  const sets = parts.filter((p): p is Extract<Part, { kind: 'set' }> => p.kind === 'set');
  const varying = (p: Extract<Part, { kind: 'set' }>) => p.min !== p.max;
  for (let i = 0; i < sets.length; i++) {
    const p = sets[i] as Extract<Part, { kind: 'set' }>;
    if (!varying(p) || !sets.slice(i + 1).some(varying)) continue;
    const next = sets[i + 1];
    if (!next || varying(next) || !disjoint(next.signs, p.signs)) return false;
  }
  return true;
}

/** Checks and compiles a pattern. Never throws; a refusal names a code only. */
export function compileSiteIdPattern(text: unknown): SiteIdPatternResult {
  try {
    if (typeof text !== 'string' || text.length === 0) return { ok: false, problem: 'empty' };
    if (text.length > SITE_ID_PATTERN_MAX) return { ok: false, problem: 'too_long' };
    const parts = parse(text);
    const sets = parts.filter((p): p is Extract<Part, { kind: 'set' }> => p.kind === 'set');
    if (sets.length === 0) return { ok: false, problem: 'not_allowed' };
    if (sets.filter((p) => p.min !== p.max).length > VARYING_MAX)
      return { ok: false, problem: 'too_many_parts' };
    if (!apart(parts)) return { ok: false, problem: 'parts_not_apart' };
    const minLength = sets.reduce((n, p) => n + p.min, 0);
    const maxLength = sets.reduce((n, p) => n + p.max, 0);
    if (maxLength < SITE_ID_MIN || minLength < SITE_ID_MIN) return { ok: false, problem: 'too_short' };
    if (maxLength > SITE_ID_MAX) return { ok: false, problem: 'too_wide' };
    const source = parts.map((p) => (p.kind === 'boundary' ? '\\b' : p.source)).join('');
    // the compiled form must be one JavaScript reads the same way (a guard: the parser above only writes such forms)
    new RegExp(source, 'u');
    const warnings: SiteIdPatternWarning[] = [];
    if (minLength < SITE_ID_SHORT_BELOW) warnings.push('short_ids');
    // every part can be a digit: some id of this pattern is digits alone
    if (sets.every((p) => [...p.signs].some((ch) => ch >= '0' && ch <= '9'))) warnings.push('digits_only');
    return { ok: true, compiled: { source, minLength, maxLength, warnings } };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, problem: e.problem };
    return { ok: false, problem: 'not_allowed' };
  }
}

/** Whether a value read from the browser (or sent to the public route) is exactly one id of this pattern. */
export function isSiteId(c: CompiledSiteIdPattern, value: unknown): value is string {
  if (typeof value !== 'string' || value.length < SITE_ID_MIN || value.length > SITE_ID_MAX) return false;
  return new RegExp(`^(?:${c.source})$`, 'u').test(value);
}

/**
 * The ids of this pattern in a message, in the order the inbox tries them: the one the text starts with (after spaces), then
 * the one it ends with, then the others in order; each once, at most three. Only the first 4,096 characters are read. Never
 * throws.
 */
export function siteIdsIn(c: CompiledSiteIdPattern, text: string | null | undefined): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  try {
    const read = text.slice(0, SITE_ID_TEXT_MAX);
    const startAt = read.length - read.trimStart().length;
    const endAt = read.trimEnd().length;
    const found: { value: string; at: number }[] = [];
    for (const m of read.matchAll(new RegExp(c.source, 'gu'))) {
      if (m[0].length >= SITE_ID_MIN && m[0].length <= SITE_ID_MAX)
        found.push({ value: m[0], at: m.index ?? 0 });
      if (found.length >= 50) break;
    }
    const first = found.find((f) => f.at === startAt);
    const last = found.find((f) => f.at + f.value.length === endAt);
    const out: string[] = [];
    for (const f of [first, last, ...found]) {
      if (f && !out.includes(f.value)) out.push(f.value);
      if (out.length >= SITE_ID_CANDIDATES_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}

// ---- where the script reads the id -----------------------------------------------------------------------------------

export type SiteIdSource = 'local_storage' | 'session_storage' | 'cookie' | 'global';
export const SITE_ID_SOURCES: readonly SiteIdSource[] = [
  'local_storage',
  'session_storage',
  'cookie',
  'global',
];
export const SITE_ID_NAME_MAX = 100;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** a cookie name: an RFC 6265 token */
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
/** a page variable: up to five names joined by dots */
const GLOBAL_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,4}$/;
const NO_GLOBAL_PART = new Set(['__proto__', 'prototype', 'constructor']);
/** The page's own objects: a business's tracker is never one of them, and reading through them reaches far more */
const NO_GLOBAL_START = new Set([
  'window',
  'self',
  'globalThis',
  'top',
  'parent',
  'opener',
  'frames',
  'document',
  'location',
  'history',
  'navigator',
  'localStorage',
  'sessionStorage',
]);

/** Whether `name` is a place of that kind the script may read. */
export function isSiteIdName(source: unknown, name: unknown): boolean {
  if (typeof name !== 'string' || name.length < 1 || name.length > SITE_ID_NAME_MAX) return false;
  switch (source) {
    case 'local_storage':
    case 'session_storage':
      return !CONTROL.test(name) && name.trim() === name;
    case 'cookie':
      return COOKIE_NAME.test(name);
    case 'global':
      return (
        GLOBAL_PATH.test(name) &&
        !name.split('.').some((p) => NO_GLOBAL_PART.has(p)) &&
        !NO_GLOBAL_START.has(name.split('.')[0] as string)
      );
    default:
      return false;
  }
}

// ---- the business's WhatsApp numbers ---------------------------------------------------------------------------------

export const WHATSAPP_NUMBERS_MAX = 10;
/** A number as WhatsApp addresses take it: digits only, with the country code, 7 to 15 digits. */
const WA_NUMBER = /^[1-9][0-9]{6,14}$/;
export const isWhatsappNumber = (v: unknown): v is string => typeof v === 'string' && WA_NUMBER.test(v);
