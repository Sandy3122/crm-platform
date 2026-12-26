// The sheet that adds or changes a meaning of a URL value, or a rule for the lead source (M16-07, A3a). Both are one form:
// the URL value, how it is matched and the text are the same; a meaning then sets a field to an option, a rule gives a source.
// A change sends only the fields the person changed, with the version they started from; after a 412 what was typed stays and
// the list is read again. Warnings (an ignored value, a pattern that looks personal) never stop a save: the row says them.
import { useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { FormField } from '@/components/patterns/form-pattern';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { SOURCE_CATEGORIES } from '../lead/source-categories';
import {
  addOne,
  type ChoiceField,
  changeOne,
  type Kind,
  type MapRow,
  RESOURCE,
  type RuleRow,
  useMeaningWrite,
  type Written,
} from './meaning-data';
import {
  type Category,
  check,
  emptyValues,
  mergeReloaded,
  PATTERN_MAX,
  patchOf,
  type RuleMatch,
  type Values,
  valuesOf,
} from './meaning-rules';
import {
  archivedFieldNote,
  categoryName,
  goneNote,
  matchName,
  noFieldsNote,
  problemWords,
} from './meaning-words';
import { QUIET } from './parts';

const CATEGORIES = SOURCE_CATEGORIES.filter((c): c is Category => c !== 'unknown');
const CHOOSE = () => t('ads.meaning.choose', 'Choose');

export interface UrlName {
  name: string;
  click_id: boolean;
}

export function MeaningForm({
  kind,
  row,
  gone = false,
  initial,
  fieldsReady,
  names,
  fields,
  onClose,
  onSaved,
}: {
  kind: Kind;
  /** the row as it was when the sheet opened (the version moves on only after a Reload); none: add */
  row?: MapRow | RuleRow;
  /** somebody else deleted the row since the sheet opened */
  gone?: boolean;
  /** an add that starts with a URL value and a text (from "Waiting for a meaning"); the person can change both */
  initial?: { urlName: string; pattern: string };
  /** the choice fields have been read: until then a field is neither "archived" nor missing */
  fieldsReady: boolean;
  names: readonly UrlName[];
  fields: readonly ChoiceField[];
  onClose: () => void;
  onSaved: (saved: Written, created: boolean) => void;
}) {
  const matchId = useId();
  const queryClient = useQueryClient();
  // the version the person started from, and its values: they change only on "Reload", never because the list behind the
  // sheet was read again (that would let a save undo a colleague's change)
  const [base, setBase] = useState<Values>(
    row
      ? valuesOf(row)
      : { ...emptyValues(kind), ...(initial ? { ...initial, match: 'exact' as const } : {}) },
  );
  const [version, setVersion] = useState(row?.version);
  const [values, setValues] = useState<Values>(base);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const write = useMeaningWrite<object>({
    kind,
    ...(row ? { id: row.id } : {}),
    ...(version !== undefined ? { version } : {}),
    send: row ? changeOne(kind, row.id) : addOne(kind),
    inSheet: true,
  });
  const set = (change: Partial<Values>) => setValues((v) => ({ ...v, ...change }));
  const rule = kind === 'rule';
  // a click id can only be asked "is it there"; a meaning cannot name one at all
  const clickId = rule && names.some((n) => n.name === values.urlName && n.click_id);
  const matches: readonly RuleMatch[] = clickId
    ? ['present']
    : rule
      ? ['present', 'exact', 'starts_with']
      : ['exact', 'starts_with'];
  const field = fields.find((f) => f.id === values.fieldId);
  // the row's field is not in the list of fields a meaning may set: it was archived (or can no longer be set)
  const archived = fieldsReady && values.fieldId !== '' && !field;

  const submit = async () => {
    if (gone) return;
    const problems = check(kind, values, clickId);
    setErrors(Object.fromEntries(Object.entries(problems).map(([f, code]) => [f, problemWords(f, code)])));
    if (Object.keys(problems).length > 0) return;
    const patch = row ? patchOf(kind, values, base) : null;
    if (row && !patch) return onClose(); // nothing changed: nothing to send
    const saved = await write.submit(
      patch ?? {
        url_name: values.urlName,
        match: values.match,
        ...(values.match === 'present' ? {} : { pattern: values.pattern.trim() }),
        case_sensitive: values.caseSensitive,
        ...(rule ? { category: values.category } : { field_id: values.fieldId, option_id: values.optionId }),
      },
    );
    if (saved) {
      onSaved(saved, !row);
      onClose();
    } else void write.refresh(); // a refusal: read the list again, so the rows behind the sheet are the server's
  };

  // 412: read the row again; what was typed stays, a field that was not touched takes the newest value, and the next save
  // carries the newest version
  const reload = async () => {
    if (!row) return;
    await write.refresh();
    await write.reload();
    const list = queryClient.getQueryData<(MapRow | RuleRow)[]>([RESOURCE[kind], 'list']);
    const latest = list?.find((r) => r.id === row.id);
    if (!latest) return; // gone: the note above the form says it
    const fresh = valuesOf(latest);
    setValues((typed) => mergeReloaded(typed, base, fresh));
    setBase(fresh);
    setVersion(latest.version);
  };

  return (
    <SheetForm
      write={write}
      saveOff={gone}
      submitLabel={
        rule
          ? row
            ? t('ads.meaning.rule.save', 'Save changes')
            : t('ads.meaning.rule.create', 'Add rule')
          : row
            ? t('ads.meaning.map.save', 'Save changes')
            : t('ads.meaning.map.create', 'Add meaning')
      }
      pendingLabel={row ? t('ads.meaning.saving', 'Saving…') : t('ads.meaning.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      {gone ? (
        <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
          {goneNote()}
        </p>
      ) : null}
      {names.length === 0 ? (
        <p className={QUIET}>
          {t('ads.meaning.noNames', 'Save a URL value first. Then you can give it a meaning.')}
        </p>
      ) : null}
      <SelectField
        name="url_name"
        label={t('ads.meaning.field.name', 'URL value')}
        description={t('ads.meaning.field.name.help', 'The name in the web address, like utm_campaign.')}
        value={values.urlName}
        options={names.map((n) => ({ id: n.name, label: n.name }))}
        onChange={(v) => {
          const click = rule && names.some((n) => n.name === v && n.click_id);
          set({ urlName: v, ...(click ? { match: 'present' as const } : {}) });
        }}
        isRequired
        {...(errors.url_name ? { error: errors.url_name } : {})}
      />
      <div className="flex flex-col gap-2">
        <span id={matchId} className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
          {t('ads.meaning.field.match', 'When the value')}
        </span>
        <RadioGroup
          aria-labelledby={matchId}
          value={values.match}
          onChange={(v) => set({ match: v as RuleMatch })}
          className="gap-2"
        >
          {matches.map((m) => (
            <Radio key={m} value={m}>
              {matchName(m)}
            </Radio>
          ))}
        </RadioGroup>
        {errors.match ? (
          <p role="alert" className="text-[length:var(--text-sm)] text-[var(--color-danger)]">
            {errors.match}
          </p>
        ) : null}
      </div>
      {values.match === 'present' ? null : (
        <>
          <FormField
            name="pattern"
            label={t('ads.meaning.field.pattern', 'Text')}
            description={t(
              'ads.meaning.field.pattern.help',
              'Do not type an e-mail address or a phone number. You can still save it.',
            )}
            value={values.pattern}
            onChange={(pattern) => set({ pattern })}
            isRequired
            validationBehavior="aria"
            {...(errors.pattern ? { error: errors.pattern } : {})}
          >
            <Input dir="ltr" autoComplete="off" spellCheck={false} maxLength={PATTERN_MAX + 20} />
          </FormField>
          <Checkbox isSelected={values.caseSensitive} onChange={(caseSensitive) => set({ caseSensitive })}>
            {t('ads.meaning.field.case', 'Capital letters matter')}
          </Checkbox>
        </>
      )}
      {rule ? (
        <SelectField
          name="category"
          label={t('ads.meaning.field.category', 'Then the source is')}
          value={values.category}
          options={CATEGORIES.map((c) => ({ id: c, label: categoryName(c) }))}
          onChange={(v) => set({ category: v as Category })}
          isRequired
          placeholder={CHOOSE()}
          {...(errors.category ? { error: errors.category } : {})}
        />
      ) : (
        <>
          {fieldsReady && fields.length === 0 ? <p className={QUIET}>{noFieldsNote()}</p> : null}
          <SelectField
            name="field_id"
            label={t('ads.meaning.field.field', 'Set this field')}
            {...(archived ? { description: archivedFieldNote() } : {})}
            value={field ? field.id : ''}
            options={fields.map((f) => ({ id: f.id, label: f.label }))}
            onChange={(v) => set({ fieldId: v, optionId: '' })}
            isRequired
            placeholder={CHOOSE()}
            {...(errors.field_id ? { error: errors.field_id } : {})}
          />
          <SelectField
            name="option_id"
            label={t('ads.meaning.field.option', 'To this option')}
            value={field?.options.some((o) => o.id === values.optionId) ? values.optionId : ''}
            options={(field?.options ?? []).map((o) => ({ id: o.id, label: o.label }))}
            onChange={(v) => set({ optionId: v })}
            isDisabled={!field}
            isRequired
            placeholder={CHOOSE()}
            {...(errors.option_id ? { error: errors.option_id } : {})}
          />
        </>
      )}
    </SheetForm>
  );
}
