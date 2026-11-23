import { describe, expect, it } from 'vitest';
import {
  checkFieldKey,
  checkLimit,
  checkOrigin,
  checkOrigins,
  embedSnippet,
  fixableByMapping,
  originLines,
  parsePairs,
} from './lead-forms-rules';

describe('origins', () => {
  it('accepts https hosts and localhost over http', () => {
    expect(checkOrigin('https://clinic.example')).toBe('ok');
    expect(checkOrigin('https://clinic.example:8443')).toBe('ok');
    expect(checkOrigin('http://localhost:5173')).toBe('ok');
  });
  it('refuses a path, a trailing slash, plain http and a bare host', () => {
    for (const v of [
      'https://clinic.example/',
      'https://clinic.example/a',
      'http://clinic.example',
      'clinic.example',
      '',
    ])
      expect(checkOrigin(v)).toBe('format');
    expect(checkOrigin(`https://${'a'.repeat(200)}.example`)).toBe('tooLong');
  });
  it('splits lines, spaces and commas and drops repeats', () => {
    expect(originLines('https://a.example\n https://b.example,https://a.example  ')).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
  });
  it('names the first bad origin and the limits of the list', () => {
    expect(checkOrigins([])).toEqual({ kind: 'none' });
    expect(checkOrigins(['https://a.example', 'nope'])).toEqual({
      kind: 'bad',
      value: 'nope',
      why: 'format',
    });
    expect(checkOrigins(Array.from({ length: 21 }, (_, i) => `https://a${i}.example`))).toEqual({
      kind: 'tooMany',
    });
    expect(checkOrigins(['https://a.example'])).toEqual({ kind: 'ok' });
  });
});

describe('limits and keys', () => {
  it('holds a limit to 1..max', () => {
    expect(checkLimit('', 10)).toBe('required');
    expect(checkLimit('0', 10)).toBe('range');
    expect(checkLimit('1.5', 10)).toBe('range');
    expect(checkLimit('11', 10)).toBe('range');
    expect(checkLimit(' 10 ', 10)).toBe('ok');
  });
  it('holds a field key to the submission pattern and keeps the honeypot name', () => {
    expect(checkFieldKey('')).toBe('required');
    expect(checkFieldKey('website')).toBe('reserved');
    expect(checkFieldKey('Full Name')).toBe('format');
    expect(checkFieldKey('treatment_2')).toBe('ok');
  });
  it('offers mapping only for reasons a map can fix', () => {
    expect(fixableByMapping('no_mapping')).toBe(true);
    expect(fixableByMapping('duplicate_key')).toBe(false);
    expect(fixableByMapping('consent_without_contact_point')).toBe(false);
  });
});

describe('answer pairs', () => {
  it('reads one pair a line and names the first bad line', () => {
    expect(parsePairs('Implants = a\n\nBraces=b').pairs).toEqual({ Implants: 'a', Braces: 'b' });
    expect(parsePairs('Implants = a\nbroken').badLine).toBe(2);
    expect(parsePairs('= a').badLine).toBe(1);
  });
});

describe('the embed snippet', () => {
  const s = embedSnippet('KEY_1', 'https://crm.example');
  it('posts to the public address with the submission id, the fill time and the honeypot', () => {
    expect(s).toContain('https://crm.example/v1/public/forms/KEY_1/submissions');
    expect(s).toContain('crypto.randomUUID()');
    expect(s).toContain('elapsed_ms');
    expect(s).toMatch(/name="website"[^>]*autocomplete="off"[^>]*tabindex="-1"[^>]*aria-hidden="true"/);
  });
  it('never sends the honeypot as an answer', () => {
    expect(s).toContain("if (key !== 'website')");
  });
});
