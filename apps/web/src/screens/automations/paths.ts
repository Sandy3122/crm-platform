// The text of a path in the automation builder (M16-08d, plan 5.2): `{{lead.utm_params.gclid}}`. The definition holds it with
// its braces in the param `path` beside `from: 'path'` (the server reads it with the same shape: one pair of braces, no space,
// no control character, at most 200 characters, lower case). A path is a plain lookup of a value of the record (no formula,
// no script), so one `{{...}}` is the whole value: text around it is not a path. Pure functions, no React, no network, no
// i18n (the words are in words.ts).
//
// The braces are built from parts (`OPEN`, `CLOSE`): the production build refuses a string that looks like an ICU argument
// outside a message, and a path shown on the screen is not a message.

/** The two braces that open and close a path, built from parts. */
export const OPEN = '{'.repeat(2);
export const CLOSE = '}'.repeat(2);

/** The longest path a step may hold, braces included (the server's `LEAD_PATH_MAX`). */
export const PATH_MAX = 200;
/** What the inside of a path may be: no brace, no space, no control character (the server's shape). */
const INNER = /^[^{}\s\p{Cc}]+$/u;

/** The inside of a path (`lead.utm_params.gclid`), as a step holds it between the braces. */
export function isPath(path: string): boolean {
  return INNER.test(path) && [...path].length + OPEN.length + CLOSE.length <= PATH_MAX;
}

/** The path as the screen shows it and as the definition holds it: with its braces, in lower case. */
export const pathToText = (path: string): string => `${OPEN}${path.toLowerCase()}${CLOSE}`;

export type PathReadError =
  /** nothing was typed */
  | 'empty'
  /** `{{` was opened and not closed */
  | 'unclosed'
  /** text before or after the braces, or more than one pair: a path is the whole value */
  | 'extra_text'
  /** the inside is not a path (a space, a capital letter, one part only) */
  | 'not_a_path';

export type PathReading = { ok: true; path: string } | { ok: false; reason: PathReadError };

/**
 * What a person typed, read as a path: `{{lead.utm_params.gclid}}` (spaces inside the braces are allowed) or the bare
 * path. Anything else says why it is not one, so the field can show the reason.
 */
export function textToPath(text: string): PathReading {
  const t = text.trim();
  if (t.length === 0) return { ok: false, reason: 'empty' };
  if (!t.includes(OPEN) && !t.includes(CLOSE)) {
    return isPath(t.toLowerCase())
      ? { ok: true, path: t.toLowerCase() }
      : { ok: false, reason: 'not_a_path' };
  }
  if (!t.startsWith(OPEN)) return { ok: false, reason: 'extra_text' };
  if (!t.endsWith(CLOSE)) return { ok: false, reason: t.includes(CLOSE) ? 'extra_text' : 'unclosed' };
  const inner = t.slice(2, -2);
  if (inner.includes(OPEN) || inner.includes(CLOSE)) return { ok: false, reason: 'extra_text' };
  const path = inner.trim().toLowerCase();
  return isPath(path) ? { ok: true, path } : { ok: false, reason: 'not_a_path' };
}

/**
 * Which mode a typed text belongs to: a complete `{{path}}` means "use a value from the record", anything else is a typed
 * value. The bare form is read as a path only in path mode (a typed value may well look like `a.b`).
 */
export function modeOfTyped(text: string): { mode: 'path'; path: string } | { mode: 'value' } {
  const t = text.trim();
  if (!t.startsWith(OPEN)) return { mode: 'value' };
  const read = textToPath(t);
  return read.ok ? { mode: 'path', path: read.path } : { mode: 'value' };
}

/**
 * The path being typed at the caret, for the picker that opens on `{{`: where the braces start and what follows them up to
 * the caret. Null when the caret is not inside an open `{{`.
 */
export function openPathQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf(OPEN);
  if (start < 0) return null;
  const inside = before.slice(start + 2);
  if (inside.includes(CLOSE)) return null;
  return { start, query: inside.trim() };
}

/** What a step holds for a typed text: the path with its braces, or null when the text is not one path. */
export function storedPath(text: string): string | null {
  const read = textToPath(text);
  return read.ok ? pathToText(read.path) : null;
}

/** The text with the open `{{...` at the caret replaced by the chosen path (as the list gives it, braces included). */
export function insertPath(text: string, caret: number, stored: string): { text: string; caret: number } {
  const open = openPathQuery(text, caret);
  const start = open ? open.start : caret;
  const after = text.slice(caret);
  // an existing closing pair right after the caret belongs to the same path
  const rest = open && after.startsWith(CLOSE) ? after.slice(CLOSE.length) : after;
  const inserted = stored;
  return { text: text.slice(0, start) + inserted + rest, caret: start + inserted.length };
}

/** One value of the record a step may copy, as `GET /v1/workflow-action-fields` lists it. */
export interface PathEntry {
  /** as a step holds it, braces included */
  path: string;
  label: string;
  group: string;
  type: string;
}

const fold = (s: string): string => s.normalize('NFKC').toLocaleLowerCase();

/** The paths that match a search, kept in the order and the groups the catalogue gives. Empty search: every path. */
export function groupPaths(
  paths: readonly PathEntry[],
  query: string,
): { group: string; paths: PathEntry[] }[] {
  const q = fold(query.trim());
  const out: { group: string; paths: PathEntry[] }[] = [];
  for (const p of paths) {
    if (q !== '' && !fold(`${p.label} ${p.path} ${p.group}`).includes(q)) continue;
    const last = out.find((g) => g.group === p.group);
    if (last) last.paths.push(p);
    else out.push({ group: p.group, paths: [p] });
  }
  return out;
}

/** Whether the catalogue lists the path. An unknown one is only a warning: the step is skipped when the value is empty. */
export const isKnownPath = (stored: string, paths: readonly PathEntry[]): boolean =>
  paths.some((p) => p.path === stored);
