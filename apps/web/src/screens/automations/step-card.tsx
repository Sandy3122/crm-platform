// One step of a Setup (M16-08d): an action or a wait. An action is what the platform does (change a field, the stage or the
// Location, assign, create a task, tell the staff, put a tag on, send a message, stop); a wait is a time, a date, or an event.
// Every control picks from a list the API gave or takes a number; the one text a person types is the value of a field, which
// can also come from the lead by a path (value-field.tsx). A step the screen does not know (a raw one) is shown as a card
// that can be moved and removed and is written back exactly as it came.

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { instantToZonedInput, zonedInputToInstant } from '@/lib/format';
import { entityLabel } from '@/nav/labels';
import { SelectField } from '@/records/form-fields';
import { lower, t } from '@/records/t';
import { TemplateFields } from '../settings/template-fields';
import { ConditionRow } from './condition-row';
import { EntryField, useAttempts, useEntry, useHold } from './entry';
import {
  isCalendarDate,
  lengthOf,
  parseNumber,
  parseWhole,
  sizeText,
  type Unit,
  unitOf,
} from './entry-rules';
import { type Lookups, optionLabel, optionsOf } from './lookups';
import {
  type ActionStep,
  actionsFor,
  cleanVariableName,
  type EditorStep,
  PARAM_CHOICES,
  setActionKind,
  setParam,
  setPathParam,
  setValueMode,
  type ValueMode,
  valueModeOf,
  variableNameProblem,
  visitOnlyValues,
  type WaitAnchorStep,
  type WaitEventStep,
  type WaitStep,
  withoutVisitSettings,
} from './model';
import { RowCard, type RowNote } from './row-card';
import {
  APPROVED_VARIABLE_FIELDS,
  categoryWords,
  DAY_MS,
  durationWords,
  guardWords,
  LEAD_VARIABLE_FIELDS,
  MESSAGE_CATEGORIES,
  NOTICES,
  noticeWords,
  RECIPIENT_SETS,
  recipientWords,
  TAG_OPERATIONS,
  TASK_TYPES,
  taskTypeWords,
  variableWords,
} from './step-words';
import { ValueField } from './value-field';
import {
  actionTitle,
  advancedStepHint,
  advancedStepWords,
  capital,
  entryWords,
  paramChoiceWords,
  rowPhrase,
  type SummaryNames,
  stepTitle,
  triggerWord,
  workingSourceHint,
} from './words';

const QUIET = 'text-[length:var(--text-sm)] text-[var(--color-muted)]';
const GRID2 = 'grid items-start gap-3 sm:grid-cols-2';

/* ---- time ---- */

/** The shortest wait the engine takes. */
const MIN_WAIT_MS = 60_000;

/**
 * A length of time as a number and a unit. Both stay as the person set them: the unit never changes by itself (1 hour, then
 * backspace, then 2 is 2 hours), and a number that is out of range is said, never cut to fit. The automation gets a length only
 * when the number and the unit read cleanly.
 */
function DurationFields({
  name,
  label,
  ms,
  min,
  max,
  onChange,
  disabled,
}: {
  name: string;
  label: string;
  ms: number;
  min: number;
  max: number;
  onChange: (ms: number) => void;
  disabled: boolean;
}) {
  const [unit, setUnit] = useState<Unit>(() => unitOf(ms));
  const last = useRef(ms);
  // the length changed from outside (another version loaded): the unit follows it; our own change never moves it
  useEffect(() => {
    if (ms !== last.current) {
      last.current = ms;
      setUnit(unitOf(ms));
    }
  }, [ms]);
  const entry = useEntry({
    name: `${name}.size`,
    external: sizeText(ms, unit),
    commit: (text) => {
      const length = lengthOf(text, unit, min, max);
      if (!length.ok) return entryWords.length(length.reason, durationWords(min), durationWords(max));
      last.current = length.ms;
      onChange(length.ms);
      return null;
    },
  });
  // another unit is another range: the number is read again with it (too long in days, too short in minutes) and says so
  const firstUnit = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of unit asks for a new reading
  useEffect(() => {
    if (firstUnit.current) {
      firstUnit.current = false;
      return;
    }
    entry.revalidate();
  }, [unit]);
  return (
    <fieldset disabled={disabled} className="m-0 grid min-w-0 gap-3 border-0 p-0 sm:grid-cols-2">
      <Field
        name={`${name}.size`}
        label={label}
        inputMode="decimal"
        value={entry.text}
        isInvalid={entry.error !== null}
        {...(entry.error ? { errorMessage: entry.error } : {})}
        onChange={entry.onChange}
        onBlur={entry.onBlur}
      >
        <Input />
      </Field>
      <SelectField
        name={`${name}.unit`}
        label={t('builder.wait.unit', 'Minutes, hours or days')}
        value={unit}
        options={[
          { id: 'minutes', label: t('builder.wait.minutes', 'Minutes') },
          { id: 'hours', label: t('builder.wait.hours', 'Hours') },
          { id: 'days', label: t('builder.wait.days', 'Days') },
        ]}
        onChange={(v) => {
          entry.hold();
          setUnit(v as Unit);
        }}
      />
    </fieldset>
  );
}

const MAX_WAIT_MS = 60 * DAY_MS;
/** The longest due time of a task, in hours (the server's own limit). */
const MAX_DUE_HOURS = 24 * 90;
const MAX_ANCHOR_MS = 365 * DAY_MS;

function WaitControls({
  step,
  onChange,
  disabled,
}: {
  step: WaitStep;
  onChange: (s: EditorStep) => void;
  disabled: boolean;
}) {
  return (
    <DurationFields
      name={step.id}
      label={t('builder.wait.howLong', 'How long')}
      ms={step.durationMs}
      min={MIN_WAIT_MS}
      max={MAX_WAIT_MS}
      disabled={disabled}
      onChange={(ms) => onChange({ ...step, durationMs: ms })}
    />
  );
}

/** The dates a wait can count from: the visit's own times for a booking, and a date field of the record. */
export function anchorOptions(lookups: Lookups): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  if (lookups.entity === 'booking') {
    out.push(
      { id: 'booking.starts_at', label: t('builder.anchor.optStarts', 'When the visit starts') },
      { id: 'booking.ends_at', label: t('builder.anchor.optEnds', 'When the visit ends') },
      {
        id: 'booking_attendee.attended_at',
        label: t('builder.anchor.optAttended', 'When the visit is marked as attended'),
      },
    );
  }
  for (const f of lookups.conditionFields)
    if (
      f.entity_type === lookups.entity &&
      (f.type === 'date' || f.type === 'datetime') &&
      f.id.includes('.cf_')
    )
      out.push({ id: f.id, label: f.label });
  return out;
}

function WaitUntilControls({
  step,
  lookups,
  onChange,
  disabled,
}: {
  step: WaitAnchorStep;
  lookups: Lookups;
  onChange: (s: EditorStep) => void;
  disabled: boolean;
}) {
  const options = anchorOptions(lookups);
  if (step.anchor !== '' && !options.some((o) => o.id === step.anchor))
    options.unshift({
      id: step.anchor,
      label: t('builder.anchor.other', 'A date this screen does not list'),
    });
  const side = step.offsetMs < 0 ? 'before' : 'after';
  return (
    <div className="flex flex-col gap-3">
      <SelectField
        name={`${step.id}.anchor`}
        label={t('builder.wait.anchor', 'Count from')}
        value={step.anchor}
        options={options}
        placeholder={t('builder.wait.pickAnchor', 'Pick a date')}
        isDisabled={disabled}
        onChange={(v) => onChange({ ...step, anchor: v })}
      />
      <DurationFields
        name={step.id}
        label={t('builder.wait.howLong', 'How long')}
        ms={Math.abs(step.offsetMs)}
        min={0}
        max={MAX_ANCHOR_MS}
        disabled={disabled}
        onChange={(ms) => onChange({ ...step, offsetMs: side === 'before' ? -ms : ms })}
      />
      <SelectField
        name={`${step.id}.side`}
        label={t('builder.wait.side', 'Before or after that date')}
        value={side}
        isDisabled={disabled}
        options={[
          { id: 'before', label: t('builder.wait.before', 'Before it') },
          { id: 'after', label: t('builder.wait.after', 'After it') },
        ]}
        onChange={(v) =>
          onChange({ ...step, offsetMs: v === 'before' ? -Math.abs(step.offsetMs) : Math.abs(step.offsetMs) })
        }
      />
    </div>
  );
}

function WaitEventControls({
  step,
  lookups,
  onChange,
  disabled,
}: {
  step: WaitEventStep;
  lookups: Lookups;
  onChange: (s: EditorStep) => void;
  disabled: boolean;
}) {
  const events = (lookups.catalogue?.triggers ?? []).filter((x) => x.entity_type === lookups.entity);
  const options = events.map((e) => ({ id: e.event_type, label: triggerWord(e.event_type) }));
  if (step.event !== '' && !options.some((o) => o.id === step.event))
    options.unshift({ id: step.event, label: triggerWord(step.event) });
  return (
    <div className="flex flex-col gap-3">
      <SelectField
        name={`${step.id}.event`}
        label={t('builder.waitEvent.what', 'Wait for')}
        value={step.event}
        options={options}
        isDisabled={disabled}
        placeholder={t('builder.waitEvent.pick', 'Pick what to wait for')}
        onChange={(v) => onChange({ ...step, event: v })}
      />
      <DurationFields
        name={step.id}
        label={t('builder.waitEvent.giveUp', 'Give up waiting after')}
        ms={step.timeoutMs}
        min={MIN_WAIT_MS}
        max={MAX_WAIT_MS}
        disabled={disabled}
        onChange={(ms) => onChange({ ...step, timeoutMs: ms })}
      />
      <SelectField
        name={`${step.id}.timeout`}
        label={t('builder.waitEvent.then', 'If it does not happen')}
        value={step.onTimeout}
        isDisabled={disabled}
        options={[
          { id: 'continue', label: t('builder.waitEvent.continue', 'Carry on with the next step') },
          { id: 'exit', label: t('builder.waitEvent.exit', 'Stop here') },
        ]}
        onChange={(v) => onChange({ ...step, onTimeout: v === 'exit' ? 'exit' : 'continue' })}
      />
    </div>
  );
}

/* ---- actions ---- */

function ChoiceParam({
  step,
  keyName,
  onChange,
  disabled,
}: {
  step: ActionStep;
  keyName: 'if_filled' | 'if_closed' | 'if_assigned';
  onChange: (s: ActionStep) => void;
  disabled: boolean;
}) {
  const words = paramChoiceWords(keyName);
  const choice = PARAM_CHOICES[keyName];
  return (
    <SelectField
      name={`${step.id}.${keyName}`}
      label={words.label}
      value={step.params[keyName] ?? choice.default}
      isDisabled={disabled}
      options={choice.values.map((o) => ({ id: o, label: words.options[o] ?? o }))}
      onChange={(v) => onChange(setParam(step, keyName, v === choice.default ? undefined : v))}
    />
  );
}

function TypedFieldValue({
  step,
  type,
  optionsFrom,
  fieldId,
  lookups,
  onChange,
  disabled,
}: {
  step: ActionStep;
  type: string;
  optionsFrom: string | null;
  fieldId: string;
  lookups: Lookups;
  onChange: (s: ActionStep) => void;
  disabled: boolean;
}) {
  const value = step.params.value ?? '';
  if (type === 'choice') {
    const options = optionsOf(lookups.choices, optionsFrom, fieldId);
    const list = options.map((o) => ({ id: o.id, label: optionLabel(o) }));
    if (value !== '' && !options.some((o) => o.id === value))
      list.unshift({ id: value, label: t('builder.condition.goneValue', 'A choice that is gone') });
    return (
      <SelectField
        name={`${step.id}.value`}
        label={t('builder.value.label', 'Value')}
        value={value}
        isDisabled={disabled}
        options={list}
        placeholder={t('builder.condition.pickValue', 'Pick a value')}
        onChange={(v) => onChange(setParam(step, 'value', v))}
      />
    );
  }
  if (type === 'boolean') {
    return (
      <SelectField
        name={`${step.id}.value`}
        label={t('builder.value.label', 'Value')}
        value={value}
        isDisabled={disabled}
        options={[
          { id: 'true', label: t('builder.condition.yes', 'Yes') },
          { id: 'false', label: t('builder.condition.no', 'No') },
        ]}
        placeholder={t('builder.condition.pickValue', 'Pick a value')}
        onChange={(v) => onChange(setParam(step, 'value', v))}
      />
    );
  }
  return (
    <EntryField
      name={`${step.id}.value`}
      label={t('builder.value.label', 'Value')}
      {...(type === 'datetime' ? { description: entryWords.zone(lookups.zone) } : {})}
      external={type === 'datetime' && value !== '' ? instantToZonedInput(value, lookups.zone) : value}
      disabled={disabled}
      inputMode={type === 'number' ? 'decimal' : 'text'}
      type={type === 'date' ? 'date' : type === 'datetime' ? 'datetime-local' : 'text'}
      commit={(text) => {
        if (text.trim() === '') {
          onChange(setParam(step, 'value', undefined));
          return null;
        }
        if (type === 'number') {
          const n = parseNumber(text);
          if (n === null) return entryWords.number();
          onChange(setParam(step, 'value', String(n)));
        } else if (type === 'date') {
          if (!isCalendarDate(text)) return entryWords.date();
          onChange(setParam(step, 'value', text));
        } else if (type === 'datetime') {
          const instant = zonedInputToInstant(text, lookups.zone);
          if (instant === null) return entryWords.datetime();
          onChange(setParam(step, 'value', instant));
        } else onChange(setParam(step, 'value', text));
        return null;
      }}
    />
  );
}

function ChangeFieldControls({
  step,
  lookups,
  onChange,
  disabled,
}: {
  step: ActionStep;
  lookups: Lookups;
  onChange: (s: ActionStep) => void;
  disabled: boolean;
}) {
  const attempts = useAttempts();
  const fields = lookups.actionFields;
  const current = fields.find((f) => f.id === step.params.field);
  const options = fields.map((f) => ({ id: f.id, label: f.label }));
  if (step.params.field && !current)
    options.unshift({ id: step.params.field, label: t('builder.condition.gone', 'A field that is gone') });
  const mode: ValueMode = valueModeOf(step);
  const working = current?.label.trim().toLocaleLowerCase() === 'working source';
  return (
    <div className="flex flex-col gap-3">
      <SelectField
        name={`${step.id}.field`}
        label={t('builder.field.which', 'Field to change')}
        description={working ? workingSourceHint() : undefined}
        value={step.params.field ?? ''}
        isDisabled={disabled}
        options={options}
        placeholder={t('builder.field.pick', 'Pick a field')}
        onChange={(id) => onChange(setParam(step, 'field', id))}
      />
      {step.params.field ? (
        <ValueField
          name={step.id}
          label={t('builder.value.label', 'Value')}
          mode={mode}
          canPath
          disabled={disabled}
          onMode={(next) => onChange(setValueMode(step, next))}
          pathText={step.params.path ?? ''}
          onPathText={(text) => onChange(setPathParam(step, text))}
          paths={lookups.paths}
          attempts={attempts}
          typed={
            <TypedFieldValue
              step={step}
              type={current?.type ?? 'text'}
              optionsFrom={current?.options_from ?? null}
              fieldId={step.params.field}
              lookups={lookups}
              onChange={onChange}
              disabled={disabled}
            />
          }
        />
      ) : null}
      <ChoiceParam step={step} keyName="if_filled" onChange={onChange} disabled={disabled} />
    </div>
  );
}

function listOf(lookups: Lookups, list: string) {
  return optionsOf(lookups.choices, list, '');
}

/** The id of a first choice that means "nothing chosen" (a real item of the list, so it can be picked again). */
const NONE = '__none';

function PickList({
  step,
  keyName,
  label,
  list,
  lookups,
  placeholder,
  none,
  onChange,
  disabled,
}: {
  step: ActionStep;
  keyName: string;
  label: string;
  list: string;
  lookups: Lookups;
  placeholder: string;
  /** the words of a first choice that clears the value (an optional setting); none: the value is required */
  none?: string;
  onChange: (s: ActionStep) => void;
  disabled: boolean;
}) {
  const options = listOf(lookups, list).map((o) => ({ id: o.id, label: optionLabel(o) }));
  if (none) options.unshift({ id: NONE, label: none });
  const current = step.params[keyName] ?? '';
  if (current !== '' && !options.some((o) => o.id === current))
    options.unshift({ id: current, label: t('builder.condition.goneValue', 'A choice that is gone') });
  return (
    <SelectField
      name={`${step.id}.${keyName}`}
      label={label}
      value={current === '' && none ? NONE : current}
      isDisabled={disabled}
      options={options}
      placeholder={placeholder}
      onChange={(v) => onChange(setParam(step, keyName, v === NONE ? undefined : v))}
    />
  );
}

function MessageControls({
  step,
  entity,
  onChange,
  disabled,
}: {
  step: ActionStep;
  /** the record the automation starts from: a visit's message has people and buttons, a lead's or a customer's has neither */
  entity: string | undefined;
  onChange: (s: ActionStep) => void;
  disabled: boolean;
}) {
  const variables = Object.entries(step.params).filter(([k]) => k.startsWith('var_'));
  const booking = lower(entityLabel('booking', 'one'));
  const lead = lower(entityLabel('inquiry', 'one'));
  const task = lower(entityLabel('task', 'one'));
  const about = entity === 'inquiry' || entity === 'contact';
  const record = lower(entityLabel(entity === 'contact' ? 'contact' : 'inquiry', 'one'));
  // a customer is never answered: an answer exists only for a new lead
  const kinds = entity === 'contact' ? (['marketing'] as const) : MESSAGE_CATEGORIES;
  const fields = about ? LEAD_VARIABLE_FIELDS : APPROVED_VARIABLE_FIELDS;
  const category = step.params.category ?? '';
  const [draftName, setDraftName] = useState('');
  const [draftField, setDraftField] = useState<string>(fields[0]);
  const attempts = useAttempts();
  // the field list changes with the start (a visit, a lead): a choice that is not on the new list falls back to the first
  const field = (fields as readonly string[]).includes(draftField) ? draftField : fields[0];
  const problem = variableNameProblem(draftName, step);
  // a name typed and not added holds the save, like a text that does not read
  useHold(
    `${step.id}.new_variable`,
    problem === 'empty' ? null : t('builder.message.notAdded', 'Add it or clear it.'),
  );
  const reason =
    problem === 'invalid'
      ? t('builder.message.variableInvalid', 'Use letters, digits and underscores only.')
      : problem === 'taken'
        ? t('builder.message.variableTaken', 'This name already has a value.')
        : problem === null && attempts > 0
          ? t('builder.message.variableNotAdded', 'Press "Add a value" to use it, or clear the field.')
          : null;
  const takeOut = about && visitOnlyValues(step.params);
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
      <TemplateFields
        category={category === 'marketing' ? 'marketing' : 'transactional'}
        name={`${step.id}.template`}
        template={step.params.template ?? ''}
        language={step.params.language ?? ''}
        {...(about ? { about: record } : {})}
        onChange={(next) =>
          onChange(
            setParam(
              setParam(step, 'template', next.template || undefined),
              'language',
              next.language || undefined,
            ),
          )
        }
      />
      <div className={GRID2}>
        <SelectField
          name={`${step.id}.category`}
          label={t('builder.message.category', 'What kind of message')}
          description={
            entity === 'contact'
              ? t('builder.message.categoryHelpContact', 'Goes only to people who said yes.')
              : about
                ? t(
                    'builder.message.categoryHelpLead',
                    'An answer goes out within a day of the request. Marketing goes only to people who said yes.',
                  )
                : t(
                    'builder.message.categoryHelp',
                    'About a {booking}: goes to anyone with a {booking}. Marketing: only to people who allow it.',
                    { booking },
                  )
          }
          value={category}
          options={kinds.map((c) => ({ id: c, label: capital(categoryWords(c, entity)) }))}
          onChange={(v) => {
            const next = setParam(step, 'category', v);
            // confirm buttons never ride on a marketing message (the server refuses it too)
            onChange(v === 'transactional' ? next : setParam(next, 'reply_buttons', undefined));
          }}
        />
        {about ? null : (
          <SelectField
            name={`${step.id}.recipients`}
            label={t('builder.message.recipients', 'Who it goes to')}
            value={step.params.recipients ?? 'active'}
            options={RECIPIENT_SETS.map((r) => ({ id: r, label: recipientWords(r) }))}
            onChange={(v) => onChange(setParam(step, 'recipients', v))}
          />
        )}
      </div>
      {takeOut ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onPress={() => onChange(withoutVisitSettings(step))}>
            {t('builder.message.takeOut', 'Take out the {booking} settings', { booking })}
          </Button>
          <span className={QUIET}>
            {t(
              'builder.message.takeOutHelp',
              'Buttons, who it goes to and the {booking} values. Fill those template values again.',
              {
                booking,
              },
            )}
          </span>
        </div>
      ) : null}
      {about ? (
        <p className={QUIET}>
          {category === 'transactional'
            ? t(
                'builder.message.answerNote',
                'If an answer cannot go out, staff get a follow-up {task} on the {lead}. Say on your form that you may answer by WhatsApp.',
                { lead, task },
              )
            : t(
                'builder.message.leadNote',
                'Nothing is sent when the Location has no WhatsApp number or no template in its language.',
              )}
        </p>
      ) : (
        <Checkbox
          isSelected={step.params.reply_buttons === 'yes'}
          isDisabled={category !== 'transactional'}
          onChange={(on) => onChange(setParam(step, 'reply_buttons', on ? 'yes' : undefined))}
        >
          {t(
            'builder.message.replyButtons',
            'Add Confirm and Need to change buttons (only on a message about a {booking})',
            { booking },
          )}
        </Checkbox>
      )}
      <div className="flex flex-col gap-2">
        <p className={QUIET}>{t('builder.message.variables', 'What the template is filled with')}</p>
        {variables.map(([k, v]) => (
          <div key={k} className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <SelectField
                name={`${step.id}.${k}`}
                label={t('builder.message.variable', 'Value for {name}', { name: k.slice('var_'.length) })}
                value={v}
                options={fields.map((f) => ({ id: f, label: variableWords(f) }))}
                onChange={(next) => onChange(setParam(step, k, next))}
              />
            </div>
            <Button variant="outline" size="sm" onPress={() => onChange(setParam(step, k, undefined))}>
              {t('builder.message.variableRemove', 'Remove')}
              <span className="sr-only">
                {t('builder.message.variableRemoveFor', 'the value for {name}', {
                  name: k.slice('var_'.length),
                })}
              </span>
            </Button>
          </div>
        ))}
        <div className="flex flex-wrap items-end gap-2">
          <Field
            label={t('builder.message.variableName', 'Name in the template')}
            description={t(
              'builder.message.variableNameHelp',
              'The name or number of the blank, such as 1 or name.',
            )}
            value={draftName}
            onChange={setDraftName}
            isInvalid={reason !== null}
            errorMessage={reason ?? ''}
          >
            <Input />
          </Field>
          <SelectField
            name={`${step.id}.new_variable`}
            label={t('builder.message.variableFrom', 'Fill it with')}
            value={field}
            options={fields.map((f) => ({ id: f, label: variableWords(f) }))}
            onChange={setDraftField}
          />
          <Button
            variant="outline"
            isDisabled={problem !== null}
            onPress={() => {
              onChange(setParam(step, `var_${cleanVariableName(draftName)}`, field));
              setDraftName('');
            }}
          >
            {t('builder.message.variableAdd', 'Add a value')}
          </Button>
        </div>
      </div>
    </fieldset>
  );
}

/**
 * "Assign to a person" or "a role". The choice of the two is the page's own (the person is not picked yet when it is made, and
 * an empty value is not stored), so choosing "A person" stays chosen. One or the other is stored, never both, and "if already
 * assigned" belongs to a person only (the server refuses it beside a role).
 */
function AssignControls({
  step,
  lookups,
  onChange,
  disabled,
}: {
  step: ActionStep;
  lookups: Lookups;
  onChange: (s: ActionStep) => void;
  disabled: boolean;
}) {
  const [who, setWho] = useState<'person' | 'role'>(
    step.params.membership_id !== undefined ? 'person' : 'role',
  );
  // the route names people only to a caller who manages the team: without names the list shows short ids, and says why
  const unnamed =
    lookups.choices?.lists.find((l) => l.list === 'memberships')?.choices.some((c) => !c.label) ?? false;
  return (
    <div className={GRID2}>
      <SelectField
        name={`${step.id}.who`}
        label={t('builder.assign.who', 'Assign to')}
        value={who}
        isDisabled={disabled}
        options={[
          { id: 'role', label: t('builder.assign.role', 'A role') },
          { id: 'person', label: t('builder.assign.person', 'A person') },
        ]}
        onChange={(v) => {
          setWho(v === 'person' ? 'person' : 'role');
          // one or the other, never both; the other one's settings go with it
          onChange(
            setParam(
              setParam(setParam(step, 'role_id', undefined), 'membership_id', undefined),
              'if_assigned',
              undefined,
            ),
          );
        }}
      />
      {who === 'person' ? (
        <div className="flex flex-col gap-1">
          <PickList
            step={step}
            keyName="membership_id"
            label={t('builder.assign.pickPerson', 'Person')}
            list="memberships"
            lookups={lookups}
            placeholder={t('builder.assign.pickPersonHint', 'Pick a person')}
            onChange={onChange}
            disabled={disabled}
          />
          {unnamed ? (
            <p className={QUIET}>
              {t('builder.assign.namesHint', 'Names show only to people who manage the team.')}
            </p>
          ) : null}
        </div>
      ) : (
        <SelectField
          name={`${step.id}.role_id`}
          label={t('builder.assign.pickRole', 'Role')}
          value={step.params.role_id ?? ''}
          isDisabled={disabled}
          options={lookups.roles.map((r) => ({ id: r.id, label: r.name }))}
          placeholder={t('builder.assign.pickRoleHint', 'Pick a role')}
          onChange={(v) => onChange(setParam(step, 'role_id', v))}
        />
      )}
      {who === 'person' ? (
        <ChoiceParam step={step} keyName="if_assigned" onChange={onChange} disabled={disabled} />
      ) : null}
    </div>
  );
}

function ActionControls({
  step,
  lookups,
  onChange,
  disabled,
}: {
  step: ActionStep;
  lookups: Lookups;
  onChange: (s: EditorStep) => void;
  disabled: boolean;
}) {
  const change = onChange as (s: ActionStep) => void;
  const task = lower(entityLabel('task', 'one'));
  switch (step.action) {
    case 'change_field':
      return <ChangeFieldControls step={step} lookups={lookups} onChange={change} disabled={disabled} />;
    case 'change_stage':
      return (
        <div className={GRID2}>
          <PickList
            step={step}
            keyName="stage_id"
            label={t('builder.stage.which', 'Stage')}
            list="inquiry_stages"
            lookups={lookups}
            placeholder={t('builder.stage.pick', 'Pick a stage')}
            onChange={change}
            disabled={disabled}
          />
          <PickList
            step={step}
            keyName="lost_reason_id"
            label={t('builder.stage.lostReason', 'Reason for losing, when the stage is a lost one')}
            list="inquiry_lost_reasons"
            lookups={lookups}
            placeholder={t('builder.stage.noReason', 'No reason')}
            none={t('builder.stage.noReason', 'No reason')}
            onChange={change}
            disabled={disabled}
          />
          <ChoiceParam step={step} keyName="if_closed" onChange={change} disabled={disabled} />
        </div>
      );
    case 'change_location':
      return (
        <PickList
          step={step}
          keyName="location_id"
          label={t('builder.location.which', 'Location')}
          list="locations"
          lookups={lookups}
          placeholder={t('builder.location.pick', 'Pick a Location')}
          onChange={change}
          disabled={disabled}
        />
      );
    case 'assign':
      return <AssignControls step={step} lookups={lookups} onChange={change} disabled={disabled} />;
    case 'create_task': {
      const current = step.params.type_code ?? '';
      const kinds: string[] = [...TASK_TYPES];
      // a kind an older automation already holds stays on the list, so opening the step never loses it
      if (current && !kinds.includes(current)) kinds.unshift(current);
      return (
        <div className={GRID2}>
          <SelectField
            name={`${step.id}.type_code`}
            label={t('builder.task.type', 'Kind of {task}', { task })}
            description={t('builder.task.typeHelp', 'Until you pick one, staff get a plain follow-up.')}
            value={current === '' ? NONE : current}
            isDisabled={disabled}
            options={[
              { id: NONE, label: t('builder.task.plain', 'A plain follow-up') },
              ...kinds.map((k) => ({ id: k, label: taskTypeWords(k) })),
            ]}
            onChange={(v) => change(setParam(step, 'type_code', v === NONE ? undefined : v))}
          />
          <EntryField
            name={`${step.id}.due_in_hours`}
            label={t('builder.task.due', 'Due in hours')}
            description={
              step.params.due_in_working_days !== undefined
                ? t(
                    'builder.task.dueDaysKept',
                    'Due in {count} working days, kept as it is. Hours cannot be added.',
                    { count: step.params.due_in_working_days },
                  )
                : t('builder.task.dueHelp', 'Leave it empty when there is no due time.')
            }
            external={step.params.due_in_hours ?? ''}
            disabled={disabled}
            inputMode="numeric"
            commit={(text) => {
              if (text.trim() === '') {
                change(setParam(step, 'due_in_hours', undefined));
                return null;
              }
              const n = parseWhole(text, 0, MAX_DUE_HOURS);
              if (n === null) return entryWords.hours(MAX_DUE_HOURS);
              change(setParam(step, 'due_in_hours', String(n)));
              return null;
            }}
          />
        </div>
      );
    }
    case 'notify_staff': {
      const current = step.params.notice ?? '';
      const notices: string[] = [...NOTICES];
      if (current && !notices.includes(current)) notices.unshift(current);
      return (
        <SelectField
          name={`${step.id}.notice`}
          label={t('builder.notify.notice', 'Notice')}
          description={t('builder.notify.help', 'What staff see as the title of the alert.')}
          value={current}
          isDisabled={disabled}
          options={notices.map((n) => ({ id: n, label: noticeWords(n) }))}
          placeholder={t('builder.notify.pick', 'Pick a notice')}
          onChange={(v) => change(setParam(step, 'notice', v))}
        />
      );
    }
    case 'tag_or_list':
      return (
        <div className={GRID2}>
          <SelectField
            name={`${step.id}.op`}
            label={t('builder.tag.op', 'Add or take off')}
            value={step.params.op ?? ''}
            isDisabled={disabled}
            options={TAG_OPERATIONS.map((o) => ({
              id: o,
              label:
                o === 'add'
                  ? t('builder.tag.add', 'Put the tag on')
                  : t('builder.tag.remove', 'Take the tag off'),
            }))}
            onChange={(v) => change(setParam(step, 'op', v))}
          />
          <SelectField
            name={`${step.id}.tag_id`}
            label={t('builder.condition.tag', 'Tag')}
            value={step.params.tag_id ?? ''}
            isDisabled={disabled}
            options={lookups.tags.map((g) => ({
              id: g.id,
              label: g.retired
                ? t('builder.option.retired', '{label} (retired)', { label: g.label })
                : g.label,
            }))}
            placeholder={t('builder.condition.pickTag', 'Pick a tag')}
            onChange={(v) => change(setParam(step, 'tag_id', v))}
          />
        </div>
      );
    case 'send_message':
      return <MessageControls step={step} entity={lookups.entity} onChange={change} disabled={disabled} />;
    default:
      return null;
  }
}

const BOOKING_GUARDS: readonly string[] = ['booking_active', 'not_rebooked', 'missing_in_external'];

function GuardControls({
  step,
  lookups,
  onChange,
  disabled,
}: {
  step: ActionStep;
  lookups: Lookups;
  onChange: (s: EditorStep) => void;
  disabled: boolean;
}) {
  // a check about a booking means nothing to a lead or a customer: it is offered only on a booking, or where a step already has it
  const guards = (lookups.catalogue?.guards ?? []).filter(
    (g) => lookups.entity === 'booking' || !BOOKING_GUARDS.includes(g),
  );
  if (guards.length === 0 && step.guards.length === 0) return null;
  const all = [...new Set([...guards, ...step.guards])];
  return (
    <fieldset disabled={disabled} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
      <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
        {t('builder.guards', 'Checks before this step runs')}
      </legend>
      {all.map((g) => (
        <Checkbox
          key={g}
          isSelected={step.guards.includes(g)}
          onChange={(on) =>
            onChange({ ...step, guards: on ? [...step.guards, g] : step.guards.filter((x) => x !== g) })
          }
        >
          {guardWords(g)}
        </Checkbox>
      ))}
    </fieldset>
  );
}

/* ---- the card ---- */

export function StepCard({
  row,
  position,
  total,
  lookups,
  names,
  open,
  onToggle,
  onChange,
  onMove,
  onRemove,
  notes,
  readOnly,
}: {
  row: EditorStep;
  position: number;
  total: number;
  lookups: Lookups;
  names: SummaryNames;
  open: boolean;
  onToggle: () => void;
  onChange: (row: EditorStep) => void;
  onMove: (delta: -1 | 1) => void;
  onRemove: () => void;
  notes: readonly RowNote[];
  readOnly: boolean;
}) {
  if (row.type === 'condition')
    return (
      <ConditionRow
        row={row}
        position={position}
        total={total}
        lookups={lookups}
        names={names}
        open={open}
        onToggle={onToggle}
        onChange={onChange}
        onMove={onMove}
        onRemove={onRemove}
        notes={notes}
        readOnly={readOnly}
      />
    );
  const kinds = row.type === 'action' ? actionsFor(lookups.catalogue?.actions ?? [], lookups.entity) : [];
  const kindOptions = [...new Set(kinds.map((a) => a.kind))];
  if (row.type === 'action' && !kindOptions.includes(row.action)) kindOptions.unshift(row.action);
  return (
    <RowCard
      rowId={row.id}
      position={position}
      total={total}
      title={row.type === 'raw' ? advancedStepWords() : stepTitle(row)}
      summary={row.type === 'raw' ? advancedStepHint() : capital(rowPhrase(row, names))}
      open={open}
      onToggle={onToggle}
      onMove={onMove}
      onRemove={onRemove}
      notes={notes}
      readOnly={readOnly}
    >
      {row.type === 'raw' ? (
        <p className={QUIET}>{advancedStepHint()}</p>
      ) : row.type === 'wait' ? (
        <WaitControls step={row} onChange={onChange} disabled={readOnly} />
      ) : row.type === 'wait_anchor' ? (
        <WaitUntilControls step={row} lookups={lookups} onChange={onChange} disabled={readOnly} />
      ) : row.type === 'wait_event' ? (
        <WaitEventControls step={row} lookups={lookups} onChange={onChange} disabled={readOnly} />
      ) : (
        <div className="flex flex-col gap-3">
          <SelectField
            name={`${row.id}.action`}
            label={t('builder.action.what', 'What this step does')}
            value={row.action}
            isDisabled={readOnly}
            options={kindOptions.map((k) => ({ id: k, label: actionTitle(k) }))}
            // another action takes other settings: the old ones would be refused, so they go
            onChange={(v) =>
              onChange(setActionKind(row, v, { entity: lookups.entity, trigger: lookups.trigger }))
            }
          />
          <ActionControls step={row} lookups={lookups} onChange={onChange} disabled={readOnly} />
          <GuardControls step={row} lookups={lookups} onChange={onChange} disabled={readOnly} />
        </div>
      )}
    </RowCard>
  );
}
