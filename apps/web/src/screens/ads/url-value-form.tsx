// The sheet that adds a URL name the business chose, or changes the label of one it already has (M16-07). The name is
// a word of the web address, such as `utm_audience`; it is never a value a visitor typed. A click id is never listed
// here by value: its value is private and the API never sends it.
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { components } from '@/api/schema.gen';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { addValue, changeValue, type UrlValue, useValueWrite, VALUES, type ValueWritten } from './data';
import { checkUrlName, LABEL_MAX } from './rules';
import { nameWords } from './words';

type S = components['schemas'];

export function ValueForm({
  value,
  onClose,
  onSaved,
}: {
  /** the value whose label is changed; none: add a name */
  value?: UrlValue;
  onClose: () => void;
  onSaved: (saved: ValueWritten, created: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(value?.name ?? '');
  const [label, setLabel] = useState(value?.label ?? '');
  // what the label was when the sheet opened (and after Reload), and the version it had: both move on only at Reload, never
  // because the list was read again (that would let a save overwrite a colleague's new label without a 412)
  const [base, setBase] = useState(value?.label ?? '');
  const [version, setVersion] = useState(value?.version);
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const create = useValueWrite<S['TrackingUrlValueCreate']>({ send: addValue, inSheet: true });
  const change = useValueWrite<S['TrackingUrlValuePatch']>({
    ...(value ? { name: value.name } : {}),
    ...(version !== undefined ? { version } : {}),
    send: changeValue(value?.name ?? ''),
    inSheet: true,
  });
  const write = value ? change : create;

  const submit = async () => {
    const trimmed = label.trim();
    const found: Record<string, string | undefined> = {};
    if (!value) {
      const c = checkUrlName(name);
      if (c !== 'ok') found.name = nameWords(c);
    }
    if ([...trimmed].length > LABEL_MAX) {
      found.label = t('ads.values.field.labelLong', 'Use a shorter label, up to 120 characters.');
    }
    setErrors(found);
    if (Object.values(found).some(Boolean)) return;
    const saved = value
      ? await change.submit({ label: trimmed === '' ? null : trimmed })
      : await create.submit({
          name: name.trim(),
          state: 'kept',
          ...(trimmed === '' ? {} : { label: trimmed }),
        });
    if (saved) {
      onSaved(saved, !value);
      onClose();
    }
  };

  // 412: read the list again; what was typed stays, an untouched label takes the newest one, and the next save carries the
  // newest version
  const reload = async () => {
    await write.refresh();
    if (!value) return;
    const latest = queryClient.getQueryData<UrlValue[]>([VALUES, 'list'])?.find((v) => v.name === value.name);
    if (!latest) return; // gone: the list says it
    const fresh = latest.label ?? '';
    setLabel((typed) => (typed.trim() === base.trim() ? fresh : typed));
    setBase(fresh);
    setVersion(latest.version);
  };

  return (
    <SheetForm
      write={write}
      submitLabel={value ? t('ads.values.form.save', 'Save label') : t('ads.values.form.create', 'Add value')}
      pendingLabel={value ? t('ads.values.form.saving', 'Saving…') : t('ads.values.form.adding', 'Adding…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void reload()}
    >
      {value ? (
        <div className="flex flex-col gap-1">
          <span className="text-[length:var(--text-sm)] font-medium text-[color:var(--color-ink)]">
            {t('ads.values.field.name', 'Name in the web address')}
          </span>
          <code dir="ltr" className="w-fit break-all text-[length:var(--text-sm)] text-[var(--color-ink)]">
            {value.name}
          </code>
        </div>
      ) : (
        <FormField
          name="name"
          label={t('ads.values.field.name', 'Name in the web address')}
          description={t(
            'ads.values.field.name.help',
            'The word before the = sign in a link, like utm_audience. It cannot be changed later.',
          )}
          value={name}
          onChange={setName}
          autoFocus
          isRequired
          validationBehavior="aria"
          {...(errors.name ? { error: errors.name } : {})}
        >
          <Input dir="ltr" autoComplete="off" spellCheck={false} maxLength={64} />
        </FormField>
      )}
      <FormField
        name="label"
        label={t('ads.values.field.label', 'Label (optional)')}
        description={t('ads.values.field.label.help', 'A short name for people, such as Audience.')}
        value={label}
        onChange={setLabel}
        autoFocus={Boolean(value)}
        validationBehavior="aria"
        {...(errors.label ? { error: errors.label } : {})}
      >
        <Input autoComplete="off" maxLength={LABEL_MAX} />
      </FormField>
    </SheetForm>
  );
}
