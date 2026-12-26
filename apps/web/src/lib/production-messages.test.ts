// The production build's message step (apps/web/build/messages.ts): every message of the app, in the code the step WRITES,
// reads exactly as in the development build. Plain node: no DOM, no network. The messages come from a scan of the source,
// so a new message is tested the day it is written.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  CODES_FILE,
  COMPUTED_IDS,
  checkCodeTable,
  codeOf,
  compile,
  compileCatalogue,
  compilerHook,
  createMessageStep,
  describeProblems,
  duplicates,
  HOOK_FILE,
  KEEP_LONG_IDS,
  localHelpers,
  NOT_A_MESSAGE,
  planIds,
  pureHelpers,
  readCodeTable,
  scanApp,
  scanFile,
  sourceFiles,
  transformFile,
  uncompilable,
} from '../../build/messages.ts';

const SRC = posix.resolve(import.meta.dirname.replaceAll('\\', '/'), '..');
const app = scanApp(SRC);
const TABLE = readCodeTable(SRC);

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
  if (list.length === 0) return [{}];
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

/**
 * Runs a transform over every file of the app, reads every message BACK OUT OF THE WRITTEN CODE, and compares each with the
 * development app reading the source text, through a production i18n, in `en` and `ar`. Returns what differs.
 */
function differences(
  write: (file: string, code: string) => string,
  ids?: ReadonlyMap<string, string>,
): string[] {
  const dev = { en: development('en'), ar: development('ar') };
  const prod = { en: production('en'), ar: production('ar') };
  const bad: string[] = [];
  for (const abs of sourceFiles(SRC)) {
    const file = posix.relative(SRC, abs);
    const code = readFileSync(abs, 'utf8');
    const before = scanFile(file, code).sites;
    const after = scanFile(file, write(file, code)).sites;
    if (before.length !== after.length) {
      bad.push(`COUNT ${file}: ${before.length} messages in the source, ${after.length} in the written code`);
      continue;
    }
    before.forEach((s, i) => {
      const w = after[i];
      if (!w) return;
      if (w.id !== (s.id === null ? null : (ids?.get(s.id) ?? s.id)))
        bad.push(`ID ${file}:${s.line} ${s.id} became ${w.id}`);
      const written = w.compiled ?? w.message;
      for (const locale of ['en', 'ar'] as const) {
        for (const values of valueSets(s.message)) {
          const a = dev[locale]._(s.id ?? 'x', values, { message: s.message });
          const b = prod[locale]._(w.id ?? 'x', values, { message: written as never });
          if (a !== b)
            bad.push(
              `DIFF ${file}:${s.line} ${locale} ${JSON.stringify(values)} dev=${JSON.stringify(a)} prod=${JSON.stringify(b)}`,
            );
        }
      }
    });
  }
  return bad;
}

describe('the scan of the source', () => {
  it('finds the messages, and no ICU text in a place the build step does not know', () => {
    expect(app.sites.length).toBeGreaterThan(3000);
    expect(app.problems.map((p) => `${p.file}:${p.line} ${p.text}`)).toEqual([]);
  });

  it('every message compiles', () => {
    expect(uncompilable(app.sites).map((p) => `${p.file}:${p.line} ${p.text}`)).toEqual([]);
  });

  it('no id has two texts (a translated catalogue holds one text for an id)', () => {
    expect(duplicates(app.sites).sameIdOtherText).toEqual([]);
  });
});

describe('every message reads in the code the step writes as in development, en and ar', () => {
  it('the real transform, with the short ids: no difference', () => {
    const ids = planIds(app.sites, app.strings, undefined, undefined, TABLE).map;
    const bad = differences((file, code) => transformFile(file, code, undefined, ids), ids);
    expect(bad.slice(0, 5)).toEqual([]);
  }, 30_000);

  it('the real transform, long ids: no difference', () => {
    const bad = differences((file, code) => transformFile(file, code));
    expect(bad.slice(0, 5)).toEqual([]);
  }, 30_000);

  it('a transform that writes nothing turns it red', () => {
    const bad = differences((_file, code) => code);
    expect(bad.length).toBeGreaterThan(100);
    expect(bad[0]).toMatch(/^DIFF /);
  }, 30_000);

  it('a transform that loses a message turns it red', () => {
    const bad = differences((file, code) => transformFile(file, code).replace(/t\(/, 'u('));
    expect(bad.some((b) => b.startsWith('COUNT'))).toBe(true);
  }, 30_000);

  it('compiles only what needs it, and keeps the lines of the source', () => {
    expect(compile('Open')).toBe('Open');
    expect(Array.isArray(compile('{count} loaded'))).toBe(true);
    expect(compile('It’s fine')).toBe('It’s fine'); // a typographic apostrophe is plain text
    expect(compile("It''s")).toBe("It's");
    expect(compile("Open '{' now")).toBe('Open { now');
    expect(Array.isArray(compile('see \\u00e9'))).toBe(true); // an escape-looking text must not be read as an escape
    const code =
      "import { t } from '@/records/t';\nconst a = t('x.y', `{count} found\nmore`, { count });\nconst b = 2;";
    const out = transformFile('screens/x.ts', code);
    expect(out.split('\n')).toHaveLength(code.split('\n').length);
    expect(out.split('\n')[3]).toBe('const b = 2;');
  });
});

describe('a string with ICU text that is not a message stops the build, with file and line', () => {
  const problemsOf = (code: string, file = 'screens/x.tsx') =>
    scanFile(file, code).problems.map((p) => `${p.file}:${p.line}`);

  it('names the line of a placeholder in a place the step does not know', () => {
    expect(problemsOf("const a = 1;\nconst b = 'Hello {name}, welcome';")).toEqual(['screens/x.tsx:2']);
    expect(problemsOf('const a = 1;\nconst c = `\n  {count, plural, one {# day} other {# days}}`;')).toEqual([
      'screens/x.tsx:2',
    ]);
    expect(problemsOf("const d = other('x', '{n} left');")).toEqual(['screens/x.tsx:1']);
  });

  it('a number or a name with a hyphen is a placeholder too', () => {
    expect(problemsOf("const a = '{0} items';")).toHaveLength(1);
    expect(problemsOf("const a = 'Hello {first-name}';")).toHaveLength(1);
    expect(problemsOf("const a = 'Hello {nom_é}';")).toHaveLength(1);
  });

  it('harmless text goes through: classes, embed code, JSON, {{ }}, addresses and paths with a query', () => {
    const fine = [
      'const c = "after:content-[\'\']";',
      "const g = \"dl=l!='dataLayer'?'&l='+l:'';\";",
      'const h = `<div data-crm=\'{"form":"$' + '{id}"}\'></div>`;',
      "const m = 'Hi {{first_name}}, see you';",
      "const m2 = 'Hi {{lead.utm_params.gclid}}';",
      "const u = 'https://api.example.com/v1/things/{id}';",
      "const p = '/v1/things/{id}?q={q}';",
      "const x = new RegExp('\\\\{(\\\\w+)\\\\}');",
      "const s = 'a{color:red}';",
      'const j = \'{"name": "x"}\';',
      "const k = '{ name: 1 }';",
    ];
    for (const code of fine) expect(problemsOf(code), code).toEqual([]);
  });

  it(`the way out is a /* ${NOT_A_MESSAGE} */ comment in front of the string`, () => {
    expect(problemsOf(`const a = /* ${NOT_A_MESSAGE} */ 'Dear {name},';`)).toEqual([]);
    expect(problemsOf(`const a = /* ${NOT_A_MESSAGE} */ \`Dear {name}, \${x}\`;`)).toEqual([]);
    expect(problemsOf("const a = 'Dear {name},';")).toHaveLength(1);
  });

  it('the mark counts only as an exact block comment directly before the string, on the line where it starts', () => {
    // a trailing // comment on the line before
    expect(problemsOf(`const a = 1; // ${NOT_A_MESSAGE}\nconst b = 'Dear {name},';`)).toHaveLength(1);
    // a comment that only contains the words
    expect(problemsOf(`const a = /* this is ${NOT_A_MESSAGE}, really */ 'Dear {name},';`)).toHaveLength(1);
    // a mark that stands on an earlier line
    expect(problemsOf(`/* ${NOT_A_MESSAGE} */\nconst b = 'Dear {name},';`)).toHaveLength(1);
    // a line comment is not the mark
    expect(problemsOf(`const a = // ${NOT_A_MESSAGE}\n  'Dear {name},';`)).toHaveLength(1);
    expect(problemsOf(`const a = /*${NOT_A_MESSAGE}*/ 'Dear {name},';`)).toEqual([]);
  });

  it('the error text names both ways out', () => {
    const text = describeProblems([{ file: 'screens/x.tsx', line: 2, text: 'Hello {name}' }]);
    expect(text).toContain('screens/x.tsx:2');
    expect(text).toContain("t('id', 'text')");
    expect(text).toContain(`/* ${NOT_A_MESSAGE} */`);
  });

  it('names the line of a message the compiler refuses', () => {
    const imp = "import { t } from '@/records/t';\n";
    const { sites } = scanFile('screens/z.ts', `${imp}const b = t('z.open', '{count, plural, one {# day}');`);
    expect(uncompilable(sites).map((p) => `${p.file}:${p.line}`)).toEqual(['screens/z.ts:2']);
  });
});

describe('a name is a message function by where it comes from, not by what it is called', () => {
  const imp = "import { t } from '@/records/t';\n";
  const sitesOf = (code: string, file = 'screens/x.tsx') => scanFile(file, code);

  it('t from records/t, also under another name and by a relative path', () => {
    expect(sitesOf(`${imp}t('a.b', 'Hi {n}', { n });`).sites).toHaveLength(1);
    expect(
      sitesOf("import { t as tr } from './t';\ntr('a.b', 'Hi {n}', { n });", 'records/x.ts').sites,
    ).toHaveLength(1);
    expect(
      sitesOf(
        "import { isolated } from './isolated';\nisolated('a.b', 'Hi {n}', {}, []);",
        'screens/reports/x.tsx',
      ).sites,
    ).toHaveLength(1);
  });

  it('a local helper with (id, message) that reaches i18n._, a helper or a descriptor', () => {
    const a =
      "const t = (id: string, message: string) => i18n._(id, undefined, { message });\nt('a.b', 'Hi {n}');";
    const b = "const m = (id: string, message: string): Msg => ({ id, message });\nm('a.b', 'Hi {n}');";
    const c = `${imp}const kind = (id: string, message: string) => t(id, message);\nkind('a.b', 'Hi {n}');`;
    for (const code of [a, b, c]) expect(sitesOf(code).sites, code).toHaveLength(1);
  });

  it('a function with that name that is not a translation is not compiled, and its ICU text stops the build', () => {
    const notTranslation =
      "const title = (id: string, message: string) => id + ': ' + message;\ntitle('page', 'Hi {n}');";
    const r = sitesOf(notTranslation);
    expect(r.sites).toHaveLength(0);
    expect(r.problems).toHaveLength(1);
    const otherParams =
      "const t = (key: string, text: string) => i18n._(key, undefined, { message: text });\nt('a.b', 'Hi {n}');";
    expect(sitesOf(otherParams).sites).toHaveLength(0);
    expect(sitesOf(otherParams).problems).toHaveLength(1);
  });

  it('a name that is only imported from somewhere else, or a parameter that hides the helper, is not one', () => {
    expect(sitesOf("import { t } from 'other-library';\nt('a.b', 'Hi {n}');").sites).toHaveLength(0);
    expect(sitesOf(`${imp}items.forEach((t) => t('a', 'b {c}'));`).sites).toHaveLength(0);
  });

  it('an object with id and message is a descriptor only with an id in the app’s own form', () => {
    expect(sitesOf("const d = { id: 'nav.today', message: 'Today {n}' };").sites).toHaveLength(1);
    const other = sitesOf("toast({ id: 't1', message: 'Saved {name}' });");
    expect(other.sites).toHaveLength(0);
    expect(other.problems).toHaveLength(1);
    expect(sitesOf("const d = { id: ID, message: '{n} left' };").problems).toHaveLength(1);
  });
});

describe('the step does its work, or the build stops', () => {
  const files = sourceFiles(SRC).map((abs) => abs);
  const run = (skip: (file: string) => boolean, ids: (abs: string) => string = (abs) => abs) => {
    const step = createMessageStep(SRC);
    expect(step.start().problems).toEqual([]);
    for (const abs of files) {
      if (!skip(posix.relative(SRC, abs))) step.transform(readFileSync(abs, 'utf8'), ids(abs));
    }
    return step.verify(files.map(ids));
  };

  it('a whole build, every file in the build written: nothing to report', () => {
    expect(run(() => false)).toEqual([]);
  });

  it('the file with the compiler hook moved away: it is reported', () => {
    const problems = run((file) => file === HOOK_FILE);
    expect(problems.join('\n')).toContain(HOOK_FILE);
  });

  it('a path that never matches: no file is written, and it is reported', () => {
    const problems = run(
      () => false,
      (abs) => abs.replace(SRC, '/somewhere/else/src'),
    );
    expect(problems.join('\n')).toMatch(/wrote none/);
    expect(problems.join('\n')).toContain(HOOK_FILE);
  });

  it('a file in the build that was not written is reported', () => {
    const some = posix.relative(
      SRC,
      files.find((f) => scanFile(posix.relative(SRC, f), readFileSync(f, 'utf8')).sites.length > 0) as string,
    );
    expect(run((file) => file === some).join('\n')).toContain(some);
  });

  it('a query on the id and the hook text', () => {
    const step = createMessageStep(SRC);
    step.start();
    const i18n = `${SRC}/${HOOK_FILE}`;
    expect(step.transform(readFileSync(i18n, 'utf8'), `${i18n}?v=1`)?.code.endsWith(compilerHook)).toBe(true);
    expect(step.transform('export const a = 1;', '/not/ours/a.ts')).toBeNull();
  });
});

describe('the step on a small app of its own', () => {
  /** A made-up app: src with the hook file, a screen with a message, a text catalogue, and files the step must not miss. */
  function app(extra: Record<string, string> = {}) {
    const dir = mkdtempSync(posix.join(tmpdir().replaceAll('\\', '/'), 'messages-'));
    const files: Record<string, string> = {
      'src/lib/i18n.ts': 'export const i18n = {};\n',
      'src/main.tsx':
        "import { t } from '@/records/t';\nexport const a = t('a.b', '{n} left', { n: 1 });\nexport const c = t('c.d', 'Hello');\n",
      'src/locales/ar/messages.ts': "export const messages = { 'a.b': 'بقي {n}', 'c.d': 'مرحبا' };\n",
      ...extra,
    };
    for (const [name, code] of Object.entries(files)) {
      mkdirSync(posix.dirname(posix.join(dir, name)), { recursive: true });
      writeFileSync(posix.join(dir, name), code);
    }
    const src = posix.join(dir, 'src');
    const step = createMessageStep(src, { 'a.b': '0', 'c.d': '1' });
    const started = step.start();
    const ids = Object.keys(files).map((name) => posix.join(dir, name));
    for (const id of ids) {
      if (!id.startsWith(`${src}/`)) continue;
      try {
        step.transform(readFileSync(id, 'utf8'), id);
      } catch {
        // a catalogue that cannot be read throws here; start() has already reported it
      }
    }
    return { step, started, ids, dir };
  }

  it('a catalogue with plain texts (even with a placeholder) does not stop the build as a stray', () => {
    const { started, step, ids } = app();
    expect(started.problems).toEqual([]);
    expect(step.verify(ids)).toEqual([]);
  });

  it('a catalogue that cannot be read stops it at the start, naming the file', () => {
    const { started } = app({ 'src/locales/hi/messages.ts': 'export default {};\n' });
    expect(started.problems.map((p) => p.file)).toEqual(['locales/hi/messages.ts']);
  });

  it('a message in a file outside src, loaded by the build, is reported', () => {
    const { step, ids, dir } = app({ 'shared/outside.ts': "export const x = 'Hello {name}';\n" });
    const problems = step.verify([...ids, posix.join(dir, 'shared/outside.ts')]);
    expect(problems.join('\n')).toContain('../shared/outside.ts');
  });

  it('a message in a .js file under src, loaded by the build, is reported', () => {
    const { step, ids, dir } = app({ 'src/probe-js.js': "export const y = '{n} left';\n" });
    const problems = step.verify([...ids, posix.join(dir, 'src/probe-js.js')]);
    expect(problems.join('\n')).toContain('probe-js.js');
  });

  it('virtual modules, node_modules, styles and a file without text are not reported', () => {
    const { step, ids, dir } = app({
      'shared/plain.ts': "export const x = 'Hello';\n",
      'src/style.css': '.a{color:red}',
    });
    const problems = step.verify([
      ...ids,
      '\0virtual:pwa-register',
      'virtual:something',
      posix.join(dir, 'node_modules/pkg/index.js'),
      posix.join(dir, 'shared/plain.ts'),
      posix.join(dir, 'src/style.css'),
    ]);
    expect(problems).toEqual([]);
  });
});

describe('a translated catalogue is compiled in the build, or the build stops', () => {
  // a small made-up Arabic catalogue: one text with ICU, one already compiled, one plain
  const message = '{count, plural, one {# day} other {# days}}';
  const arabic =
    '{count, plural, zero {# يوم} one {يوم} two {يومان} few {# أيام} many {# يومًا} other {# يوم}}';
  const catalogue = { 'calendar.days': arabic, 'status.open': 'مفتوح', 'x.compiled': ['مرحبا ', ['name']] };
  const file = `export const messages = ${JSON.stringify(catalogue)};`;
  const load = (code: string) =>
    new Function(`${code.replace('export const', 'const')}; return messages;`)() as Record<string, unknown>;

  it('compiles the text messages, so they read as in development', () => {
    const out = compileCatalogue('locales/ar/messages.ts', file);
    expect(out).not.toBeNull();
    const compiled = load(out as string);
    expect(Array.isArray(compiled['calendar.days'])).toBe(true);
    expect(compiled['status.open']).toBe('مفتوح');
    expect(compiled['x.compiled']).toEqual(['مرحبا ', ['name']]);
    const dev = setupI18n({ locale: 'ar', messages: { ar: catalogue as never } });
    dev.setMessagesCompiler(compileMessage);
    const prod = production('ar', compiled);
    for (const count of [0, 1, 2, 3, 11, 100]) {
      expect(prod._('calendar.days', { count }, { message: compile(message) as never })).toBe(
        dev._('calendar.days', { count }, { message }),
      );
    }
    expect(prod._('x.compiled', { name: 'س' })).toBe('مرحبا س');
  });

  it('a catalogue that is compiled already (what lingui compile writes) is left alone', () => {
    expect(
      compileCatalogue(
        'locales/ar/messages.ts',
        `export const messages = JSON.parse(${JSON.stringify(JSON.stringify({ a: ['x', ['n']] }))});`,
      ),
    ).toBeNull();
    expect(compileCatalogue('locales/en/messages.ts', 'export const messages = {};')).toBeNull();
  });

  it('a file that is not a catalogue, or a text that cannot be compiled, stops the build and names the file', () => {
    expect(() => compileCatalogue('locales/ar/messages.ts', 'export default {};')).toThrow(
      /locales\/ar\/messages\.ts/,
    );
    expect(() =>
      compileCatalogue(
        'locales/ar/messages.ts',
        'export const messages = { "a.b": "{count, plural, one {x}" };',
      ),
    ).toThrow(/a\.b/);
  });

  it('the plugin step runs it on the catalogue files', () => {
    const step = createMessageStep(SRC);
    const site = app.sites.find((x) => x.id !== null && /\{count, plural/.test(x.message));
    const id = site?.id ?? '';
    const own = `export const messages = ${JSON.stringify({ [id]: arabic })};`;
    const started = step.start();
    expect(started.problems).toEqual([]);
    const out = step.transform(own, `${SRC}/locales/ar/messages.ts`);
    expect(out?.code).toContain(`"${started.plan.map.get(id)}":[`);
    expect(started.plan.map.get(id)).not.toBe(id);
  });
});

describe('short ids (M16-18): the built app reads as the development app, in every language, and shows no id', () => {
  const step = createMessageStep(SRC);
  const started = step.start();
  const plan = started.plan;
  const lookups = app.sites.filter((s) => s.id !== null && s.lookup && plan.map.get(s.id) !== s.id);

  it('the plan has no problem, and most ids are shortened', () => {
    expect(started.problems).toEqual([]);
    expect(plan.problems).toEqual([]);
    expect(lookups.length).toBeGreaterThan(4000);
    for (const [id, final] of plan.map) {
      if (plan.kept.has(id)) expect(final).toBe(id);
      else {
        // a code is the place of the id's line in the file of codes, in base 36
        expect(final).toBe(TABLE[id]);
        expect(final).toMatch(/^[0-9a-z]{1,4}$/);
      }
    }
    expect([...plan.map].filter(([id, final]) => id !== final).length).toBeGreaterThan(4000);
    // the same id gives the same code whatever order the ids come in (a catalogue is never renamed by hand)
    const again = planIds(
      [...app.sites].reverse(),
      [...app.strings].reverse(),
      undefined,
      undefined,
      TABLE,
    ).map;
    expect([...again].sort()).toEqual([...plan.map].sort());
    expect(new Set([...plan.map.values()]).size).toBe(plan.map.size);
  });

  it('an id that is read as a key (a { id, message } object) or computed stays long', () => {
    const objects = app.sites.filter((s) => s.id !== null && !s.lookup);
    expect(objects.length).toBeGreaterThan(50);
    for (const s of objects) expect(plan.map.get(s.id ?? '')).toBe(s.id);
    for (const ids of Object.values(COMPUTED_IDS)) for (const id of ids) expect(plan.map.get(id)).toBe(id);
    expect(KEEP_LONG_IDS.every((id) => plan.map.get(id) === id)).toBe(true);
  });

  it('every message of the app, with a catalogue of made-up translations, reads as in development: en, ar and hi', () => {
    // made-up texts for a few real ids: a plain one, one with a count, a { id, message } one that stays long
    const plain = lookups.find((s) => !/[{]/.test(s.message))?.id ?? '';
    const counted = lookups.find((s) => /\{count, plural/.test(s.message))?.id ?? '';
    const kept = app.sites.find((s) => s.id !== null && !s.lookup && !/[{]/.test(s.message))?.id ?? '';
    const made: Record<string, Record<string, string>> = {
      ar: {
        [plain]: 'نص تجريبي',
        [counted]:
          '{count, plural, zero {# صفر} one {واحد} two {اثنان} few {# قليل} many {# كثير} other {# آخر}}',
        [kept]: 'كلمة تجريبية',
      },
      hi: {
        [plain]: 'परीक्षण पाठ',
        [counted]: '{count, plural, one {# एक} other {# अनेक}}',
        [kept]: 'परीक्षण शब्द',
      },
    };
    expect([plain, counted, kept].every((id) => id.length > 0)).toBe(true);
    const catalogues = Object.fromEntries(
      Object.entries(made).map(([locale, c]) => {
        const code = `export const messages = ${JSON.stringify(c)};`;
        const out = step.transform(code, `${SRC}/locales/${locale}/messages.ts`);
        return [
          locale,
          {
            source: c,
            built: new Function(
              `${(out?.code ?? code).replace('export const', 'const')}; return messages;`,
            )(),
          },
        ];
      }),
    ) as Record<string, { source: Record<string, string>; built: Record<string, unknown> }>;
    // the built catalogue is keyed by the codes, never by a long id that has one
    for (const { built } of Object.values(catalogues)) {
      expect(Object.keys(built)).toContain(plan.map.get(plain));
      expect(Object.keys(built)).not.toContain(plain);
      expect(Object.keys(built)).toContain(kept);
    }
    const everyId = new Set([...plan.map.keys(), ...plan.map.values()]);
    const dev = Object.fromEntries(
      ['en', 'ar', 'hi'].map((l) => {
        const i = setupI18n({ locale: l, messages: { [l]: (catalogues[l]?.source ?? {}) as never } });
        i.setMessagesCompiler(compileMessage);
        return [l, i];
      }),
    );
    const prod = Object.fromEntries(
      ['en', 'ar', 'hi'].map((l) => [l, production(l, catalogues[l]?.built ?? {})]),
    );
    const bad: string[] = [];
    let translated = 0;
    for (const abs of sourceFiles(SRC)) {
      const file = posix.relative(SRC, abs);
      const code = readFileSync(abs, 'utf8');
      const before = scanFile(file, code).sites;
      const after = scanFile(file, step.transform(code, abs)?.code ?? code).sites;
      before.forEach((s, i) => {
        const w = after[i];
        if (!w || s.id === null) return;
        for (const locale of ['en', 'ar', 'hi'] as const) {
          for (const values of valueSets(s.message)) {
            const a = dev[locale]?._(s.id, values, { message: s.message });
            const b = prod[locale]?._(w.id ?? 'x', values, { message: (w.compiled ?? w.message) as never });
            if (a !== b)
              bad.push(`DIFF ${file}:${s.line} ${locale} ${JSON.stringify(values)} dev=${a} built=${b}`);
            // an id on the screen is the fault, unless the text itself is that word ("is", "no" are also codes)
            const english = dev.en?._(s.id, values, { message: s.message });
            if (b !== undefined && everyId.has(b) && b !== english && !(s.id in (made[locale] ?? {}))) {
              bad.push(`ID SHOWN ${file}:${s.line} ${locale}: ${b}`);
            }
            if (locale !== 'en' && s.id in (made[locale] ?? {})) translated++;
          }
        }
      });
    }
    expect(bad.slice(0, 5)).toEqual([]);
    expect(translated).toBeGreaterThan(10);
  }, 60_000);

  const two = [
    { file: 'a.ts', line: 1, id: 'a.one', lookup: true, message: 'One', messageRange: [0, 0] },
    { file: 'a.ts', line: 2, id: 'a.two', lookup: true, message: 'Two', messageRange: [0, 0] },
  ] as never;

  it('two ids with one code stop the build, naming both', () => {
    const out = planIds(two, [], [], {}, { 'a.one': '0', 'a.two': '0' });
    expect(
      out.problems.some((p) => /"a\.one" and "a\.two" would both be "0"|"a\.two" and "a\.one"/.test(p.text)),
    ).toBe(true);
  });

  it('an id that has no code yet stops the build and names the way out', () => {
    const out = planIds(two, [], [], {}, { 'a.one': '0' });
    expect(out.missing).toEqual(['a.two']);
    expect(out.problems[0]?.text).toMatch(/1 ids have no code yet \(a\.two\).*update-message-codes\.ts/);
    expect(planIds(two, [], [], {}, { 'a.one': '0', 'a.two': '1' }).problems).toEqual([]);
    // the real app: no id lacks a code (add a message, run `node apps/web/build/update-message-codes.ts`)
    expect(planIds(app.sites, app.strings, undefined, undefined, TABLE).missing).toEqual([]);
  });

  it('a code file that was edited stops the build: a removed, moved or changed line', () => {
    expect(checkCodeTable({ a: '0', b: '1', c: '2' })).toEqual([]);
    expect(checkCodeTable(TABLE)).toEqual([]);
    expect(checkCodeTable({ a: '0', c: '2' })[0]).toMatch(
      /"c" is line 2 and has the code "2", it must have "1".*append-only/,
    ); // b removed
    expect(checkCodeTable({ b: '1', a: '0' }).length).toBeGreaterThan(0); // moved
    expect(checkCodeTable({ a: '0', b: 'x' })[0]).toMatch(/"b"/); // changed
    expect(codeOf(0)).toBe('0');
    expect(codeOf(36)).toBe('10');
    // the file of the app is read and checked when the build starts
    const step = createMessageStep(SRC, { ...TABLE, extra: 'zz' });
    expect(step.start().problems.map((p) => p.file)).toContain(CODES_FILE);
  });

  it('an id the build cannot see stops it, unless every id it can take is listed', () => {
    const sites = [
      {
        file: 'a.ts',
        line: 7,
        id: null,
        computed: '`x.y.${n}`',
        lookup: true,
        message: 'M',
        messageRange: [0, 0],
      },
    ] as never;
    expect(planIds(sites, [], [], {}, {}).problems[0]?.text).toMatch(/`x\.y\.\$\{n\}`.*COMPUTED_IDS/);
    const listed = planIds(sites, [], [], { '`x.y.${n}`': ['x.y.a', 'x.y.b'] });
    expect(listed.problems).toEqual([]);
    expect([listed.map.get('x.y.a'), listed.map.get('x.y.b')]).toEqual(['x.y.a', 'x.y.b']);
  });

  it('an id that is also a plain string somewhere stays long, and so does one listed by hand', () => {
    const sites = [
      { file: 'a.ts', line: 1, id: 'a.one', lookup: true, message: 'One', messageRange: [0, 0] },
      { file: 'a.ts', line: 2, id: 'a.two', lookup: true, message: 'Two', messageRange: [0, 0] },
      { file: 'a.ts', line: 3, id: 'a.three', lookup: true, message: 'Three', messageRange: [0, 0] },
    ] as never;
    const out = planIds(sites, [{ text: 'a.one', line: 9, file: 'b.ts' }], ['a.two'], {}, { 'a.three': '0' });
    expect(out.problems).toEqual([]);
    expect(out.map.get('a.one')).toBe('a.one');
    expect(out.map.get('a.two')).toBe('a.two');
    expect(out.map.get('a.three')).toBe('0');
  });

  it('a catalogue id that no message of the code has stops the build', () => {
    const map = new Map([['a.one', '2k']]);
    expect(() =>
      compileCatalogue(
        'locales/ar/messages.ts',
        'export const messages = { "a.one": "x", "a.old": "y" };',
        map,
      ),
    ).toThrow(/a\.old.*no message of the code/);
    const out = compileCatalogue('locales/ar/messages.ts', 'export const messages = { "a.one": "x" };', map);
    expect(out).toContain('"2k":"x"');
  });

  it('a long id that is still in the built files stops the build', () => {
    const s = createMessageStep(SRC);
    const first =
      s.start().sites.find((x) => x.id !== null && x.lookup && s.start().plan.map.get(x.id) !== x.id)?.id ??
      '';
    expect(s.verifyBundle([{ name: 'a.js', code: 'x("zzzz.nothing"); y("Hello")' }])).toEqual([]);
    expect(s.verifyBundle([{ name: 'a.js', code: `x("${first}")` }])[0]).toMatch(/still in a\.js/);
  });

  it('a local function that only looks a text up is told from one that keeps the id', () => {
    const code = [
      "import { i18n } from '@lingui/core';",
      'const t = (id: string, message: string) => i18n._(id, undefined, { message });',
      'const u = (id: string, message: string) => t(id, message);',
      'const m = (id: string, message: string) => ({ id, message });',
      'const k = (id: string, message: string) => { keep(id); return i18n._(id, undefined, { message }); };',
    ].join('\n');
    const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
    const helpers = localHelpers(sf, 'x.ts');
    expect([...pureHelpers(sf, 'x.ts', helpers)].sort()).toEqual(['t', 'u']);
  });
});
