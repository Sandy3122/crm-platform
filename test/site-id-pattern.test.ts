// M15-S7 (PADR-105 decision 4): the pattern of a website's own visitor id. It runs on every incoming message in the worker,
// so the language must refuse anything that can backtrack badly, and the inbox must try the start, then the end, then the rest.
// Pure functions; synthetic ids only.
import { describe, expect, it } from 'vitest';
import {
  compileSiteIdPattern,
  isSiteId,
  isSiteIdName,
  isWhatsappNumber,
  SITE_ID_PRESETS,
  SITE_ID_TEXT_MAX,
  siteIdsIn,
} from '../src/platform/inbound/site-id-pattern.ts';

const compiled = (p: string) => {
  const r = compileSiteIdPattern(p);
  if (!r.ok) throw new Error(`refused: ${r.problem}`);
  return r.compiled;
};
const FIRST = SITE_ID_PRESETS[0]?.pattern as string;

describe('the pattern language', () => {
  it('takes the presets and the first customer pattern as written, closing open counts at 64', () => {
    for (const p of SITE_ID_PRESETS) expect(compileSiteIdPattern(p.pattern).ok).toBe(true);
    expect(compiled(FIRST).source).toBe('\\bv_[0-9a-z]{6,64}_[0-9a-z]{1,9}\\b');
  });

  it('refuses what can backtrack badly or is not in the language', () => {
    const refused: [string, string][] = [
      ['[a-z]{1,64}[a-z]{1,64}', 'parts_not_apart'],
      ['\\bv_[0-9a-z]{6,}[0-9]{1,9}', 'parts_not_apart'],
      ['(ab)+cdefgh', 'not_allowed'],
      ['abc|defghi', 'not_allowed'],
      ['a.*bcdefg', 'not_allowed'],
      ['[^a]{6}', 'bad_set'],
      ['[z-a]{6}', 'bad_set'],
      ['a{1,99}bcdef', 'bad_count'],
      ['abc', 'too_short'],
      ['[a-z]{64}x[a-z]{40}', 'too_wide'],
      ['', 'empty'],
      ['a'.repeat(201), 'too_long'],
      ['abc def', 'not_allowed'],
      // a varying part that gives signs back to the next ones (the fixed part after it shares a sign with it)
      ['a{1,6}[ab]{5}b'.repeat(8), 'parts_not_apart'],
      ['(a{1,6}[ab]{5}b)'.repeat(8), 'not_allowed'],
    ];
    for (const [p, problem] of refused) expect(compileSiteIdPattern(p)).toEqual({ ok: false, problem });
  });

  it('matches only signs a stored id may hold (A-Z a-z 0-9 . _ : -): any other sign is refused, in a set too', () => {
    const refused: [string, string][] = [
      ['ab=cdefgh', 'not_allowed'],
      ['abc@defgh', 'not_allowed'],
      ['ab\\/cdefg', 'not_allowed'],
      ['abc#defgh', 'not_allowed'],
      ['[a=]{6}', 'bad_set'],
      ['[a@b]{6}', 'bad_set'],
      ['[a\\#]{6}', 'bad_set'],
    ];
    for (const [p, problem] of refused) expect(compileSiteIdPattern(p), p).toEqual({ ok: false, problem });
    expect(compiled('v\\.[a-z0-9]{6}').source).toBe('v\\.[a-z0-9]{6}');
    expect(compileSiteIdPattern('[a-z\\._:-]{6,12}').ok).toBe(true);
  });

  it('finishes at once on a long text built to make an accepted multi-part pattern backtrack', () => {
    const c = compiled('[a-z]{1,30}_[a-z]{1,30}_[a-z]{1,30}_\\d{6}');
    const text = `${'a'.repeat(30)}_`.repeat(200).slice(0, SITE_ID_TEXT_MAX);
    const t0 = performance.now();
    expect(siteIdsIn(c, text)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it('finishes at once on a long text built to make it backtrack', () => {
    const c = compiled(FIRST);
    const t0 = performance.now();
    expect(siteIdsIn(c, `v_${'a'.repeat(SITE_ID_TEXT_MAX * 2)}`)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('finding an id in a message', () => {
  it('tries the start first, then the end, then the rest; each once, at most three', () => {
    const c = compiled(FIRST);
    const text =
      '  v_mb1x2y3z_abc123def Hi there v_zzzzzzzz_1 v_mb1x2y3z_abc123def x v_qq11qq11_2 end v_aaaaaa11_9z';
    expect(siteIdsIn(c, text)).toEqual(['v_mb1x2y3z_abc123def', 'v_aaaaaa11_9z', 'v_zzzzzzzz_1']);
    expect(siteIdsIn(c, 'Hello, no id here')).toEqual([]);
    expect(siteIdsIn(c, null)).toEqual([]);
  });

  it('checks a value read from the browser as one whole id', () => {
    const c = compiled(FIRST);
    expect(isSiteId(c, 'v_mb1x2y3z_abc123def')).toBe(true);
    expect(isSiteId(c, 'x v_mb1x2y3z_abc123def')).toBe(false);
    expect(isSiteId(c, 42)).toBe(false);
  });
});

describe('where the id is read, and the numbers', () => {
  it('accepts the places of each kind and refuses the rest', () => {
    expect(isSiteIdName('local_storage', '_site_vid')).toBe(true);
    expect(isSiteIdName('cookie', 'site vid')).toBe(false);
    expect(isSiteIdName('global', 'tracker.visitor.id')).toBe(true);
    expect(isSiteIdName('global', 'tracker.__proto__')).toBe(false);
    expect(isSiteIdName('global', 'a.b.c.d.e.f')).toBe(false);
    for (const page of ['window', 'globalThis', 'document', 'localStorage', 'top', 'opener'])
      expect(isSiteIdName('global', `${page}.tracker`), page).toBe(false);
    expect(isSiteIdName('global', 'tracker.window')).toBe(true);
    expect(isSiteIdName('somewhere', 'x')).toBe(false);
    expect(isWhatsappNumber('971500000000')).toBe(true);
    expect(isWhatsappNumber('+971500000000')).toBe(false);
  });
});

// Review 2026-12-31: the first customer's site makes its id as `v_` + Date.now() in base 36 + `_` + the base-36 digits of
// Math.random() after "0." cut to 9 (`substr(2, 9)`), and puts it at the START of the WhatsApp text. A random number with few
// digits gives a shorter tail; the preset must still take it. Made-up ids only.
describe('the first preset and the ids of the first customer', () => {
  const magnumShape = (now: number, random: number) =>
    `v_${now.toString(36)}_${random.toString(36).substring(2, 11)}`;

  it('takes tails of 1 to 9 signs, at the start of the message', () => {
    const c = compiled(FIRST);
    const now = Date.UTC(2026, 11, 31, 9, 30);
    for (const random of [0.123456789, 0.5, 0.25, 0.75, 0.0625, 0.03125]) {
      const id = magnumShape(now, random);
      expect(isSiteId(c, id)).toBe(true);
      expect(siteIdsIn(c, `${id} Hello, I saw your page`)).toEqual([id]);
      expect(siteIdsIn(c, `${id}\nHello`)).toEqual([id]);
    }
    expect(isSiteId(c, `v_${now.toString(36)}_i`)).toBe(true);
    expect(isSiteId(c, `v_${now.toString(36)}_k3j9x2m1q`)).toBe(true);
    // Math.random() of exactly 0 gives no tail: no id (a chance of about 1 in 2^53)
    expect(isSiteId(c, `v_${now.toString(36)}_`)).toBe(false);
  });

  it('warns about a weak pattern and never about the presets (review L6, audit L1)', () => {
    for (const p of SITE_ID_PRESETS) expect(compiled(p.pattern).warnings).toEqual([]);
    expect(compiled('[0-9]{6}').warnings).toEqual(['short_ids', 'digits_only']);
    expect(compiled('[0-9a-z]{8,20}').warnings).toEqual(['digits_only']);
    expect(compiled('id_[a-z]{5}').warnings).toEqual([]);
    expect(compiled('x[a-z]{5}').warnings).toEqual(['short_ids']);
  });
});
