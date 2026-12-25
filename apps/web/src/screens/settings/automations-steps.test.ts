// The pure rules behind the Automations editor (M6-16, M6-17): a definition read into editable steps and written
// back, the order, and every code said in words. Plain node: no DOM, no network, no database.
//
// The point of these tests is the LOSSLESS round trip. A step shape this version of the screen does not understand
// is kept exactly as it came, so an older screen can never empty a newer automation when somebody presses Save.
import { describe, expect, it } from 'vitest';
import {
  actionKindOf,
  definitionErrorWords,
  draftBody,
  durationWords,
  guardWords,
  hasSetups,
  isFieldCondition,
  moveStep,
  newStep,
  noticeWords,
  permissionsWords,
  readSteps,
  removeStep,
  replaceStep,
  type SummaryNames,
  stepLine,
  taskTypeWords,
  waitWords,
  withSteps,
  writeSteps,
} from './automations-steps';
import { outcomeWord, readable, runLine, statusLine, statusWord, triggerWord } from './automations-words';

const NAMES: SummaryNames = {
  tagLabel: (id: string) => (id === 'tag-1' ? 'Needs a call' : undefined),
  roleName: (id: string) => (id === 'role-1' ? 'Front desk' : undefined),
};

/** A definition as the API answers it; the tests also pass shapes a broken server could send. */
const definition = (steps: unknown) => ({ steps }) as { steps: Record<string, unknown>[] };

const WAIT: Record<string, unknown> = {
  id: 'wait',
  type: 'wait_anchor',
  anchor: 'booking.starts_at',
  offsetMs: -86_400_000,
};
const TASK: Record<string, unknown> = {
  id: 'task',
  type: 'action',
  action: 'create_task',
  guards: ['booking_active'],
  params: { type_code: 'follow_up', due_in_hours: '24' },
};

describe('reading and writing a definition', () => {
  it('reads the steps it knows and writes them back unchanged', () => {
    const steps = readSteps(definition([WAIT, TASK]));
    expect(steps).toHaveLength(2);
    expect(writeSteps(steps)).toEqual([WAIT, TASK]);
  });

  it('keeps a step it does not understand exactly as it came', () => {
    const future = { id: 'new', type: 'branch', kind: 'nobody_knows', extra: { deep: [1, 2] } };
    const steps = readSteps(definition([WAIT, future]));
    expect(steps[1]?.type).toBe('raw');
    expect(writeSteps(steps)[1]).toEqual(future);
  });

  it('keeps a condition with an unknown key, comparison or kind as it came, and still edits the usual ones', () => {
    const unknown = [
      { id: 'a', type: 'condition', kind: 'field', field: 'source', op: 'in', values: ['x', 'y'] },
      { id: 'b', type: 'condition', kind: 'field', field: 'source', op: 'eq', value: 'x', values: ['y'] },
      { id: 'c', type: 'condition', kind: 'field', field: 'source', op: 'contains', value: 'x' },
      { id: 'd', type: 'condition', kind: 'field', field: 'amount', op: 'gt', value: 5 },
      { id: 'e', type: 'condition', kind: 'fact', fact: 'click_id_present', is: true },
      { id: 'f', type: 'condition', kind: 'business_hours', when: 'open', extra: 1 },
    ];
    const steps = readSteps(definition(unknown));
    expect(steps.map((s) => s.type)).toEqual(unknown.map(() => 'raw'));
    expect(writeSteps(steps)).toEqual(unknown);
    // control: the conditions of today are still read as fields the person can edit
    const today = [
      { id: 'g', type: 'condition', kind: 'field', field: 'source', op: 'eq', value: 'x' },
      { id: 'h', type: 'condition', kind: 'field', field: 'source', op: 'is_set' },
      { id: 'i', type: 'condition', kind: 'business_hours', when: 'closed' },
      { id: 'j', type: 'condition', kind: 'contact_tag', tag: 'tag-1', has: false },
    ];
    const read = readSteps(definition(today));
    expect(read.map((s) => s.type)).toEqual(today.map(() => 'condition'));
    expect(writeSteps(read)).toEqual(today);
  });

  it('saving keeps what is stored next to the steps, and a definition made of Setups is known as one', () => {
    const stored = { steps: [WAIT], triggerFilter: { field: 'stage' }, syncGraceMs: 5 };
    expect(withSteps(stored, readSteps(definition([WAIT, TASK])))).toEqual({
      triggerFilter: { field: 'stage' },
      syncGraceMs: 5,
      steps: [WAIT, TASK],
    });
    expect(withSteps(null, [])).toEqual({ steps: [] });
    expect(hasSetups({ setups: [{ id: 's1', steps: [WAIT] }] })).toBe(true);
    expect([hasSetups(stored), hasSetups(null), hasSetups(undefined)]).toEqual([false, false, false]);
  });

  it('an empty or broken definition reads as no steps, never as a crash', () => {
    expect(readSteps(undefined)).toEqual([]);
    expect(readSteps(definition(undefined))).toEqual([]);
    expect(readSteps(definition('not a list'))).toEqual([]);
  });
});

describe('what the screen does not know comes back unchanged', () => {
  const unknownParts: Record<string, unknown>[] = [
    // a number and a yes/no value in the settings of a step
    { id: 'n', type: 'action', action: 'create_task', params: { type_code: 'follow_up', due_in_hours: 24 } },
    { id: 'y', type: 'action', action: 'notify_staff', params: { notice: 'new_enquiry', urgent: true } },
    // a key of the step itself, a guard that is not a word, settings that are not a list of words
    { id: 'k', type: 'action', action: 'exit', branch: 'b', note: { deep: [1, null] } },
    { id: 'g', type: 'action', action: 'create_task', guards: [{ code: 'x' }], params: {} },
    { id: 'p', type: 'action', action: 'assign', params: ['a'] },
    { id: 'd', type: 'action', action: 'exit', dropAfterMs: null },
    // the actions of M16-08c part 1 and an action nobody knows
    {
      id: 'f',
      type: 'action',
      action: 'change_field',
      params: { field: 'lead.cf_1', value: 12, path: '{{lead.utm_params.gclid}}' },
    },
    { id: 's', type: 'action', action: 'change_stage', params: { stage_id: 's1', lost_reason: 'r1' } },
    { id: 'l', type: 'action', action: 'change_location', params: { location_id: 'l1' } },
    {
      id: 'a',
      type: 'action',
      action: 'assign',
      params: { membership_id: 'm1' },
      guards: ['booking_active'],
    },
    { id: 'z', type: 'action', action: 'from_the_future', params: { x: 1 } },
    // a wait with another key or no anchor, a step with no id
    { id: 'w1', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 5, jitter: 2 },
    { id: 'w2', type: 'wait_anchor', offsetMs: 5 },
    { id: 'w3', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: -5_400_000 },
    { id: 'w4', type: 'wait_anchor', anchor: 'booking.starts_at', offsetMs: 366 * 3_600_000 },
    { id: 'w5', type: 'wait_anchor', anchor: 'booking.ends_at', offsetMs: -86_400_000 },
    { id: 'w6', type: 'wait_event', event: 'x.y' },
    { type: 'action', action: 'exit' },
    { id: 'c', type: 'condition', kind: 'contact_tag', tag: 'tag-1' },
  ];

  it('keeps each of those steps whole, and says its name', () => {
    const steps = readSteps(definition(unknownParts));
    expect(steps.map((s) => `${s.id}:${s.type}`)).toEqual(
      unknownParts.map((p, i) => `${p.id ?? `step_${i + 1}`}:raw`),
    );
    expect(writeSteps(steps)).toEqual(unknownParts);
    const named = (i: number) => stepLine(steps[i] as never, NAMES);
    expect(named(6)).toBe('Set a field');
    expect(named(7)).toBe('Move it to another stage');
    expect(named(10)).toBe('From the future');
    expect(actionKindOf(steps[6] as never)).toBe('change_field');
    expect(actionKindOf(steps[11] as never)).toBeUndefined();
    expect(stepLine(steps[16] as never, NAMES)).toBe('Wait for something to happen');
    expect(isFieldCondition({ id: 'a', type: 'raw', raw: { type: 'condition', kind: 'field' } })).toBe(true);
  });

  it('still reads the steps of today as steps a person can change, empty lists and all', () => {
    const today = [
      WAIT,
      { ...WAIT, id: 'w48', offsetMs: 48 * 3_600_000 },
      { ...WAIT, id: 'w365', offsetMs: -365 * 86_400_000 },
      { ...WAIT, id: 'w7', offsetMs: -7 * 3_600_000 },
      TASK,
      { id: 'e', type: 'action', action: 'exit', guards: [], params: {} },
      { id: 'x', type: 'action', action: 'exit' },
    ];
    const read = readSteps(definition(today));
    expect(read.map((s) => s.type)).toEqual([
      'wait_anchor',
      'wait_anchor',
      'wait_anchor',
      'wait_anchor',
      'action',
      'action',
      'action',
    ]);
    expect(writeSteps(read)).toEqual(today);
  });

  it('an edit of one known step leaves every other step and every key of the automation as it was', () => {
    const stored = {
      steps: [WAIT, TASK, ...unknownParts],
      triggerFilter: { field: 'stage', op: 'eq', value: 's1' },
      conditions: [{ kind: 'x', n: 1, ok: true }],
      future: { a: [1, 2] },
    };
    const read = readSteps(stored);
    const wait = read[0];
    if (wait?.type !== 'wait_anchor') throw new Error('the first step is the wait');
    // change the known wait, move the last step to the front, remove the second
    const edited = removeStep(
      moveStep(replaceStep(read, 0, { ...wait, offsetMs: 0 }), read.length - 1, 1 - read.length),
      2,
    );
    const body = draftBody(
      {
        trigger_event: 'inquiry.created',
        allow_chained: true,
        draft: { trigger_event: 'inquiry.created', allow_chained: true, definition: stored, other: 'kept' },
      },
      edited,
    );
    const definitionBack = body.definition as Record<string, unknown>;
    expect(body).toMatchObject({ trigger_event: 'inquiry.created', allow_chained: true, other: 'kept' });
    expect(definitionBack.triggerFilter).toEqual(stored.triggerFilter);
    expect(definitionBack.conditions).toEqual(stored.conditions);
    expect(definitionBack.future).toEqual(stored.future);
    const steps = definitionBack.steps as Record<string, unknown>[];
    expect(steps).toHaveLength(stored.steps.length - 1);
    expect(steps[1]).toEqual({ ...WAIT, offsetMs: 0 });
    // every step it did not touch is equal to the stored one
    for (const original of unknownParts) {
      if (original === unknownParts[unknownParts.length - 1]) continue;
      expect(steps).toContainEqual(original);
    }
    expect(steps[0]).toEqual(unknownParts[unknownParts.length - 1]);
  });

  it('with no draft, the live version is the base and nothing is added', () => {
    const live = { steps: [WAIT], triggerFilter: { a: 1 } };
    const body = draftBody(
      { trigger_event: 'x.y', allow_chained: false, definition: live, draft: null },
      readSteps(live),
    );
    expect(body).toEqual({ trigger_event: 'x.y', allow_chained: false, definition: live });
  });
});

describe('the order', () => {
  const steps = readSteps(definition([WAIT, TASK]));

  it('moves a step and leaves the rest alone', () => {
    const moved = moveStep(steps, 0, 1);
    expect(moved.map((s) => s.id)).toEqual(['task', 'wait']);
    expect(steps.map((s) => s.id)).toEqual(['wait', 'task']); // the original is untouched
  });

  it('refuses to move past either end', () => {
    expect(moveStep(steps, 0, -1).map((s) => s.id)).toEqual(['wait', 'task']);
    expect(moveStep(steps, 1, 1).map((s) => s.id)).toEqual(['wait', 'task']);
  });

  it('removes and replaces one step', () => {
    expect(removeStep(steps, 0).map((s) => s.id)).toEqual(['task']);
    const first = steps[0];
    if (!first || first.type !== 'wait_anchor') throw new Error('the first step is the wait');
    const changed = replaceStep(steps, 0, { ...first, offsetMs: 0 });
    expect(writeSteps(changed)[0]).toMatchObject({ offsetMs: 0 });
  });

  it('a new step gets an id nothing else has', () => {
    const added = newStep('action', steps, 'create_task');
    expect(steps.some((s) => s.id === added.id)).toBe(false);
    expect(newStep('wait', [...steps, added], 'create_task').id).not.toBe(added.id);
  });
});

describe('words for the people who read the screen', () => {
  it('says a length of time in whole units', () => {
    expect(durationWords(86_400_000)).toBe('1 day');
    expect(durationWords(7_200_000)).toBe('2 hours');
    expect(durationWords(-172_800_000)).toBe('2 days');
    expect(durationWords(3_600_000)).toBe('1 hour');
    expect(durationWords(1_800_000)).toBe('30 minutes');
  });

  it('says the wait as a clinic would say it', () => {
    expect(waitWords({ offsetMs: -86_400_000 } as never)).toContain('1 day before the booking starts');
    expect(waitWords({ offsetMs: 7_200_000 } as never)).toContain('2 hours after the booking starts');
    expect(waitWords({ offsetMs: 0 } as never)).toBe('When the booking starts');
  });

  it('says a step with its checks in one line, and names no code', () => {
    const [wait, task] = readSteps(definition([WAIT, TASK]));
    expect(stepLine(wait as never, NAMES)).toBe('Wait until 1 day before the booking starts');
    const line = stepLine(task as never, NAMES);
    expect(line).toBe('Open a "Follow up" activity, due in 24 hours. Only while the booking is still on.');
    expect(line).not.toContain('booking_active');
    expect(line).not.toContain('follow_up');
    expect(line).not.toContain(' - ');
  });

  it('names the tag and the role it was given, and says so when one is gone', () => {
    const tag = readSteps({
      steps: [
        {
          id: 'a',
          type: 'action',
          action: 'tag_or_list',
          guards: [],
          params: { op: 'add', tag_id: 'tag-1' },
        },
      ],
    })[0];
    expect(stepLine(tag as never, NAMES)).toContain('"Needs a call"');
    const gone = readSteps(
      definition([{ id: 'a', type: 'action', action: 'assign', guards: [], params: { role_id: 'role-9' } }]),
    )[0];
    expect(stepLine(gone as never, NAMES)).toContain('a role that is gone');
  });

  it('turns a guard code into the check it makes', () => {
    expect(guardWords('not_rebooked')).toBe('Only if the booking has not been moved');
    expect(guardWords('something_new')).toBe('Something new'); // a code nobody knows is still readable
  });

  it('says a refused definition in words, and falls back readably', () => {
    expect(definitionErrorWords('steps.params', 'template_required')).toBe(
      'A message step needs a template.',
    );
    expect(definitionErrorWords('steps', 'required')).toContain('at least one step');
    expect(definitionErrorWords('steps.mystery', 'brand_new')).toContain('brand new');
  });
});

describe('a step that has nothing chosen yet', () => {
  it('says the kind is not chosen instead of describing one nobody picked', () => {
    const [step] = readSteps(
      definition([{ id: 's', type: 'action', action: 'create_task', guards: [], params: {} }]),
    );
    expect(stepLine(step as never, NAMES)).toBe('Open a staff activity (kind not chosen yet)');
    const [notice] = readSteps(
      definition([{ id: 's', type: 'action', action: 'notify_staff', guards: [], params: {} }]),
    );
    expect(stepLine(notice as never, NAMES)).toBe('Tell the staff (notice not chosen yet)');
  });

  it('says the kinds and notices in words, and keeps a code it does not know readable', () => {
    expect(taskTypeWords('recall_call')).toBe('Call to invite back');
    expect(taskTypeWords('check_in_by_phone')).toBe('Check in by phone');
    expect(noticeWords('new_enquiry')).toBe('A new lead came in');
  });

  it('says the permissions a publish needs as what the person may do, never as a code', () => {
    expect(permissionsWords(['conversations.manage', 'tasks.manage'])).toBe(
      'manage conversations and manage activities',
    );
    expect(permissionsWords(['tasks.manage'])).not.toContain('tasks.manage');
  });
});

describe('the words for a workflow and its runs', () => {
  it('says what starts it from the event type, not the raw code', () => {
    expect(triggerWord('booking.created')).toBe('When a booking is made');
    expect(triggerWord('booking.cancelled')).toBe('When a booking is cancelled');
    expect(triggerWord('made.up')).toBe('When this happens: made up');
  });

  it('says the state and what it means', () => {
    expect(statusWord('active')).toBe('On');
    expect(statusLine({ status: 'active', pause_reason: null, version: 2 })).toBe('Running on version 2.');
    expect(statusLine({ status: 'paused', pause_reason: 'circuit_breaker', version: 2 })).toContain(
      'safety limit',
    );
    expect(statusLine({ status: 'paused', pause_reason: 'manual', version: 2 })).toContain('by a person');
  });

  it('says a run with its reason, and never shows a raw reason code', () => {
    expect(runLine({ state: 'completed', reason: null })).toBe('Finished');
    expect(runLine({ state: 'exited', reason: 'condition_false' })).toBe(
      'Stopped early: a condition was not true',
    );
    expect(runLine({ state: 'blocked', reason: 'blocked_no_contact' })).not.toContain('blocked_no_contact');
  });

  it('says a step outcome in words', () => {
    expect(outcomeWord('held_breaker')).toBe('Held back by the safety limit');
    expect(outcomeWord('wait_over')).toBe('The wait ended');
    expect(outcomeWord('a_new_outcome')).toBe('A new outcome');
    expect(readable('held_attention')).toBe('held attention');
  });
});
