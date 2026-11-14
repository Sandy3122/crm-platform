// M2-12: what a person on a booking is offered by status, and the words of the refusals that need a record word.
// Plain node: relative imports only.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../api/errors';
import {
  actionDone,
  actionLabel,
  actionsFor,
  attendanceLine,
  attendeeRefusal,
  isCapacityFull,
  isLastAttendee,
  RESULT_STATUS,
} from './attendee-rules';

i18n.loadAndActivate({ locale: 'en', messages: {} });

const field = (code: string, status = 400) =>
  new ApiError({ status, code: 'bad_request', fieldErrors: [{ field: 'x', code }] });
const coded = (status: number, code: string) => new ApiError({ status, code });
const ctx = { overbook: false, booking: 'Booking' };

describe('actionsFor', () => {
  it('a booked person: confirm, attended, no-show, remove', () => {
    expect(actionsFor('booked')).toEqual(['confirm', 'attended', 'no_show', 'cancel']);
  });
  it('a confirmed person: the same without confirm', () => {
    expect(actionsFor('confirmed')).toEqual(['attended', 'no_show', 'cancel']);
  });
  it('the only person not removed has no Remove: the API refuses the last one, so it is not offered', () => {
    expect(actionsFor('booked', true)).toEqual(['confirm', 'attended', 'no_show']);
    expect(actionsFor('confirmed', true)).toEqual(['attended', 'no_show']);
    expect(actionsFor('attended', true)).toEqual([]);
  });
  it('attended, no-show, removed and any status added later: nothing', () => {
    for (const s of ['attended', 'no_show', 'cancelled', 'something_new'])
      expect(actionsFor(s), s).toEqual([]);
  });
  it('every action ends in a status that offers fewer or no actions', () => {
    for (const a of ['confirm', 'attended', 'no_show', 'cancel'] as const) {
      const from = actionsFor('booked');
      expect(actionsFor(RESULT_STATUS[a]).length, a).toBeLessThan(from.length);
    }
  });
});

describe('words', () => {
  it('buttons name the action; the announcement says who and what', () => {
    expect(actionLabel('attended')).toBe('Mark attended');
    expect(actionLabel('cancel')).toBe('Remove');
    expect(actionDone('attended', 'Test Contact 1', 'Booking')).toBe('Test Contact 1 marked attended');
    expect(actionDone('cancel', 'Test Contact 1', 'Visit')).toBe('Test Contact 1 removed from the visit');
  });
});

describe('refusals', () => {
  it('the last person: plain words with the tenant word, and it is recognised for the inline path', () => {
    expect(attendeeRefusal(field('last_attendee'), ctx)).toBe(
      'This is the last person on the booking, so they cannot be removed.',
    );
    expect(isLastAttendee(field('last_attendee'))).toBe(true);
    expect(isLastAttendee(field('duplicate'))).toBe(false);
    expect(isLastAttendee(null)).toBe(false);
  });
  it('a duplicate, a state that does not allow it, a cancelled booking', () => {
    expect(attendeeRefusal(field('duplicate'), { overbook: false, booking: 'Visit' })).toBe(
      'This person is already on the visit.',
    );
    expect(attendeeRefusal(field('not_allowed_now'), ctx)).toMatch(/cannot be done now/);
    expect(attendeeRefusal(coded(409, 'booking_cancelled'), ctx)).toMatch(/was cancelled/);
  });
  it('a 403 means "not allowed to overbook" only when the request asked to overbook', () => {
    expect(attendeeRefusal(coded(403, 'forbidden'), { ...ctx, overbook: true })).toBe(
      'You are not allowed to overbook.',
    );
    expect(attendeeRefusal(coded(403, 'forbidden'), ctx)).toBeNull();
  });
  it('a full session is recognised, and only as a 409', () => {
    expect(isCapacityFull(coded(409, 'capacity_full'))).toBe(true);
    expect(isCapacityFull(coded(400, 'capacity_full'))).toBe(false);
    expect(isCapacityFull(null)).toBe(false);
  });
  it('anything else is left to the default words', () => {
    for (const e of [
      coded(422, 'field_owned_by_external_system'),
      coded(404, 'not_found'),
      coded(500, 'internal'),
    ]) {
      expect(attendeeRefusal(e, ctx), e.code).toBeNull();
    }
  });
});

describe('attendanceLine', () => {
  const ORDER = ['booked', 'confirmed', 'attended', 'no_show', 'cancelled'];
  const word = (s: string) =>
    ({
      booked: 'Booked',
      confirmed: 'Confirmed',
      attended: 'Attended',
      no_show: 'No-show',
      cancelled: 'Removed',
    })[s] ?? s;
  const line = (statuses: string[]) => attendanceLine(statuses, ORDER, word, false);

  it('everyone marked attended reads "Attended 3 of 3"', () => {
    expect(line(['attended', 'attended', 'attended'])).toBe('Attended 3 of 3');
  });
  it('a person taken off is counted on their own and not in the "of"', () => {
    expect(line(['attended', 'attended', 'cancelled'])).toBe('Attended 2 of 2 · Removed 1');
  });
  it('a mixed booking keeps the plain counts', () => {
    expect(line(['attended', 'attended', 'booked'])).toBe('Booked 1 · Attended 2');
    expect(line(['booked', 'confirmed', 'attended', 'no_show', 'cancelled'])).toBe(
      'Booked 1 · Confirmed 1 · Attended 1 · No-show 1 · Removed 1',
    );
  });
  it('one person keeps the short form, and nobody gives an empty line', () => {
    expect(line(['confirmed'])).toBe('Confirmed 1');
    expect(line([])).toBe('');
  });
});
