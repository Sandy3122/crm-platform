// M2-11: the words of a refused move that name a record. Plain node: relative imports only.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError, problemMessage } from '../../api/errors';
import { moveRefusal } from './refusal';

i18n.loadAndActivate({ locale: 'en', messages: {} });

const words = { booking: 'Booking', bookings: 'Bookings' };
const refused = (status: number, code: string) => new ApiError({ status, code });

describe('moveRefusal', () => {
  it('a cancelled booking says so and takes the tenant word', () => {
    expect(moveRefusal(refused(409, 'booking_cancelled'), words)).toBe(
      'This booking was cancelled, so it cannot be moved.',
    );
    expect(
      moveRefusal(refused(409, 'booking_cancelled'), { booking: 'Visit', bookings: 'Visits' }),
    ).toContain('visit');
  });
  it('a Location kept in an outside system is not worded here: no vendor name in a platform string', () => {
    expect(moveRefusal(refused(422, 'field_owned_by_external_system'), words)).toBeNull();
    // the generic words apply, and they name no vendor
    const generic = problemMessage(refused(422, 'field_owned_by_external_system'));
    expect(generic).toMatch(/another system/);
    expect(generic).not.toMatch(/unite/i);
  });
  it('every other code is left to the default words', () => {
    for (const code of ['slot_conflict', 'slot_not_available', 'forbidden', 'not_found', 'whatever']) {
      expect(moveRefusal(refused(409, code), words), code).toBeNull();
    }
  });
  it('the default words for the same codes exist, in plain language', () => {
    expect(problemMessage(refused(409, 'slot_conflict'))).toMatch(/^That slot is taken\./);
  });
});
