// Reading the body of an incoming webhook delivery (M16-05 part 05b; PADR-037, 101). Any website builder, form tool or booking
// tool may send its leads, each in its own shape, so nothing here expects a shape: every value gets a PATH, and the business maps
// paths to fields (form-map-store.ts), as it maps the keys of its forms.
//
// What is read, by the content type after it is cleaned (case and parameters such as `charset` do not count):
//   * JSON (`application/json`, `*+json`), also sent as `text/plain` or with no content type;
//   * form data (`application/x-www-form-urlencoded`) and multipart form data (files are never kept: counted as cut);
//   * JSON inside a form field, one level (a tool that puts its whole answer in one field).
// Paths:
//   * `contact.phone`, `answers[0].text`; a list of only plain values is one path with every value: `services[]`;
//   * a list of at least two pairs, each naming itself (`name`, `key`, `field` or `label`, unique) AND holding a value
//     (`value`, `values` or `answer`), gets `answers[name=email].value`, so a question that was skipped does not move the
//     others. Any other list of objects gets index paths (`people[0].name`): a person's name is never part of a path;
//   * paths are only made and compared as text, never parsed. `\`, `.`, `[`, `]` and `=` in a name are escaped with `\`, so
//     two fields can never share one path.
// Caps: depth 10, 300 values (a null counts), 2,000 characters a value, 200 characters a path; what is cut is counted, never an
// error. Text is decoded with the content type's charset when the platform knows it (utf-8, iso-8859-1, windows-1252, utf-16),
// else as utf-8; a compressed body cannot be read (listed for staff, never guessed).
// Numbers are read from their own text (a long numeric id keeps every digit). Text the database cannot hold (`\u0000`, half a
// surrogate pair) is repaired (well-formed.ts). Pure and never throws: a body that cannot be read is `unreadable`, never a 500
// (a very deep body included). The values are personal data: nothing here logs.
import { wellFormed } from './well-formed.ts';

export const BODY_MAX_DEPTH = 10;
export const BODY_MAX_VALUES = 300;
export const BODY_MAX_VALUE_CHARS = 2_000;
export const BODY_MAX_PATH = 200;
/** a list of plain values keeps at most this many (more are cut) */
const LIST_MAX = 20;
/** above this nesting the source text of numbers is not read (the reader would run out of stack); depth 10 is kept anyway */
const REVIVER_MAX_NESTING = 64;
const CONTENT_TYPE_MAX = 255;
const NAME_PROPS = ['name', 'key', 'field', 'label'] as const;
const VALUE_PROPS = ['value', 'values', 'answer'] as const;

export type BodyFieldType = 'text' | 'number' | 'boolean' | 'null' | 'list';

export interface BodyField {
  readonly path: string;
  /** as text; empty for a null */
  readonly values: readonly string[];
  readonly type: BodyFieldType;
}

export type LeadSourceBody =
  | {
      readonly kind: 'read';
      readonly format: 'json' | 'form' | 'multipart';
      readonly fields: readonly BodyField[];
      /** values, parts and paths left out by a cap (a count only) */
      readonly cut: number;
    }
  | { readonly kind: 'unreadable' };

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is removed
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * The content type as it may be stored (000086 refuses a control character and more than 255 characters): control characters
 * become spaces, the ends are trimmed. Null when nothing is left.
 */
export function storableContentType(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = wellFormed(raw).replace(CONTROL, ' ').trim().slice(0, CONTENT_TYPE_MAX).trim();
  return text === '' ? null : text;
}

/** The media type alone, lower case: `Application/JSON; charset=UTF-8` is `application/json`. */
export function mediaTypeOf(contentType: string | null | undefined): string {
  if (typeof contentType !== 'string') return '';
  return (contentType.split(';')[0] ?? '').replace(CONTROL, '').trim().toLowerCase();
}

/** A name as one step of a path: the characters that build paths are escaped, so two names never give one path. */
export function pathStep(name: string): string {
  return wellFormed(name).replace(/[\\.[\]=]/g, (c) => `\\${c}`);
}

/** A number as the body wrote it (the reader's source text): never rounded. */
class SourceNumber {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

/** How deeply the JSON text nests (outside strings); stops counting at `stopAt`. */
function nesting(text: string, stopAt: number): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92)
        i++; // backslash: skip the next character
      else if (c === 34) inString = false;
      continue;
    }
    if (c === 34) inString = true;
    else if (c === 123 || c === 91) {
      depth++;
      if (depth > max) max = depth;
      if (max > stopAt) return max;
    } else if (c === 125 || c === 93) depth--;
  }
  return max;
}

type ReviverWithSource = (
  this: unknown,
  key: string,
  value: unknown,
  context?: { source?: string },
) => unknown;

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (nesting(text, REVIVER_MAX_NESTING) > REVIVER_MAX_NESTING)
      return { ok: true, value: JSON.parse(text) };
    const reviver: ReviverWithSource = (_key, value, context) =>
      typeof value === 'number' && typeof context?.source === 'string'
        ? new SourceNumber(context.source)
        : value;
    return {
      ok: true,
      value: JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown),
    };
  } catch {
    return { ok: false };
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof SourceNumber);
const isPlain = (v: unknown): boolean => !isObj(v) && !Array.isArray(v);

/** Collects the fields of one body under the caps. */
class Collector {
  readonly fields: BodyField[] = [];
  cut = 0;
  values = 0;

  add(path: string, values: string[], type: BodyFieldType): void {
    if (path.length > BODY_MAX_PATH) {
      this.cut++;
      return;
    }
    // a null is a field too: it counts against the cap, so a body of nulls cannot grow the list without end
    if (type === 'null') {
      if (this.values >= BODY_MAX_VALUES) {
        this.cut++;
        return;
      }
      this.values++;
      this.fields.push({ path, values: [], type });
      return;
    }
    const kept: string[] = [];
    for (const v of values) {
      if (this.values >= BODY_MAX_VALUES) {
        this.cut++;
        continue;
      }
      this.values++;
      const repaired = wellFormed(v);
      if (repaired.length > BODY_MAX_VALUE_CHARS) {
        this.cut++;
        kept.push(repaired.slice(0, BODY_MAX_VALUE_CHARS));
      } else kept.push(repaired);
    }
    if (kept.length === 0) return;
    this.fields.push({ path, values: kept, type });
  }
}

const join = (path: string, step: string): string => (path === '' ? step : `${path}.${step}`);

function scalar(v: unknown): { text: string | null; type: BodyFieldType } {
  if (v instanceof SourceNumber) return { text: v.text, type: 'number' };
  if (typeof v === 'string') return { text: v, type: 'text' };
  if (typeof v === 'number') return { text: Number.isFinite(v) ? String(v) : null, type: 'number' };
  if (typeof v === 'boolean') return { text: v ? 'true' : 'false', type: 'boolean' };
  return { text: null, type: 'null' };
}

/**
 * The property all the objects of a list name themselves by, with names unique in the list, when the list is made of pairs: at
 * least two items, each also holding a value. Undefined otherwise (index paths).
 */
function namingProp(items: readonly unknown[]): (typeof NAME_PROPS)[number] | undefined {
  if (items.length < 2 || !items.every(isObj)) return undefined;
  if (!(items as Obj[]).every((o) => VALUE_PROPS.some((p) => Object.hasOwn(o, p)))) return undefined;
  for (const prop of NAME_PROPS) {
    const names = (items as Obj[]).map((o) => o[prop]);
    if (names.every((n) => typeof n === 'string' && n !== '') && new Set(names).size === names.length)
      return prop;
  }
  return undefined;
}

function walk(c: Collector, value: unknown, path: string, depth: number, expandText: boolean): void {
  if (depth > BODY_MAX_DEPTH) {
    c.cut++;
    return;
  }
  if (Array.isArray(value)) {
    if (value.every(isPlain)) {
      const texts: string[] = [];
      for (const v of value) {
        const s = scalar(v);
        if (s.text === null) continue;
        if (texts.length >= LIST_MAX) c.cut++;
        else texts.push(s.text);
      }
      c.add(`${path}[]`, texts, 'list');
      return;
    }
    const prop = namingProp(value);
    for (const [i, item] of value.entries()) {
      if (prop && isObj(item)) {
        const here = `${path}[${prop}=${pathStep(String(item[prop]))}]`;
        for (const [k, v] of Object.entries(item))
          if (k !== prop) walk(c, v, join(here, pathStep(k)), depth + 1, false);
      } else walk(c, item, `${path}[${i}]`, depth + 1, false);
    }
    return;
  }
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) walk(c, v, join(path, pathStep(k)), depth + 1, expandText);
    return;
  }
  const s = scalar(value);
  if (s.type === 'null') {
    c.add(path, [], 'null');
    return;
  }
  if (s.text === null) return;
  // JSON inside a form field, one level only
  if (expandText && s.type === 'text') {
    const t = s.text.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      const parsed = parseJson(t);
      if (parsed.ok && (isObj(parsed.value) || Array.isArray(parsed.value))) {
        walk(c, parsed.value, path, depth, false);
        return;
      }
    }
  }
  c.add(path, [s.text], s.type);
}

function readJsonText(text: string): LeadSourceBody {
  const parsed = parseJson(text);
  if (!parsed.ok || !(isObj(parsed.value) || Array.isArray(parsed.value))) return { kind: 'unreadable' };
  const c = new Collector();
  // a body that is a list has no name of its own: its items are `[0]`, `[1]` (or named) from the root
  walk(c, parsed.value, '', 0, false);
  return { kind: 'read', format: 'json', fields: c.fields, cut: c.cut };
}

function readPairs(pairs: Iterable<[string, string]>, format: 'form' | 'multipart', cut = 0): LeadSourceBody {
  const byName = new Map<string, string[]>();
  for (const [name, value] of pairs) {
    const list = byName.get(name);
    if (list) list.push(value);
    else byName.set(name, [value]);
  }
  const c = new Collector();
  c.cut = cut;
  for (const [name, values] of byName) {
    const path = pathStep(name);
    if (values.length === 1) walk(c, values[0], path, 1, true);
    else c.add(`${path}[]`, values.slice(0, LIST_MAX), 'list');
    if (values.length > LIST_MAX) c.cut += values.length - LIST_MAX;
  }
  return { kind: 'read', format, fields: c.fields, cut: c.cut };
}

const looksLikeForm = (text: string): boolean => /^[^\s=&]+=[^\s]*$/.test(text.trim());

/** The charsets a body may name that are decoded as they say; any other is read as utf-8. */
const CHARSETS: ReadonlyMap<string, string> = new Map([
  ['utf-8', 'utf-8'],
  ['utf8', 'utf-8'],
  ['us-ascii', 'windows-1252'],
  ['iso-8859-1', 'windows-1252'],
  ['latin1', 'windows-1252'],
  ['windows-1252', 'windows-1252'],
  ['utf-16', 'utf-16le'],
  ['utf-16le', 'utf-16le'],
  ['utf-16be', 'utf-16be'],
]);

/** The decoder for the charset parameter of a content type (`charset="ISO-8859-1"` included). */
interface Decoder {
  readonly encoding: string;
  decode(bytes: Uint8Array): string;
}

/**
 * Form data from its bytes: `&` between pairs, `=` in a pair, `+` a space, `%XX` a byte; each name and value decoded with the
 * body's charset AFTER the bytes are put together (URLSearchParams would read every `%XX` as utf-8, and `Jos%E9` sent as
 * iso-8859-1 would lose its é).
 */
function formPairs(bytes: Uint8Array, decoder: Decoder): Iterable<[string, string]> {
  // two bytes a character: `&` and `=` are not single bytes there, so the decoded text is split instead
  if (decoder.encoding.startsWith('utf-16')) return new URLSearchParams(decoder.decode(bytes));
  const hex = (b: number | undefined): number => {
    if (b === undefined) return -1;
    if (b >= 48 && b <= 57) return b - 48;
    if (b >= 65 && b <= 70) return b - 55;
    if (b >= 97 && b <= 102) return b - 87;
    return -1;
  };
  const pairs: [string, string][] = [];
  let name: number[] = [];
  let value: number[] = [];
  let inValue = false;
  const flush = () => {
    if (name.length > 0 || inValue)
      pairs.push([decoder.decode(Uint8Array.from(name)), decoder.decode(Uint8Array.from(value))]);
    name = [];
    value = [];
    inValue = false;
  };
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] as number;
    if (b === 38) {
      flush();
      continue;
    }
    if (b === 61 && !inValue) {
      inValue = true;
      continue;
    }
    const out = inValue ? value : name;
    if (b === 43) out.push(32);
    else if (b === 37 && hex(bytes[i + 1]) >= 0 && hex(bytes[i + 2]) >= 0) {
      out.push(hex(bytes[i + 1]) * 16 + hex(bytes[i + 2]));
      i += 2;
    } else out.push(b);
  }
  flush();
  return pairs;
}

function decoderOf(contentType: string | null | undefined): Decoder {
  const m = /;\s*charset\s*=\s*"?([A-Za-z0-9._-]{1,40})"?/i.exec(contentType ?? '');
  const label = m?.[1] ? CHARSETS.get(m[1].toLowerCase()) : undefined;
  return new TextDecoder(label ?? 'utf-8', { fatal: false });
}

/** Reads a stored delivery. Never throws: anything it cannot read is `unreadable`. */
export async function readLeadSourceBody(
  bytes: Uint8Array,
  contentType: string | null | undefined,
): Promise<LeadSourceBody> {
  try {
    const media = mediaTypeOf(contentType);
    if (media === 'multipart/form-data') {
      const form = await new Response(new Uint8Array(bytes), {
        headers: { 'content-type': storableContentType(contentType) ?? media },
      }).formData();
      const pairs: [string, string][] = [];
      let files = 0;
      for (const [name, value] of form.entries()) {
        if (typeof value === 'string') pairs.push([name, value]);
        else files++; // a file is never kept
      }
      return readPairs(pairs, 'multipart', files);
    }
    const decoder = decoderOf(contentType);
    const text = decoder.decode(bytes);
    if (media === 'application/x-www-form-urlencoded') return readPairs(formPairs(bytes, decoder), 'form');
    if (media === 'application/json' || media.endsWith('+json')) return readJsonText(text);
    // text/plain, none or another: JSON sent as text first, then form data
    const json = readJsonText(text);
    if (json.kind === 'read') return json;
    if (looksLikeForm(text)) return readPairs(formPairs(bytes, decoder), 'form');
    return { kind: 'unreadable' };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** The value of one path (its first), or undefined: what the duplicate rule of a chosen id field reads. */
export function valueAt(body: LeadSourceBody, path: string): string | undefined {
  if (body.kind !== 'read') return undefined;
  const f = body.fields.find((x) => x.path === path);
  const v = f?.values[0];
  return v === undefined || v.trim() === '' ? undefined : v;
}
