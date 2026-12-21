// M1-18a: how an API answer becomes a screen state (TASKS-M1.md:33, DESIGN_SYSTEM.md §5, PADR-013).
// Unknown, not-yours and malformed ids all answer the same 404 and must look the same on screen; a merged
// record answers 301 to the survivor (the browser follows it); an erased one answers 410 and shows no data.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import { outcomeOf, resolveSurvivor, survivorOf } from './outcome';

const err = (status: number, code = `http_${status}`) => new ApiError({ status, code });
const SURVIVOR = '01900000-0000-7000-8000-00000000c002';

describe('outcomeOf', () => {
  it('maps the refusals the record screens design for', () => {
    expect(outcomeOf(err(403, 'forbidden'))).toBe('forbidden');
    expect(outcomeOf(err(404, 'not_found'))).toBe('not_found');
    expect(outcomeOf(err(410, 'record_erased'))).toBe('erased');
  });

  it('a 403 for an address outside the workspace list is its own state, not "not permitted"', () => {
    expect(outcomeOf(err(403, 'ip_not_allowed'))).toBe('ip_blocked');
  });

  it('a 403 for the sign-in policy hold is its own state, not "not permitted"', () => {
    expect(outcomeOf(err(403, 'second_factor_required'))).toBe('second_factor');
  });

  it('does not tell unknown from not-yours: every 404 code is the same state', () => {
    expect(outcomeOf(err(404, 'not_found'))).toBe(outcomeOf(err(404, 'whatever_the_server_says')));
  });

  it('everything else is a plain error with retry: server errors, rate limits, network failures, odd throws', () => {
    for (const e of [err(500), err(502), err(429, 'rate_limited'), err(409, 'request_in_progress')]) {
      expect(outcomeOf(e), String(e.status)).toBe('error');
    }
    expect(outcomeOf(new TypeError('Failed to fetch'))).toBe('error');
    expect(outcomeOf(undefined)).toBe('error');
    expect(outcomeOf('boom')).toBe('error');
  });
});

describe('survivorOf', () => {
  const res = (redirected: boolean, url: string) => ({ redirected, url });

  it('is null when nothing was redirected', () => {
    expect(survivorOf(res(false, `https://crm.test/v1/contacts/${SURVIVOR}`), 'contacts')).toBeNull();
  });

  it('reads the survivor id from the address the browser was sent to', () => {
    expect(survivorOf(res(true, `https://crm.test/v1/contacts/${SURVIVOR}`), 'contacts')).toBe(SURVIVOR);
  });

  it('trusts only an id of the same resource: another resource, a longer path or a non-id gives null', () => {
    expect(survivorOf(res(true, `https://crm.test/v1/companies/${SURVIVOR}`), 'contacts')).toBeNull();
    expect(survivorOf(res(true, `https://crm.test/v1/contacts/${SURVIVOR}/deals`), 'contacts')).toBeNull();
    expect(survivorOf(res(true, 'https://crm.test/v1/contacts/jane-doe'), 'contacts')).toBeNull();
    expect(survivorOf(res(true, 'not a url'), 'contacts')).toBeNull();
  });

  it('ignores a query string: only the path decides', () => {
    expect(survivorOf(res(true, `https://crm.test/v1/contacts/${SURVIVOR}?x=1`), 'contacts')).toBe(SURVIVOR);
  });
});

describe('resolveSurvivor', () => {
  const ASKED = '01900000-0000-7000-8000-00000000c001';
  const res = (redirected: boolean, url: string) => ({ redirected, url });

  it('no redirect: no survivor, the record is the one asked for', () => {
    expect(
      resolveSurvivor(res(false, `https://crm.test/v1/contacts/${ASKED}`), 'contacts', ASKED),
    ).toBeNull();
  });

  it('a redirect to another record of the same kind: that is the survivor', () => {
    expect(resolveSurvivor(res(true, `https://crm.test/v1/contacts/${SURVIVOR}`), 'contacts', ASKED)).toBe(
      SURVIVOR,
    );
  });

  it('a redirect that cannot be read refuses to show the data under the asked-for address (shown as an error)', () => {
    for (const url of [
      `https://crm.test/api/v1/contacts/${SURVIVOR}`, // a prefix or a proxy hop
      `https://crm.test/v1/companies/${SURVIVOR}`, // another kind of record
      'https://crm.test/v1/contacts/not-an-id',
      `https://crm.test/v1/contacts/${ASKED}`, // back to the same record: nothing to follow to
    ]) {
      expect(() => resolveSurvivor(res(true, url), 'contacts', ASKED), url).toThrow(ApiError);
    }
  });
});
