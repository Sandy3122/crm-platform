// The text of a path in the automation builder (M16-08d, plan 5.2): `{{lead.utm_params.gclid}}` on the screen and the bare
// path `lead.utm_params.gclid` in the definition. The braces exist only for the person typing; the API keeps `from: 'path'`
// and the bare path. A path is a plain lookup of a value of the record (no formula, no script), so one `{{...}}` is the
// whole value: text around it is not a path. Pure functions, no React, no network, no i18n (the words are in words.ts).

/** One part of a path: lower case, digits and underscores, starting with a letter. */
const SEGMENT = /^[a-z][a-z0-9_]*$/;
/** The longest path the builder takes (the same size the server gives a fact reference). */
export const PATH_MAX = 160;
/** The most parts one path may have (`lead.first_utm_params.utm_source` has three). */
export const PATH_SEGMENTS_MAX = 6;

/** A path as the definition holds it: at least two parts, joined by dots. */
export function isPath(path: string): boolean {
  if (path.length === 0 || path.length > PATH_MAX) return false;
  const parts = path.split('.');
  return parts.length >= 2 && parts.length <= PATH_SEGMENTS_MAX && parts.every((p) => SEGMENT.test(p));
}

/** The path as the screen shows it. */
export const pathToText = (path: string): string => `{{${path}}}`;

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
  if (!t.includes('{{') && !t.includes('}}')) {
    return isPath(t) ? { ok: true, path: t } : { ok: false, reason: 'not_a_path' };
  }
  if (!t.startsWith('{{')) return { ok: false, reason: 'extra_text' };
  if (!t.endsWith('}}')) return { ok: false, reason: t.includes('}}') ? 'extra_text' : 'unclosed' };
  const inner = t.slice(2, -2);
  if (inner.includes('{{') || inner.includes('}}')) return { ok: false, reason: 'extra_text' };
  const path = inner.trim();
  return isPath(path) ? { ok: true, path } : { ok: false, reason: 'not_a_path' };
}

/**
 * Which mode a typed text belongs to: a complete `{{path}}` means "use a value from the record", anything else is a typed
 * value. The bare form is read as a path only in path mode (a typed value may well look like `a.b`).
 */
export function modeOfTyped(text: string): { mode: 'path'; path: string } | { mode: 'value' } {
  const t = text.trim();
  if (!t.startsWith('{{')) return { mode: 'value' };
  const read = textToPath(t);
  return read.ok ? { mode: 'path', path: read.path } : { mode: 'value' };
}

/**
 * The path being typed at the caret, for the picker that opens on `{{`: where the braces start and what follows them up to
 * the caret. Null when the caret is not inside an open `{{`.
 */
export function openPathQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf('{{');
  if (start < 0) return null;
  const inside = before.slice(start + 2);
  if (inside.includes('}}')) return null;
  return { start, query: inside.trim() };
}

/** The text with the open `{{...` at the caret replaced by the chosen path, and where the caret goes. */
export function insertPath(text: string, caret: number, path: string): { text: string; caret: number } {
  const open = openPathQuery(text, caret);
  const start = open ? open.start : caret;
  const after = text.slice(caret);
  // an existing closing pair right after the caret belongs to the same path
  const rest = open && after.startsWith('}}') ? after.slice(2) : after;
  const inserted = pathToText(path);
  return { text: text.slice(0, start) + inserted + rest, caret: start + inserted.length };
}

/** One value of the record a step may copy, as the catalogue lists it. */
export interface PathEntry {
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
export const isKnownPath = (path: string, paths: readonly PathEntry[]): boolean =>
  paths.some((p) => p.path === path);
