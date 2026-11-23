// The create and change sheet of a hosted form (M5-09): the websites allowed to post to it, its two limits and, when it
// is changed, whether it takes entries. The key is made by the server and never typed. Nothing here is personal data.
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SelectField } from '@/records/form-fields';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { createForm, type HostedForm, updateForm, useLeadFormsWrite } from './lead-forms-data';
import {
  checkLimit,
  checkOrigins,
  DEFAULT_FORM_RATE,
  DEFAULT_SOURCE_RATE,
  MAX_FORM_RATE,
  MAX_ORIGIN_CHARS,
  MAX_ORIGINS,
  MAX_SOURCE_RATE,
  originLines,
} from './lead-forms-rules';
import { isolate } from './lead-forms-words';

const FIELDS = ['allowed_origins', 'rate_limit_per_minute', 'rate_limit_per_source_per_minute', 'status'];

export function HostedFormForm({
  form,
  onClose,
  onSaved,
}: {
  form?: HostedForm;
  onClose: () => void;
  onSaved: (saved: HostedForm, created: boolean) => void;
}) {
  const [origins, setOrigins] = useState(form ? form.allowed_origins.join('\n') : '');
  const [perForm, setPerForm] = useState(String(form?.rate_limit_per_minute ?? DEFAULT_FORM_RATE));
  const [perSource, setPerSource] = useState(
    String(form?.rate_limit_per_source_per_minute ?? DEFAULT_SOURCE_RATE),
  );
  const [status, setStatus] = useState<'active' | 'disabled'>(form?.status ?? 'active');
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const create = useLeadFormsWrite(createForm, (f) => (FIELDS.includes(f) ? f : null));
  const change = useLeadFormsWrite(updateForm(form?.id ?? ''), (f) => (FIELDS.includes(f) ? f : null));
  const write = form ? change : create;

  const limitWords = (c: ReturnType<typeof checkLimit>, max: number) =>
    c === 'required'
      ? fieldMessage('required')
      : c === 'range'
        ? t('leadForms.field.limitRange', 'Enter a whole number from 1 to {max}.', { max: String(max) })
        : undefined;

  const submit = async () => {
    const list = originLines(origins);
    const o = checkOrigins(list);
    const found = {
      allowed_origins:
        o.kind === 'none'
          ? t('leadForms.field.originsNone', 'Add at least one website.')
          : o.kind === 'tooMany'
            ? t('leadForms.field.originsMany', 'Use {max} websites or fewer.', { max: String(MAX_ORIGINS) })
            : o.kind === 'bad'
              ? o.why === 'tooLong'
                ? t('leadForms.field.originLong', 'A website address can have up to {max} characters.', {
                    max: String(MAX_ORIGIN_CHARS),
                  })
                : t(
                    'leadForms.field.originFormat',
                    '{value} is not a website address in the form https://www.example.com. Leave out any path or trailing slash.',
                    { value: isolate(o.value) },
                  )
              : undefined,
      rate_limit_per_minute: limitWords(checkLimit(perForm, MAX_FORM_RATE), MAX_FORM_RATE),
      rate_limit_per_source_per_minute: limitWords(checkLimit(perSource, MAX_SOURCE_RATE), MAX_SOURCE_RATE),
    };
    setErrors(found);
    if (Object.values(found).some(Boolean)) return;
    const base = {
      allowed_origins: list,
      rate_limit_per_minute: Number(perForm),
      rate_limit_per_source_per_minute: Number(perSource),
    };
    const saved = form ? await change.submit({ status, ...base }) : await create.submit(base);
    if (saved) {
      onSaved(saved, !form);
      onClose();
    }
  };

  return (
    <SheetForm
      write={write}
      submitLabel={
        form ? t('leadForms.form.save', 'Save changes') : t('leadForms.form.create', 'Create form')
      }
      pendingLabel={form ? t('leadForms.form.saving', 'Saving…') : t('leadForms.form.creating', 'Creating…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="allowed_origins"
        label={t('leadForms.field.origins', 'Websites allowed to send entries')}
        description={t(
          'leadForms.field.origins.help',
          'One address a line, like https://www.example.com. Entries from any other website are refused.',
        )}
        value={origins}
        onChange={setOrigins}
        autoFocus
        isRequired
        validationBehavior="aria"
        {...(errors.allowed_origins ? { error: errors.allowed_origins } : {})}
      >
        <Textarea rows={4} dir="ltr" spellCheck={false} autoComplete="off" />
      </FormField>
      <FormField
        name="rate_limit_per_minute"
        label={t('leadForms.field.perForm', 'Entries a minute, whole form')}
        description={t(
          'leadForms.field.perForm.help',
          'The most entries this form takes in a minute, from everyone.',
        )}
        value={perForm}
        onChange={setPerForm}
        isRequired
        validationBehavior="aria"
        {...(errors.rate_limit_per_minute ? { error: errors.rate_limit_per_minute } : {})}
      >
        <Input dir="ltr" inputMode="numeric" autoComplete="off" />
      </FormField>
      <FormField
        name="rate_limit_per_source_per_minute"
        label={t('leadForms.field.perSource', 'Entries a minute, one visitor')}
        description={t(
          'leadForms.field.perSource.help',
          'The most entries one visitor can send in a minute. A low number slows spam down.',
        )}
        value={perSource}
        onChange={setPerSource}
        isRequired
        validationBehavior="aria"
        {...(errors.rate_limit_per_source_per_minute
          ? { error: errors.rate_limit_per_source_per_minute }
          : {})}
      >
        <Input dir="ltr" inputMode="numeric" autoComplete="off" />
      </FormField>
      {form ? (
        <SelectField
          name="status"
          label={t('leadForms.field.status', 'Status')}
          description={t(
            'leadForms.field.status.help',
            'A turned off form refuses every entry, as if its key did not exist.',
          )}
          value={status}
          options={[
            { id: 'active', label: t('leadForms.status.active', 'Taking entries') },
            { id: 'disabled', label: t('leadForms.status.disabled', 'Turned off') },
          ]}
          onChange={(v) => setStatus(v === 'disabled' ? 'disabled' : 'active')}
        />
      ) : null}
    </SheetForm>
  );
}
