// M2-11 part B: the bodies, the attendee lookup and the words of "Book appointment" from a Lead. Plain node.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import {
  attendeeFor,
  type BookWords,
  bookingBody,
  bookRefusal,
  linkBody,
  linkOutcome,
  notLinkedWord,
  offersOverbook,
  REASON_MAX,
  reasonProblem,
} from './book-flow';

i18n.loadAndActivate({ locale: 'en', messages: {} });

const words: BookWords = {
  booking: 'Booking',
  bookings: 'Bookings',
  appointment: 'Appointment',
  contact: 'Contact',
  lead: 'Lead',
};
const refused = (status: number, code: string) => ({ status, code });

describe('bodies', () => {
  it('the create names one resource and the Lead’s contact, and has no overbook until asked', () => {
    const body = bookingBody({
      locationId: 'loc',
      serviceId: 'svc',
      resourceId: 'res',
      contactId: 'con',
      startsAt: '2030-03-12T06:00:00.000Z',
    });
    expect(body).toEqual({
      location_id: 'loc',
      service_id: 'svc',
      starts_at: '2030-03-12T06:00:00.000Z',
      resource_ids: ['res'],
      contact_ids: ['con'],
    });
    expect('overbook' in body).toBe(false);
  });
  it('an overbook sends the reason and nothing else changes', () => {
    const base = {
      locationId: 'loc',
      serviceId: 'svc',
      resourceId: 'res',
      contactId: 'con',
      startsAt: '2030-03-12T06:00:00.000Z',
    };
    expect(bookingBody({ ...base, overbookReason: 'Test reason' })).toEqual({
      ...bookingBody(base),
      overbook: { reason: 'Test reason' },
    });
  });
  it('the link is exact: the Contact was named on the booking', () => {
    expect(linkBody('att-1')).toEqual({ booking_attendee_id: 'att-1', method: 'exact' });
  });
});

describe('attendeeFor', () => {
  const rows = [
    { id: 'a1', contact_id: null, status: 'booked' },
    { id: 'a2', contact_id: 'con', status: 'cancelled' },
    { id: 'a3', contact_id: 'con', status: 'booked' },
    { id: 'a4', contact_id: 'other', status: 'booked' },
  ];
  it('finds the Lead’s own person, preferring one that is not cancelled', () => {
    expect(attendeeFor(rows, 'con')).toBe('a3');
  });
  it('falls back to a cancelled one rather than nothing', () => {
    expect(attendeeFor(rows.slice(0, 2), 'con')).toBe('a2');
  });
  it('null when the Contact is not on the booking or may not be seen (contact_id null)', () => {
    expect(attendeeFor(rows, 'nobody')).toBeNull();
    expect(attendeeFor([{ id: 'x', contact_id: null, status: 'booked' }], 'con')).toBeNull();
  });
});

describe('reasonProblem', () => {
  it('needs 1 to 300 characters after trimming', () => {
    expect(reasonProblem('')).toBe('required');
    expect(reasonProblem('   ')).toBe('required');
    expect(reasonProblem(' a ')).toBeNull();
    expect(reasonProblem('x'.repeat(REASON_MAX))).toBeNull();
    expect(reasonProblem('x'.repeat(REASON_MAX + 1))).toBe('tooLong');
  });
  it('counts a character once, not its code units', () => {
    expect(reasonProblem('😀'.repeat(REASON_MAX))).toBeNull();
  });
});

describe('offersOverbook', () => {
  it('only a taken slot or a full session', () => {
    expect(offersOverbook(refused(409, 'slot_conflict'))).toBe(true);
    expect(offersOverbook(refused(409, 'capacity_full'))).toBe(true);
    expect(offersOverbook(refused(400, 'bad_request'))).toBe(false);
    expect(offersOverbook(refused(409, 'record_merged'))).toBe(false);
    expect(offersOverbook(refused(403, 'forbidden'))).toBe(false);
  });
});

describe('bookRefusal', () => {
  it('a taken slot offers the overbook, in words', () => {
    expect(bookRefusal(refused(409, 'slot_conflict'), words, false)).toBe(
      'That time is taken. Pick another time, or book over it and say why.',
    );
    expect(bookRefusal(refused(409, 'capacity_full'), words, false)).toMatch(/full/);
  });
  it('a refused overbook does not offer it again: the default words apply', () => {
    expect(bookRefusal(refused(409, 'slot_conflict'), words, true)).toBeNull();
  });
  it('a 403 on an overbook says who may; a 403 on a plain booking is left to the default words', () => {
    expect(bookRefusal(refused(403, 'forbidden'), words, true)).toBe('You are not allowed to overbook.');
    expect(bookRefusal(refused(403, 'forbidden'), words, false)).toBeNull();
  });
  it('an invisible, merged or erased contact says that nothing was booked and takes the tenant word', () => {
    const person = { ...words, contact: 'Patient' };
    for (const [status, code] of [
      [404, 'not_found'],
      [409, 'record_merged'],
      [410, 'record_erased'],
    ] as const) {
      const text = bookRefusal(refused(status, code), person, false);
      expect(text, code).toMatch(/^Nothing was booked\./);
    }
    expect(bookRefusal(refused(410, 'record_erased'), person, false)).toContain('patient');
    expect(bookRefusal(refused(409, 'record_merged'), person, false)).toContain('merged');
  });
  it('other refusals are left to the default words', () => {
    expect(bookRefusal(refused(500, 'internal'), words, false)).toBeNull();
    expect(bookRefusal(refused(400, 'bad_request'), words, false)).toBeNull();
  });
});

describe('linkOutcome', () => {
  it('a mismatch and an already linked appointment stand: the booking stays, nothing to repeat', () => {
    const mismatch = linkOutcome(refused(422, 'attendee_contact_mismatch'), words);
    expect(mismatch.kind).toBe('stands');
    expect(mismatch.kind === 'stands' && mismatch.message).toMatch(/^The appointment is booked/);
    const linked = linkOutcome(refused(409, 'attendee_already_linked'), words);
    expect(linked.kind).toBe('stands');
    expect(linked.kind === 'stands' && linked.message).toMatch(/already linked to another lead/);
  });
  it('a Lead that is gone stands too', () => {
    for (const [status, code] of [
      [404, 'not_found'],
      [410, 'record_erased'],
      [409, 'record_merged'],
    ] as const) {
      expect(linkOutcome(refused(status, code), words).kind, code).toBe('stands');
    }
  });
  it('a refusal of permission, a server failure and a busy server can be retried', () => {
    for (const [status, code] of [
      [403, 'forbidden'],
      [500, 'internal'],
      [409, 'request_in_progress'],
      [429, 'rate_limited'],
    ] as const) {
      expect(linkOutcome(refused(status, code), words).kind, code).toBe('retry');
    }
  });
  it('the half-state line names the tenant’s Lead word', () => {
    expect(notLinkedWord('Lead')).toBe('Booked, but not linked to this lead yet.');
    expect(notLinkedWord('Enquiry')).toBe('Booked, but not linked to this enquiry yet.');
  });
});
