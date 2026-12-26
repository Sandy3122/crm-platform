// The rules of the builder's model (M16-08d, part B2). Only rules, never wording or looks: nothing is lost on the way in and out,
// ids are never used twice, limits hold, a copy stands alone, a refusal finds its row, a record type limits what is offered, and
// the warnings say what may go wrong. Plain node: no DOM, no network.
import { describe, expect, it } from 'vitest';
import {
  type ActionStep,
  actionsFor,
  addRow,
  addSetup,
  type CatalogueIn,
  type ConditionFieldIn,
  canRemoveSetup,
  canSetMode,
  changedFieldOf,
  cleanTitle,
  conditionFieldsFor,
  conditionKindsFor,
  copySetup,
  DEFAULT_LIMITS,
  type EditorDoc,
  type EditorSetup,
  type Env,
  entityOfTrigger,
  exclusiveSetups,
  idsOfDefinition,
  incompleteProblems,
  limitReason,
  limitsFrom,
  locateRefusal,
  mayTakeFirstId,
  misfitProblems,
  moveRow,
  moveSetup,
  neighbourOf,
  newAction,
  newDocument,
  newFieldCondition,
  newWait,
  OLD_FORM_SETUP_ID,
  positionOf,
  readDefinition,
  referencesOf,
  removeRow,
  removeSetup,
  renameSetup,
  replaceRow,
  restoreRow,
  setActionKind,
  setConditionOperator,
  setConditionTarget,
  setConditionValue,
  setConditionValues,
  setMode,
  setParam,
  setPathParam,
  setValueMode,
  valueModeOf,
  warningsOf,
  writeDefinition,
} from './model';

/** Random ids that are predictable: `aaaaaaaaaaaa`, then `bbbbbbbbbbbb`, ... so a test can make an id come back. */
function sequence(...values: string[]): Env {
  let i = 0;
  return {
    limits: DEFAULT_LIMITS,
    random: () => values[Math.min(i++, values.length - 1)] ?? 'zzzzzzzzzzzz',
  };
}
const ENV: Env = { limits: DEFAULT_LIMITS };

const read = (definition: unknown): EditorDoc => {
  const r = readDefinition(definition);
  if (!r.ok) throw new Error(`unreadable: ${r.reason}`);
  return r.doc;
};
const setupAt = (doc: EditorDoc, i: number): EditorSetup => {
  const s = doc.setups[i];
  if (!s) throw new Error('no such Setup');
  return s;
};

const STAGE = '11111111-1111-4111-8111-111111111111';
const FIELD = `inquiry.cf_${'a'.repeat(32)}`;

const SEND: Record<string, unknown> = {
  id: 'send_1',
  type: 'action',
  action: 'send_message',
  guards: ['contact_marketing_allowed'],
  params: { template: 'recall', language: 'en', category: 'marketing' },
  dropAfterMs: 3_600_000,
};
const SET_FIELD: Record<string, unknown> = {
  id: 'set_1',
  type: 'action',
  action: 'change_field',
  params: { field: FIELD, from: 'value', value: 'Implants' },
};

describe('reading and writing without loss', () => {
  it('writes an old definition back as it was, with every key it does not know', () => {
    const stored = {
      steps: [
        { id: 'wait_1', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -86_400_000 },
        { id: 'wait_2', type: 'wait', durationMs: 60_000 },
        {
          id: 'wait_3',
          type: 'wait_event',
          event: 'booking.cancelled',
          timeoutMs: 120_000,
          onTimeout: 'exit',
        },
        { ...SEND, retry: { times: 3 } },
        { id: 'hours', type: 'condition', kind: 'business_hours', when: 'open' },
        { id: 'tag', type: 'condition', kind: 'contact_tag', tag: STAGE, has: false },
        { id: 'visit', type: 'condition', kind: 'visit', test: 'days_since_attended', op: 'gte', days: 180 },
        { id: 'field', type: 'condition', kind: 'fact', fact: 'inquiry.stage', op: 'in', values: [STAGE] },
        // a condition with a key it does not know, a step of a kind it does not know, a setting that is not text
        {
          id: 'odd',
          type: 'condition',
          kind: 'fact',
          fact: 'inquiry.source',
          op: 'eq',
          value: 'x',
          negate: true,
        },
        { id: 'future', type: 'teleport', where: 'moon' },
        { id: 'num', type: 'action', action: 'create_task', params: { due_in_hours: 24 } },
      ],
      triggerFilter: { changedField: FIELD },
      syncGraceMs: 5000,
      emits: ['inquiry.field_changed'],
      futureKey: { a: 1 },
    };
    const doc = read(stored);
    expect(doc.origin).toBe('old');
    expect(writeDefinition(doc)).toEqual(stored);
    // the steps that are shown are typed; the ones that are not stay as they came
    expect(setupAt(doc, 0).steps.map((s) => s.type)).toEqual([
      'wait_anchor',
      'wait',
      'wait_event',
      'action',
      'condition',
      'condition',
      'condition',
      'condition',
      'raw',
      'raw',
      'raw',
    ]);
  });

  it('writes the new form back as it was, with the keys of the automation, a Setup and a step it does not know', () => {
    const stored = {
      setups: [
        {
          id: 'setup_1',
          title: 'Google implants',
          mode: 'all',
          conditions: [
            {
              id: 'c_1',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.utm_source',
              op: 'eq',
              value: 'google',
            },
            { id: 'c_2', type: 'condition', kind: 'field', field: FIELD, op: 'is_set' },
          ],
          steps: [SET_FIELD, { ...SEND, id: 'send_2', futureKey: true }],
          note: 'a key of a newer Setup',
        },
        {
          id: 'setup_abcdefghijkl',
          title: '',
          mode: 'none',
          conditions: [],
          steps: [{ id: 'w', type: 'wait', durationMs: 60_000 }],
        },
      ],
      syncGraceMs: 10,
    };
    const doc = read(stored);
    expect(doc.origin).toBe('setups');
    expect(writeDefinition(doc)).toEqual(stored);
  });

  it('keeps an unknown key of a step when the step is edited', () => {
    const doc = read({ steps: [{ ...SEND, retry: { times: 3 } }] });
    const step = setupAt(doc, 0).steps[0] as ActionStep;
    const edited = replaceRow(doc, OLD_FORM_SETUP_ID, 'steps', setParam(step, 'language', 'ar'));
    const written = writeDefinition(edited) as { steps: Record<string, unknown>[] };
    expect(written.steps[0]).toMatchObject({
      retry: { times: 3 },
      params: { language: 'ar', template: 'recall' },
    });
  });

  it('says a definition it cannot read is unreadable, and never invents one', () => {
    expect(readDefinition({ steps: [], setups: [] })).toEqual({ ok: false, reason: 'both_forms' });
    expect(readDefinition({ setups: 'no' })).toEqual({ ok: false, reason: 'unreadable' });
    expect(readDefinition({ steps: 'no' })).toEqual({ ok: false, reason: 'unreadable' });
    expect(readDefinition([])).toEqual({ ok: false, reason: 'unreadable' });
    expect(
      readDefinition({ setups: [{ id: 'a', title: '', mode: 'sometimes', conditions: [], steps: [] }] }),
    ).toEqual({
      ok: false,
      reason: 'unreadable',
    });
    // no definition at all is a new automation, in the old form
    const fresh = read(null);
    expect(writeDefinition(fresh)).toEqual({ steps: [] });
  });
});

describe('the old form and the new form', () => {
  it('stays old while it is one Setup without title, conditions or its own keys; the first Setup keeps setup_1 when it changes', () => {
    const doc = read({ steps: [SET_FIELD], triggerFilter: { changedField: FIELD } });
    expect(writeDefinition(doc)).toHaveProperty('steps');

    // a second Setup: the form changes, the first keeps its id and its steps
    const two = addSetup(doc, sequence('aaaaaaaaaaaa'));
    const written = writeDefinition(two) as {
      setups: { id: string; steps: unknown[] }[];
      triggerFilter: unknown;
    };
    expect(written).not.toHaveProperty('steps');
    expect(written.setups.map((s) => s.id)).toEqual(['setup_1', 'setup_aaaaaaaaaaaa']);
    expect(written.setups[0]?.steps).toEqual([SET_FIELD]);
    expect(written.triggerFilter).toEqual({ changedField: FIELD });

    // a title alone changes the form too
    const titled = renameSetup(doc, OLD_FORM_SETUP_ID, 'Google', ENV);
    expect(writeDefinition(titled)).toHaveProperty('setups');
    // and back again when the change is undone
    expect(writeDefinition(removeSetup(two, 'setup_aaaaaaaaaaaa'))).toHaveProperty('steps');
  });

  it('turns to Setups when a condition is added, and back to none when the last condition goes', () => {
    const doc = read({ steps: [SET_FIELD] });
    const field: ConditionFieldIn = {
      id: 'inquiry.utm_source',
      entity_type: 'inquiry',
      type: 'text',
      label: 'Source',
      operators: ['eq', 'contains'],
      options_from: null,
    };
    const cond = newFieldCondition(doc, field);
    const withCond = addRow(doc, OLD_FORM_SETUP_ID, 'conditions', cond, ENV);
    expect(setupAt(withCond, 0).mode).toBe('all');
    expect(writeDefinition(withCond)).toHaveProperty('setups');
    const without = removeRow(withCond, OLD_FORM_SETUP_ID, 'conditions', cond.id);
    expect(setupAt(without, 0).mode).toBe('none');
    expect(writeDefinition(without)).toHaveProperty('steps');
  });

  it('does not let "no conditions" stand with conditions, nor "all" without any', () => {
    const doc = read({
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'any',
          conditions: [{ id: 'h', type: 'condition', kind: 'business_hours', when: 'open' }],
          steps: [SET_FIELD],
        },
      ],
    });
    expect(canSetMode(setupAt(doc, 0), 'none')).toBe(false);
    expect(setupAt(setMode(doc, 'setup_1', 'none'), 0).mode).toBe('any');
    expect(setupAt(setMode(doc, 'setup_1', 'all'), 0).mode).toBe('all');
    expect(canSetMode(setupAt(newDocument(), 0), 'all')).toBe(false);
  });
});

describe('ids', () => {
  it('gives a new Setup an id of setup_ and 12 characters, and never uses a removed id again', () => {
    const doc = read({ steps: [SET_FIELD] });
    const first = addSetup(doc, sequence('aaaaaaaaaaaa'));
    expect(setupAt(first, 1).id).toMatch(/^setup_[a-z0-9]{12}$/);
    const removed = removeSetup(first, setupAt(first, 1).id);
    // the next random value is the same as before: the id is taken again only if nobody had it
    const again = addSetup(removed, sequence('aaaaaaaaaaaa', 'bbbbbbbbbbbb'));
    expect(setupAt(again, 1).id).toBe('setup_bbbbbbbbbbbb');
  });

  it('does not use an id an earlier version had', () => {
    const published = {
      setups: [{ id: 'setup_oldoldoldold', title: '', mode: 'none', conditions: [], steps: [SET_FIELD] }],
    };
    const r = readDefinition({ steps: [SET_FIELD] }, { earlierIds: idsOfDefinition(published) });
    if (!r.ok) throw new Error('unreadable');
    const next = addSetup(r.doc, sequence('oldoldoldold', 'cccccccccccc'));
    expect(setupAt(next, 1).id).toBe('setup_cccccccccccc');
  });

  it('refuses to add a row whose id the automation has seen', () => {
    const doc = read({ steps: [SET_FIELD] });
    const clash = newWait(doc);
    const same = { ...clash, id: 'set_1' };
    expect(addRow(doc, OLD_FORM_SETUP_ID, 'steps', same, ENV)).toBe(doc);
    const ok = addRow(doc, OLD_FORM_SETUP_ID, 'steps', clash, ENV);
    expect(setupAt(ok, 0).steps).toHaveLength(2);
    // removed, its id stays taken
    const gone = removeRow(ok, OLD_FORM_SETUP_ID, 'steps', clash.id);
    expect(addRow(gone, OLD_FORM_SETUP_ID, 'steps', clash, ENV)).toBe(gone);
  });
});

describe('copy, rename, move, remove', () => {
  const base = (): EditorDoc =>
    read({
      setups: [
        {
          id: 'setup_1',
          title: 'Google implants',
          mode: 'all',
          conditions: [
            {
              id: 'c_1',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.utm_source',
              op: 'eq',
              value: 'google',
            },
          ],
          steps: [SET_FIELD, { id: 'odd', type: 'teleport' }],
        },
        {
          id: 'setup_2',
          title: 'Facebook',
          mode: 'none',
          conditions: [],
          steps: [{ id: 'w', type: 'wait', durationMs: 60_000 }],
        },
      ],
    });

  it('copies a Setup right after the original with new ids everywhere, and the copy stands alone', () => {
    const doc = base();
    const copied = copySetup(
      doc,
      'setup_1',
      sequence('aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd'),
      'Google implants (copy)',
    );
    expect(copied.setups.map((s) => s.title)).toEqual([
      'Google implants',
      'Google implants (copy)',
      'Facebook',
    ]);
    const original = setupAt(copied, 0);
    const copy = setupAt(copied, 1);
    const ids = [original, copy, setupAt(copied, 2)].flatMap((s) => [
      s.id,
      ...s.conditions.map((r) => r.id),
      ...s.steps.map((r) => r.id),
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(copy.id).toMatch(/^setup_/);
    expect(copy.id).not.toBe('setup_1');
    // the copy's raw step keeps its content and has a new id of its own
    const raw = copy.steps[1];
    expect(raw).toMatchObject({ type: 'raw', raw: { type: 'teleport' } });
    expect(raw?.id).not.toBe('odd');

    // changing the copy leaves the first one alone
    const changed = replaceRow(
      copied,
      copy.id,
      'steps',
      setParam(copy.steps[0] as ActionStep, 'value', 'Veneers'),
    );
    expect((setupAt(changed, 0).steps[0] as ActionStep).params.value).toBe('Implants');
    expect((setupAt(changed, 1).steps[0] as ActionStep).params.value).toBe('Veneers');
    // and the copy's condition is its own
    const cc = setupAt(changed, 1).conditions[0];
    if (cc?.type !== 'condition' || cc.kind !== 'fact') throw new Error('expected a fact condition');
    const edited = replaceRow(changed, copy.id, 'conditions', setConditionValue(cc, 'bing'));
    expect(setupAt(edited, 0).conditions[0]).toMatchObject({ value: 'google' });
  });

  it('moves a Setup and keeps its id; out of range changes nothing', () => {
    const doc = base();
    const moved = moveSetup(doc, 'setup_1', 1);
    expect(moved.setups.map((s) => s.id)).toEqual(['setup_2', 'setup_1']);
    expect(moveSetup(doc, 'setup_1', -1)).toBe(doc);
    expect(moveSetup(doc, 'setup_2', 1)).toBe(doc);
    expect(moveSetup(doc, 'nope', 1)).toBe(doc);
  });

  it('moves a row inside its Setup only', () => {
    const doc = base();
    const moved = moveRow(doc, 'setup_1', 'steps', 'set_1', 1);
    expect(setupAt(moved, 0).steps.map((s) => s.id)).toEqual(['odd', 'set_1']);
    expect(moveRow(doc, 'setup_1', 'steps', 'set_1', -1)).toBe(doc);
  });

  it('keeps the last Setup, and says where the focus goes after a removal', () => {
    const doc = base();
    expect(canRemoveSetup(doc)).toBe(true);
    const after = removeSetup(doc, 'setup_1');
    expect(neighbourOf(doc, after, 'setup_1')).toBe('setup_2');
    expect(neighbourOf(doc, removeSetup(doc, 'setup_2'), 'setup_2')).toBe('setup_1');
    expect(canRemoveSetup(after)).toBe(false);
    expect(removeSetup(after, 'setup_2')).toBe(after);
  });

  it('holds a title to the server rule: no control character, at most 80 characters', () => {
    expect(cleanTitle('a\nb\tc', DEFAULT_LIMITS)).toBe('a b c');
    const long = '\u{1F600}'.repeat(100);
    expect(Array.from(cleanTitle(long, DEFAULT_LIMITS))).toHaveLength(80);
  });
});

describe('limits', () => {
  it('refuses a Setup, a step, a condition and a copy past the limits the catalogue gave, and says which', () => {
    const limits = limitsFrom({
      setups: 2,
      steps_per_setup: 2,
      steps_in_all: 3,
      conditions_per_setup: 1,
    });
    expect(limits).toMatchObject({
      setups: 2,
      stepsPerSetup: 2,
      stepsInAll: 3,
      conditionsPerSetup: 1,
      titleChars: 80,
    });
    const env: Env = { limits };
    let doc = read({
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'none',
          conditions: [],
          steps: [SET_FIELD, { ...SET_FIELD, id: 'set_2' }],
        },
      ],
    });
    expect(limitReason(doc, limits, { add: 'step', setupId: 'setup_1' })).toBe('steps_per_setup');
    expect(addRow(doc, 'setup_1', 'steps', newWait(doc), env)).toBe(doc);
    expect(limitReason(doc, limits, { add: 'copy', setupId: 'setup_1' })).toBe('steps_in_all');
    doc = addSetup(doc, env);
    expect(setupAt(doc, 1).steps).toHaveLength(0);
    expect(limitReason(doc, limits, { add: 'setup' })).toBe('setups');
    expect(addSetup(doc, env)).toBe(doc);
    // one step more fits in all (3), the next does not
    doc = addRow(doc, setupAt(doc, 1).id, 'steps', newWait(doc), env);
    expect(limitReason(doc, limits, { add: 'step', setupId: setupAt(doc, 1).id })).toBe('steps_in_all');
    const cond = newFieldCondition(doc, {
      id: 'inquiry.stage',
      entity_type: 'inquiry',
      type: 'choice',
      label: 'Stage',
      operators: ['eq'],
      options_from: 'inquiry_stages',
    });
    doc = addRow(doc, 'setup_1', 'conditions', cond, env);
    expect(limitReason(doc, limits, { add: 'condition', setupId: 'setup_1' })).toBe('conditions_per_setup');
  });

  it('takes the limits of today while the choices are not read, and the old form limit from the catalogue', () => {
    expect(limitsFrom(undefined)).toEqual(DEFAULT_LIMITS);
    expect(limitsFrom(null, 20)).toEqual(DEFAULT_LIMITS);
    expect(limitsFrom({ setups: 0 }).setups).toBe(10);
    expect(limitsFrom(undefined, 12).oldFormSteps).toBe(12);
  });
});

describe('a refusal finds its Setup and its row', () => {
  const doc = read({
    setups: [
      { id: 'setup_1', title: '', mode: 'none', conditions: [], steps: [SET_FIELD] },
      {
        id: 'setup_2',
        title: '',
        mode: 'all',
        conditions: [
          { id: 'c_9', type: 'condition', kind: 'fact', fact: 'inquiry.stage', op: 'eq', value: STAGE },
        ],
        steps: [
          { id: 'w', type: 'wait', durationMs: 60_000 },
          { id: 'assign_1', type: 'action', action: 'assign' },
        ],
      },
    ],
  });

  it('finds the row by its id, and the position says "Setup 2, step 2"', () => {
    const at = locateRefusal(doc, {
      field: 'steps.params',
      code: 'role_required',
      setup_id: 'setup_2',
      row_id: 'assign_1',
    });
    expect(at).toMatchObject({ level: 'row', setupId: 'setup_2', section: 'steps', rowId: 'assign_1' });
    expect(positionOf(doc, at)).toEqual({ setup: 2, row: 2 });
    const cond = locateRefusal(doc, { field: 'steps.condition', code: 'value_missing', row_id: 'c_9' });
    expect(cond).toMatchObject({ level: 'row', setupId: 'setup_2', section: 'conditions' });
  });

  it('takes the row of a warning of 08c (step_id), and the Setup alone when the row is gone', () => {
    expect(locateRefusal(doc, { field: 'value', code: 'field_unique', step_id: 'set_1' })).toMatchObject({
      level: 'row',
      setupId: 'setup_1',
    });
    expect(
      locateRefusal(doc, { field: 'steps.params', code: 'x', setup_id: 'setup_2', row_id: 'removed' }),
    ).toMatchObject({
      level: 'setup',
      setupId: 'setup_2',
      section: 'steps',
      rowId: null,
    });
  });

  it('points an old automation at its one Setup, and anything it cannot place at the automation', () => {
    const old = read({ steps: [SET_FIELD] });
    expect(locateRefusal(old, { field: 'steps.params', code: 'invalid' })).toMatchObject({
      level: 'setup',
      setupId: 'setup_1',
      section: 'steps',
    });
    expect(locateRefusal(doc, { field: 'steps.params', code: 'invalid' })).toMatchObject({
      level: 'definition',
      setupId: null,
    });
    expect(locateRefusal(doc, { field: 'trigger_event', code: 'unknown' })).toMatchObject({
      level: 'definition',
    });
  });
});

describe('the record type limits conditions and actions', () => {
  const catalogue: CatalogueIn = {
    triggers: [
      { event_type: 'inquiry.created', entity_type: 'inquiry' },
      { event_type: 'booking.created', entity_type: 'booking' },
    ],
    actions: [
      { kind: 'change_field', entity_types: ['inquiry'] },
      { kind: 'send_message', entity_types: [] },
      { kind: 'create_task', entity_types: ['inquiry', 'booking'] },
    ],
  };
  const fields: ConditionFieldIn[] = [
    {
      id: 'inquiry.stage',
      entity_type: 'inquiry',
      type: 'choice',
      label: 'Stage',
      operators: ['eq', 'in'],
      options_from: 'inquiry_stages',
    },
    {
      id: 'booking.status',
      entity_type: 'booking',
      type: 'choice',
      label: 'Status',
      operators: ['eq'],
      options_from: null,
    },
  ];

  it('offers only the actions, the kinds of condition and the fields that fit the record type', () => {
    expect(entityOfTrigger(catalogue, 'booking.created')).toBe('booking');
    expect(entityOfTrigger(catalogue, 'nobody.knows')).toBeUndefined();
    expect(actionsFor(catalogue.actions, 'booking').map((a) => a.kind)).toEqual([
      'send_message',
      'create_task',
    ]);
    expect(actionsFor(catalogue.actions, 'inquiry').map((a) => a.kind)).toEqual([
      'change_field',
      'send_message',
      'create_task',
    ]);
    // a lead has a Location, so the opening hours can be asked of it as of a booking
    expect(conditionKindsFor('inquiry')).toContain('business_hours');
    expect(conditionKindsFor('booking')).toContain('business_hours');
    expect(conditionKindsFor('task')).toEqual(['field', 'fact']);
    expect(conditionFieldsFor(fields, 'inquiry').map((f) => f.id)).toEqual(['inquiry.stage']);
    // the record type comes first: without it nothing is offered
    expect(conditionFieldsFor(fields, undefined)).toEqual([]);
  });

  it('builds for a contact and for a task as for a lead: only the parts that fit them are offered, and what is built is complete', () => {
    const wide: CatalogueIn = {
      triggers: [
        { event_type: 'contact.created', entity_type: 'contact' },
        { event_type: 'task.created', entity_type: 'task' },
      ],
      actions: [
        { kind: 'change_field', entity_types: ['inquiry'] },
        { kind: 'send_message', entity_types: ['booking', 'inquiry', 'contact'] },
        { kind: 'create_task', entity_types: ['contact', 'inquiry', 'booking'] },
        { kind: 'tag_or_list', entity_types: ['contact', 'inquiry', 'booking'] },
        { kind: 'assign', entity_types: ['inquiry', 'task'] },
      ],
    };
    const own: ConditionFieldIn[] = [
      {
        id: 'contact.city',
        entity_type: 'contact',
        type: 'text',
        label: 'City',
        operators: ['eq'],
        options_from: null,
      },
      {
        id: 'task.status',
        entity_type: 'task',
        type: 'text',
        label: 'Status',
        operators: ['eq'],
        options_from: null,
      },
      ...fields,
    ];
    expect(entityOfTrigger(wide, 'contact.created')).toBe('contact');
    expect(entityOfTrigger(wide, 'task.created')).toBe('task');
    expect(actionsFor(wide.actions, 'contact').map((a) => a.kind)).toEqual([
      'send_message',
      'create_task',
      'tag_or_list',
    ]);
    expect(actionsFor(wide.actions, 'task').map((a) => a.kind)).toEqual(['assign']);
    // a contact has tags and visits but no opening hours; a task has fields and facts only
    expect(conditionKindsFor('contact')).toEqual(['field', 'fact', 'contact_tag', 'visit']);
    expect(conditionKindsFor('task')).toEqual(['field', 'fact']);
    expect(conditionFieldsFor(own, 'contact').map((f) => f.id)).toEqual(['contact.city']);
    expect(conditionFieldsFor(own, 'task').map((f) => f.id)).toEqual(['task.status']);
    // a contact automation built with the same functions: a tag step and a task step; complete, and it fits the contact
    let doc = newDocument();
    const tag = {
      ...newAction(doc, 'tag_or_list', { random: () => 'aaaaaaaaaaaa' }),
      params: { op: 'add_tag', tag_id: STAGE },
    };
    doc = addRow(doc, 'setup_1', 'steps', tag, ENV);
    const task = newAction(doc, 'create_task', { random: () => 'bbbbbbbbbbbb' });
    doc = addRow(doc, 'setup_1', 'steps', task, ENV);
    expect(misfitProblems(doc, 'contact', wide, own)).toEqual([]);
    expect(incompleteProblems(doc)).toEqual([]);
    // and a lead-only step on a task start is marked, not dropped
    const lead = addRow(
      newDocument(),
      'setup_1',
      'steps',
      newAction(newDocument(), 'change_field', { random: () => 'cccccccccccc' }),
      ENV,
    );
    expect(misfitProblems(lead, 'task', wide, own).map((p) => p.code)).toEqual(['not_for_this_record']);
  });

  it('marks what no longer fits when the start changes to another record type', () => {
    const doc = read({
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'all',
          conditions: [
            { id: 'c_stage', type: 'condition', kind: 'fact', fact: 'inquiry.stage', op: 'eq', value: STAGE },
            { id: 'c_hours', type: 'condition', kind: 'business_hours', when: 'open' },
            { id: 'c_hidden', type: 'condition', kind: 'fact', fact: 'inquiry.secret', op: 'is_set' },
          ],
          steps: [
            SET_FIELD,
            { id: 'send', type: 'action', action: 'send_message' },
            { id: 'zap', type: 'action', action: 'zap' },
          ],
        },
      ],
    });
    const onLead = misfitProblems(doc, 'inquiry', catalogue, fields).map((p) => `${p.rowId}:${p.code}`);
    // a lead has a Location too, so its opening hours fit; only the action nobody knows is marked
    expect(onLead).toEqual(['zap:action_unknown']);
    const onBooking = misfitProblems(doc, 'booking', catalogue, fields).map((p) => `${p.rowId}:${p.code}`);
    // the lead's stage, the lead's field change; the field the list does not know is left to the server
    expect(onBooking).toEqual([
      'c_stage:not_for_this_record',
      'set_1:not_for_this_record',
      'zap:action_unknown',
    ]);
    expect(misfitProblems(doc, undefined, catalogue, fields)).toEqual([]);
  });
});

describe('the example of two Setups, built from nothing', () => {
  it('is built with the screen functions, written, opened again and written again with nothing lost', () => {
    const fact = (id: string, value: string) => ({
      id,
      type: 'condition',
      kind: 'fact',
      fact: 'inquiry.utm_source',
      op: 'eq',
      value,
    });
    let doc = newDocument();
    // Setup 1 "Google implants": source is google, then a field is set; Setup 2 "Facebook": source is facebook, then a task
    const c1 = newFieldCondition(
      doc,
      {
        id: 'inquiry.utm_source',
        entity_type: 'inquiry',
        type: 'text',
        label: 'Source',
        operators: ['eq'],
        options_from: null,
      },
      { random: () => 'cccccccccc01' },
    );
    doc = addRow(doc, 'setup_1', 'conditions', setConditionValue(c1, 'google'), ENV);
    doc = renameSetup(doc, 'setup_1', 'Google implants', ENV);
    const set = setParam(
      setParam(
        setParam(newAction(doc, 'change_field', { random: () => 'ssssssssss01' }), 'field', FIELD),
        'from',
        'value',
      ),
      'value',
      'Implants',
    );
    doc = addRow(doc, 'setup_1', 'steps', set, ENV);
    doc = addSetup(doc, sequence('bbbbbbbbbbbb'), 'Facebook');
    const second = doc.setups[1]?.id ?? '';
    const c2 = newFieldCondition(
      doc,
      {
        id: 'inquiry.utm_source',
        entity_type: 'inquiry',
        type: 'text',
        label: 'Source',
        operators: ['eq'],
        options_from: null,
      },
      { random: () => 'cccccccccc02' },
    );
    doc = addRow(doc, second, 'conditions', setConditionValue(c2, 'facebook'), ENV);
    doc = addRow(doc, second, 'steps', newAction(doc, 'create_task', { random: () => 'ssssssssss02' }), ENV);
    expect(incompleteProblems(doc)).toEqual([]);
    expect(limitReason(doc, DEFAULT_LIMITS, { add: 'step', setupId: second })).toBeNull();
    // saved: two Setups with their titles, conditions and steps
    const saved = writeDefinition(doc);
    const setups = saved.setups as {
      id: string;
      title: string;
      mode: string;
      conditions: unknown[];
      steps: { action: string }[];
    }[];
    expect(setups.map((s) => [s.title, s.mode, s.conditions.length, s.steps.map((x) => x.action)])).toEqual([
      ['Google implants', 'all', 1, ['change_field']],
      ['Facebook', 'all', 1, ['create_task']],
    ]);
    expect(setups[0]?.conditions[0]).toMatchObject(fact('cond_cccccccccc01', 'google'));
    // opened again: the same document writes the same definition, and the Setups keep their ids
    const again = read(JSON.parse(JSON.stringify(saved)));
    expect(again.setups.map((s) => s.id)).toEqual(['setup_1', second]);
    expect(writeDefinition(again)).toEqual(saved);
  });
});

describe('what is not complete', () => {
  it('says what a row, a Setup and a mode still need', () => {
    const doc = read({
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'all',
          conditions: [{ id: 'c_1', type: 'condition', kind: 'fact', fact: 'inquiry.stage', op: 'eq' }],
          steps: [
            { id: 'a', type: 'action', action: 'assign' },
            {
              id: 'b',
              type: 'action',
              action: 'change_field',
              params: { field: FIELD, from: 'path', path: 'lead.x' },
            },
          ],
        },
        { id: 'setup_2', title: '', mode: 'any', conditions: [], steps: [] },
      ],
    });
    expect(incompleteProblems(doc).map((p) => `${p.setupId}/${p.rowId ?? '-'}:${p.code}`)).toEqual([
      'setup_1/c_1:value_required',
      'setup_1/a:person_required',
      'setup_1/b:path_invalid',
      'setup_2/-:setup_empty',
      'setup_2/-:condition_required',
    ]);
    // a list operator needs at least one value; "has a value" needs none
    const c = setupAt(doc, 0).conditions[0];
    if (c?.type !== 'condition' || c.kind !== 'fact') throw new Error('expected a fact condition');
    expect(setConditionOperator(c, 'in')).toMatchObject({ op: 'in', values: [] });
    expect(setConditionOperator({ ...c, value: 'x' }, 'is_set')).not.toHaveProperty('value');
  });

  it('turns a value into a list and back, and drops it when the field changes', () => {
    const doc = read({ steps: [] });
    const stage: ConditionFieldIn = {
      id: 'inquiry.stage',
      entity_type: 'inquiry',
      type: 'choice',
      label: 'Stage',
      operators: ['eq', 'neq', 'in', 'not_in'],
      options_from: 'inquiry_stages',
    };
    const click: ConditionFieldIn = {
      id: 'inquiry.gclid',
      entity_type: 'inquiry',
      type: 'text',
      label: 'Click id',
      operators: ['is_set', 'is_empty'],
      options_from: null,
    };
    const c = setConditionValue(newFieldCondition(doc, stage), STAGE);
    const list = setConditionOperator(c, 'in');
    expect(list).toMatchObject({ op: 'in', values: [STAGE] });
    expect(list).not.toHaveProperty('value');
    expect(setConditionOperator(setConditionValues(list, ['x', 'y']), 'eq')).toMatchObject({
      op: 'eq',
      value: 'x',
    });
    // another field: its value does not belong; a click id offers only "has a value" and "is empty"
    const onClick = setConditionTarget(c, click);
    expect(onClick).toMatchObject({ target: 'inquiry.gclid', op: 'is_set' });
    expect(onClick).not.toHaveProperty('value');
    // a custom field is written as `field`, a fact as `fact`
    const custom = setConditionTarget(c, { ...click, id: FIELD });
    expect(custom.kind).toBe('field');
  });

  it('clears the value when it changes between a typed value and a value from the lead', () => {
    const step = setParam(
      setParam(newAction(read(null), 'change_field'), 'field', FIELD),
      'value',
      'Implants',
    );
    expect(valueModeOf(step)).toBe('value');
    const path = setValueMode(step, 'path');
    expect(path.params).toEqual({ field: FIELD, from: 'path' });
    expect(valueModeOf(path)).toBe('path');
    // a path is held with its braces, in lower case, in `path` (never in `value`)
    expect(setPathParam(path, 'lead.UTM_params.gclid').params).toEqual({
      field: FIELD,
      from: 'path',
      path: '{{lead.utm_params.gclid}}',
    });
    expect(setPathParam(setPathParam(path, '{{ lead.stage }}'), '').params).toEqual({
      field: FIELD,
      from: 'path',
    });
    expect(setValueMode(setPathParam(path, 'lead.stage'), 'value').params).toEqual({ field: FIELD });
    expect(setValueMode(path, 'value').params).toEqual({ field: FIELD });
    // another action: the settings of one do not belong to another
    expect(setActionKind(step, 'change_stage').params).toEqual({});
  });

  it('stores what the screen shows as chosen: a message about a booking, a tag that is put on', () => {
    const doc = read({ steps: [] });
    expect(newAction(doc, 'send_message').params).toEqual({ category: 'transactional' });
    expect(newAction(doc, 'tag_or_list').params).toEqual({ op: 'add' });
    expect(newAction(doc, 'assign').params).toEqual({});
    expect(setActionKind(newAction(doc, 'assign'), 'tag_or_list').params).toEqual({ op: 'add' });
  });

  it('lets a task have no kind: the server makes it a plain follow-up', () => {
    const doc = read({
      steps: [{ id: 'task_1', type: 'action', action: 'create_task', params: { due_in_hours: '4' } }],
    });
    expect(incompleteProblems(doc).map((p) => p.code)).not.toContain('task_type_required');
  });
});

describe('the way out of the refusal of a Setup id that comes back', () => {
  it('a copy takes a new id, so copying, removing the original and publishing never brings an old id back', () => {
    const live = {
      setups: [
        { id: 'setup_aaaaaaaaaaaa', title: '', mode: 'none', conditions: [], steps: [SET_FIELD] },
        {
          id: 'setup_bbbbbbbbbbbb',
          title: 'Second',
          mode: 'none',
          conditions: [],
          steps: [{ ...SET_FIELD, id: 'set_2' }],
        },
      ],
    };
    const earlier = new Set(idsOfDefinition(live));
    const doc = read(live);
    const copied = copySetup(doc, 'setup_bbbbbbbbbbbb', ENV);
    const copyId = copied.setups[2]?.id ?? '';
    expect(earlier.has(copyId)).toBe(false);
    const without = removeSetup(copied, 'setup_bbbbbbbbbbbb');
    const written = (writeDefinition(without) as { setups: { id: string }[] }).setups.map((x) => x.id);
    expect(written).toEqual(['setup_aaaaaaaaaaaa', copyId]);
    // the one that was dropped is not in what is sent, and the new one was never in an earlier version
    expect(written.filter((id) => id !== 'setup_aaaaaaaaaaaa' && earlier.has(id))).toEqual([]);
  });
});

describe('a Setup back to the only one', () => {
  const two = () =>
    read({
      setups: [
        { id: 'setup_aaaaaaaaaaaa', title: '', mode: 'none', conditions: [], steps: [] },
        { id: 'setup_bbbbbbbbbbbb', title: 'Second', mode: 'none', conditions: [], steps: [] },
      ],
    });
  it('takes setup_1 again when its id was never published', () => {
    const again = removeSetup(two(), 'setup_aaaaaaaaaaaa', new Set()).setups;
    expect(again.map((x) => x.id)).toEqual([OLD_FORM_SETUP_ID]);
    expect(again[0]?.title).toBe('Second');
  });
  it('takes setup_1 again only when nothing was published or the live version still has it', () => {
    expect(mayTakeFirstId(0, new Set())).toBe(true);
    expect(mayTakeFirstId(3, new Set(['setup_1', 'setup_x']))).toBe(true);
    // a later version dropped setup_1: it must not come back with other steps (the server refuses it)
    expect(mayTakeFirstId(3, new Set(['setup_x']))).toBe(false);
  });
  it('keeps an id that a published version had, since a waiting run hangs on it', () => {
    const kept = removeSetup(two(), 'setup_aaaaaaaaaaaa', new Set(['setup_bbbbbbbbbbbb'])).setups;
    expect(kept.map((x) => x.id)).toEqual(['setup_bbbbbbbbbbbb']);
  });
});

describe('put a removed row back', () => {
  it('puts it where it was, with its own id, and not twice', () => {
    const doc = read({ steps: [SET_FIELD, { id: 'odd', type: 'wait', durationMs: 60_000 }] });
    const gone = removeRow(doc, 'setup_1', 'steps', 'set_1');
    const row = setupAt(doc, 0).steps[0];
    if (!row) throw new Error('no row');
    const back = restoreRow(gone, 'setup_1', 'steps', row, 0, ENV);
    expect(setupAt(back, 0).steps.map((x) => x.id)).toEqual(['set_1', 'odd']);
    expect(restoreRow(back, 'setup_1', 'steps', row, 0, ENV)).toBe(back);
  });
});

describe('warnings never stop a save', () => {
  const marketing = (id: string): Record<string, unknown> => ({
    ...SEND,
    id,
    params: { template: 't', language: 'en', category: 'marketing' },
  });
  const source = (id: string, value: string): Record<string, unknown> => ({
    id,
    type: 'condition',
    kind: 'fact',
    fact: 'inquiry.utm_source',
    op: 'eq',
    value,
  });
  const setup = (id: string, conditions: unknown[], steps: unknown[]) => ({
    id,
    title: '',
    mode: conditions.length > 0 ? 'all' : 'none',
    conditions,
    steps,
  });

  it('warns on the second of two marketing messages that can go within an hour, in two Setups or in one', () => {
    const two = read({
      setups: [setup('setup_1', [], [marketing('m1')]), setup('setup_2', [], [marketing('m2')])],
    });
    expect(warningsOf(two).map((w) => `${w.setupId}/${w.rowId}:${w.code}`)).toEqual([
      'setup_2/m2:marketing_within_hour',
    ]);

    const one = read({
      setups: [
        setup(
          'setup_1',
          [],
          [marketing('m1'), { id: 'w', type: 'wait', durationMs: 1_800_000 }, marketing('m2')],
        ),
      ],
    });
    expect(warningsOf(one).map((w) => w.rowId)).toEqual(['m2']);
  });

  it('does not warn when the messages are an hour apart, cannot be compared, or the Setups cannot both fit', () => {
    const apart = read({
      setups: [
        setup('setup_1', [], [marketing('m1')]),
        setup('setup_2', [], [{ id: 'w', type: 'wait', durationMs: 3_600_000 }, marketing('m2')]),
      ],
    });
    expect(warningsOf(apart)).toEqual([]);
    const event = read({
      setups: [
        setup('setup_1', [], [marketing('m1')]),
        setup(
          'setup_2',
          [],
          [
            {
              id: 'e',
              type: 'wait_event',
              event: 'booking.cancelled',
              timeoutMs: 60_000,
              onTimeout: 'continue',
            },
            marketing('m2'),
          ],
        ),
      ],
    });
    expect(warningsOf(event)).toEqual([]);
    const google = read({
      setups: [
        setup('setup_1', [source('c1', 'google')], [marketing('m1')]),
        setup('setup_2', [source('c2', 'facebook')], [marketing('m2')]),
      ],
    });
    expect(exclusiveSetups(setupAt(google, 0), setupAt(google, 1))).toBe(true);
    expect(warningsOf(google)).toEqual([]);
    // the same source, or a condition that does not exclude: both may fit
    const overlap = read({
      setups: [
        setup('setup_1', [source('c1', 'google')], [marketing('m1')]),
        setup('setup_2', [source('c2', 'google')], [marketing('m2')]),
      ],
    });
    expect(warningsOf(overlap).map((w) => w.code)).toEqual(['marketing_within_hour']);
    // a message about a booking is not marketing
    const plain = read({
      setups: [
        setup(
          'setup_1',
          [],
          [SEND, { ...SEND, id: 's2', params: { template: 't', language: 'en', category: 'transactional' } }],
        ),
      ],
    });
    expect(warningsOf(plain).map((w) => w.rowId)).toEqual([]);
  });

  it('warns about a retired stage or option on a condition and a step, and nothing it is not told about', () => {
    const doc = read({
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'all',
          conditions: [
            {
              id: 'c_stage',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.stage',
              op: 'neq',
              value: STAGE,
            },
            {
              id: 'c_campaign',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.utm_campaign',
              op: 'eq',
              value: '22345678901',
            },
            {
              id: 'c_word',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.utm_campaign',
              op: 'contains',
              value: 'implant',
            },
          ],
          steps: [
            { id: 's_stage', type: 'action', action: 'change_stage', params: { stage_id: STAGE } },
            {
              id: 's_path',
              type: 'action',
              action: 'change_field',
              params: { field: FIELD, from: 'path', path: '{{lead.utm_params.gclid}}' },
            },
            {
              id: 's_known',
              type: 'action',
              action: 'change_field',
              params: { field: FIELD, from: 'path', path: '{{lead.utm_params.utm_source}}' },
            },
          ],
        },
      ],
    });
    const fields: ConditionFieldIn[] = [
      {
        id: 'inquiry.stage',
        entity_type: 'inquiry',
        type: 'choice',
        label: 'Stage',
        operators: ['eq', 'neq'],
        options_from: 'inquiry_stages',
      },
      {
        id: 'inquiry.utm_campaign',
        entity_type: 'inquiry',
        type: 'text',
        label: 'Campaign',
        operators: ['eq', 'contains'],
        options_from: null,
      },
    ];
    const out = warningsOf(doc, {
      fields,
      retiredIds: new Set([STAGE]),
    }).map((w) => `${w.rowId}:${w.code}:${w.severity}`);
    expect(out).toEqual(['c_stage:retired_stage:warning', 's_stage:retired_stage:warning']);
    // nothing given, nothing judged
    expect(warningsOf(doc)).toEqual([]);
  });
});

describe('what an automation uses', () => {
  it('counts conditions and the filter of the start as uses, not only steps', () => {
    const doc = read({
      setups: [
        {
          id: 'setup_1',
          title: '',
          mode: 'all',
          conditions: [
            {
              id: 'c_stage',
              type: 'condition',
              kind: 'fact',
              fact: 'inquiry.stage',
              op: 'in',
              values: [STAGE],
            },
            { id: 'c_tag', type: 'condition', kind: 'contact_tag', tag: STAGE, has: true },
          ],
          steps: [{ id: 's', type: 'action', action: 'change_stage', params: { stage_id: STAGE } }],
        },
      ],
      triggerFilter: { changedField: FIELD },
    });
    const fields: ConditionFieldIn[] = [
      {
        id: 'inquiry.stage',
        entity_type: 'inquiry',
        type: 'choice',
        label: 'Stage',
        operators: ['in'],
        options_from: 'inquiry_stages',
      },
    ];
    const uses = referencesOf(doc, fields).map(
      (r) => `${r.where}:${r.kind}:${r.id === STAGE ? 'stage-id' : r.id}`,
    );
    expect(uses).toEqual([
      `trigger:field:${FIELD}`,
      'condition:field:inquiry.stage',
      'condition:stage:stage-id',
      'condition:tag:stage-id',
      'step:stage:stage-id',
    ]);
    expect(changedFieldOf(doc)).toBe(FIELD);
  });
});
