// The console's small ICU compiler must give exactly what Lingui's own compiler gives, for every message the console
// can show: the words of apps/ops and of the shared staff-UI components it draws. If a new message uses a form the small
// compiler cannot read, this test names it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setupI18n } from '@lingui/core';
import { compileMessage, compileMessageOrThrow } from '@lingui/message-utils/compileMessage';
import { describe, expect, it } from 'vitest';
import { compileIcu } from './icu';

const apps = resolve(import.meta.dirname, '../../..');
const SOURCES = [
  'ops/src',
  'web/src/components/ui',
  'web/src/components/patterns',
  'web/src/lib/format.ts',
  'web/src/lib/standing-words.ts',
];

function files(path: string): string[] {
  if (statSync(path).isFile()) return [path];
  return readdirSync(path).flatMap((name) => {
    const full = join(path, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [full] : [];
  });
}

// every quoted string in the sources that could be a message with ICU syntax in it
function corpus(): string[] {
  const found = new Set<string>();
  const literal = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"/g;
  for (const file of SOURCES.flatMap((s) => files(join(apps, s)))) {
    for (const m of readFileSync(file, 'utf8').matchAll(literal)) {
      const raw = m[1] ?? m[2] ?? '';
      if (!/[{}#']/.test(raw)) continue;
      try {
        found.add(JSON.parse(`"${raw.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`));
      } catch {
        // not a plain string (an escape JSON does not know): not a message
      }
    }
  }
  return [...found];
}

// adjacent text parts mean the same as one joined part to Lingui's interpolate()
function joinText(parts: unknown): unknown {
  if (!Array.isArray(parts)) return parts;
  const out: unknown[] = [];
  for (const p of parts) {
    const v = Array.isArray(p)
      ? p.map((x) => (x && typeof x === 'object' && !Array.isArray(x) ? cases(x) : x))
      : p;
    if (typeof v === 'string' && v !== '#' && typeof out.at(-1) === 'string' && out.at(-1) !== '#')
      out[out.length - 1] += v;
    else out.push(v);
  }
  return out;
}
const cases = (o: object) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, joinText(v)]));

describe('compileIcu', () => {
  const messages = corpus();

  it('reads every message of the console the way Lingui compiles it', () => {
    expect(messages.length).toBeGreaterThan(20);
    expect(messages.some((m) => m.includes(', plural,'))).toBe(true);
    for (const m of messages) expect([m, joinText(compileIcu(m))]).toEqual([m, joinText(compileMessage(m))]);
  });

  it.each([
    ['plain words', 'Saved.'],
    ['an argument', 'Done: {from} to {to}.'],
    ['a plural with # and =0', '{n, plural, =0 {None at {time}.} one {# item} other {# items}}'],
    ['an offset', '{n, plural, offset:1 one {you} other {you and # more}}'],
    [
      'a select inside a plural keeps #',
      '{n, plural, other {{who, select, me {# by me} other {# by {who}}}}}',
    ],
    ['a select', '{role, select, owner {Owner} other {Someone}}'],
    ['a format with and without style', '{n, number} and {p, number, percent}'],
    ['apostrophes', "It's '{literal}' and ''quoted'' and '#' here"],
    ['a # outside a plural', 'Item #3'],
    ['a stray closing brace', 'a } b'],
    ['a brace that starts no argument', 'a { } b'],
    ['an unclosed argument', 'Hello {name'],
    ['an unknown plural key', '{n, plural, lots {#} other {#}}'],
    ['a date skeleton', '{d, date, ::yyyyMMdd}'],
    ['an empty message', ''],
  ])('%s', (_name, m) => {
    // compileMessage without its console line: an unreadable message is shown as written
    const lingui = (() => {
      try {
        return compileMessageOrThrow(m);
      } catch {
        return [m];
      }
    })();
    if (m.includes('::'))
      expect(compileIcu(m)).toEqual([m]); // the console has no date skeletons: shown as written
    else expect(joinText(compileIcu(m))).toEqual(joinText(lingui));
  });

  it('formats through the Lingui runtime like the full compiler (plural, #, nested argument)', () => {
    const msg =
      '{count, plural, =0 {Nothing at {time}.} one {# business at {time}.} other {# businesses at {time}.}}';
    const format = (compiler: typeof compileIcu, count: number) => {
      const i18n = setupI18n({ locale: 'en', messages: { en: {} } });
      i18n.setMessagesCompiler(compiler as typeof compileMessage);
      return i18n._('x', { count, time: '10:00' }, { message: msg });
    };
    for (const n of [0, 1, 2, 1200]) expect(format(compileIcu, n)).toBe(format(compileMessage, n));
    expect(format(compileIcu, 2)).toBe('2 businesses at 10:00.');
  });
});
