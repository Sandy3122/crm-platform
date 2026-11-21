// "Book a visit" from a conversation (M4-09, PADR-078): the M2-11 booking sheet for a Contact instead of a Lead. It is the
// Lead flow's own form in its `contact` mode (lead/book-form.tsx): the same service, resource, date and free-time choices,
// the same one POST /v1/bookings, but no attendee-link step. A lazy chunk, loaded when the button is pressed.
import { lazy, useRef } from 'react';
import { FormSheet } from '@/records/form-sheet';
import { lower, t } from '@/records/t';
import { appointmentWord, bookTitle } from '../lead/book-words';
import { patientWord } from './words';

const BookForm = lazy(() => import('../lead/book-form'));

export default function BookVisit({
  contactId,
  locationId,
  name,
  onClose,
}: {
  contactId: string;
  locationId: string;
  /** the name of the row that was chosen (the thread read does not carry it) */
  name: string | null;
  onClose: () => void;
}) {
  // true while the booking is being sent: the sheet cannot be closed by the person until it ends
  const busy = useRef(false);
  const appointment = lower(appointmentWord());
  return (
    <FormSheet
      open
      onClose={() => {
        if (!busy.current) onClose();
      }}
      title={bookTitle()}
      description={
        name
          ? t('inbox.book.description.named', 'Book a free time for {name}.', { name })
          : t('inbox.book.description', 'Book a free {appointment} for this {patient}.', {
              appointment,
              patient: patientWord(),
            })
      }
      fields={4}
    >
      <BookForm
        mode="contact"
        lead={{ id: contactId, contact_id: contactId, location_id: locationId }}
        working={busy}
        onClose={onClose}
      />
    </FormSheet>
  );
}
