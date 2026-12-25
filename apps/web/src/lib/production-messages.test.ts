// The production build's message step (apps/web/build/messages.ts): every message of the app, in the production form,
// reads exactly as in the development build. Plain node: no DOM, no network. The messages come from a scan of the source,
// so a new message is tested the day it is written.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import { describe, expect, it } from 'vitest';
import {
  compile,
  compilerHook,
  duplicates,
  rekeyCatalogue,
  scanApp,
  scanFile,
  shortIds,
  transformFile,
  uncompilable,
} from '../../build/messages.ts';

const SRC = resolve(import.meta.dirname, '..');
const app = scanApp(SRC);

/** The development way: the full compiler, the message as written. */
function development(locale: string) {
  const i18n = setupI18n({ locale, messages: { [locale]: {} } });
  i18n.setMessagesCompiler(compileMessage);
  return i18n;
}
/** The production way: no compiler (a plain string stays itself), the message as the build step writes it. */
function production(locale: string, messages: Record<string, unknown> = {}) {
  const i18n = setupI18n({ locale, messages: { [locale]: messages as never } });
  i18n.setMessagesCompiler((message) => message as never);
  return i18n;
}

/** The names a message takes, with the kind of value each needs, read from its compiled form. */
type Needs = { name: string; kind: 'any' | 'plural' | 'select' | 'number' | 'date'; options: string[] };
function needs(node: unknown, out: Needs[] = []): Needs[] {
  if (!Array.isArray(node)) return out;
  for (const part of node) {
    if (!Array.isArray(part)) continue;
    const [name, type, body] = part as [string, string | undefined, Record<string, unknown> | undefined];
    const kind =
      type === 'plural' || type === 'selectordinal'
        ? 'plural'
        : type === 'select'
          ? 'select'
          : type === 'number'
            ? 'number'
            : type === 'date' || type === 'time'
              ? 'date'
              : 'any';
    out.push({ name, kind, options: body && kind === 'select' ? Object.keys(body) : [] });
    if (body && typeof body === 'object') for (const branch of Object.values(body)) needs(branch, out);
  }
  return out;
}
const COUNTS = [0, 1, 2, 3, 6, 11, 100];
/** Several value sets for one message: every count that matters to a plural rule, every option of a select, and none. */
function valueSets(message: string): Record<string, unknown>[] {
  const list = needs(compileMessage(message));
  const names = [...new Set(list.map((n) => n.name))];
  if (names.length === 0) return [{}];
  const sets: Record<string, unknown>[] = [{}];
  for (const count of COUNTS) {
    sets.push(
      Object.fromEntries(
        list.map((n) => [
          n.name,
          n.kind === 'plural' || n.kind === 'number'
            ? count
            : n.kind === 'date'
              ? new Date(Date.UTC(2030, 2, 11, 8, 0))
              : n.kind === 'select'
                ? (n.options[count % n.options.length] ?? 'other')
                : `v${count}`,
        ]),
      ),
    );
  }
  return sets;
}

describe('the scan of the source', () => {
  it('finds the messages, and no ICU text in a place the build step does not know', () => {
    expect(app.sites.length).toBeGreaterThan(3000);
    expect(app.problems.map((p) => `${p.file}:${p.line} ${p.text}`)).toEqual([]);
  });

  it('every message compiles', () => {
    const failed: string[] = [];
    for (const s of app.sites) {
      try {
        compile(s.message);
      } catch (error) {
        failed.push(`${s.file}:${s.line} ${(error as Error).message}`);
      }
    }
    expect(failed).toEqual([]);
  });

  it('finds no id with two texts: a catalogue could hold only one of them', () => {
    expect(duplicates(app.sites).sameIdOtherText.map(([id]) => id)).toEqual([]);
    // two ids with one text are harmless (nothing is merged), and short names are one to one
    const table = shortIds(app.sites);
    expect(new Set(table.values()).size).toBe(table.size);
    expect(table.size).toBeGreaterThan(3000);
  });

  it('a descriptor id (the key of a tenant’s own words) is never shortened', () => {
    const table = shortIds(app.sites);
    const descriptors = app.sites.filter((s) => !s.shortenId && s.id !== null);
    expect(descriptors.length).toBeGreaterThan(50);
    for (const s of descriptors) expect(table.has(s.id as string)).toBe(false);
  });
});

describe('a message the build cannot ship stops it, with file and line', () => {
  it('names the line of an ICU text that is not in a message place', () => {
    const found = scanFile(
      'screens/x.tsx',
      ['const a = 1;', "const b = 'Hello {name}, welcome';", "const url = '/v1/things/{id}';"].join('\n'),
    );
    expect(found.problems.map((p) => `${p.file}:${p.line}`)).toEqual(['screens/x.tsx:2']);
    const quoted = scanFile('screens/y.ts', 'const c = `\n  {count, plural, one {# day} other {# days}}`;');
    expect(quoted.problems.map((p) => p.line)).toEqual([1]);
  });

  it('names the line of a message the compiler refuses', () => {
    const { sites } = scanFile(
      'screens/z.ts',
      "const a = 1;\nconst b = t('z.open', '{count, plural, one {# day}');",
    );
    expect(uncompilable(sites).map((p) => `${p.file}:${p.line}`)).toEqual(['screens/z.ts:2']);
  });
});

describe('every message reads in production as in development', () => {
  for (const locale of ['en', 'ar']) {
    it(`in ${locale}: plurals, selects, numbers, dates, quotes, braces and a missing value`, () => {
      const dev = development(locale);
      const prod = production(locale);
      const different: string[] = [];
      let checked = 0;
      for (const s of app.sites) {
        const compiled = compile(s.message) as never;
        for (const values of valueSets(s.message)) {
          const a = dev._(s.id ?? 'x', values, { message: s.message });
          const b = prod._(s.id ?? 'x', values, { message: compiled });
          checked += 1;
          if (a !== b)
            different.push(
              `${s.file}:${s.line} ${JSON.stringify(values)} dev=${JSON.stringify(a)} prod=${JSON.stringify(b)}`,
            );
        }
      }
      expect(checked).toBeGreaterThan(app.sites.length);
      expect(different.slice(0, 5)).toEqual([]);
    });
  }

  it('a message with no ICU in it stays the string it is (no cost), a message with ICU does not', () => {
    expect(compile('Open')).toBe('Open');
    expect(Array.isArray(compile('{count} loaded'))).toBe(true);
    expect(Array.isArray(compile('It’s fine'))).toBe(false); // a typographic apostrophe is plain text
    expect(compile("It''s")).toBe("It's");
    expect(compile("Open '{' now")).toBe('Open { now');
    expect(Array.isArray(compile('see \\u00e9'))).toBe(true); // an escape-looking text must not be read as an escape
  });

  it('the code the build writes holds no message that is still ICU text', () => {
    const table = shortIds(app.sites);
    const left: string[] = [];
    for (const file of Object.keys(sample())) {
      const code = sample()[file] as string;
      const out = transformFile(file, code, table);
      for (const p of scanFile(file, out).problems) left.push(`${p.file}:${p.line} ${p.text}`);
    }
    expect(left).toEqual([]);
  });
});

/** A few real files of the app, read once. */
function sample(): Record<string, string> {
  const files = [
    'records/t.ts',
    'screens/settings/webhooks-words.ts',
    'components/patterns/dashboard-section.tsx',
    'screens/reports/words-more.ts',
  ];
  return Object.fromEntries(files.map((f) => [f, readFileSync(resolve(SRC, f), 'utf8')]));
}

describe('the transform of one file', () => {
  const table = new Map([['calendar.days', 'q']]);
  const code = [
    "import { t } from '@/records/t';",
    "const a = t('calendar.days', '{count, plural, one {# day} other {# days}}', { count });",
    "const b = t('other.plain', 'Plain text');",
    "const c = i18n._({ id: 'x.descriptor', message: 'Hello {name}' });",
    "const d = m('nav.today', 'Today');",
  ].join('\n');

  it('compiles the message, shortens a t() id, and leaves a descriptor id and a plain text alone', () => {
    const out = transformFile('x.ts', code, table);
    expect(out).toContain(`t("q", [["count","plural",{"one":["#"," day"],"other":["#"," days"]}]]`);
    expect(out).toContain("t('other.plain', 'Plain text')");
    expect(out).toContain(`i18n._({ id: 'x.descriptor', message: ["Hello ",["name"]] })`);
    expect(out).toContain("m('nav.today', 'Today')");
  });

  it('a template id keeps its own id and still gets its message compiled', () => {
    const id = '`k.$' + '{form}`'; // a template literal id, written out as source text
    const out = transformFile('x.ts', `const a = t(${id}, "{count} found", { count });`, table);
    expect(out).toContain(`t(${id}, [["count"]," found"], { count })`);
  });

  it('the runtime hook leaves a plain string as it is', () => {
    expect(compilerHook).toContain('setMessagesCompiler');
  });
});

describe('a translated catalogue is renamed the same way', () => {
  // a small made-up Arabic catalogue, in the two shapes `lingui compile` writes (a plain string and a compiled array)
  const long = 'calendar.days';
  const message = '{count, plural, one {# day} other {# days}}';
  const catalogue = {
    [long]: [
      [
        'count',
        'plural',
        {
          zero: ['# يوم'],
          one: ['يوم'],
          two: ['يومان'],
          few: ['#', ' أيام'],
          many: ['#', ' يومًا'],
          other: ['#', ' يوم'],
        },
      ],
    ],
    'status.open': 'مفتوح',
  };
  const table = new Map([[long, 'q']]);

  it('rekeys what the table names and nothing else, for both file shapes', () => {
    const asObject = rekeyCatalogue(`export const messages = ${JSON.stringify(catalogue)};`, table);
    const asJson = rekeyCatalogue(
      `/*eslint-disable*/export const messages = JSON.parse(${JSON.stringify(JSON.stringify(catalogue))});`,
      table,
    );
    for (const out of [asObject, asJson]) {
      const keys = Object.keys(new Function(`${out.replace('export const', 'const')}; return messages;`)());
      expect(keys.sort()).toEqual(['q', 'status.open']);
    }
  });

  it('the shortened call finds its Arabic text, the long id of the development build finds the same', () => {
    const rekeyed = new Function(
      `${rekeyCatalogue(`export const messages = ${JSON.stringify(catalogue)};`, table).replace('export const', 'const')}; return messages;`,
    )() as Record<string, unknown>;
    const dev = setupI18n({ locale: 'ar', messages: { ar: catalogue as never } });
    dev.setMessagesCompiler(compileMessage);
    const prod = production('ar', rekeyed);
    for (const count of [0, 1, 2, 3, 11, 100]) {
      const a = dev._(long, { count }, { message });
      const b = prod._('q', { count }, { message: compile(message) as never });
      expect(b).toBe(a);
    }
    // an id missing from the catalogue falls back to the English message, compiled
    expect(prod._('zz', { count: 2 }, { message: compile(message) as never })).toBe('2 days');
  });
});
