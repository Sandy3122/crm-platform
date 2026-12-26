// "Try it" (M16-08e): what the answer of POST /v1/workflows/{id}/try says, put at the Setup and the row it is about. Pure, no React.
// The answer holds ids and codes only (never a value of the lead, never a title), so the words are made here, from the screen's own
// Setups. A result is about the automation as it was when the person pressed the button: the page drops the notes the moment
// anything changes (builder-page.tsx), because the ids may no longer stand for what they did.
import type { components } from '@/api/schema.gen';
import { t } from '@/records/t';
import type { EditorDoc, EditorSetup, SetupMode } from './model';
import type { RowNote } from './row-card';
import { reasonWords } from './run-words';
import { recordWord, rowPhrase, type SummaryNames } from './words';

export type TryAnswer = components['schemas']['WorkflowTry'];
type TrySetup = TryAnswer['setups'][number];
type TryCondition = TrySetup['conditions'][number];

export interface TriedNotes {
  bySetup: Map<string, RowNote[]>;
  byRow: Map<string, RowNote[]>;
}

const lead = (): string => recordWord('inquiry');

/**
 * One line about a Setup, for its place and for the list in the panel. `mode` is `all` or `any` here: the server and the builder both
 * mean by `none` "no conditions", a Setup that always runs, so it never says "no fit" and no sentence is made for it.
 */
export function setupVerdict(setup: TrySetup, mine: EditorSetup, names: SummaryNames): RowNote {
  switch (setup.result) {
    case 'match':
      return {
        tone: 'fits',
        text: t('try.setup.fits', 'Its steps would run for this {lead}.', { lead: lead() }),
      };
    case 'no_match': {
      if (mine.mode === 'any')
        return {
          tone: 'nofit',
          text: t('try.setup.noFitAny', 'None of its conditions is true for this {lead}.', { lead: lead() }),
        };
      // "all": the first condition the server judged not true, by its row (a hidden or blocked one is never named)
      const first = setup.conditions.find((c) => c.result === 'false');
      const row = first?.condition_id ? mine.conditions.find((r) => r.id === first.condition_id) : undefined;
      return {
        tone: 'nofit',
        text: row
          ? t('try.setup.noFitRow', '"{what}" is not true for this {lead}.', {
              what: rowPhrase(row, names),
              lead: lead(),
            })
          : t('try.setup.noFitAll', 'Every condition must be true for this {lead}, and one is not.', {
              lead: lead(),
            }),
      };
    }
    case 'blocked':
      return {
        tone: 'warning',
        text: t('try.setup.blocked', 'A run of this Setup would be stopped here: {why}.', {
          why: reasonWords(setup.reason ?? 'blocked_unreadable'),
        }),
      };
    case 'not_shown':
      return {
        tone: 'unseen',
        text: t(
          'try.setup.notShown',
          'One of its conditions looks at something you may not see, so it is not judged for you.',
        ),
      };
  }
}

/** One line about a condition: true or not true for this lead, and when it is the one that stopped the Setup, that. */
function conditionVerdict(c: TryCondition, setup: TrySetup, mode: SetupMode): RowNote {
  if (c.result === 'not_shown')
    return {
      tone: 'unseen',
      text: t(
        'try.condition.notShown',
        'This condition looks at something you may not see, so it is not judged.',
      ),
    };
  if (c.result === 'blocked')
    return {
      tone: 'warning',
      text: t('try.condition.blocked', 'A run would be stopped at this condition: {why}.', {
        why: reasonWords(c.reason ?? 'blocked_unreadable'),
      }),
    };
  if (c.result === 'true')
    return {
      tone: 'fits',
      text: t('try.condition.true', 'This condition is true for this {lead}.', { lead: lead() }),
    };
  if (mode === 'all' && setup.result === 'no_match')
    return {
      tone: 'nofit',
      text: t(
        'try.condition.falseStops',
        'This condition is not true for this {lead}. It stopped this Setup.',
        { lead: lead() },
      ),
    };
  return {
    tone: mode === 'any' && setup.result === 'match' ? 'note' : 'nofit',
    text: t('try.condition.false', 'This condition is not true for this {lead}.', { lead: lead() }),
  };
}

const push = (map: Map<string, RowNote[]>, key: string, note: RowNote) => {
  const list = map.get(key) ?? [];
  list.push(note);
  map.set(key, list);
};

/** The notes of an answer, by the Setup and the row of the screen they are about. A Setup or row the page no longer has is left out. */
export function triedNotes(answer: TryAnswer, doc: EditorDoc, names: SummaryNames): TriedNotes {
  const out: TriedNotes = { bySetup: new Map(), byRow: new Map() };
  for (const s of answer.setups) {
    const mine: EditorSetup | undefined = doc.setups.find((x) => x.id === s.setup_id);
    if (!mine) continue;
    push(out.bySetup, mine.id, setupVerdict(s, mine, names));
    for (const c of s.conditions) {
      const row = c.condition_id ? mine.conditions.find((r) => r.id === c.condition_id) : undefined;
      if (row) push(out.byRow, row.id, conditionVerdict(c, s, mine.mode));
    }
  }
  return out;
}

/** Puts the notes of a try after the others at the same place. Returns the same object when there is nothing to add. */
export function withTried<N extends { bySetup: Map<string, RowNote[]>; byRow: Map<string, RowNote[]> }>(
  notes: N,
  tried: TriedNotes | null,
): N {
  if (!tried) return notes;
  const join = (a: Map<string, RowNote[]>, b: Map<string, RowNote[]>) => {
    const m = new Map(a);
    for (const [k, v] of b) m.set(k, [...(a.get(k) ?? []), ...v]);
    return m;
  };
  return { ...notes, bySetup: join(notes.bySetup, tried.bySetup), byRow: join(notes.byRow, tried.byRow) };
}
