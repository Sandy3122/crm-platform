// "Who cancelled": the one required choice shared by the cancel-booking form and the Remove dialog (M6-04a). Two
// answers, the person (the tenant's own word for a Contact, never typed by hand) or the clinic; the code travels
// to the API and is never shown as typed text. Nothing is preselected, so the answer is always the staff member's
// own. `rebooked` is set by the platform and is not offered.
import { Label } from '@/components/ui/label';
import { Radio, RadioGroup } from '@/components/ui/radio-group';
import { entityLabel } from '@/nav/labels';
import { FieldErrorText } from '@/records/form-fields';
import { lower, t } from '@/records/t';
import type { CancelCode } from './attendee-writes';

export const WHO_ERROR_ID = 'calendar-who-cancelled-error';

export const whoRequired = () => t('calendar.cancel.whoRequired', 'Choose who cancelled.');

/** The words for a recorded code, for the sheet's quiet label. */
export function cancelledByWord(code: string | null | undefined): string | null {
  switch (code) {
    case 'patient':
      return t('calendar.cancel.byPatient', "At the {contact}'s request", {
        contact: lower(entityLabel('contact', 'one')),
      });
    case 'clinic':
      return t('calendar.cancel.byClinic', 'By the clinic');
    case 'rebooked':
      return t('calendar.cancel.rebooked', 'Rebooked');
    default:
      return null;
  }
}

export function WhoCancelled({
  value,
  onChange,
  error,
}: {
  value: CancelCode | null;
  onChange: (code: CancelCode) => void;
  error: string | null;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <RadioGroup
        value={value ?? ''}
        onChange={(v) => onChange(v === 'clinic' ? 'clinic' : 'patient')}
        isInvalid={Boolean(error)}
        isRequired
        aria-describedby={error ? WHO_ERROR_ID : undefined}
      >
        <Label>{t('calendar.cancel.who', 'Who cancelled')}</Label>
        <Radio value="patient">
          {t('calendar.cancel.patient', '{contact}', { contact: entityLabel('contact', 'one') })}
        </Radio>
        <Radio value="clinic">{t('calendar.cancel.clinic', 'Clinic')}</Radio>
      </RadioGroup>
      {error ? <FieldErrorText id={WHO_ERROR_ID}>{error}</FieldErrorText> : null}
    </div>
  );
}
