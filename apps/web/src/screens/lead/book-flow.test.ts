// M2-11 part B: the bodies, the attendee lookup and the words of "Book appointment" from a Lead. Plain node.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import {
  attendeeFor,
  type BookWords,
  bookingBody,
  bookRefusal,
  externalCreateWord,
  isUnknownCreate,
  linkBody,
  linkOutcome,
  notLinkedWord,
  offersOverbook,
  REASON_MAX,
  reasonProblem,
  slotGone,
} from './book-flow';

i18n.loadAndActivate({ locale: 'en', messages: {} });

const words: BookWords = {
  booking: 'Booking',
  bookings: 'Bookings',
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
  it('a Location kept in another system says bookings are made there, with the tenant word and no vendor', () => {
    const text = bookRefusal(
      refused(422, 'field_owned_by_external_system'),
      { ...words, bookings: 'Visits' },
      false,
    );
    expect(text).toBe('Visits for this Location are made in another system. Book there.');
    expect(externalCreateWord(words)).not.toMatch(/unite/i);
  });
  it('an erased or merged contact says that nothing was booked and takes the tenant word', () => {
    const person = { ...words, contact: 'Patient' };
    expect(bookRefusal(refused(410, 'record_erased'), person, false)).toBe(
      'Nothing was booked. This patient was erased.',
    );
    expect(bookRefusal(refused(409, 'record_merged'), person, false)).toMatch(
      /^Nothing was booked\. This patient was merged/,
    );
    expect(bookRefusal(refused(404, 'not_found'), person, false)).toMatch(/^Nothing was booked\./);
  });
  it('other refusals are left to the default words', () => {
    expect(bookRefusal(refused(500, 'internal'), words, false)).toBeNull();
    expect(bookRefusal(refused(400, 'bad_request'), words, false)).toBeNull();
  });
});

describe('isUnknownCreate', () => {
  it('no answer, a server failure and "still running" are unknown; a definite refusal is not', () => {
    expect(isUnknownCreate(null)).toBe(true);
    expect(isUnknownCreate(refused(500, 'internal'))).toBe(true);
    expect(isUnknownCreate(refused(503, 'x'))).toBe(true);
    expect(isUnknownCreate(refused(409, 'request_in_progress'))).toBe(true);
    for (const r of [
      refused(409, 'slot_conflict'),
      refused(400, 'bad_request'),
      refused(403, 'forbidden'),
      refused(422, 'x'),
    ]) {
      expect(isUnknownCreate(r), r.code).toBe(false);
    }
  });
});

describe('slotGone', () => {
  it('only a 400 with the slot_not_available field code', () => {
    expect(slotGone({ status: 400, code: 'bad_request', fields: ['slot_not_available'] })).toBe(true);
    expect(slotGone({ status: 400, code: 'bad_request', fields: ['required'] })).toBe(false);
    expect(slotGone({ status: 400, code: 'bad_request' })).toBe(false);
    expect(slotGone({ status: 409, code: 'slot_conflict', fields: ['slot_not_available'] })).toBe(false);
  });
});

describe('linkOutcome', () => {
  const stands = (r: ReturnType<typeof refused>) => linkOutcome(r, words);
  it('no permission stands: the booking was made, no Retry, nothing to repeat', () => {
    const out = stands(refused(403, 'forbidden'));
    expect(out.kind).toBe('stands');
    expect(out.kind === 'stands' && out.message).toBe(
      'You are not allowed to link bookings to this lead. The booking was made.',
    );
  });
  it('a mismatch and an already linked booking stand, each in one short clause', () => {
    const mismatch = stands(refused(422, 'attendee_contact_mismatch'));
    expect(mismatch.kind === 'stands' && mismatch.message).toBe(
      'Booked, but not linked: this is not the person on this lead.',
    );
    const linked = stands(refused(409, 'attendee_already_linked'));
    expect(linked.kind === 'stands' && linked.message).toBe(
      'Booked, but not linked: already linked to another lead.',
    );
  });
  it('a Lead that is gone stands too', () => {
    for (const [status, code] of [
      [404, 'not_found'],
      [410, 'record_erased'],
      [409, 'record_merged'],
    ] as const) {
      expect(stands(refused(status, code)).kind, code).toBe('stands');
    }
  });
  it('a server failure and a busy server can be retried', () => {
    for (const [status, code] of [
      [500, 'internal'],
      [502, 'bad_gateway'],
      [409, 'request_in_progress'],
      [429, 'rate_limited'],
    ] as const) {
      expect(stands(refused(status, code)).kind, code).toBe('retry');
    }
  });
  it('the half-state line names the tenant’s Lead word', () => {
    expect(notLinkedWord('Lead')).toBe('Booked, but not linked to this lead yet.');
    expect(notLinkedWord('Enquiry')).toBe('Booked, but not linked to this enquiry yet.');
  });
});
