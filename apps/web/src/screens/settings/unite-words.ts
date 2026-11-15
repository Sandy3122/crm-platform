// The record word "bookings" for the Unite messages. A tenant can rename it, so a message never writes it by hand
// (records/words.test.ts): it takes it in as a {placeholder}, in the lower case of the active language.
import { entityLabel } from '@/nav/labels';
import { lower } from '@/records/t';

export const bookingsWord = (): string => lower(entityLabel('booking', 'many'));
export const bookingWord = (): string => lower(entityLabel('booking', 'one'));
