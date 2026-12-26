// "Try it" (M16-08e): where the answer of a try is put, and that no word of it holds a value or a title. Plain node.
import { describe, expect, it } from 'vitest';
import { ApiError } from '@/api/errors';
import { type EditorDoc, readDefinition } from './model';
import { withTried } from './notes';
import { type TryAnswer, triedNotes } from './try-notes';
import { notCheckedWords, tryProblem } from './try-words';
import type { SummaryNames } from './words';

const fact = (id: string) => ({
  id,
  type: 'condition',
  kind: 'fact',
  fact: 'inquiry.utm_source',
  op: 'eq',
  value: 'secret-value',
});
const doc = (): EditorDoc => {
  const r = readDefinition({
    setups: [
      { id: 'setup_1', title: 'Secret title', mode: 'all', conditions: [fact('c1'), fact('c2')], steps: [] },
      { id: 'setup_2', title: '', mode: 'any', conditions: [fact('c3')], steps: [] },
    ],
  });
  if (!r.ok) throw new Error('unreadable');
  return r.doc;
};
const NAMES: SummaryNames = {
  fieldLabel: () => undefined,
  optionLabel: () => undefined,
  tagLabel: () => undefined,
  fields: [],
};
const answer = (setups: TryAnswer['setups']): TryAnswer => ({
  version: 'draft',
  trigger_event: 'inquiry.created',
  judged_at: '2026-12-26T10:00:00.000Z',
  blocked: null,
  start_filter: null,
  setups,
  not_checked: ['messages_checked_when_it_runs'],
});

describe('where a try puts its answer', () => {
  it('names the Setup and the condition that stopped it, and nothing else', () => {
    const d = doc();
    const notes = triedNotes(
      answer([
        {
          setup_id: 'setup_1',
          position: 1,
          result: 'no_match',
          reason: 'setup_not_matched',
          conditions: [
            { condition_id: 'c1', position: 1, result: 'true', reason: 'condition_true' },
            { condition_id: 'c2', position: 2, result: 'false', reason: 'setup_condition_false' },
          ],
          steps: [],
        },
        {
          setup_id: 'setup_2',
          position: 2,
          result: 'not_shown',
          reason: null,
          conditions: [{ condition_id: 'c3', position: 1, result: 'not_shown', reason: null }],
          steps: [],
        },
        // a Setup this page no longer has is left out
        { setup_id: 'setup_9', position: 3, result: 'match', reason: null, conditions: [], steps: [] },
      ]),
      d,
      NAMES,
    );
    expect(notes.bySetup.get('setup_1')?.[0]?.tone).toBe('nofit');
    expect(notes.byRow.get('c1')?.[0]?.tone).toBe('fits');
    expect(notes.byRow.get('c2')?.[0]).toMatchObject({ tone: 'nofit' });
    expect(notes.byRow.get('c2')?.[0]?.text).toContain('stopped this Setup');
    expect(notes.bySetup.get('setup_2')?.[0]?.tone).toBe('unseen');
    expect(notes.byRow.get('c3')?.[0]?.tone).toBe('unseen');
    expect(notes.bySetup.has('setup_9')).toBe(false);
    const said = JSON.stringify([...notes.bySetup, ...notes.byRow]);
    expect(said).not.toContain('Secret');
    // the first condition that was judged not true is named, by its row; a hidden one never is
    expect(notes.bySetup.get('setup_1')?.[0]?.text).toMatch(/^".+" is not true for this lead\.$/);
    expect(notes.bySetup.get('setup_2')?.[0]?.text).not.toMatch(/is not true/);
  });

  it('puts a try after what is already said at the same place', () => {
    const base = {
      bySetup: new Map([['setup_1', [{ tone: 'error' as const, text: 'x' }]]]),
      byRow: new Map(),
    };
    const tried = {
      bySetup: new Map([['setup_1', [{ tone: 'fits' as const, text: 'y' }]]]),
      byRow: new Map(),
    };
    expect(
      withTried(base, tried)
        .bySetup.get('setup_1')
        ?.map((n) => n.text),
    ).toEqual(['x', 'y']);
    expect(withTried(base, null)).toBe(base);
  });
});

describe('what went wrong with a try', () => {
  const refusal = (status: number, errors: { field: string; code: string }[] = []) =>
    new ApiError({ status, code: 'x', fieldErrors: errors });
  it('says "leads only" for another start, and "fix the rows" for unsaved work the server would not save', () => {
    expect(tryProblem(refusal(400, [{ field: 'trigger_event', code: 'not_supported' }]))).toEqual({
      kind: 'unsupported',
    });
    expect(tryProblem(refusal(400, [{ field: 'setups.0.mode', code: 'invalid' }]))).toEqual({ kind: 'fix' });
  });
  it('says 404, 403 and 429 in words that hold no record', () => {
    for (const status of [404, 403, 429]) {
      const p = tryProblem(refusal(status));
      expect(p.kind).toBe('text');
    }
    expect(tryProblem(new Error('offline')).kind).toBe('text');
  });
  it('says every code of "not checked", and an unknown one plainly', () => {
    for (const code of [
      'messages_checked_when_it_runs',
      'changes_by_earlier_setups',
      'already_running',
      'step_guards',
    ])
      expect(notCheckedWords(code)).not.toContain('_');
    expect(notCheckedWords('some_new_thing')).toBe('Something else is not checked.');
  });
});

describe('a try during maintenance', () => {
  it('is said calmly, with no blame', () => {
    const p = tryProblem(new ApiError({ status: 503, code: 'tenant_maintenance' }));
    expect(p).toMatchObject({ kind: 'text' });
    expect(p.kind === 'text' && p.text).toContain('when the maintenance is over');
  });
});
