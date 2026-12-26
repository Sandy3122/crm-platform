// A small ICU message compiler for the Lingui runtime: it turns "{count, plural, one {# task} other {# tasks}}" into the
// compiled form Lingui's interpolate() reads, the same output as @lingui/message-utils' compileMessage for every message
// the console has (icu.test.ts compares the two on all of them). That compiler brings a full parser with it (moo,
// @messageformat/parser, date skeletons: about 6 kB gzip); the console needs only arguments, plural, selectordinal,
// select and simple formats ({n, number}). A message it cannot read is shown as written, as compileMessage does.

type Part = string | unknown[];

// Pattern_Syntax and Pattern_White_Space end a name, as in the ICU lexer
const NAME = /[^\p{Pat_Syn}\p{Pat_WS}]+/uy;
const SPACE = /[\p{Pat_WS}]*/uy;
const CASE_KEY = /=\d+|[^\p{Pat_Syn}\p{Pat_WS}]+/uy;
const OFFSET = /offset[\p{Pat_WS}]*:[\p{Pat_WS}]*(\d+)/uy;
const PLURAL_KEYS = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);

class Unreadable extends Error {}

export function compileIcu(message: string): unknown[] {
  let i = 0;

  const match = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    const m = re.exec(message);
    if (m) i = re.lastIndex;
    return m;
  };
  const skipSpace = () => match(SPACE);
  const expect = (c: string) => {
    if (message[i] !== c) throw new Unreadable();
    i++;
  };

  // `'` quotes a following { } (or # in a plural) up to the next lone `'`; `''` is one apostrophe
  const quoted = (inPlural: boolean): string | null => {
    if (message[i + 1] === "'") {
      i += 2;
      return "'";
    }
    const next = message[i + 1];
    if (next !== '{' && next !== '}' && next !== '#') return null;
    let j = i + 1;
    let text = '';
    for (; j < message.length; j++) {
      if (message[j] === "'") {
        if (message[j + 1] === "'") {
          text += "'";
          j++;
          continue;
        }
        break;
      }
      text += message[j];
    }
    if (j >= message.length) return null; // never closed: the apostrophe is plain text
    const raw = message.slice(i, j + 1);
    i = j + 1;
    if (next === '#' && !inPlural) {
      if (text.includes('{')) throw new Unreadable();
      return raw;
    }
    return text;
  };

  const argument = (inPlural: boolean): unknown[] | null => {
    const start = i;
    i++;
    skipSpace();
    const name = match(NAME)?.[0];
    if (!name) {
      i = start;
      return null; // a { that starts no argument is plain text
    }
    skipSpace();
    if (message[i] === '}') {
      i++;
      return [name];
    }
    expect(',');
    skipSpace();
    const type = match(NAME)?.[0];
    if (!type) throw new Unreadable();
    skipSpace();
    if (type === 'plural' || type === 'select' || type === 'selectordinal') {
      expect(',');
      const inCases = type === 'select' ? inPlural : true;
      const cases: Record<string, unknown> = {};
      let offset: number | undefined;
      skipSpace();
      const o = match(OFFSET);
      if (o) {
        if (type === 'select') throw new Unreadable();
        offset = Number(o[1]);
      }
      for (;;) {
        skipSpace();
        if (message[i] === '}') {
          i++;
          break;
        }
        const key = match(CASE_KEY)?.[0];
        if (!key) throw new Unreadable();
        if (key[0] === '=' ? type === 'select' : type !== 'select' && !PLURAL_KEYS.has(key))
          throw new Unreadable();
        skipSpace();
        expect('{');
        cases[key[0] === '=' ? key.slice(1) : key] = body(inCases, true);
        expect('}');
      }
      return [name, type, { offset, ...cases }];
    }
    if (message[i] === '}') {
      i++;
      return [name, type];
    }
    expect(',');
    // a format's style ({n, number, percent}); date skeletons ("::") are not used by the console
    const close = message.indexOf('}', i);
    if (close < 0) throw new Unreadable();
    const style = message.slice(i, close).trim();
    if (style.startsWith('::') || style.includes('{')) throw new Unreadable();
    i = close + 1;
    return style ? [name, type, style] : [name, type];
  };

  function body(inPlural: boolean, nested: boolean): Part[] {
    const parts: Part[] = [];
    let text = '';
    const flush = () => {
      if (text) parts.push(text);
      text = '';
    };
    while (i < message.length) {
      const c = message[i];
      if (c === '}' && nested) {
        flush();
        return parts;
      }
      if (c === '{') {
        const arg = argument(inPlural);
        if (arg) {
          flush();
          parts.push(arg);
          continue;
        }
      } else if (c === '#' && inPlural) {
        flush();
        parts.push('#');
        i++;
        continue;
      } else if (c === "'") {
        const q = quoted(inPlural);
        if (q !== null) {
          text += q;
          continue;
        }
      }
      text += c;
      i++;
    }
    if (nested) throw new Unreadable();
    flush();
    return parts;
  }

  try {
    return body(false, false);
  } catch (e) {
    if (e instanceof Unreadable) return [message];
    throw e;
  }
}
