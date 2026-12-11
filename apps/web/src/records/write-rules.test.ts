// M1-18c1: the pure rules of a form submit. One Idempotency-Key per submit; the same key only when the identical
// body is sent again after an unknown outcome (a different body under the same key is 422 idempotency_key_reused).
// Plain node: relative imports only.
import { i18n } from '@lingui/core';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import {
  canonicalBody,
  createKeyKeeper,
  fingerprint,
  isUnknownOutcome,
  isWrongState,
  placeFieldErrors,
} from './write-rules';

i18n.loadAndActivate({ locale: 'en', messages: {} });

function keeper() {
  let n = 0;
  return createKeyKeeper(() => `key-${++n}`);
}

describe('canonicalBody', () => {
  it('is the same for the same content whatever the key order', () => {
    expect(canonicalBody({ a: 1, b: { d: 2, c: 3 } })).toBe(canonicalBody({ b: { c: 3, d: 2 }, a: 1 }));
  });
  it('differs when a value differs, and null is not the same as absent', () => {
    expect(canonicalBody({ a: 1 })).not.toBe(canonicalBody({ a: 2 }));
    expect(canonicalBody({ a: null })).not.toBe(canonicalBody({}));
  });
});

describe('isUnknownOutcome', () => {
  it('no HTTP answer at all (network failure) is unknown', () => {
    expect(isUnknownOutcome(new TypeError('Failed to fetch'))).toBe(true);
  });
  it('a gateway or server failure and a request still running are unknown', () => {
    for (const status of [500, 502, 503, 504])
      expect(isUnknownOutcome(new ApiError({ status, code: 'x' }))).toBe(true);
    expect(isUnknownOutcome(new ApiError({ status: 409, code: 'request_in_progress' }))).toBe(true);
  });
  it('a definite refusal is known', () => {
    for (const status of [400, 403, 404, 409, 410, 412, 422, 428, 429])
      expect(
        isUnknownOutcome(new ApiError({ status, code: status === 409 ? 'company_archived' : 'x' })),
      ).toBe(false);
  });
});

describe('createKeyKeeper', () => {
  it('a first submit gets a key', () => {
    expect(keeper().begin({ name: 'A' })).toBe('key-1');
  });

  it('the identical body after an unknown outcome reuses the key', () => {
    const k = keeper();
    const first = k.begin({ name: 'A' });
    k.settle('unknown');
    expect(k.begin({ name: 'A' })).toBe(first);
  });

  it('a changed body after an unknown outcome gets a new key', () => {
    const k = keeper();
    const first = k.begin({ name: 'A' });
    k.settle('unknown');
    expect(k.begin({ name: 'B' })).not.toBe(first);
  });

  it('after a definite answer the next submit always gets a new key, even for the same body', () => {
    const k = keeper();
    const first = k.begin({ name: 'A' });
    k.settle('known');
    expect(k.begin({ name: 'A' })).not.toBe(first);
  });

  it('the key order of the body does not matter for "identical"', () => {
    const k = keeper();
    const first = k.begin({ a: 1, b: 2 });
    k.settle('unknown');
    expect(k.begin({ b: 2, a: 1 })).toBe(first);
  });

  it('after a success the key is dropped', () => {
    const k = keeper();
    const first = k.begin({ name: 'A' });
    k.settle('known');
    k.settle('known');
    expect(k.begin({ name: 'A' })).not.toBe(first);
  });
});

describe('placeFieldErrors', () => {
  const rendered = new Set(['name', 'location_id', 'contact_points.0.value']);
  const place = (field: string) => {
    const f = field.replaceAll('/', '.');
    return rendered.has(f) ? f : null;
  };

  it('puts an error under its field, in words, never the raw code', () => {
    const { placed, unplaced } = placeFieldErrors([{ field: 'name', code: 'required' }], place);
    expect(placed.name?.[0]).toMatch(/required|enter/i);
    expect(placed.name?.[0]).not.toBe('required');
    expect(unplaced).toEqual([]);
  });

  it('understands the path the server uses for a row of a list', () => {
    const { placed } = placeFieldErrors([{ field: 'contact_points/0/value', code: 'minLength' }], place);
    expect(Object.keys(placed)).toEqual(['contact_points.0.value']);
  });

  it('an error for a field the form does not show goes to the form message, never dropped', () => {
    const { placed, unplaced } = placeFieldErrors([{ field: 'value', code: 'invalid_phone' }], place);
    expect(placed).toEqual({});
    expect(unplaced).toHaveLength(1);
    expect(unplaced[0]).toMatch(/phone/i);
  });

  it('two errors for one field are both kept', () => {
    const { placed } = placeFieldErrors(
      [
        { field: 'name', code: 'minLength' },
        { field: 'name', code: 'pattern' },
      ],
      place,
    );
    expect(placed.name).toHaveLength(2);
  });

  it('an unknown code still gets a safe generic message', () => {
    const { placed } = placeFieldErrors([{ field: 'name', code: 'something_new' }], place);
    expect(placed.name?.[0]).toMatch(/check/i);
  });

  it("the screen's own words win over the shared words for a code it words", () => {
    const own = (_field: string, code: string) =>
      code === 'duplicate' ? 'This range is already in the list.' : null;
    const { placed, unplaced } = placeFieldErrors([{ field: 'name', code: 'duplicate' }], place, own);
    expect(placed.name).toEqual(['This range is already in the list.']);
    expect(unplaced).toEqual([]);
  });

  it('a code the screen does not word (null or undefined) falls back to the shared words', () => {
    const shared = placeFieldErrors([{ field: 'name', code: 'duplicate' }], place);
    for (const none of [() => null, () => undefined as unknown as null]) {
      const { placed } = placeFieldErrors([{ field: 'name', code: 'duplicate' }], place, none);
      expect(placed.name).toEqual(shared.placed.name);
    }
    expect(shared.placed.name?.[0]).toMatch(/person/i);
  });
});

describe('isWrongState: a 400 that says the record is not in the state the action needs', () => {
  const bad = (field: string, code: string) =>
    new ApiError({ status: 400, code: 'bad_request', fieldErrors: [{ field, code }] });
  it('is true for a task that is not open and a deal that is already open', () => {
    expect(isWrongState(bad('state', 'invalid_transition'))).toBe(true);
    expect(isWrongState(bad('outcome', 'already_open'))).toBe(true);
  });
  it('is false for an ordinary field error, another status and a non-API error', () => {
    expect(isWrongState(bad('title', 'too_long'))).toBe(false);
    expect(isWrongState(new ApiError({ status: 409, code: 'deal_closed' }))).toBe(false);
    expect(isWrongState(new Error('x'))).toBe(false);
  });
});

describe('fingerprint (the keeper holds no body text)', () => {
  it('is stable, differs for another text and never contains the text', () => {
    const secret = canonicalBody({ api_secret: 'TEST-SECRET-MARKER-0002' });
    expect(fingerprint(secret)).toBe(fingerprint(secret));
    expect(fingerprint(secret)).not.toBe(
      fingerprint(canonicalBody({ api_secret: 'TEST-SECRET-MARKER-0003' })),
    );
    expect(fingerprint(secret)).not.toContain('MARKER');
    expect(fingerprint(secret)).toMatch(/^[0-9a-f]+$/);
  });
  it('still reuses the key for an identical body after an unknown outcome, and not for a changed one', () => {
    const keeper = createKeyKeeper(() => `k-${Math.random()}`);
    const first = keeper.begin({ api_secret: 'a' });
    keeper.settle('unknown');
    expect(keeper.begin({ api_secret: 'a' })).toBe(first);
    keeper.settle('unknown');
    expect(keeper.begin({ api_secret: 'b' })).not.toBe(first);
  });
});
