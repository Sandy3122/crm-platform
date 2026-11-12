// "Complete" an Activity (M1-18c2): a lazy chunk in a side sheet, because the note is optional but has to be typed
// somewhere. POST /v1/tasks/{id}/complete with `{note?, expected_version}`: the version of the record on screen in the
// body (the route takes no If-Match). The note is up to 500 characters and is left out when empty. After a 412 the
// record is read again (Reload): `activity.version` is the live one, so the next send carries it and the note stays.
import { useState } from 'react';
import { api } from '@/api/client';
import { FormField } from '@/components/patterns/form-pattern';
import { Textarea } from '@/components/ui/textarea';
import { entityLabel } from '@/nav/labels';
import { SheetForm } from '@/records/form-sheet';
import { lower, num, t } from '@/records/t';
import { useWrite } from '@/records/write';
import type { Activity } from './shared';

const NOTE_MAX = 500;

export interface CompleteFormProps {
  activity: Activity;
  onClose: () => void;
  onSaved: () => void;
}

export default function CompleteForm({ activity, onClose, onSaved }: CompleteFormProps) {
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | undefined>();
  const activity1 = lower(entityLabel('task', 'one'));

  const write = useWrite<{ note?: string; expected_version: number }, { id: string; version: number }>({
    resource: 'tasks',
    recordId: activity.id,
    precondition: 'none',
    also: [['contacts']],
    deferRefresh: true,
    place: (field) => (field === 'note' ? 'note' : null),
    send: (body, h) =>
      api().POST('/v1/tasks/{id}/complete', {
        params: { path: { id: activity.id }, header: { 'Idempotency-Key': h.idempotencyKey } },
        body,
      }),
  });

  const submit = async () => {
    const text = note.trim();
    if (text.length > NOTE_MAX) {
      setError(
        t('activities.complete.note.tooLong', 'Use {max} characters or fewer.', { max: String(NOTE_MAX) }),
      );
      return;
    }
    setError(undefined);
    const written = await write.submit({
      ...(text ? { note: text } : {}),
      expected_version: activity.version,
    });
    if (written) onSaved();
  };

  return (
    <SheetForm
      write={write}
      submitLabel={t('activities.complete.submit', 'Complete {activity}', { activity: activity1 })}
      pendingLabel={t('activities.complete.pending', 'Completing…')}
      onSubmit={() => void submit()}
      onCancel={onClose}
      onReload={() => void write.reload()}
    >
      <FormField
        name="note"
        label={t('activities.complete.note', 'Note (optional)')}
        description={t(
          'activities.complete.note.help',
          'What happened, for whoever reads this later. {count} of {max} characters.',
          {
            count: num(note.length),
            max: num(NOTE_MAX),
          },
        )}
        value={note}
        onChange={(value) => {
          setNote(value);
          setError(undefined);
        }}
        error={error}
        autoFocus
        validationBehavior="aria"
      >
        <Textarea />
      </FormField>
    </SheetForm>
  );
}
