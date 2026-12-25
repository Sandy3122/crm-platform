// M16-11b part 1: the id of a result (plan section 4.3): HMAC-SHA256 with the lead's result seed as the key over `ad-result:v1`, the
// platform and the target, the parts joined with length prefixes, written as 64 hex characters.
//   * the same input always gives the same id (a retry, a restore and a move send the same id, so the platform counts one)
//   * no two different inputs give one id: parts that only differ in where one ends and the next begins give different ids
//   * the id does not contain the lead's id, the seed, the platform or the target
//   * another seed, another platform or another target gives another id
// The functions are `adResultEventId(seed, platform, target)`, `eventIdOrReason` and `lengthPrefixed` of
// src/modules/adresult/event-id.ts. Pure; no database. Synthetic values.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adResultEventId as eventId,
  eventIdOrReason,
  lengthPrefixed,
} from '../src/modules/adresult/event-id.ts';

/** the platform is any text here: the boundary tests need names the product never uses */
const adResultEventId = (seed: string, platform: string, target: string): string =>
  eventId(seed, platform as 'meta', target) as string;

const seed = (): string => randomBytes(32).toString('hex');
const S = seed();

describe('the event id', () => {
  it('is 64 lower-case hex characters, and the same every time for the same seed, platform and target', () => {
    const id = adResultEventId(S, 'meta', 'Lead');
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    for (let n = 0; n < 5; n++) expect(adResultEventId(S, 'meta', 'Lead')).toBe(id);
  });

  it('is another id for another seed, another platform or another target (case counts)', () => {
    const ids = new Set([
      adResultEventId(S, 'meta', 'Lead'),
      adResultEventId(seed(), 'meta', 'Lead'),
      adResultEventId(S, 'google', 'Lead'),
      adResultEventId(S, 'meta', 'lead'),
      adResultEventId(S, 'meta', 'Lead '),
      adResultEventId(S, 'meta', 'Purchase'),
    ]);
    expect(ids.size).toBe(6);
  });

  it('is never the same for two different inputs, also when the parts only move a boundary (length prefixes)', () => {
    // pairs of (platform, target) that give the same text when simply put together
    const pairs: [[string, string], [string, string]][] = [
      [
        ['meta', 'Lead'],
        ['metaL', 'ead'],
      ],
      [
        ['metag', 'oogle'],
        ['meta', 'google'],
      ],
      [
        ['meta', ''],
        ['', 'meta'],
      ],
      [
        ['google', 'customers/1/conversionActions/2'],
        ['google/customers', '1/conversionActions/2'],
      ],
      [
        ['meta', 'x:y'],
        ['meta:x', 'y'],
      ],
      [
        ['meta', '1|23'],
        ['meta|1', '23'],
      ],
      [
        ['meta', 'a\u0000b'],
        ['meta\u0000a', 'b'],
      ],
      [
        ['', 'metaLead'],
        ['meta', 'Lead'],
      ],
    ];
    for (const [[p1, t1], [p2, t2]] of pairs)
      expect(adResultEventId(S, p1, t1), JSON.stringify([p1, t1, p2, t2])).not.toBe(
        adResultEventId(S, p2, t2),
      );
    // two real seeds that differ in one digit give two ids for the same platform and target
    const near = `${S.slice(0, 63)}${S.endsWith('0') ? '1' : '0'}`;
    expect(adResultEventId(S, 'meta', 'Lead')).not.toBe(adResultEventId(near, 'meta', 'Lead'));
  });

  it('shows nothing of its inputs, and 2,000 different inputs give 2,000 different ids', () => {
    const lead = '0198aaaa-bbbb-7ccc-8ddd-eeeeffff0001';
    const id = adResultEventId(S, 'meta', 'Schedule');
    for (const part of [S, lead, 'meta', 'Schedule', 'ad-result'])
      expect(id).not.toContain(part.toLowerCase());
    const seen = new Set<string>();
    for (let n = 0; n < 2000; n++)
      seen.add(adResultEventId(seed(), n % 2 ? 'meta' : 'google', `Target ${n}`));
    expect(seen.size).toBe(2000);
  });

  it('the length prefixes make the text of the parts one-to-one: no two different lists of parts give the same text', () => {
    const alphabet = ['a', 'b', ':', '1', '2', '', '\u00e9', ' '];
    const word = (n: number) =>
      Array.from({ length: n }, (_, i) => alphabet[(n * 7 + i * 3) % alphabet.length]).join('');
    const lists: string[][] = [];
    for (let a = 0; a < 6; a++)
      for (let b = 0; b < 6; b++) for (let c = 0; c < 4; c++) lists.push([word(a), word(b + 1), word(c)]);
    lists.push(
      ['ab', 'c'],
      ['a', 'bc'],
      ['abc'],
      ['', 'abc'],
      ['abc', ''],
      ['1:a', 'b'],
      ['1', ':ab'],
      ['a', '1:b'],
    );
    const byText = new Map<string, string>();
    for (const list of lists) {
      const text = lengthPrefixed(list);
      const seen = byText.get(text);
      expect(
        seen === undefined || seen === JSON.stringify(list),
        `${JSON.stringify(list)} and ${seen} give "${text}"`,
      ).toBe(true);
      byText.set(text, JSON.stringify(list));
    }
  });

  it('there is no id without a seed: a missing or wrong seed gives none, and the reason is erased (no seed row) or no_result_key (a seed that is empty)', () => {
    for (const bad of [
      null,
      undefined,
      '',
      'abc',
      'A'.repeat(64),
      'g'.repeat(64),
      'a'.repeat(63),
      'a'.repeat(65),
    ])
      expect(eventId(bad as never, 'meta', 'Lead'), String(bad)).toBeNull();
    expect(eventIdOrReason(undefined, 'meta', 'Lead')).toEqual({ reason: 'erased' });
    expect(eventIdOrReason({ seed: null }, 'meta', 'Lead')).toEqual({ reason: 'no_result_key' });
    expect(eventIdOrReason({ seed: '' }, 'google', 'Lead')).toEqual({ reason: 'no_result_key' });
    expect(eventIdOrReason({ seed: S }, 'meta', 'Lead')).toEqual({
      eventId: adResultEventId(S, 'meta', 'Lead'),
    });
  });
});
