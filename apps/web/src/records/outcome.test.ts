// M1-18a: how an API answer becomes a screen state (TASKS-M1.md:33, DESIGN_SYSTEM.md §5, PADR-013).
// Unknown, not-yours and malformed ids all answer the same 404 and must look the same on screen; a merged
// record answers 301 to the survivor (the browser follows it); an erased one answers 410 and shows no data.
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import { outcomeOf, survivorOf } from './outcome';

const err = (status: number, code = `http_${status}`) => new ApiError({ status, code });
const SURVIVOR = '01900000-0000-7000-8000-00000000c002';

describe('outcomeOf', () => {
  it('maps the refusals the record screens design for', () => {
    expect(outcomeOf(err(403, 'forbidden'))).toBe('forbidden');
    expect(outcomeOf(err(404, 'not_found'))).toBe('not_found');
    expect(outcomeOf(err(410, 'record_erased'))).toBe('erased');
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
