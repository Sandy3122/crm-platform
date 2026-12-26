// What the message step does for each record it can start from (M16-08d B6, M16-08f F3, F5): the kind it starts with, which
// settings only a visit has, the warnings that never stop a save, and the Setup choices of the run history. Plain node.
import { describe, expect, it } from 'vitest';
import {
  type ActionStep,
  addStepDroppingPlaceholder,
  cleanVariableName,
  DEFAULT_LIMITS,
  defaultMessageKind,
  type EditorDoc,
  emptyDefinition,
  incompleteProblems,
  misfitProblems,
  newAction,
  readDefinition,
  restoreRow,
  setActionKind,
  variableNameProblem,
  visitOnlyValues,
  warningsOf,
  withoutVisitSettings,
} from './model';
import { setupChoices } from './run-words';

const read = (definition: unknown): EditorDoc => {
  const r = readDefinition(definition);
  if (!r.ok) throw new Error('unreadable');
  return r.doc;
};
const send = (id: string, params: Record<string, string>) => ({
  id,
  type: 'action',
  action: 'send_message',
  guards: [],
  params,
});
const one = (steps: unknown[], conditions: unknown[] = []) =>
  read({
    setups: [{ id: 'setup_1', title: '', mode: conditions.length ? 'all' : 'none', conditions, steps }],
  });
const CATALOGUE = { actions: [{ kind: 'send_message', entity_types: ['booking', 'inquiry', 'contact'] }] };

describe('the kind a new message starts with', () => {
  it('is an answer after "new lead", marketing for any other lead or customer start, about a visit otherwise', () => {
    expect(defaultMessageKind({ entity: 'inquiry', trigger: 'inquiry.created' })).toBe('transactional');
    expect(defaultMessageKind({ entity: 'inquiry', trigger: 'inquiry.stage_changed' })).toBe('marketing');
    expect(defaultMessageKind({ entity: 'contact', trigger: 'contact.created' })).toBe('marketing');
    expect(defaultMessageKind({ entity: 'booking' })).toBe('transactional');
    expect(defaultMessageKind({})).toBe('transactional');
    const doc = one([]);
    expect(newAction(doc, 'send_message', undefined, { entity: 'contact' }).params).toEqual({
      category: 'marketing',
    });
    expect(
      setActionKind(newAction(doc, 'assign'), 'send_message', {
        entity: 'inquiry',
        trigger: 'inquiry.created',
      }).params,
    ).toEqual({ category: 'transactional' });
  });
});

describe('a message moved from a visit to a lead or a customer', () => {
  it('marks the settings only a visit has, and an answer to a customer, and leaves everything in place', () => {
    expect(visitOnlyValues({ category: 'transactional' })).toBe(false);
    expect(visitOnlyValues({ var_1: 'first_name', var_2: 'location_name' })).toBe(false);
    expect(visitOnlyValues({ recipients: 'active' })).toBe(true);
    expect(visitOnlyValues({ reply_buttons: 'yes' })).toBe(true);
    expect(visitOnlyValues({ var_1: 'appointment_date' })).toBe(true);
    const doc = one([
      send('s1', { template: 't', language: 'en', category: 'transactional', recipients: 'active' }),
    ]);
    expect(misfitProblems(doc, 'inquiry', CATALOGUE, []).map((p) => `${p.rowId}:${p.code}`)).toEqual([
      's1:visit_only_values',
    ]);
    expect(misfitProblems(doc, 'booking', CATALOGUE, [])).toEqual([]);
    const answer = one([send('s1', { template: 't', language: 'en', category: 'transactional' })]);
    expect(misfitProblems(answer, 'contact', CATALOGUE, []).map((p) => p.code)).toEqual(['marketing_only']);
    expect(misfitProblems(answer, 'inquiry', CATALOGUE, [])).toEqual([]);
  });
});

describe('warnings of a message to a lead or a customer', () => {
  const wait = { id: 'w1', type: 'wait', durationMs: 86_400_000 };
  const check = { id: 'k1', type: 'condition', kind: 'fact', fact: 'inquiry.stage', op: 'eq', value: 'x' };
  const msg = send('s1', { template: 't', language: 'en', category: 'marketing' });
  it('says the record may have changed after a wait, unless a "Continue only if" came after it', () => {
    expect(warningsOf(one([wait, msg]), { entity: 'inquiry' }).map((w) => w.code)).toEqual([
      'changed_while_waiting',
    ]);
    expect(warningsOf(one([wait, check, msg]), { entity: 'inquiry' })).toEqual([]);
    expect(warningsOf(one([msg]), { entity: 'inquiry' })).toEqual([]);
    expect(warningsOf(one([wait, msg]), { entity: 'booking' })).toEqual([]);
  });
  it('still warns about two marketing messages within an hour on a lead start', () => {
    const second = send('s2', { template: 't', language: 'en', category: 'marketing' });
    expect(warningsOf(one([msg, second]), { entity: 'inquiry' }).map((w) => w.code)).toEqual([
      'marketing_within_hour',
    ]);
  });
  it('hints, never blocks, when "new lead" looks at ad values or the click', () => {
    const ad = (fact: string) => ({ id: 'c1', type: 'condition', kind: 'fact', fact, op: 'eq', value: 'x' });
    const doc = (fact: string) => one([msg], [ad(fact)]);
    const hint = warningsOf(doc('inquiry.latest_url.utm_campaign'), { trigger: 'inquiry.created' });
    expect(hint.map((w) => `${w.code}:${w.severity}`)).toEqual(['ad_values_on_new_lead:note']);
    expect(warningsOf(doc('inquiry.click.gclid'), { trigger: 'inquiry.created' })).toHaveLength(1);
    expect(warningsOf(doc('inquiry.latest_url.utm_campaign'), { trigger: 'inquiry.stage_changed' })).toEqual(
      [],
    );
    expect(warningsOf(doc('inquiry.stage'), { trigger: 'inquiry.created' })).toEqual([]);
  });
});

describe('the Setups to pick in the history of runs', () => {
  it('lists them only when there are several, each with its number and name', () => {
    expect(setupChoices({ setups: [{ id: 'setup_1', title: '' }] })).toEqual([]);
    expect(setupChoices(undefined)).toEqual([]);
    expect(
      setupChoices({
        setups: [
          { id: 'setup_1', title: '' },
          { id: 'setup_b', title: 'Facebook' },
        ],
      }),
    ).toEqual([
      { id: 'setup_1', title: '' },
      { id: 'setup_b', title: 'Facebook' },
    ]);
  });
});

describe('taking the visit settings out of a message', () => {
  it('clears exactly the recipients, the buttons and the visit values, and keeps the template and the lead values', () => {
    const doc = one([
      send('s1', {
        template: 't',
        language: 'en',
        category: 'transactional',
        recipients: 'active',
        reply_buttons: 'yes',
        var_1: 'appointment_date',
        var_2: 'first_name',
        var_3: 'location_name',
      }),
    ]);
    const step = doc.setups[0]?.steps[0] as ActionStep;
    const clean = withoutVisitSettings(step);
    expect(clean.params).toEqual({
      template: 't',
      language: 'en',
      category: 'transactional',
      var_2: 'first_name',
      var_3: 'location_name',
    });
    expect(visitOnlyValues(clean.params)).toBe(false);
    // the step itself and the one it came from are not touched
    expect(clean.id).toBe('s1');
    expect(step.params.recipients).toBe('active');
  });
});

describe('the name of a template value that is added', () => {
  const step = one([
    send('s1', { template: 't', language: 'en', category: 'marketing', var_1: 'first_name' }),
  ]).setups[0]?.steps[0] as ActionStep;
  it('reads {{ 1 }} as 1, and says why a name cannot be added', () => {
    expect(cleanVariableName('{{ 1 }}')).toBe('1');
    expect(cleanVariableName(' name ')).toBe('name');
    expect(variableNameProblem('', step)).toBe('empty');
    expect(variableNameProblem('{{ }}', step)).toBe('empty');
    expect(variableNameProblem('first name', step)).toBe('invalid');
    expect(variableNameProblem('a-b', step)).toBe('invalid');
    expect(variableNameProblem('{{1}}', step)).toBe('taken');
    expect(variableNameProblem('2', step)).toBeNull();
  });
});

describe('a new, empty automation', () => {
  it('holds one wait, warns at it, and can still be saved; the first step takes the wait out and "Undo" gives it back', () => {
    const doc = read(emptyDefinition());
    expect(incompleteProblems(doc)).toEqual([]);
    expect(warningsOf(doc).map((w) => `${w.rowId}:${w.code}`)).toEqual(['wait_placeholder:no_steps_yet']);
    const env = { limits: DEFAULT_LIMITS };
    const added = newAction(doc, 'create_task');
    const made = addStepDroppingPlaceholder(doc, 'setup_1', added, env);
    expect(made.doc.setups[0]?.steps.map((x) => x.id)).toEqual([added.id]);
    expect(made.dropped?.row.id).toBe('wait_placeholder');
    expect(warningsOf(made.doc).map((w) => w.code)).not.toContain('no_steps_yet');
    const back = restoreRow(
      made.doc,
      'setup_1',
      'steps',
      made.dropped?.row as never,
      made.dropped?.at ?? 0,
      env,
    );
    expect(back.setups[0]?.steps.map((x) => x.id).sort()).toEqual(['wait_placeholder', added.id].sort());
  });

  it('never takes out a wait the person made, nor one that stands among other steps', () => {
    const env = { limits: DEFAULT_LIMITS };
    const own = one([{ id: 'w1', type: 'wait', durationMs: 3_600_000 }]);
    const a = addStepDroppingPlaceholder(own, 'setup_1', newAction(own, 'create_task'), env);
    expect(a.dropped).toBeNull();
    expect(a.doc.setups[0]?.steps).toHaveLength(2);
    const several = one([
      { id: 'wait_placeholder', type: 'wait', durationMs: 3_600_000 },
      send('s1', { template: 't', language: 'en', category: 'marketing' }),
    ]);
    const b = addStepDroppingPlaceholder(several, 'setup_1', newAction(several, 'create_task'), env);
    expect(b.dropped).toBeNull();
    expect(b.doc.setups[0]?.steps).toHaveLength(3);
  });
});
