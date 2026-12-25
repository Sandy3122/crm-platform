// One condition of a Setup (M16-08d): a field, a way to compare it and a value, or one of the ready-made checks (the
// Location is open, the person has a tag, the visit history). The fields, the ways to compare and the choices all come from the
// API; a field or a choice the lists no longer know stays in the row as "one that is gone", so opening a row never loses it.

import { Checkbox } from '@/components/ui/checkbox';
import { instantToZonedInput, zonedInputToInstant } from '@/lib/format';
import { SelectField } from '@/records/form-fields';
import { t } from '@/records/t';
import { EntryField } from './entry';
import { formatList, isCalendarDate, parseList, parseNumber, parseWhole } from './entry-rules';
import { type Lookups, optionLabel, optionsOf } from './lookups';
import {
  type ConditionRow as Condition,
  type ConditionFieldIn,
  coerceValue,
  conditionFieldsFor,
  type EditorStep,
  setConditionOperator,
  setConditionTarget,
  setConditionValue,
  setConditionValues,
  takesList,
  takesValue,
} from './model';
import { RowCard, type RowNote } from './row-card';
import {
  advancedConditionWords,
  advancedStepHint,
  capital,
  entryWords,
  operatorWords,
  rowPhrase,
  type SummaryNames,
  stepTitle,
} from './words';

const gone = () => t('builder.condition.gone', 'A field that is gone');

/** The options of the first control: the fields of this record type, and the one the row holds when the list no longer has it. */
function fieldOptions(lookups: Lookups, current: string) {
  const list = conditionFieldsFor(lookups.conditionFields, lookups.entity).map((f) => ({
    id: f.id,
    label: f.label,
  }));
  if (current !== '' && !list.some((f) => f.id === current)) list.unshift({ id: current, label: gone() });
  return list;
}

function FieldConditionControls({
  row,
  lookups,
  onChange,
  disabled,
}: {
  row: Extract<Condition, { kind: 'field' | 'fact' }>;
  lookups: Lookups;
  onChange: (row: Condition) => void;
  disabled: boolean;
}) {
  const field: ConditionFieldIn | undefined = lookups.conditionFields.find((f) => f.id === row.target);
  const type = field?.type ?? 'text';
  const ops = field?.operators ?? [row.op];
  const options = field ? optionsOf(lookups.choices, field.options_from, field.id) : [];
  const chosen = row.values ?? [];
  return (
    <fieldset disabled={disabled} className="m-0 grid min-w-0 gap-3 border-0 p-0 sm:grid-cols-2">
      <SelectField
        name={`${row.id}.target`}
        label={t('builder.condition.field', 'Field')}
        value={row.target}
        options={fieldOptions(lookups, row.target)}
        placeholder={t('builder.condition.pickField', 'Pick a field')}
        onChange={(id) => {
          const next = lookups.conditionFields.find((f) => f.id === id);
          if (next) onChange(setConditionTarget(row, next));
        }}
      />
      <SelectField
        name={`${row.id}.op`}
        label={t('builder.condition.compare', 'Compare')}
        value={row.op}
        options={ops.map((op) => ({ id: op, label: operatorWords(op, type) }))}
        onChange={(op) => onChange(setConditionOperator(row, op))}
      />
      {takesValue(row.op) ? (
        <div className="sm:col-span-2">
          {type === 'choice' || type === 'reference' ? (
            takesList(row.op) ? (
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="text-[length:var(--text-sm)] font-medium text-[var(--color-ink)]">
                  {t('builder.condition.values', 'Values')}
                </legend>
                {options.length === 0 ? (
                  <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
                    {t('builder.condition.noOptions', 'There is nothing to choose from yet.')}
                  </p>
                ) : null}
                {options.map((o) => (
                  <Checkbox
                    key={o.id}
                    isSelected={chosen.includes(o.id)}
                    onChange={(on) =>
                      onChange(
                        setConditionValues(row, on ? [...chosen, o.id] : chosen.filter((v) => v !== o.id)),
                      )
                    }
                  >
                    {optionLabel(o)}
                  </Checkbox>
                ))}
                {chosen
                  .filter((id) => !options.some((o) => o.id === id))
                  .map((id) => (
                    <Checkbox
                      key={id}
                      isSelected
                      onChange={() =>
                        onChange(
                          setConditionValues(
                            row,
                            chosen.filter((v) => v !== id),
                          ),
                        )
                      }
                    >
                      {t('builder.condition.goneValue', 'A choice that is gone')}
                    </Checkbox>
                  ))}
              </fieldset>
            ) : (
              <SelectField
                name={`${row.id}.value`}
                label={t('builder.condition.value', 'Value')}
                value={typeof row.value === 'string' ? row.value : ''}
                options={[
                  ...options.map((o) => ({ id: o.id, label: optionLabel(o) })),
                  ...(typeof row.value === 'string' &&
                  row.value !== '' &&
                  !options.some((o) => o.id === row.value)
                    ? [{ id: row.value, label: t('builder.condition.goneValue', 'A choice that is gone') }]
                    : []),
                ]}
                placeholder={t('builder.condition.pickValue', 'Pick a value')}
                onChange={(v) => onChange(setConditionValue(row, v))}
              />
            )
          ) : type === 'boolean' ? (
            <SelectField
              name={`${row.id}.value`}
              label={t('builder.condition.value', 'Value')}
              value={row.value === true ? 'true' : row.value === false ? 'false' : ''}
              options={[
                { id: 'true', label: t('builder.condition.yes', 'Yes') },
                { id: 'false', label: t('builder.condition.no', 'No') },
              ]}
              placeholder={t('builder.condition.pickValue', 'Pick a value')}
              onChange={(v) => onChange(setConditionValue(row, coerceValue('boolean', v)))}
            />
          ) : takesList(row.op) ? (
            <EntryField
              name={`${row.id}.values`}
              label={t('builder.condition.valuesText', 'Values, separated by commas')}
              description={entryWords.list()}
              external={formatList(chosen)}
              commit={(text) => {
                onChange(setConditionValues(row, parseList(text)));
                return null;
              }}
            />
          ) : (
            <EntryField
              name={`${row.id}.value`}
              label={t('builder.condition.value', 'Value')}
              {...(type === 'datetime' ? { description: entryWords.zone(lookups.zone) } : {})}
              external={
                row.value === undefined
                  ? ''
                  : type === 'datetime'
                    ? instantToZonedInput(String(row.value), lookups.zone)
                    : String(row.value)
              }
              inputMode={type === 'number' ? 'decimal' : 'text'}
              type={type === 'date' ? 'date' : type === 'datetime' ? 'datetime-local' : 'text'}
              commit={(text) => {
                if (text.trim() === '') {
                  onChange(setConditionValue(row, undefined));
                  return null;
                }
                if (type === 'number') {
                  const n = parseNumber(text);
                  if (n === null) return entryWords.number();
                  onChange(setConditionValue(row, n));
                } else if (type === 'date') {
                  if (!isCalendarDate(text)) return entryWords.date();
                  onChange(setConditionValue(row, text));
                } else if (type === 'datetime') {
                  const instant = zonedInputToInstant(text, lookups.zone);
                  if (instant === null) return entryWords.datetime();
                  onChange(setConditionValue(row, instant));
                } else onChange(setConditionValue(row, text));
                return null;
              }}
            />
          )}
        </div>
      ) : null}
    </fieldset>
  );
}

function ReadyMadeControls({
  row,
  lookups,
  onChange,
  disabled,
}: {
  row: Exclude<Condition, { kind: 'field' | 'fact' }>;
  lookups: Lookups;
  onChange: (row: Condition) => void;
  disabled: boolean;
}) {
  if (row.kind === 'business_hours')
    return (
      <fieldset disabled={disabled} className="m-0 border-0 p-0">
        <SelectField
          name={`${row.id}.when`}
          label={t('builder.condition.hours', 'Carry on while the Location is')}
          value={row.when}
          options={[
            { id: 'open', label: t('builder.condition.open', 'Open') },
            { id: 'closed', label: t('builder.condition.closed', 'Closed') },
          ]}
          onChange={(v) => onChange({ ...row, when: v === 'closed' ? 'closed' : 'open' })}
        />
      </fieldset>
    );
  if (row.kind === 'contact_tag') {
    const options = lookups.tags.map((g) => ({
      id: g.id,
      label: g.retired ? t('builder.option.retired', '{label} (retired)', { label: g.label }) : g.label,
    }));
    return (
      <fieldset disabled={disabled} className="m-0 grid gap-3 border-0 p-0 sm:grid-cols-2">
        <SelectField
          name={`${row.id}.tag`}
          label={t('builder.condition.tag', 'Tag')}
          description={
            options.length === 0
              ? t('builder.condition.noTags', 'There are no tags yet. Add one first.')
              : undefined
          }
          value={row.tag}
          options={options}
          placeholder={t('builder.condition.pickTag', 'Pick a tag')}
          onChange={(v) => onChange({ ...row, tag: v })}
        />
        <SelectField
          name={`${row.id}.has`}
          label={t('builder.condition.carryOn', 'Carry on when')}
          value={row.has ? 'has' : 'has_not'}
          options={[
            { id: 'has', label: t('builder.condition.hasTag', 'The person has this tag') },
            { id: 'has_not', label: t('builder.condition.hasNoTag', 'The person does not have this tag') },
          ]}
          onChange={(v) => onChange({ ...row, has: v === 'has' })}
        />
      </fieldset>
    );
  }
  // visit
  return (
    <fieldset disabled={disabled} className="m-0 grid gap-3 border-0 p-0 sm:grid-cols-2">
      <SelectField
        name={`${row.id}.test`}
        label={t('builder.condition.visit', 'Visits')}
        value={row.test}
        options={[
          { id: 'upcoming_booking', label: t('builder.condition.upcoming', 'Another visit is coming') },
          {
            id: 'days_since_attended',
            label: t('builder.condition.sinceAttended', 'Days since the last visit'),
          },
        ]}
        onChange={(v) =>
          onChange(
            v === 'days_since_attended'
              ? {
                  id: row.id,
                  type: 'condition',
                  kind: 'visit',
                  test: 'days_since_attended',
                  op: 'gte',
                  days: 30,
                  extra: row.extra,
                }
              : {
                  id: row.id,
                  type: 'condition',
                  kind: 'visit',
                  test: 'upcoming_booking',
                  is: 'present',
                  extra: row.extra,
                },
          )
        }
      />
      {row.test === 'upcoming_booking' ? (
        <SelectField
          name={`${row.id}.is`}
          label={t('builder.condition.carryOn', 'Carry on when')}
          value={row.is}
          options={[
            { id: 'present', label: t('builder.condition.present', 'There is one') },
            { id: 'absent', label: t('builder.condition.absent', 'There is none') },
          ]}
          onChange={(v) => onChange({ ...row, is: v === 'absent' ? 'absent' : 'present' })}
        />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            name={`${row.id}.op`}
            label={t('builder.condition.compare', 'Compare')}
            value={row.op}
            options={[
              { id: 'gte', label: operatorWords('gte') },
              { id: 'lt', label: operatorWords('lt') },
            ]}
            onChange={(v) => onChange({ ...row, op: v === 'lt' ? 'lt' : 'gte' })}
          />
          <EntryField
            name={`${row.id}.days`}
            label={t('builder.condition.days', 'Days')}
            inputMode="numeric"
            external={String(row.days)}
            commit={(text) => {
              const n = parseWhole(text, 0, 36_500);
              if (n === null) return entryWords.days();
              onChange({ ...row, days: n });
              return null;
            }}
          />
        </div>
      )}
    </fieldset>
  );
}

export function ConditionRow({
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
  // a condition this screen cannot read is kept as it is, shown, and can be moved or removed
  if (row.type === 'raw')
    return (
      <RowCard
        rowId={row.id}
        position={position}
        total={total}
        title={advancedConditionWords()}
        summary={advancedStepHint()}
        open={open}
        onToggle={onToggle}
        onMove={onMove}
        onRemove={onRemove}
        notes={notes}
        readOnly={readOnly}
        numbered
      >
        <p className="text-[length:var(--text-sm)] text-[var(--color-muted)]">{advancedStepHint()}</p>
      </RowCard>
    );
  if (row.type !== 'condition') return null;
  return (
    <RowCard
      rowId={row.id}
      position={position}
      total={total}
      title={stepTitle(row)}
      summary={capital(rowPhrase(row, names))}
      open={open}
      onToggle={onToggle}
      onMove={onMove}
      onRemove={onRemove}
      notes={notes}
      readOnly={readOnly}
      numbered
    >
      {row.kind === 'field' || row.kind === 'fact' ? (
        <FieldConditionControls row={row} lookups={lookups} onChange={onChange} disabled={readOnly} />
      ) : (
        <ReadyMadeControls
          row={row as Exclude<Condition, { kind: 'field' | 'fact' }>}
          lookups={lookups}
          onChange={onChange}
          disabled={readOnly}
        />
      )}
    </RowCard>
  );
}
