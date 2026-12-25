// The production build's message step (M16-07s). It runs only in `vite build`; source code, `lingui extract` and the unit
// tests do not change.
//
// Why it exists. `@lingui/core` compiles an ICU message ("{count, plural, one {# day} other {# days}}") at run time only
// outside production, so a production build that ships plain strings would show the raw ICU text on screen. This step
// compiles every message with the very function the development build uses (`compileMessage`), once, at build time, and
// puts the compiled form in the code. The runtime then needs no parser (`i18n.setMessagesCompiler` is an identity, see
// `compilerHook`). It also gives the ids of `t('...')` calls a short name, and renames the keys of the translated
// catalogues the same way (`rekeyCatalogue`). Nothing of the table of short ids reaches the bundle.
//
// What it understands (and what it refuses). A message is a string literal in one of these places:
//   * `t(id, 'text', ...)` and the local helpers of the same shape (`MESSAGE_CALLEES`), the id a literal or a template
//   * `i18n._(id, values, { message: 'text' })` and `i18n._({ id, message: 'text' })`
//   * an object `{ id: '...', message: 'text' }` (a message descriptor: `msg({...})`, tables of them)
// Any other string that holds an ICU placeholder (`{name}`, `{n, plural, ...}`) or an ICU escape (`''`, `'{'`) is a
// message this step did not find: the build stops and names the file and line, so a raw message can never be shipped
// unseen. A message that cannot be compiled stops the build in the same way.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { compileMessageOrThrow } from '@lingui/message-utils/compileMessage';
import ts from 'typescript';
import type { Plugin } from 'vite';

/** Functions whose second argument is a message and whose first is its id (all forward to `i18n._`). */
export const MESSAGE_CALLEES: ReadonlySet<string> = new Set([
  't', // records/t.ts and the local copies of it
  'm', // nav/config.ts: builds a message descriptor
  'named', // lead-forms-meta.tsx
  'title', // router.tsx: builds a route title descriptor
  'isolated', // screens/reports/isolated.tsx
  'kind', // screens/settings/webhooks-words.ts
]);
/** Only calls of these have ids that are looked up and nothing else; the ids of descriptors are keys of tenant words. */
export const SHORTENED_CALLEES: ReadonlySet<string> = new Set(['t']);

/** What marks a text that needs compiling: ICU braces, or an apostrophe (ICU quoting). A text without them is itself. */
const NEEDS_COMPILE = /[{}']/;
/** A text the runtime would read as an escape sequence if it stayed a string (lingui core: ESCAPE_SEQUENCE_REGEX). */
const ESCAPES = /\\u[a-fA-F0-9]{4}|\\x[a-fA-F0-9]{2}/;
/** An ICU argument or an ICU escape inside a string that is not in a message place. */
/** An API path such as `/v1/contacts/{id}`: its braces are the path template of the typed client, not a message. */
const URL_PATH = /^\/[\w\-./{}:]*$/;
const ICU_LOOKING = /\{\s*[A-Za-z_]\w*\s*(?:,|\})|''|'[{}]/;

export type Compiled = string | readonly unknown[];

export interface Site {
  file: string;
  line: number;
  /** the id as written, null when it is not a literal */
  id: string | null;
  message: string;
  /** where the id and the message sit in the source text */
  idRange: [number, number] | null;
  messageRange: [number, number];
  /** the id may be shortened here */
  shortenId: boolean;
}
export interface Problem {
  file: string;
  line: number;
  text: string;
}
export interface Scan {
  sites: Site[];
  problems: Problem[];
}

const isText = (n: ts.Node | undefined): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
  n !== undefined && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n));

/** Every message of one file, and every string with ICU in a place this step does not know. */
export function scanFile(file: string, code: string): Scan {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const sites: Site[] = [];
  const problems: Problem[] = [];
  const known = new Set<ts.Node>(); // string nodes that are messages
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const range = (n: ts.Node): [number, number] => [n.getStart(sf), n.getEnd()];
  const site = (idNode: ts.Node | undefined, msg: ts.StringLiteral | ts.NoSubstitutionTemplateLiteral, shortenId: boolean) => {
    known.add(msg);
    sites.push({
      file,
      line: lineOf(msg),
      id: isText(idNode) ? idNode.text : null,
      message: msg.text,
      idRange: isText(idNode) ? range(idNode) : null,
      messageRange: range(msg),
      shortenId: shortenId && isText(idNode),
    });
  };
  const prop = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
    for (const p of o.properties) {
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) {
        return p.initializer;
      }
    }
    return undefined;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const [a0, a1, a2] = n.arguments;
      if (ts.isIdentifier(callee) && MESSAGE_CALLEES.has(callee.text) && isText(a1)) {
        site(a0, a1, SHORTENED_CALLEES.has(callee.text));
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === '_' &&
        ts.isIdentifier(callee.expression) &&
        callee.expression.text === 'i18n'
      ) {
        if (a0 && ts.isObjectLiteralExpression(a0)) {
          const message = prop(a0, 'message');
          if (isText(message)) site(prop(a0, 'id'), message, false);
        } else if (a2 && ts.isObjectLiteralExpression(a2)) {
          const message = prop(a2, 'message');
          if (isText(message)) site(a0, message, false);
        }
      }
    } else if (ts.isObjectLiteralExpression(n)) {
      const message = prop(n, 'message');
      const id = prop(n, 'id');
      if (isText(message) && id !== undefined && !known.has(message)) site(id, message, false);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  // a string with an ICU placeholder or escape that is not a message place: a message this step did not find
  const strays = (n: ts.Node): void => {
    if ((isText(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && !known.has(n)) {
      if (ICU_LOOKING.test(n.text) && !URL_PATH.test(n.text)) problems.push({ file, line: lineOf(n), text: n.text.slice(0, 80) });
    }
    ts.forEachChild(n, strays);
  };
  strays(sf);
  return { sites, problems };
}

/** Every `.ts`/`.tsx` file of the app that is not a test (the gallery is development only and never built). */
export function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name) && !/\.gen\.ts$/.test(name)) out.push(p);
    }
  };
  walk(dir);
  return out.filter((f) => !f.includes('/gallery/'));
}

export function scanApp(srcDir: string): Scan {
  const all: Scan = { sites: [], problems: [] };
  for (const f of sourceFiles(srcDir)) {
    const s = scanFile(relative(srcDir, f), readFileSync(f, 'utf8'));
    all.sites.push(...s.sites);
    all.problems.push(...s.problems);
  }
  return all;
}

/** A message as the production code holds it: the text itself, or the compiled form when the text needs one. */
export function compile(message: string): Compiled {
  if (!NEEDS_COMPILE.test(message) && !ESCAPES.test(message)) return message;
  // the throwing form: `compileMessage` of lingui logs a bad message and hands the raw text back, which is the fault itself
  const compiled = compileMessageOrThrow(message) as readonly unknown[];
  // text that only had an ICU quote ("It''s") is plain once unquoted: ship the string, not an array of one string
  const only = compiled.length === 1 ? compiled[0] : undefined;
  return typeof only === 'string' && !ESCAPES.test(only) ? only : compiled;
}

/** A message the compiler refuses (an unclosed `{`, a plural without `other`): where it stands and why. */
export function uncompilable(sites: readonly Site[]): Problem[] {
  const out: Problem[] = [];
  for (const s of sites) {
    try {
      compile(s.message);
    } catch (error) {
      out.push({ file: s.file, line: s.line, text: `cannot be compiled: ${JSON.stringify(s.message.slice(0, 60))} (${(error as Error).message})` });
    }
  }
  return out;
}

/**
 * The ids that get a short name, one each (a, b, ..., Z, aa, ...). Built from the scan, so stable in one build only.
 * An id is left as it is when any place that uses it must keep it (a descriptor: the tenant's own words are keyed by it)
 * or when it has two different texts (shortening could not mix them, but a catalogue entry under one name could).
 */
export function shortIds(sites: readonly Site[]): Map<string, string> {
  const unsafe = new Set<string>();
  const texts = new Map<string, Set<string>>();
  for (const s of sites) {
    if (s.id === null) continue;
    if (!s.shortenId) unsafe.add(s.id);
    texts.set(s.id, (texts.get(s.id) ?? new Set()).add(s.message));
  }
  const ids = [...texts.keys()].filter((id) => !unsafe.has(id) && (texts.get(id)?.size ?? 0) === 1).sort();
  const A = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const table = new Map<string, string>();
  ids.forEach((id, i) => {
    let n = i;
    let s = '';
    do {
      s = A[n % A.length] + s;
      n = Math.floor(n / A.length) - 1;
    } while (n >= 0);
    table.set(id, s);
  });
  return table;
}

/** The same id with two different texts, and two ids with one text (the first is a conflict, the second only a note). */
export function duplicates(sites: readonly Site[]): { sameIdOtherText: [string, string[]][]; sameTextOtherId: [string, string[]][] } {
  const byId = new Map<string, Set<string>>();
  const byText = new Map<string, Set<string>>();
  for (const s of sites) {
    if (s.id === null) continue;
    (byId.get(s.id) ?? byId.set(s.id, new Set()).get(s.id))?.add(s.message);
    (byText.get(s.message) ?? byText.set(s.message, new Set()).get(s.message))?.add(s.id);
  }
  return {
    sameIdOtherText: [...byId].filter(([, v]) => v.size > 1).map(([k, v]) => [k, [...v]]),
    sameTextOtherId: [...byText].filter(([, v]) => v.size > 1).map(([k, v]) => [k, [...v]]),
  };
}

/** One file of the app with its messages compiled and its shortened ids renamed. Same text back when nothing changes. */
export function transformFile(file: string, code: string, table: ReadonlyMap<string, string>, scan?: Scan): string {
  const { sites } = scan ?? scanFile(file, code);
  const edits: { range: [number, number]; text: string }[] = [];
  for (const site of sites) {
    // a plain string is left as the author wrote it (its quotes and escapes); only a compiled message is replaced
    const compiled = compile(site.message);
    if (typeof compiled !== 'string') edits.push({ range: site.messageRange, text: JSON.stringify(compiled) });
    const short = site.shortenId && site.id !== null ? table.get(site.id) : undefined;
    if (short !== undefined && site.idRange) edits.push({ range: site.idRange, text: JSON.stringify(short) });
  }
  let out = code;
  for (const e of edits.sort((a, b) => b.range[0] - a.range[0])) out = out.slice(0, e.range[0]) + e.text + out.slice(e.range[1]);
  return out;
}

/**
 * The production runtime has no ICU parser: every message reaches it compiled or plain, so its "compiler" returns a plain
 * string as it is. It is appended to `lib/i18n.ts` by the plugin (the source file does not change).
 */
export const compilerHook = '\ni18n.setMessagesCompiler((message) => message as never);\n';

/** A translated catalogue (`export const messages = {...}` or `= JSON.parse("...")`) with its shortened ids renamed. */
export function rekeyCatalogue(code: string, table: ReadonlyMap<string, string>): string {
  const head = /export\s+const\s+messages\s*=\s*/.exec(code);
  if (!head) throw new Error('a catalogue must be `export const messages = ...`');
  const expr = code.slice(head.index + head[0].length).replace(/;\s*$/, '');
  const messages = new Function(`return (${expr});`)() as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [id, value] of Object.entries(messages)) out[table.get(id) ?? id] = value;
  return `${code.slice(0, head.index)}export const messages = ${JSON.stringify(out)};\n`;
}

/** The Vite plugin: only in `vite build`; `srcDir` is the app's `src`. */
export function productionMessages(srcDir: string): Plugin {
  let table = new Map<string, string>();
  const scans = new Map<string, { code: string; scan: Scan }>();
  const here = (id: string) => id.startsWith(`${srcDir}/`) && !id.includes('?');
  return {
    name: 'production-messages',
    apply: 'build',
    enforce: 'pre',
    // the scan runs when the settings are resolved, before any other step of the build: a failure here is the only
    // message on the screen (a failure inside the build is followed by the PWA step, which complains about the missing files)
    configResolved(config) {
      const all: Scan = { sites: [], problems: [] };
      for (const f of sourceFiles(srcDir)) {
        const code = readFileSync(f, 'utf8');
        const scan = scanFile(relative(srcDir, f), code);
        scans.set(f, { code, scan });
        all.sites.push(...scan.sites);
        all.problems.push(...scan.problems);
      }
      all.problems.push(...uncompilable(all.sites));
      if (all.problems.length > 0) {
        const lines = all.problems.slice(0, 30).map((p) => `  ${p.file}:${p.line}  ${JSON.stringify(p.text)}`);
        throw new Error(
          `Messages the production build cannot ship (${all.problems.length}). A string with an ICU placeholder or escape must be ` +
            `a message the build step knows: t('id', 'text'), i18n._(...), or { id, message } (apps/web/build/messages.ts).\n${lines.join('\n')}`,
        );
      }
      table = shortIds(all.sites);
      for (const [id, texts] of duplicates(all.sites).sameIdOtherText) {
        // not mixed: such an id keeps its long name here, but a translated catalogue holds one text for it
        config.logger.warn(`message id "${id}" has ${texts.length} different texts: ${texts.map((x) => JSON.stringify(x.slice(0, 50))).join(' | ')}`);
      }
    },
    transform(code, id) {
      if (!here(id)) return null;
      const file = relative(srcDir, id);
      if (/(^|\/)locales\/[^/]+\/messages\.ts$/.test(file)) return { code: rekeyCatalogue(code, table), map: null };
      if (!/\.(ts|tsx)$/.test(id) || /\.(test|gen)\.tsx?$/.test(id)) return null;
      const cached = scans.get(id);
      const scan = cached && cached.code === code ? cached.scan : scanFile(file, code);
      let out = transformFile(file, code, table, scan);
      if (file === 'lib/i18n.ts') out += compilerHook;
      return out === code ? null : { code: out, map: null };
    },
  };
}
