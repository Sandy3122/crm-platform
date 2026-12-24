// M16-04a: the visit that comes with a form (`visit` on the public form and on `POST /v1/form-submissions`), read by one pure
// function before anything is stored. No database. Written from the plan, before the code.
//
// Plan (`src/platform/inbound/visit-envelope.ts`, new): never throws; copies known keys only; cuts query, fragment, user and
// password from addresses; drops bad characters; caps at 50 values a touch, 20 click ids, 500 characters a value and 8 KiB in
// all; a visit that is too large or cannot be read gives no visit, plus a count.
//
// ASSUMED SHAPE (the plan does not name the function): `readVisitEnvelope(raw: unknown)` answers
// `{ visit: object | undefined; dropped: number }`; the kept visit has the wire keys of the plan (`visitor_id`, `first`,
// `latest` with `at`, `page`, `referrer`, `values`, then `click_ids` and `clicked_at`). Only this file names the function.
import { describe, expect, it } from 'vitest';
import * as envelope from '../src/platform/inbound/visit-envelope.ts';
import { wellFormed } from './support/text.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON, the shape is the one assumed above
type Json = any;
type Out = { visit: Json | undefined; dropped: number };
const read = (raw: unknown): Out =>
  (envelope as unknown as { readVisitEnvelope(raw: unknown): Out }).readVisitEnvelope(raw);

const AT = '2026-12-20T10:00:00.000Z';
const good = (over: Record<string, unknown> = {}) => ({
  visitor_id: 'v_envelope_1',
  first: {
    at: AT,
    page: 'https://shop.example.com/offer',
    referrer: 'https://search.example.com/',
    values: { utm_source: 'google', utm_campaign: 'spring' },
  },
  latest: { at: AT, page: 'https://shop.example.com/book', values: { utm_source: 'newsletter' } },
  click_ids: { gclid: 'GclidEnvelopeQuill' },
  clicked_at: AT,
  ...over,
});
/** every string in a value, keys included */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (typeof v === 'object' && v !== null)
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      strings(x, out);
    }
  return out;
}

describe('a good visit', () => {
  it('is kept as it came, with nothing added', () => {
    const r = read(good());
    expect(r.dropped).toBe(0);
    expect(r.visit).toMatchObject({
      visitor_id: 'v_envelope_1',
      first: {
        page: 'https://shop.example.com/offer',
        values: { utm_source: 'google', utm_campaign: 'spring' },
      },
      latest: { values: { utm_source: 'newsletter' } },
      click_ids: { gclid: 'GclidEnvelopeQuill' },
    });
  });
});

describe('addresses and unknown keys', () => {
  it('cut query, fragment, user and password from every address; the page keeps its host and path', () => {
    const r = read(
      good({
        first: {
          at: AT,
          page: 'https://user:secretpw@shop.example.com/offer?gclid=InAddressQuill&email=a%40b.invalid#frag',
          referrer: 'https://search.example.com/results?q=private+words#top',
          values: { utm_source: 'google' },
        },
      }),
    );
    const text = JSON.stringify(r.visit);
    for (const gone of ['secretpw', 'InAddressQuill', 'private+words', 'frag', 'email=', 'user:']) {
      expect(text, gone).not.toContain(gone);
    }
    // control: the allowed part of the same address is still there, so the function did not simply drop the visit
    expect(r.visit?.first?.page).toBe('https://shop.example.com/offer');
  });

  it('copies known keys only: an extra key at any level, and a prototype name, is not copied and pollutes nothing', () => {
    const raw = JSON.parse(
      `{"visitor_id":"v_envelope_2","extra_top":"x","__proto__":{"polluted":"yes"},
        "first":{"at":"${AT}","page":"https://shop.example.com/","extra_touch":"x","values":{"utm_source":"s","__proto__":{"polluted":"yes"}}},
        "click_ids":{"gclid":"GclidProtoQuill","constructor":"x"}}`,
    );
    const r = read(raw);
    const text = JSON.stringify(r.visit ?? {});
    expect(text).not.toContain('extra_top');
    expect(text).not.toContain('extra_touch');
    expect(text).not.toContain('polluted');
    expect(({} as Record<string, unknown>).polluted, 'the shared prototype is clean').toBeUndefined();
    expect(r.visit?.click_ids?.gclid, 'control: the known part is kept').toBe('GclidProtoQuill');
  });
});

describe('bad characters', () => {
  it('a NUL or half a surrogate pair in a value, a name, a click id or an address never survives', () => {
    const NUL = '\u0000';
    const HALF = '\ud800';
    const r = read(
      good({
        visitor_id: 'v_envelope_3',
        first: {
          at: AT,
          page: `https://shop.example.com/a${NUL}b`,
          values: {
            utm_source: `pre${NUL}post`,
            utm_campaign: `pre${HALF}post`,
            [`na${NUL}me`]: 'x',
            [`na${HALF}me2`]: 'y',
          },
        },
        click_ids: { gclid: `Gclid${NUL}Half${HALF}Quill` },
      }),
    );
    for (const s of strings(r.visit ?? {})) {
      expect(s.includes(NUL), 'a NUL').toBe(false);
      expect(wellFormed(s), 'a half surrogate pair').toBe(true);
    }
    // a visit with bad characters is not thrown away as a whole: the clean part is still read
    expect(r.visit?.visitor_id).toBe('v_envelope_3');
  });
});

describe('caps', () => {
  it('at most 50 values a touch, 20 click ids and 500 characters a value', () => {
    const values = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`utm_n${i}`, 'v']));
    const clickIds = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`click_${i}`, 'c']));
    const r = read(
      good({ first: { at: AT, values: { ...values, utm_long: 'z'.repeat(900) } }, click_ids: clickIds }),
    );
    expect(Object.keys(r.visit?.first?.values ?? {}).length).toBeLessThanOrEqual(50);
    expect(Object.keys(r.visit?.click_ids ?? {}).length).toBeLessThanOrEqual(20);
    for (const s of strings(r.visit ?? {})) expect([...s].length).toBeLessThanOrEqual(500);
    expect(r.dropped, 'what was cut is counted').toBeGreaterThan(0);
  });

  it('a visit over 8 KiB in all gives no visit and a count, never an error', () => {
    const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`utm_w${i}`, 'q'.repeat(400)]));
    const raw = good({ first: { at: AT, values: wide }, latest: { at: AT, values: wide } });
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeGreaterThan(8 * 1024);
    const r = read(raw);
    expect(r.visit).toBeUndefined();
    expect(r.dropped).toBeGreaterThan(0);
    // control: the same visit without the bulk is read, so the 8 KiB rule (not luck) left it out
    expect(read(good()).visit).toBeDefined();
  });
});

describe('never throws', () => {
  const hostile: [string, unknown][] = [
    ['null', null],
    ['undefined', undefined],
    ['a number', 5],
    ['a string', 'not a visit'],
    ['a list', [1, 2, 3]],
    ['wrong types', { visitor_id: 7, first: 'x', latest: [], click_ids: 9, clicked_at: {} }],
    ['values that are lists', { first: { at: AT, values: ['a', 'b'] } }],
    ['a date that is not one', { first: { at: 'yesterday-ish', page: 5 } }],
    [
      'a getter that throws',
      Object.defineProperty({}, 'first', {
        enumerable: true,
        get: () => {
          throw new Error('boom');
        },
      }),
    ],
    [
      'a proxy that throws',
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('boom');
          },
          get: () => {
            throw new Error('boom');
          },
        },
      ),
    ],
  ];
  it.each(hostile)('%s answers an object, never an exception', (_name, raw) => {
    expect(() => read(raw)).not.toThrow();
    const r = read(raw);
    expect(typeof r.dropped).toBe('number');
    // whatever was kept can be stored: it is plain JSON
    expect(() => JSON.stringify(r.visit ?? null)).not.toThrow();
  });

  it('does not change what it was given', () => {
    const raw = good();
    const copy = JSON.stringify(raw);
    Object.freeze(raw);
    read(raw);
    expect(JSON.stringify(raw)).toBe(copy);
  });
});

describe('click ids typed into answers', () => {
  it('never cost the visit: what no longer fits under its limit is left out and counted, the rest stays', () => {
    const values = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`utm_x${i}`, 'v'.repeat(420)]));
    const visit = envelope.readVisitEnvelope(
      good({ latest: { at: AT, values }, click_ids: { gclid: 'REAL' } }),
    ).visit;
    expect(visit).toBeDefined();
    const names = ['msclkid', 'ttclid', 'twclid', 'li_fat_id', 'dclid', 'yclid', 'srsltid', 'epik', 'sccid'];
    const answers = names.map((key) => ({ key, values: ['c'.repeat(400)] }));
    const r = envelope.moveClickAnswers(answers, visit);
    expect(r.moved).toBeGreaterThan(0);
    expect(r.moved + r.dropped).toBe(names.length);
    expect(r.dropped).toBeGreaterThan(0);
    const lead = envelope.toLeadVisit(r.visit);
    expect(lead?.clickIds?.gclid).toBe('REAL');
    expect(lead?.latest?.values).toEqual(values);
  });
});
