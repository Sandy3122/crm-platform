// Pure rules of the inbox notes, quick replies and attachments (M15-IX group B): what "@" and "/" mean in the message box, which
// mentions are still in the text, how notes and messages line up by time, which quick replies match, and whether a file can
// be sent at all. No React and no network here, so all of it runs in a plain unit test.

export interface Trigger {
  /** where the trigger character is in the text */
  start: number;
  /** what was typed after it, up to the caret */
  query: string;
}

const SPACE = /\s/;

/**
 * "@" typed at the start of a word, with no space between it and the caret: the mention picker is open, `query` filters it.
 * An "@" inside an address (`a@b`) is not a trigger.
 */
export function mentionTrigger(value: string, caret: number): Trigger | null {
  for (let i = Math.min(caret, value.length) - 1; i >= 0; i--) {
    const c = value.charAt(i);
    if (SPACE.test(c)) return null;
    if (c === '@') {
      if (i > 0 && !SPACE.test(value.charAt(i - 1))) return null;
      return { start: i, query: value.slice(i + 1, caret) };
    }
  }
  return null;
}

/** "/" at the very start of the box, with no space before the caret: the quick-reply list is open, `query` filters it. */
export function slashTrigger(value: string, caret: number): Trigger | null {
  if (!value.startsWith('/')) return null;
  const query = value.slice(1, caret);
  return caret >= 1 && !SPACE.test(query) ? { start: 0, query } : null;
}

export interface Person {
  id: string;
  name: string;
}

/** The people whose name holds what was typed (case-insensitive), at most `max`. */
export function matchPeople(people: readonly Person[], query: string, max = 8): Person[] {
  const q = query.trim().toLocaleLowerCase();
  return people.filter((p) => p.name.toLocaleLowerCase().includes(q)).slice(0, max);
}

/** The mention ids still named in the text: a person whose `@name` was edited away is not mentioned any more. */
export function mentionIdsIn(text: string, picked: readonly Person[]): string[] {
  const ids = new Set<string>();
  for (const p of picked) if (text.includes(`@${p.name}`)) ids.add(p.id);
  return [...ids];
}

export interface Piece {
  text: string;
  mention: boolean;
}

/** A note's text cut into plain pieces and the `@name` pieces of the people it mentions (the longest name first). */
export function splitMentions(body: string, names: readonly string[]): Piece[] {
  const tokens = [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return [{ text: body, mention: false }];
  const out: Piece[] = [];
  let plain = '';
  for (let i = 0; i < body.length; ) {
    const hit = tokens.find((n) => body.startsWith(`@${n}`, i));
    if (!hit) {
      plain += body.charAt(i++);
      continue;
    }
    if (plain) out.push({ text: plain, mention: false });
    plain = '';
    out.push({ text: `@${hit}`, mention: true });
    i += hit.length + 1;
  }
  if (plain) out.push({ text: plain, mention: false });
  return out;
}

export interface Timed<K extends string, T> {
  kind: K;
  at: string;
  item: T;
}
export type Line<M, N> = Timed<'message', M> | Timed<'note', N>;

/**
 * Messages and notes in one list, oldest first. While earlier messages are still to be loaded, a note older than the oldest
 * message shown is left out (it would sit above messages that are not there yet); it appears with them.
 */
export function mergeTimeline<M, N>(
  messages: readonly { at: string; item: M }[],
  notes: readonly { at: string; item: N }[],
  hasEarlierMessages: boolean,
): Line<M, N>[] {
  const first = messages.length > 0 ? Date.parse(messages[0]?.at ?? '') : Number.NEGATIVE_INFINITY;
  const lines: Line<M, N>[] = [
    ...messages.map((m) => ({ kind: 'message' as const, at: m.at, item: m.item })),
    ...notes
      .filter((n) => !hasEarlierMessages || Date.parse(n.at) >= first)
      .map((n) => ({ kind: 'note' as const, at: n.at, item: n.item })),
  ];
  // a stable sort: at the same moment a message stays above a note
  return lines.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export interface QuickReplyLike {
  id: string;
  location_id: string | null;
  shortcut: string;
  body: string;
}

/** The quick replies for this chat's Location (or every Location) whose shortcut or text holds the query; shortcut matches first. */
export function filterQuickReplies<T extends QuickReplyLike>(
  list: readonly T[],
  query: string,
  locationId: string | null,
): T[] {
  const q = query.trim().replace(/^\//, '').toLocaleLowerCase();
  const mine = list.filter((r) => r.location_id === null || r.location_id === locationId);
  if (!q) return mine;
  const byShortcut = mine.filter((r) => r.shortcut.toLocaleLowerCase().includes(q));
  const byText = mine.filter((r) => !byShortcut.includes(r) && r.body.toLocaleLowerCase().includes(q));
  return [
    ...byShortcut.sort((a, b) => Number(b.shortcut.startsWith(q)) - Number(a.shortcut.startsWith(q))),
    ...byText,
  ];
}

/** A shortcut as the server keeps it: no leading "/", trimmed, lower case. */
export const cleanShortcut = (v: string): string => v.trim().replace(/^\/+/, '').toLowerCase();
export const SHORTCUT_OK = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const MB = 1024 * 1024;
/** What the file picker offers (the API's list is the authority: it answers `type_not_allowed` for anything else). */
export const UPLOAD_ACCEPT =
  'image/jpeg,image/png,video/mp4,video/3gpp,audio/*,text/plain,application/pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx';

/**
 * Why a file cannot be sent, as a code, or null when it may be tried. Only what needs no list: nothing in it, or past the size
 * limit (5 MB for a photo, 16 MB for anything else). The type is checked by the server, with the file's own first bytes.
 */
export function fileProblem(file: { type: string; size: number }): 'too_big' | 'empty' | null {
  if (file.size === 0) return 'empty';
  return file.size > (file.type.startsWith('image/') ? 5 : 16) * MB ? 'too_big' : null;
}

/** A file's size for the chip under the message box: "1.2 MB", or kilobytes under a megabyte. */
export function formatBytes(bytes: number, locale?: string): string {
  const big = bytes >= MB;
  return new Intl.NumberFormat(locale, {
    style: 'unit',
    unit: big ? 'megabyte' : 'kilobyte',
    unitDisplay: 'narrow',
    maximumFractionDigits: 1,
  }).format(big ? bytes / MB : Math.max(1, bytes / 1024));
}
