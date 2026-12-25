// The sheet that maps one question of a hosted form (M5-09): the key of the question and where its answer goes (the target
// part is shared with the incoming webhooks, lead-forms-target.tsx). The question key is typed only for a question that
// has not arrived yet; one that did arrive comes filled in.
import { useState } from 'react';
import { fieldMessage } from '@/api/errors';
import { FormField } from '@/components/patterns/form-pattern';
import { Input } from '@/components/ui/input';
import { SheetForm } from '@/records/form-sheet';
import { t } from '@/records/t';
import { type FieldMap, type FieldMapSet, setMap, useLeadFormsWrite } from './lead-forms-data';
import { checkFieldKey } from './lead-forms-rules';
import { TargetFields, useTarget } from './lead-forms-target';

export function MapForm({
  formId,
  fieldKey,
  existing,
  onClose,
}: {
  formId: string;
  /** the question the sheet was opened for; null when the person adds a question that has not arrived yet */
  fieldKey: string | null;
  existing: FieldMap | undefined;
  onClose: () => void;
}) {
  const [key, setKey] = useState(fieldKey ?? '');
  const [keyError, setKeyError] = useState<string | undefined>(undefined);
  const target = useTarget(existing, { focusBlocked: Boolean(keyError) });

  const write = useLeadFormsWrite(setMap(formId, key.trim()), (f) =>
    f === 'field_key' ? 'key' : f.startsWith('target') ? 'target' : null,
  );

  const submit = async () => {
    let found: string | undefined;
    const k = checkFieldKey(key);
    if (k === 'required') found = fieldMessage('required');
    else if (k === 'format')
      found = t(
        'leadForms.map.key.format',
        'Start with a lower-case letter, then use lower-case letters, digits and underscores (up to 100).',
      );
    else if (k === 'reserved')
      found = t('leadForms.map.key.reserved', 'This name is kept for the spam trap and cannot be mapped.');
    setKeyError(found);
    const body = target.validate();
    if (found || !body) return;
    if (await write.submit(body as FieldMapSet)) onClose();
  };

  return (
    <SheetForm
      write={write}
      submitLabel={
        existing ? t('leadForms.map.save', 'Save mapping') : t('leadForms.map.create', 'Map this question')
      }
      pendingLabel={t('leadForms.map.saving', 'Saving…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.refresh()}
    >
      <FormField
        name="key"
        label={t('leadForms.map.key', 'Question key')}
        description={t(
          'leadForms.map.key.help',
          'The name your website form gives this question, for example full_name. It cannot be changed here once chosen.',
        )}
        value={key}
        onChange={setKey}
        isReadOnly={fieldKey !== null}
        autoFocus={fieldKey === null}
        isRequired
        validationBehavior="aria"
        {...(keyError ? { error: keyError } : {})}
      >
        <Input dir="ltr" autoComplete="off" spellCheck={false} />
      </FormField>
      <TargetFields s={target} />
    </SheetForm>
  );
}
