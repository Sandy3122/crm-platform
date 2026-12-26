// Where a message stands (M16-08d, B3): what is missing, what the server's check refused and what it only warns about, placed at
// its Setup and row once. Rules only; the words are in words.ts.
import { describe, expect, it } from 'vitest';
import { type EditorDoc, incompleteProblems, readDefinition } from './model';
import { buildNotes, idsOnPage } from './notes';

const FIELD = `inquiry.cf_${'a'.repeat(32)}`;

function doc(): EditorDoc {
  const r = readDefinition({
    setups: [
      {
        id: 'setup_1',
        title: '',
        mode: 'none',
        conditions: [],
        steps: [
          {
            id: 'set_1',
            type: 'action',
            action: 'change_field',
            params: { field: FIELD, from: 'path', path: '{{lead.utm_params.gclid}}' },
          },
        ],
      },
      {
        id: 'setup_2',
        title: '',
        mode: 'none',
        conditions: [],
        steps: [{ id: 'who', type: 'action', action: 'assign', params: {} }],
      },
    ],
  });
  if (!r.ok) throw new Error('unreadable');
  return r.doc;
}

describe('notes at their place', () => {
  it('shows what is missing only after a try, at its row, and marks the Setup', () => {
    const d = doc();
    const missing = incompleteProblems(d);
    const quiet = buildNotes(d, {
      missing,
      tried: new Set(),
      known: idsOnPage(d),
      check: null,
      warnings: [],
    });
    expect(quiet.byRow.size).toBe(0);
    expect(quiet.mistakeSetups.size).toBe(0);
    const tried = buildNotes(d, {
      missing,
      tried: idsOnPage(d),
      known: idsOnPage(d),
      check: null,
      warnings: [],
    });
    expect(tried.byRow.get('who')?.[0]?.tone).toBe('error');
    expect([...tried.mistakeSetups]).toEqual(['setup_2']);
    expect(tried.listed).toHaveLength(1);
  });

  it('does not call a row added after the last try a mistake', () => {
    const d = doc();
    const before = idsOnPage(d); // the person pressed Save here; "who" was on the page
    before.delete('who');
    const notes = buildNotes(d, {
      missing: incompleteProblems(d),
      tried: before,
      known: idsOnPage(d),
      check: null,
      warnings: [],
    });
    expect(notes.byRow.get('who')).toBeUndefined();
    expect(notes.listed).toHaveLength(0);
  });

  it('keeps the server mistakes about a row added since the last try off the page', () => {
    const d = doc();
    const known = idsOnPage(d);
    known.delete('who');
    const check = {
      errors: [{ setup_id: 'setup_2', row_id: 'who', field: 'steps.params', code: 'role_or_person' }],
      publish_errors: [],
      warnings: [],
    };
    const quiet = buildNotes(d, { missing: [], tried: new Set(), known, check, warnings: [] });
    expect(quiet.byRow.get('who')).toBeUndefined();
    expect(quiet.listed).toHaveLength(0);
    const after = buildNotes(d, { missing: [], tried: new Set(), known: idsOnPage(d), check, warnings: [] });
    expect(after.byRow.get('who')?.[0]?.tone).toBe('error');
  });

  it('puts the server answers at their Setup and row, and never says a missing row twice', () => {
    const d = doc();
    const notes = buildNotes(d, {
      missing: incompleteProblems(d),
      tried: idsOnPage(d),
      known: idsOnPage(d),
      check: {
        errors: [
          { setup_id: 'setup_2', row_id: 'who', field: 'steps.params', code: 'role_or_person' },
          { setup_id: 'setup_1', row_id: 'set_1', field: 'steps.params', code: 'value_personal' },
        ],
        publish_errors: [{ setup_id: null, row_id: null, field: 'publish', code: 'forbidden' }],
        warnings: [
          { setup_id: 'setup_1', row_id: 'set_1', field: 'path', code: 'path_unknown' },
          { setup_id: 'setup_1', row_id: 'set_1', field: FIELD, code: 'unique_field' },
        ],
      },
      warnings: [],
    });
    // the row that already says what is missing does not get the server's sentence as well
    expect(notes.byRow.get('who')?.filter((n) => n.tone === 'error')).toHaveLength(1);
    expect(notes.byRow.get('set_1')?.map((n) => n.tone)).toEqual(['error', 'warning', 'warning']);
    expect([...notes.mistakeSetups].sort()).toEqual(['setup_1', 'setup_2']);
    // a publish refusal is not a mistake of the draft: it does not mark a tab
    expect(notes.publishRefusals).toHaveLength(1);
  });

  it('shows a warning without stopping anything: it marks no Setup', () => {
    const d = doc();
    const notes = buildNotes(d, {
      missing: [],
      tried: idsOnPage(d),
      known: idsOnPage(d),
      check: {
        errors: [],
        publish_errors: [],
        warnings: [{ setup_id: 'setup_1', row_id: 'set_1', field: 'path', code: 'path_never_fits' }],
      },
      warnings: [],
    });
    expect(notes.mistakeSetups.size).toBe(0);
    expect(notes.byRow.get('set_1')?.[0]?.tone).toBe('warning');
  });
});
