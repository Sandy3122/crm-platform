// The words of "Book appointment" that the Lead page (not the lazy form) also needs: the button, the sheet title and the
// confirmation keep one name through the flow (DESIGN_SYSTEM.md §6: "Book appointment" -> "Appointment booked").
// The noun is read through label() from the catalogue, so a tenant's own word reaches all three at once. It is a
// message of its own (`entity.booking.appointment`), not `entity.booking.one` ("Booking"): "Book booking" and
// "Booking booked" do not read. The calendar keeps the "Booking" word for the record itself.
import { NAV } from '@/nav/config';
import { label } from '@/nav/labels';
import { lower, t } from '@/records/t';

export const appointmentWord = (): string =>
  label({ id: 'entity.booking.appointment', message: 'Appointment' });

/** The button and the sheet title: "Book appointment". */
export const bookTitle = (): string =>
  t('leads.book.open', 'Book {appointment}', { appointment: lower(appointmentWord()) });

/** The confirmation (toast and screen-reader announcement): "Appointment booked". */
export const bookedWord = (): string =>
  t('leads.book.done', '{appointment} booked', { appointment: appointmentWord() });

/** The Calendar's path, from the one navigation config. */
export const calendarPath = (): string =>
  `/${NAV.find((item) => item.id === 'calendar')?.path ?? 'calendar'}`;
