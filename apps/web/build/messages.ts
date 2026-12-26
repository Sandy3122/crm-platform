// The production build's message step (M16-17). It runs only in `vite build`; source code, `lingui extract` and the
// development server do not change.
//
// Why it exists. `@lingui/core` compiles an ICU message ("{count, plural, one {# day} other {# days}}") at run time only
// outside production, so a production build that ships plain strings would show the raw ICU text on screen. This step
// compiles every message with the function the development build uses (`@lingui/message-utils`), once, at build time, and
// writes the compiled form into the code. The runtime then needs no parser (`i18n.setMessagesCompiler` is an identity, see
// `compilerHook`). A text without ICU stays the plain string it was. Ids are not changed.
//
// What it recognises. A message is a string literal in one of these places:
//   * `t(id, 'text', ...)` and its helpers: `t` imported from `records/t`, `isolated` imported from `reports/isolated`, and
//     a local function whose first two parameters are `id` and `message` and whose body reaches `i18n._`, another helper,
//     or builds a `{ id, message }` object (`HELPER_IMPORTS`, `localHelpers`). The name alone is not enough.
//   * `i18n._(id, values, { message: 'text' })` and `i18n._({ id, message: 'text' })`
//   * an object `{ id: 'dotted.id', message: 'text' }`: a message descriptor (`msg({...})`, tables of them)
// Any other string that holds an ICU placeholder (`{name}`, `{0}`, `{first-name}`, `{n, plural, ...}`) stops the build with
// file and line: make it a message, or mark it as not a message with a `/* not-a-message */` comment in front of it.
// Harmless text is let through: an address or path (starting with `/` or `https://`, no spaces), `{{ }}`, JSON, CSS.
// A message the compiler refuses, a catalogue it cannot read, a file the step did not write and a step that did nothing
// also stop the build (`verify`).
//
// Short ids (M16-18). The id of a message is only a key to look its text up (in the catalogue of a language). In the built
// app every such id becomes a short code, in the code AND in the catalogues: the n-th id of `build/message-codes.json` gets
// the code n in base 36 ("0", "1", ... "z", "10", ...). That file only ever grows (append-only: `node build/update-message-codes.ts`
// adds the new ids at its end), so an id keeps its code in every release, and the codes of neighbours are alike, which
// compresses far better than random codes. The source files, `lingui extract`, the tests and the development server keep
// the long ids. An id is shortened only when every place that uses it is a plain lookup (`t(...)`, `i18n._(id, values,
// { message })`, a helper that only passes the id on to those). It stays long when it is also a key of something else: a
// `{ id, message }` object (the tenant's own words are found by that id, a table may read it), a plain string of the same text
// somewhere else, or an id in `KEEP_LONG_IDS` / `COMPUTED_IDS`. The build stops: on a shortened id that has no code yet, on a
// code file that was edited (a code that is not its place, a removed or moved line), on two ids with one code, on an id it
// cannot see (a `t(`x.${n}`, ...)` that is not listed in `COMPUTED_IDS`), on an id in a catalogue that no message of the code
// has, and on a long id that is still in the built files.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { posix } from 'node:path';
import { compileMessageOrThrow } from '@lingui/message-utils/compileMessage';
import ts from 'typescript';
import { normalizePath, type Plugin } from 'vite';

/** The comment that marks a string as not being a message. */
export const NOT_A_MESSAGE = 'not-a-message';

/** A name imported from one of these modules (paths below `src`, no extension) is a message function. */
export const HELPER_IMPORTS: Readonly<Record<string, readonly string[]>> = {
  t: ['records/t'],
  isolated: ['screens/reports/isolated'],
};

/** What marks a text that needs compiling: ICU braces, or an apostrophe (ICU quoting). A text without them is itself. */
const NEEDS_COMPILE = /[{}']/;
/** A text the runtime would read as an escape sequence if it stayed a string (lingui core: ESCAPE_SEQUENCE_REGEX). */
const ESCAPES = /\\u[a-fA-F0-9]{4}|\\x[a-fA-F0-9]{2}/;
/** An ICU argument: `{name}`, `{0}`, `{first-name}`, `{n, plural, ...}`. Not `{{x}}`, `\{x\}` or `{ "json": 1 }`. */
const PLACEHOLDER = /(?<![{\\])\{\s*[\p{L}\p{N}_$.-]+\s*(?:,|\})(?!\})/u;
/** An address or a path, one word: its braces are a template of the typed client or of a URL, not a message. */
const ADDRESS = /^(?:[a-z][a-z0-9+.-]*:)?\/\/\S*$|^\/\S*$/i;
/** The id convention of the app: `area.name` and deeper. */
const DOTTED_ID = /^[a-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_:-]+)+$/;
const DOTTED_HEAD = /^[a-z][A-Za-z0-9_-]*\.[A-Za-z0-9_:-]*$/;

export interface Site {
  file: string;
  line: number;
  /** the id as written, null when it is not a literal */
  id: string | null;
  /** where the id literal stands in the text, to replace it with its short code; absent when it is not a literal */
  idRange?: [number, number];
  /** the id is only a key to look the text up (so it may be shortened); false for a `{ id, message }` object and its helpers */
  lookup: boolean;
  /** the source text of an id that is not a literal (a template like `calendar.add.foundMore.${form}`, a variable) */
  computed?: string;
  /** the text as written in the source; empty when the code holds a compiled message (see `compiled`) */
  message: string;
  /** a message already in its compiled form, read from code this step wrote */
  compiled?: readonly unknown[];
  /** where the message sits in the text, to replace it */
  messageRange: [number, number];
}
export interface Problem {
  file: string;
  line: number;
  text: string;
}
export interface Scan {
  sites: Site[];
  problems: Problem[];
  /** every plain string of the file that has the form of an id and is not the id of a message */
  strings: { text: string; line: number; file: string }[];
}

const isText = (n: ts.Node | undefined): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
  n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));
const isFunction = (n: ts.Node): n is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n);
const propOf = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) {
      return p.initializer;
    }
  }
  return undefined;
};
const hasProp = (o: ts.ObjectLiteralExpression, name: string): boolean =>
  o.properties.some(
    (p) =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      p.name.text === name,
  );
const isI18nCall = (c: ts.Expression): boolean =>
  ts.isPropertyAccessExpression(c) && c.name.text === '_' && ts.isIdentifier(c.expression) && c.expression.text === 'i18n';

/** The module an import points to, as a path below `src` without its extension. */
function importedModule(file: string, spec: string): string | null {
  const path = spec.startsWith('@/') ? spec.slice(2) : spec.startsWith('.') ? posix.join(posix.dirname(file), spec) : null;
  return path === null ? null : posix.normalize(path).replace(/\.(tsx?|jsx?)$/, '');
}

/**
 * The names in one file that are message functions: imported from a known module, or declared here with `(id, message, ...)`
 * and a body that reaches `i18n._`, a helper, or builds an `{ id, message }` object. Not recognised by name alone.
 */
export function localHelpers(sf: ts.SourceFile, file: string): Set<string> {
  const helpers = new Set<string>();
  const declared: { name: string; fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration }[] = [];
  for (const st of sf.statements) {
    if (
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      st.importClause?.namedBindings &&
      ts.isNamedImports(st.importClause.namedBindings)
    ) {
      const module = importedModule(file, st.moduleSpecifier.text);
      for (const el of st.importClause.namedBindings.elements) {
        if (module !== null && HELPER_IMPORTS[(el.propertyName ?? el.name).text]?.includes(module)) helpers.add(el.name.text);
      }
    }
  }
  const collect = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name) declared.push({ name: n.name.text, fn: n });
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      declared.push({ name: n.name.text, fn: n.initializer });
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const shaped = declared.filter(({ fn }) => {
    const [a, b] = fn.parameters;
    return a && b && ts.isIdentifier(a.name) && a.name.text === 'id' && ts.isIdentifier(b.name) && b.name.text === 'message';
  });
  const reaches = (fn: ts.Node): boolean => {
    let found = false;
    const look = (n: ts.Node): void => {
      if (found) return;
      if (ts.isCallExpression(n) && (isI18nCall(n.expression) || (ts.isIdentifier(n.expression) && helpers.has(n.expression.text)))) {
        found = true;
      } else if (ts.isObjectLiteralExpression(n) && hasProp(n, 'id') && hasProp(n, 'message')) found = true;
      else ts.forEachChild(n, look);
    };
    look(fn);
    return found;
  };
  for (let again = true; again; ) {
    again = false;
    for (const { name, fn } of shaped) {
      if (!helpers.has(name) && fn.body && reaches(fn.body)) {
        helpers.add(name);
        again = true;
      }
    }
  }
  return helpers;
}

/**
 * Of the message functions of one file, those that only look a text up: the id they are given goes nowhere but into
 * `i18n._(id, ...)` or into another such function. `t` and `isolated` (imported) are known to; a local `(id, message)`
 * function is one when every use of its `id` is such a call. A function that puts the id in an object (`{ id, message }`)
 * or returns it is not: the id may be read as a key elsewhere, so it is not shortened.
 */
export function pureHelpers(sf: ts.SourceFile, file: string, helpers: ReadonlySet<string>): Set<string> {
  const declared: { name: string; fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration }[] = [];
  const collect = (n: ts.Node): void => {
    if (ts.isFunctionDeclaration(n) && n.name) declared.push({ name: n.name.text, fn: n });
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer &&
      (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))
    ) {
      declared.push({ name: n.name.text, fn: n.initializer });
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const local = new Set(declared.map((d) => d.name));
  const pure = new Set<string>();
  // imported from a known module: known to be a plain lookup (tested in production-messages.test.ts)
  for (const name of helpers) if (!local.has(name)) pure.add(name);
  const onlyLooksUp = (fn: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration): boolean => {
    const first = fn.parameters[0];
    if (!first || !ts.isIdentifier(first.name) || !fn.body) return false;
    const name = first.name.text;
    let uses = 0;
    let ok = true;
    const look = (n: ts.Node): void => {
      if (!ok) return;
      if (ts.isIdentifier(n) && n.text === name) {
        const p = n.parent;
        // a property called `id` (`x.id`, `{ id: 1 }`) is not this parameter
        if ((ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n)) return;
        uses++;
        const call = p;
        const lookup =
          ts.isCallExpression(call) &&
          call.arguments[0] === n &&
          (isI18nCall(call.expression) || (ts.isIdentifier(call.expression) && pure.has(call.expression.text)));
        if (!lookup) ok = false;
        return;
      }
      ts.forEachChild(n, look);
    };
    look(fn.body);
    return ok && uses > 0;
  };
  for (let again = true; again; ) {
    again = false;
    for (const { name, fn } of declared) {
      if (helpers.has(name) && !pure.has(name) && onlyLooksUp(fn)) {
        pure.add(name);
        again = true;
      }
    }
  }
  return pure;
}

/** Every message of one file, and every string with an ICU placeholder that is not in a message place. */
export function scanFile(file: string, code: string): Scan {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?jsx?$/.test(file) ? (file.endsWith('x') ? ts.ScriptKind.JSX : ts.ScriptKind.JS) : ts.ScriptKind.TS);
  const sites: Site[] = [];
  const problems: Problem[] = [];
  const strings: { text: string; line: number; file: string }[] = [];
  const idNodes = new Set<ts.Node>(); // the id literals of messages
  const known = new Set<ts.Node>(); // string nodes that are messages
  const helpers = localHelpers(sf, file);
  const pure = pureHelpers(sf, file, helpers);
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const site = (idNode: ts.Node | undefined, msg: ts.Expression, lookup: boolean): void => {
    const id = isText(idNode) ? idNode.text : null;
    const idRange: [number, number] | undefined = isText(idNode) ? [idNode.getStart(sf), idNode.getEnd()] : undefined;
    const computed = idNode !== undefined && !isText(idNode) ? idNode.getText(sf) : undefined;
    if (idNode !== undefined) idNodes.add(idNode);
    known.add(msg);
    if (isText(msg)) {
      sites.push({ file, line: lineOf(msg), id, idRange, lookup, computed, message: msg.text, messageRange: [msg.getStart(sf), msg.getEnd()] });
    } else if (ts.isArrayLiteralExpression(msg)) {
      // code this step already wrote: the compiled form, read back for the tests
      try {
        const compiled = JSON.parse(msg.getText(sf)) as unknown;
        if (Array.isArray(compiled)) {
          sites.push({ file, line: lineOf(msg), id, idRange, lookup, computed, message: '', compiled, messageRange: [msg.getStart(sf), msg.getEnd()] });
        }
      } catch {
        // not a compiled message: not ours
      }
    }
  };
  const shadowed: string[][] = []; // parameter names of the functions around the node being visited
  const isShadowed = (name: string) => shadowed.some((names) => names.includes(name));
  const visit = (n: ts.Node): void => {
    const fn = isFunction(n);
    if (fn) shadowed.push(n.parameters.flatMap((p) => (ts.isIdentifier(p.name) ? [p.name.text] : [])));
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const [a0, a1, a2] = n.arguments;
      if (ts.isIdentifier(callee) && helpers.has(callee.text) && !isShadowed(callee.text) && a1) {
        site(a0, a1, pure.has(callee.text));
      } else if (isI18nCall(callee)) {
        if (a0 && ts.isObjectLiteralExpression(a0)) {
          const message = propOf(a0, 'message');
          if (message) site(propOf(a0, 'id'), message, true);
        } else if (a2 && ts.isObjectLiteralExpression(a2)) {
          const message = propOf(a2, 'message');
          if (message) site(a0, message, true);
        }
      }
    } else if (ts.isObjectLiteralExpression(n)) {
      const message = propOf(n, 'message');
      const id = propOf(n, 'id');
      const dotted = isText(id)
        ? DOTTED_ID.test(id.text)
        : id !== undefined && ts.isTemplateExpression(id) && DOTTED_HEAD.test(id.head.text);
      if (message && dotted && !known.has(message)) site(id, message, false);
    }
    ts.forEachChild(n, visit);
    if (fn) shadowed.pop();
  };
  visit(sf);
  // a string with an ICU placeholder that is not in a message place: a message this step did not find
  const marked = (n: ts.Node): boolean => {
    const owner = ts.isTemplateHead(n) ? n.parent : ts.isTemplateMiddle(n) || ts.isTemplateTail(n) ? n.parent.parent : n;
    const start = owner.getStart(sf);
    const startLine = sf.getLineAndCharacterOfPosition(start).line;
    // only an exact block comment directly before the string, ending on the line where the string starts: not a line
    // comment, not a comment that merely contains the words, not one that stands further up
    const comments = [...(ts.getLeadingCommentRanges(code, owner.pos) ?? []), ...(ts.getTrailingCommentRanges(code, owner.pos) ?? [])];
    return comments.some(
      (c) =>
        c.kind === ts.SyntaxKind.MultiLineCommentTrivia &&
        code.slice(c.pos, c.end).replace(/^\/\*\s*|\s*\*\/$/g, '') === NOT_A_MESSAGE &&
        code.slice(c.end, start).trim() === '' &&
        sf.getLineAndCharacterOfPosition(c.end).line === startLine,
    );
  };
  const strays = (n: ts.Node): void => {
    if (isText(n) && !idNodes.has(n) && !known.has(n) && DOTTED_ID.test(n.text)) strings.push({ text: n.text, line: lineOf(n), file });
    if ((isText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && !known.has(n)) {
      if (PLACEHOLDER.test(n.text) && !ADDRESS.test(n.text) && !marked(n)) {
        problems.push({ file, line: lineOf(n), text: n.text.slice(0, 80) });
      }
    }
    ts.forEachChild(n, strays);
  };
  strays(sf);
  return { sites, problems, strings };
}

/** What to tell somebody whose build stopped on these. Names both ways out. */
export function describeProblems(problems: readonly Problem[]): string {
  const lines = problems.slice(0, 30).map((p) => `  ${p.file}:${p.line}  ${JSON.stringify(p.text)}`);
  return (
    `Messages the production build cannot ship (${problems.length}).\n${lines.join('\n')}\n` +
    `A string with an ICU placeholder ({name}, {0}, {n, plural, ...}) must be a message the build step knows: write it as ` +
    `t('id', 'text') (imported from records/t), i18n._({ id, message }) or a { id: 'area.name', message } object, or mark it ` +
    `as not a message with /* ${NOT_A_MESSAGE} */ in front of the string. A message the compiler refuses must be fixed. (apps/web/build/messages.ts)`
  );
}

/** Every `.ts`/`.tsx` file of the app that is not a test (the gallery is development only and never built), posix paths. */
export function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = `${d}/${name}`;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !/\.(d|gen)\.ts$/.test(name)) out.push(p);
    }
  };
  walk(normalizePath(dir));
  return out.filter((f) => !f.includes('/gallery/'));
}

export function scanApp(srcDir: string): Scan {
  const root = normalizePath(srcDir);
  const all: Scan = { sites: [], problems: [], strings: [] };
  for (const f of sourceFiles(root)) {
    const s = scanFile(posix.relative(root, f), readFileSync(f, 'utf8'));
    all.sites.push(...s.sites);
    all.problems.push(...s.problems);
    all.strings.push(...s.strings);
  }
  return all;
}

export type Compiled = string | readonly unknown[];

/** A message as the production code holds it: the text itself, or the compiled form when the text needs one. */
export function compile(message: string): Compiled {
  if (!NEEDS_COMPILE.test(message) && !ESCAPES.test(message)) return message;
  // the throwing form: lingui's `compileMessage` logs a bad message and hands the raw text back, which is the fault itself
  const compiled = compileMessageOrThrow(message) as readonly unknown[];
  // text that only had an ICU quote ("It''s") is plain once unquoted: ship the string, not an array of one string
  const only = compiled.length === 1 ? compiled[0] : undefined;
  return typeof only === 'string' && !ESCAPES.test(only) ? only : compiled;
}

/** A message the compiler refuses (an unclosed `{`, a plural without `other`): where it stands and why. */
export function uncompilable(sites: readonly Site[]): Problem[] {
  const out: Problem[] = [];
  for (const s of sites) {
    if (s.compiled) continue;
    try {
      compile(s.message);
    } catch (error) {
      out.push({
        file: s.file,
        line: s.line,
        text: `cannot be compiled: ${JSON.stringify(s.message.slice(0, 60))} (${(error as Error).message})`,
      });
    }
  }
  return out;
}

/** The same id with two different texts (a catalogue holds one text for an id), and two ids with one text (harmless). */
export function duplicates(sites: readonly Site[]): {
  sameIdOtherText: [string, string[]][];
  sameTextOtherId: [string, string[]][];
} {
  const byId = new Map<string, Set<string>>();
  const byText = new Map<string, Set<string>>();
  for (const s of sites) {
    if (s.id === null || s.compiled) continue;
    byId.set(s.id, (byId.get(s.id) ?? new Set()).add(s.message));
    byText.set(s.message, (byText.get(s.message) ?? new Set()).add(s.id));
  }
  return {
    sameIdOtherText: [...byId].filter(([, v]) => v.size > 1).map(([k, v]) => [k, [...v]]),
    sameTextOtherId: [...byText].filter(([, v]) => v.size > 1).map(([k, v]) => [k, [...v]]),
  };
}

/** The plural forms a language can ask for (`Intl.PluralRules`), for the ids that are built from one. */
const PLURAL_FORMS = ['zero', 'one', 'two', 'few', 'many', 'other'];
const pluralIds = (prefix: string): string[] => PLURAL_FORMS.map((form) => `${prefix}${form}`);

/**
 * The ids of a message whose id is not a plain string, by the source text of the id. Every id it can take is listed here
 * and stays long (the catalogues of the languages have it under that name). An id that is computed and not in this list
 * stops the build: write it as a plain string, or list its ids.
 */
export const COMPUTED_IDS: Readonly<Record<string, readonly string[]>> = {
  '`contacts.erase.count.${form}`': pluralIds('contacts.erase.count.'),
  '`calendar.add.foundMore.${form}`': pluralIds('calendar.add.foundMore.'),
};

/** Ids that stay long although they are only looked up, for a reason that is written next to the id. */
export const KEEP_LONG_IDS: readonly string[] = [];

/** The file of codes: `{ "<id>": "<code>", ... }`, one line per id; the code of the n-th line is n in base 36. Append-only. */
export const CODES_FILE = 'build/message-codes.json';

/** The code of the n-th id. */
export const codeOf = (n: number): string => n.toString(36);

/** What is wrong with a file of codes (a code that is not its place means a line was removed, moved or edited); empty when fine. */
export function checkCodeTable(table: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  Object.entries(table).forEach(([id, code], n) => {
    if (code !== codeOf(n)) {
      problems.push(
        `${CODES_FILE}: the id "${id}" is line ${n + 1} and has the code "${code}", it must have "${codeOf(n)}". The file is append-only: ` +
          `never remove, move or edit a line. Restore it from git, then run \`node apps/web/build/update-message-codes.ts\``,
      );
    }
  });
  return problems.slice(0, 5);
}

/** The codes file of an app (`<src>/../build/message-codes.json`); an empty table when there is none. */
export function readCodeTable(srcDir: string): Record<string, string> {
  const path = posix.join(normalizePath(srcDir), '..', CODES_FILE);
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
}

export interface IdPlan {
  /** every id the code knows -> the id the built app uses (the same id when it stays long) */
  map: Map<string, string>;
  /** the ids that stay long, with why */
  kept: Map<string, string>;
  /** ids that are to be shortened and have no code yet, in order (what `update-message-codes.ts` adds) */
  missing: string[];
  problems: Problem[];
}

/**
 * Which id becomes which code. An id is shortened only when every place that uses it only looks a text up; it stays long
 * when a place may read it as a key (a `{ id, message }` object, a plain string of the same text), or when it is listed. A
 * computed id that is not listed, and two ids with one code, are problems that stop the build.
 */
export function planIds(
  sites: readonly Site[],
  strings: readonly { text: string; line: number; file: string }[],
  keepLong: readonly string[] = KEEP_LONG_IDS,
  computed: Readonly<Record<string, readonly string[]>> = COMPUTED_IDS,
  table: Readonly<Record<string, string>> = {},
): IdPlan {
  const problems: Problem[] = [];
  const kept = new Map<string, string>();
  const known = new Set<string>();
  for (const id of keepLong) kept.set(id, 'listed in KEEP_LONG_IDS');
  for (const site of sites) {
    if (site.id !== null) {
      known.add(site.id);
      if (!site.lookup && !kept.has(site.id)) kept.set(site.id, 'also read as a key: it is in a { id, message } object');
    } else if (site.computed !== undefined) {
      const listed = computed[site.computed];
      if (!listed) {
        problems.push({
          file: site.file,
          line: site.line,
          text: `the id ${site.computed} cannot be seen by the build: write it as a plain string, or list every id it can take in COMPUTED_IDS (build/messages.ts)`,
        });
        continue;
      }
      for (const id of listed) {
        known.add(id);
        if (!kept.has(id)) kept.set(id, 'computed: listed in COMPUTED_IDS');
      }
    }
  }
  const stray = new Map<string, string>();
  for (const x of strings) if (known.has(x.text) && !stray.has(x.text)) stray.set(x.text, `${x.file}:${x.line}`);
  for (const [id, where] of stray) if (!kept.has(id)) kept.set(id, `the same text is a plain string at ${where}`);
  const map = new Map<string, string>();
  const owner = new Map<string, string>(); // final id -> the id it stands for
  const claim = (id: string, final: string, file = ''): void => {
    const other = owner.get(final);
    if (other !== undefined && other !== id) {
      problems.push({ file, line: 0, text: `the ids "${other}" and "${id}" would both be "${final}": two ids with one code` });
    }
    owner.set(final, id);
    map.set(id, final);
  };
  for (const id of [...known].sort()) if (kept.has(id)) claim(id, id);
  const missing: string[] = [];
  for (const id of [...known].sort()) {
    if (kept.has(id)) continue;
    const code = table[id];
    if (code === undefined) {
      missing.push(id);
      map.set(id, id);
    } else claim(id, code);
  }
  if (missing.length > 0) {
    problems.push({
      file: CODES_FILE,
      line: 0,
      text: `${missing.length} ids have no code yet (${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ', ...' : ''}): run \`node apps/web/build/update-message-codes.ts\` and keep the changed ${CODES_FILE}`,
    });
  }
  return { map, kept, missing, problems };
}

/**
 * One file of the app with its messages compiled. A plain text is left as the author wrote it. The newlines of a replaced
 * text are kept after it, so every line of the output is the line of the source (the source map stays right by line).
 */
export function transformFile(file: string, code: string, scan?: Scan, ids?: ReadonlyMap<string, string>): string {
  const { sites } = scan ?? scanFile(file, code);
  const edits: { range: [number, number]; text: string }[] = [];
  for (const site of sites) {
    const final = ids && site.id !== null ? ids.get(site.id) : undefined;
    if (final !== undefined && final !== site.id && site.idRange) edits.push({ range: site.idRange, text: JSON.stringify(final) });
    if (site.compiled) continue;
    const compiled = compile(site.message);
    if (typeof compiled === 'string') continue;
    const [from, to] = site.messageRange;
    edits.push({
      range: site.messageRange,
      text: JSON.stringify(compiled) + '\n'.repeat(code.slice(from, to).split('\n').length - 1),
    });
  }
  let out = code;
  for (const e of edits.sort((a, b) => b.range[0] - a.range[0])) out = out.slice(0, e.range[0]) + e.text + out.slice(e.range[1]);
  return out;
}

/**
 * The production runtime has no ICU parser: every message reaches it compiled or plain, so its "compiler" returns what it
 * is given. It is appended to `lib/i18n.ts` by the plugin (the source file does not change).
 */
export const compilerHook = '\ni18n.setMessagesCompiler((message) => message as never);\n';
export const HOOK_FILE = 'lib/i18n.ts';

/**
 * A translated catalogue (`export const messages = {...}` or `= JSON.parse("...")`) with its text messages compiled. A
 * catalogue that is already compiled (what `lingui compile` writes) comes back as null: nothing to do. A file that is not
 * that shape stops the build.
 */
export function compileCatalogue(file: string, code: string, ids?: ReadonlyMap<string, string>): string | null {
  const head = /export\s+const\s+messages\s*=\s*/.exec(code);
  if (!head) throw new Error(`${file}: a catalogue must be \`export const messages = ...\``);
  const expr = code.slice(head.index + head[0].length).replace(/;\s*$/, '');
  let messages: Record<string, unknown>;
  try {
    messages = new Function(`return (${expr});`)() as Record<string, unknown>;
  } catch (error) {
    throw new Error(`${file}: the catalogue cannot be read (${(error as Error).message})`);
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(messages)) {
    let key = id;
    if (ids) {
      const final = ids.get(id);
      // a text for an id the code does not use would never show, and the one who wrote it would not know
      if (final === undefined) throw new Error(`${file}: the id "${id}" is in the catalogue, but no message of the code has it`);
      if (final !== id) changed = true;
      key = final;
    }
    if (typeof value === 'string' && (NEEDS_COMPILE.test(value) || ESCAPES.test(value))) {
      try {
        out[key] = compile(value);
      } catch (error) {
        throw new Error(`${file}: the text of "${id}" cannot be compiled (${(error as Error).message})`);
      }
      changed = true;
    } else out[key] = value;
  }
  return changed ? `${code.slice(0, head.index)}export const messages = ${JSON.stringify(out)};\n` : null;
}

const isCatalogue = (file: string) => /(^|\/)locales\/[^/]+\/messages\.ts$/.test(file);

/** The step without Vite: the plugin calls these, and the tests call them the same way. */
export function createMessageStep(srcDir: string, codes?: Readonly<Record<string, string>>) {
  const root = normalizePath(srcDir);
  const scans = new Map<string, { code: string; scan: Scan }>(); // by absolute posix path
  const written = new Set<string>(); // absolute posix paths the transform wrote (or checked)
  let hookAdded = false;
  let plan: IdPlan = { map: new Map(), kept: new Map(), missing: [], problems: [] };
  const relOf = (id: string): string | null => {
    const path = normalizePath(id.split('?')[0] ?? id);
    return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : null;
  };
  return {
    /** Reads the whole source before the build: the problems that stop it, and the sites (to report an id with two texts). */
    start(): { problems: Problem[]; sites: Site[]; plan: IdPlan } {
      const all: Scan = { sites: [], problems: [], strings: [] };
      const catalogues: { file: string; code: string }[] = [];
      scans.clear();
      written.clear();
      hookAdded = false;
      for (const f of sourceFiles(root)) {
        const file = posix.relative(root, f);
        const code = readFileSync(f, 'utf8');
        if (isCatalogue(file)) {
          // a catalogue holds translated texts, not source messages: it is compiled, not scanned for strays
          catalogues.push({ file, code });
          continue;
        }
        const scan = scanFile(file, code);
        scans.set(f, { code, scan });
        all.sites.push(...scan.sites);
        all.problems.push(...scan.problems);
        all.strings.push(...scan.strings);
      }
      all.problems.push(...uncompilable(all.sites));
      const table = codes ?? readCodeTable(root);
      all.problems.push(...checkCodeTable(table).map((text) => ({ file: CODES_FILE, line: 0, text })));
      plan = planIds(all.sites, all.strings, undefined, undefined, table);
      all.problems.push(...plan.problems);
      for (const { file, code } of catalogues) {
        try {
          compileCatalogue(file, code, plan.map);
        } catch (error) {
          all.problems.push({ file, line: 1, text: (error as Error).message });
        }
      }
      return { problems: all.problems, sites: all.sites, plan };
    },
    /** The Vite `transform`: null when the file is not ours or nothing changes. */
    transform(code: string, id: string): { code: string; map: null } | null {
      const file = relOf(id);
      if (file === null) return null;
      const abs = `${root}/${file}`;
      if (isCatalogue(file)) {
        written.add(abs);
        const out = compileCatalogue(file, code, plan.map);
        return out === null ? null : { code: out, map: null };
      }
      if (!/\.(ts|tsx)$/.test(file) || /\.(test|d|gen)\.tsx?$/.test(file) || file.includes('gallery/')) return null;
      const cached = scans.get(abs);
      const scan = cached && cached.code === code ? cached.scan : scanFile(file, code);
      written.add(abs);
      let out = transformFile(file, code, scan, plan.map);
      if (file === HOOK_FILE) {
        out += compilerHook;
        hookAdded = true;
      }
      return out === code ? null : { code: out, map: null };
    },
    /** The built files hold no long id that was given a code: an id the step did not see would miss its translation. */
    verifyBundle(chunks: Iterable<{ name: string; code: string }>): string[] {
      const longs = new Set([...plan.map].filter(([id, final]) => id !== final).map(([id]) => id));
      const left = new Map<string, string>();
      for (const { name, code } of chunks) {
        for (const m of code.matchAll(/(["'`])([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_:-]+)+)\1/g)) {
          const id = m[2] ?? '';
          if (longs.has(id) && !left.has(id)) left.set(id, name);
        }
      }
      return [...left].slice(0, 10).map(([id, name]) => `the id "${id}" is still in ${name}: the step did not shorten every place that uses it`);
    },
    /** At the end of the build: the step must have done its work, or the app would ship with raw texts unseen. */
    verify(loadedIds: Iterable<string>): string[] {
      const problems: string[] = [];
      const loaded = new Set<string>();
      for (const id of loadedIds) {
        const file = relOf(id);
        if (file !== null) loaded.add(`${root}/${file}`);
      }
      const withSites = [...scans].filter(([, v]) => v.scan.sites.length > 0);
      const found = withSites.reduce((n, [, v]) => n + v.scan.sites.length, 0);
      const wrote = withSites.filter(([abs]) => written.has(abs)).reduce((n, [, v]) => n + v.scan.sites.length, 0);
      if (found > 0 && wrote === 0) problems.push(`the step found ${found} messages and wrote none: no file of the build matched ${root}/`);
      const missed = withSites.filter(([abs]) => loaded.has(abs) && !written.has(abs)).map(([abs]) => abs.slice(root.length + 1));
      if (missed.length > 0) problems.push(`${missed.length} files are in the build and were not written: ${missed.slice(0, 5).join(', ')}`);
      if (!hookAdded) problems.push(`${HOOK_FILE} was not found in the build: the production runtime has no compiler hook`);
      // a module of the build the step did not look at (outside src, or a .js file in src) must hold no message and no ICU text
      const seen = new Set<string>();
      for (const id of loadedIds) {
        const path = normalizePath(id.split('?')[0] ?? id);
        if (seen.has(path)) continue;
        seen.add(path);
        const abs = path;
        if (id.startsWith('\0') || path.includes('/node_modules/') || !/\.[cm]?[jt]sx?$/.test(path) || /\.d\.ts$/.test(path)) continue;
        if (scans.has(abs) || written.has(abs) || isCatalogue(posix.relative(root, path))) continue; // looked at
        if (path.startsWith(`${root}/`) && /\.(test|gen)\.tsx?$|\/gallery\//.test(path)) continue; // left out on purpose
        if (!existsSync(path)) continue; // a virtual module
        const found = scanFile(posix.relative(root, path), readFileSync(path, 'utf8'));
        if (found.sites.length > 0 || found.problems.length > 0) {
          problems.push(
            `${posix.relative(root, path)} is in the build, was not looked at by the step (outside src, or not .ts/.tsx) and holds ` +
              `${found.sites.length > 0 ? 'a message' : 'ICU text'} (line ${found.sites[0]?.line ?? found.problems[0]?.line}): move it into src as .ts or .tsx`,
          );
        }
      }
      return problems;
    },
  };
}

/** The Vite plugin: only in `vite build`; `srcDir` is the app's `src`. */
export function productionMessages(srcDir: string): Plugin {
  const step = createMessageStep(srcDir);
  let log: (text: string) => void = () => undefined;
  const stop = (text: string): never => {
    log(text); // the PWA step, which runs after a failed build, would otherwise hide this message
    throw new Error(text);
  };
  return {
    name: 'production-messages',
    apply: 'build',
    enforce: 'pre',
    // the scan runs when the settings are resolved, before any other step of the build
    configResolved(config) {
      log = (text) => config.logger.error(text);
      const { problems, sites, plan } = step.start();
      if (problems.length > 0) stop(describeProblems(problems));
      config.logger.info(`production messages: ${plan.map.size - plan.kept.size} ids shortened, ${plan.kept.size} stay long`);
      for (const [id, texts] of duplicates(sites).sameIdOtherText) {
        config.logger.warn(
          `message id "${id}" has ${texts.length} different texts: ${texts.map((x) => JSON.stringify(x.slice(0, 50))).join(' | ')}`,
        );
      }
    },
    transform: (code, id) => step.transform(code, id),
    generateBundle(_options, bundle) {
      const problems = step.verify(this.getModuleIds());
      problems.push(
        ...step.verifyBundle(
          Object.values(bundle).flatMap((f) => (f.type === 'chunk' ? [{ name: f.fileName, code: f.code }] : [])),
        ),
      );
      if (problems.length > 0) stop(`The production message step did not do its work:\n  ${problems.join('\n  ')}`);
    },
  };
}
