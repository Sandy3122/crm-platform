// The path text of the builder: a step holds `{{path}}` with its braces, in lower case (M16-08d, plan 5.2). Rules only.
import { describe, expect, it } from 'vitest';
import {
  groupPaths,
  insertPath,
  isKnownPath,
  isPath,
  modeOfTyped,
  openPathQuery,
  pathToText,
  storedPath,
  textToPath,
} from './paths';

describe('a path and its text', () => {
  it('goes to text and back without change', () => {
    for (const path of ['lead.utm_params.gclid', 'lead.first_utm_params.utm_source', 'lead.stage']) {
      expect(textToPath(pathToText(path))).toEqual({ ok: true, path });
    }
    expect(pathToText('lead.utm_params.gclid')).toBe('{{lead.utm_params.gclid}}');
  });

  it('reads spaces inside the braces and the bare path, and says why anything else is not a path', () => {
    expect(textToPath('  {{ lead.utm_params.gclid }} ')).toEqual({ ok: true, path: 'lead.utm_params.gclid' });
    expect(textToPath('lead.utm_params.gclid')).toEqual({ ok: true, path: 'lead.utm_params.gclid' });
    expect(textToPath('')).toEqual({ ok: false, reason: 'empty' });
    expect(textToPath('{{lead.utm_params.gclid')).toEqual({ ok: false, reason: 'unclosed' });
    expect(textToPath('call {{lead.utm_params.gclid}}')).toEqual({ ok: false, reason: 'extra_text' });
    expect(textToPath('{{lead.a}} {{lead.b}}')).toEqual({ ok: false, reason: 'extra_text' });
    // the server's shape: no space, no brace, no control character; capitals are made small
    expect(textToPath('{{Lead.UTM}}')).toEqual({ ok: true, path: 'lead.utm' });
    expect(textToPath('{{lead utm}}')).toEqual({ ok: false, reason: 'not_a_path' });
    expect(textToPath('{{}}')).toEqual({ ok: false, reason: 'not_a_path' });
    expect(isPath(`lead.${'a'.repeat(200)}`)).toBe(false);
    // 200 characters in all, the braces included
    expect(isPath('a'.repeat(196))).toBe(true);
    expect(isPath('a'.repeat(197))).toBe(false);
  });

  it('holds a typed or picked path with its braces, or nothing', () => {
    expect(storedPath(' {{ Lead.utm_params.gclid }} ')).toBe('{{lead.utm_params.gclid}}');
    expect(storedPath('lead.utm_params.gclid')).toBe('{{lead.utm_params.gclid}}');
    expect(storedPath('call {{lead.x}}')).toBeNull();
    expect(storedPath('')).toBeNull();
  });

  it('tells a typed value from a path: only a whole {{path}} is a path', () => {
    expect(modeOfTyped('{{lead.utm_params.gclid}}')).toEqual({ mode: 'path', path: 'lead.utm_params.gclid' });
    expect(modeOfTyped('lead.utm_params.gclid')).toEqual({ mode: 'value' });
    expect(modeOfTyped('{{not closed')).toEqual({ mode: 'value' });
    expect(modeOfTyped('Implants')).toEqual({ mode: 'value' });
  });
});

describe('typing {{ opens the picker', () => {
  it('finds the open braces at the caret and what was typed after them', () => {
    expect(openPathQuery('{{lead.utm', 10)).toEqual({ start: 0, query: 'lead.utm' });
    expect(openPathQuery('a {{ gc', 7)).toEqual({ start: 2, query: 'gc' });
    expect(openPathQuery('{{lead.a}} and', 14)).toBeNull();
    expect(openPathQuery('plain text', 5)).toBeNull();
  });

  it('puts the chosen path in place of what was typed, closing braces included', () => {
    expect(insertPath('{{lead.ut', 9, '{{lead.utm_params.gclid}}')).toEqual({
      text: '{{lead.utm_params.gclid}}',
      caret: 25,
    });
    expect(insertPath('{{lead.ut}}', 9, '{{lead.utm_params.gclid}}').text).toBe('{{lead.utm_params.gclid}}');
    expect(insertPath('', 0, '{{lead.stage}}')).toEqual({ text: '{{lead.stage}}', caret: 14 });
  });
});

describe('searching the paths', () => {
  const paths = [
    { path: '{{lead.utm_params.gclid}}', label: 'Google click id', group: 'Click ids', type: 'text' },
    { path: '{{lead.utm_params.utm_source}}', label: 'Source', group: 'URL values', type: 'text' },
    { path: '{{lead.utm_params.utm_campaign}}', label: 'Campaign', group: 'URL values', type: 'text' },
  ];
  it('keeps the groups and the order, and finds by label, path or group', () => {
    expect(groupPaths(paths, '').map((g) => [g.group, g.paths.length])).toEqual([
      ['Click ids', 1],
      ['URL values', 2],
    ]);
    expect(groupPaths(paths, 'camp').flatMap((g) => g.paths.map((p) => p.label))).toEqual(['Campaign']);
    expect(groupPaths(paths, 'URL VALUES')[0]?.paths).toHaveLength(2);
    expect(groupPaths(paths, 'nothing')).toEqual([]);
    expect(isKnownPath('{{lead.utm_params.gclid}}', paths)).toBe(true);
    expect(isKnownPath('{{lead.utm_params.other}}', paths)).toBe(false);
  });
});
