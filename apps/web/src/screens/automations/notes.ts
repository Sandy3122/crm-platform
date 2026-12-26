// What stands under a row, a Setup and at the top of the builder (M16-08d): what is still missing (said by the model), what the
// server's check refused, what it only warns about. One place puts them together, so a message stands at its Setup and row once.
// Pure, no React; the sentences come from words.ts.
import {
  type EditorDoc,
  incompleteProblems,
  type Located,
  locateRefusal,
  type Problem,
  positionOf,
  type RefusalIn,
  type RowRef,
  type Warning,
} from './model';
import type { RowNote } from './row-card';
import {
  checkWarningWords,
  problemWords,
  refusalLine,
  refusalWords,
  rowProblemWords,
  warningWords,
} from './words';

export interface CheckIn {
  errors: readonly RefusalIn[];
  publish_errors: readonly RefusalIn[];
  warnings: readonly RefusalIn[];
}

/** One line of the list at the top: where it is and what is wrong, so a link can take the person there. */
export interface ListedMistake extends RowRef {
  text: string;
}

export interface Notes {
  byRow: Map<string, RowNote[]>;
  bySetup: Map<string, RowNote[]>;
  /** messages about the automation as a whole */
  top: RowNote[];
  /** every mistake, in the order of the page, for the list at the top */
  listed: ListedMistake[];
  /** the Setups that have a mistake, for the mark on their tab */
  mistakeSetups: Set<string>;
  /** what would refuse a publish, in words */
  publishRefusals: string[];
}

const add = (map: Map<string, RowNote[]>, key: string, note: RowNote) => {
  const list = map.get(key) ?? [];
  if (!list.some((n) => n.text === note.text && n.tone === note.tone)) list.push(note);
  map.set(key, list);
};

/**
 * What is missing is shown only for what was on the page when the person last tried to save or publish (`tried`: the ids of its
 * Setups and rows; empty before the first try): a row or a Setup added since is not a mistake yet. The server's refusals and
 * warnings are shown as they come.
 */
export function buildNotes(
  doc: EditorDoc,
  opts: {
    missing: readonly Problem[];
    tried: ReadonlySet<string>;
    /** the Setups and rows that were on the page when it was read or at the last try: the server's mistakes count for these only */
    known: ReadonlySet<string>;
    check: CheckIn | null;
    warnings: readonly Warning[];
  },
): Notes {
  const notes: Notes = {
    byRow: new Map(),
    bySetup: new Map(),
    top: [],
    listed: [],
    mistakeSetups: new Set(),
    publishRefusals: [],
  };
  const place = (where: RowRef, note: RowNote) => {
    if (where.rowId !== null) add(notes.byRow, where.rowId, note);
    else if (where.setupId !== null) add(notes.bySetup, where.setupId, note);
    else notes.top.push(note);
  };
  const mark = (where: RowRef & { text: string }, tone: RowNote['tone']) => {
    if (tone === 'error' && where.setupId !== null) notes.mistakeSetups.add(where.setupId);
  };
  const rowsWithMissing = new Set<string>();
  const shown = (p: Problem): boolean =>
    opts.tried.size > 0 &&
    (p.rowId !== null ? opts.tried.has(p.rowId) : p.setupId === null || opts.tried.has(p.setupId));
  for (const p of opts.missing.filter(shown)) {
    const text = p.rowId !== null ? rowProblemWords(p.code) : problemWords(p, positionOf(doc, p));
    place(p, { tone: 'error', text });
    const listedText = problemWords(p, positionOf(doc, p));
    notes.listed.push({ setupId: p.setupId, section: p.section, rowId: p.rowId, text: listedText });
    mark({ ...p, text }, 'error');
    if (p.rowId !== null) rowsWithMissing.add(p.rowId);
  }
  // the server's mistakes: where it can be placed, once; a row that already says what is missing does not say it twice
  const seen = new Set<string>();
  const knownHere = (where: Located): boolean =>
    where.rowId !== null
      ? opts.known.has(where.rowId)
      : where.setupId === null || opts.known.has(where.setupId);
  for (const e of opts.check?.errors ?? []) {
    const where: Located = locateRefusal(doc, e);
    // a row or a Setup added since the last try is not a mistake yet, whatever the server says of it
    if (!knownHere(where)) continue;
    if (where.rowId !== null && rowsWithMissing.has(where.rowId)) continue;
    const key = `${where.setupId}/${where.rowId}/${e.field}/${e.code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = refusalWords(e.field, e.code);
    place(where, { tone: 'error', text });
    notes.listed.push({
      setupId: where.setupId,
      section: where.section,
      rowId: where.rowId,
      text: refusalLine(e, where, positionOf(doc, where)),
    });
    mark({ ...where, text }, 'error');
  }
  for (const e of opts.check?.publish_errors ?? []) {
    const where = locateRefusal(doc, e);
    notes.publishRefusals.push(refusalLine(e, where, positionOf(doc, where)));
  }
  // warnings never stop anything; the server's and the screen's own
  for (const w of opts.check?.warnings ?? []) {
    const where = locateRefusal(doc, w);
    place(where, {
      tone: w.code === 'plain_number' ? 'note' : 'warning',
      text: checkWarningWords(w.code),
    });
  }
  for (const w of opts.warnings) {
    place(w, { tone: w.severity === 'note' ? 'note' : 'warning', text: warningWords(w.code) });
  }
  return notes;
}

/** Everything that is missing, before the server is asked: the same list the model gives, so Save and Publish can stop early. */
export const missingOf = (doc: EditorDoc): Problem[] => incompleteProblems(doc);

/** The ids of every Setup and row on the page, for `tried`: what the person has been told about at their last attempt. */
export const idsOnPage = (doc: EditorDoc): Set<string> =>
  new Set(doc.setups.flatMap((s) => [s.id, ...s.conditions.map((r) => r.id), ...s.steps.map((r) => r.id)]));

/** A row that holds typed text which cannot be read yet (kept by `entry.tsx`, also while the row is folded) is not complete. */
export function entryProblems(doc: EditorDoc, rows: ReadonlySet<string>): Problem[] {
  const out: Problem[] = [];
  for (const s of doc.setups)
    for (const section of ['conditions', 'steps'] as const)
      for (const r of s[section])
        if (rows.has(r.id)) out.push({ setupId: s.id, section, rowId: r.id, code: 'entry_unreadable' });
  return out;
}

/** Puts the notes of a try after the others at the same place. Returns the same object when there is nothing to add. */
export function withTried<N extends { bySetup: Map<string, RowNote[]>; byRow: Map<string, RowNote[]> }>(
  notes: N,
  tried: { bySetup: Map<string, RowNote[]>; byRow: Map<string, RowNote[]> } | null,
): N {
  if (!tried) return notes;
  const join = (a: Map<string, RowNote[]>, b: Map<string, RowNote[]>) => {
    const m = new Map(a);
    for (const [k, v] of b) m.set(k, [...(a.get(k) ?? []), ...v]);
    return m;
  };
  return { ...notes, bySetup: join(notes.bySetup, tried.bySetup), byRow: join(notes.byRow, tried.byRow) };
}
