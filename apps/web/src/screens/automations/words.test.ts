// The words of the builder, only where they carry a rule: the sentence that sums up a Setup, where a problem is said to be, what
// the server's refusals say, and that nothing says a title or a typed value outside its own line. Plain node.
import { describe, expect, it } from 'vitest';
import { type EditorSetup, positionOf, readDefinition } from './model';
import {
  problemWords,
  refusalWords,
  type SummaryNames,
  setupSummary,
  setupTabName,
  warningWords,
} from './words';

const NAMES: SummaryNames = {
  fieldLabel: (id) =>
    ({ 'inquiry.utm_source': 'Source', 'inquiry.utm_campaign': 'Campaign', 'inquiry.cf_product': 'Product' })[
      id
    ],
  optionLabel: (_f, id) => (id === 'google-id' ? 'Google' : undefined),
  tagLabel: () => undefined,
  fields: [
    {
      id: 'inquiry.utm_source',
      entity_type: 'inquiry',
      type: 'choice',
      label: 'Source',
      operators: ['eq'],
      options_from: null,
    },
  ],
};

const setup = (definition: unknown, i = 0): EditorSetup => {
  const r = readDefinition(definition);
  const s = r.ok ? r.doc.setups[i] : undefined;
  if (!s) throw new Error('no Setup');
  return s;
};

describe('the line that sums up a Setup', () => {
  it('says the conditions, then what happens in order, in plain words', () => {
    const s = setup({
      setups: [
        {
          id: 'setup_1',
          title: 'Google implants',
          mode: 'all',
          conditions: [
            {
              id: 'c1',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.utm_source',
              op: 'eq',
              value: 'google-id',
            },
            {
              id: 'c2',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.utm_campaign',
              op: 'contains',
              value: 'implant',
            },
          ],
          steps: [
            {
              id: 'a',
              type: 'action',
              action: 'change_field',
              params: { field: 'inquiry.cf_product', value: 'x' },
            },
            { id: 'b', type: 'action', action: 'assign', params: { membership_id: 'm' } },
            { id: 'c', type: 'wait', durationMs: 86_400_000 },
            { id: 'd', type: 'action', action: 'create_task', params: {} },
          ],
        },
      ],
    });
    // the record word of the last step is the business's own (a "task" may be called an "activity"), so only its start is fixed
    expect(setupSummary(s, NAMES)).toMatch(
      /^If Source is Google and Campaign contains implant: set Product, assign to a person, wait 1 day, create [a-z]+\.$/,
    );
  });

  it('says "Every time" without conditions, and says so when nothing is set up; a name that is gone is never blank', () => {
    expect(setupSummary(setup({ steps: [{ id: 'x', type: 'action', action: 'exit' }] }), NAMES)).toBe(
      'Every time: stop here.',
    );
    expect(setupSummary(setup({ steps: [] }), NAMES)).toBe('Nothing happens yet.');
    const gone = setup({
      steps: [
        { id: 'a', type: 'action', action: 'change_field', params: { field: 'inquiry.cf_gone', value: 'x' } },
      ],
    });
    expect(setupSummary(gone, NAMES)).toBe('Every time: set one that is gone.');
  });

  it('takes the Setup number, not the title, into a sentence about a problem', () => {
    expect(setupTabName(2, 'Facebook')).toBe('2 Facebook');
    expect(setupTabName(2, '  ')).toBe('Setup 2');
  });
});

describe('problems and refusals in words', () => {
  const doc = readDefinition({
    setups: [
      {
        id: 'setup_1',
        title: 'Secret title',
        mode: 'none',
        conditions: [],
        steps: [{ id: 'a', type: 'wait', durationMs: 1000 }],
      },
      {
        id: 'setup_2',
        title: '',
        mode: 'none',
        conditions: [],
        steps: [
          { id: 'x', type: 'wait', durationMs: 1000 },
          { id: 'y', type: 'wait', durationMs: 1000 },
          { id: 'p', type: 'action', action: 'assign' },
        ],
      },
    ],
  });

  it('says "Setup 2: choose a person or a role in step 3." and never the title', () => {
    if (!doc.ok) throw new Error('unreadable');
    const where = { setupId: 'setup_2', section: 'steps' as const, rowId: 'p' };
    expect(problemWords({ code: 'person_required', section: 'steps' }, positionOf(doc.doc, where))).toBe(
      'Setup 2: choose a person or a role in step 3.',
    );
    expect(problemWords({ code: 'setup_empty', section: 'steps' }, { setup: 1, row: null })).toBe(
      'Setup 1: add what should happen.',
    );
    expect(problemWords({ code: 'value_required', section: 'conditions' }, { setup: 1, row: 2 })).toBe(
      'Setup 1: fill in a value in condition 2.',
    );
  });

  it('knows the refusals of the new form and of 08c, and falls back to the older words for the rest', () => {
    expect(refusalWords('setups.mode', 'condition_required')).toMatch(/at least one condition/);
    expect(refusalWords('steps.params', 'role_or_person')).toMatch(/role or to a person/);
    expect(refusalWords('steps.params', 'unknown_field')).toMatch(/field/);
    expect(refusalWords('steps', 'required')).toMatch(/at least one step/);
    expect(refusalWords('nothing.known', 'weird_code')).toMatch(/nothing.known.*weird code/);
  });

  it("keeps the marketing warning in the plan's words", () => {
    expect(warningWords('marketing_within_hour')).toBe(
      'Only one marketing message an hour is sent to a person. The second may be left out.',
    );
  });
});

describe('the refusal of a Setup that comes back', () => {
  it('tells the person what to do, in plain words with no id in them', () => {
    const words = refusalWords('setups.id', 'reused');
    expect(words).toContain('Copy it, remove the original, then publish');
    expect(words).not.toMatch(/setup_/);
    // the older refusals of an id keep their own sentence
    expect(refusalWords('setups.id', 'duplicate')).not.toBe(words);
  });
});
