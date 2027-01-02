// M15-TPL-SEND: the pure steps of sending a WhatsApp template from the inbox. A template's variables are NAMED as the
// provider names them ({{variable_1}}, {{CustomerName}}); each needs a value, and the preview shows the body filled in.
// The same replacement runs on the server, which records the filled text on the thread.

const VARIABLE = /\{\{\s*([^{}]+?)\s*\}\}/g;

/** The body with each variable replaced by its value; one without a value stays {{name}}, so the gap shows. */
export function fillBody(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(VARIABLE, (whole, name: string) => {
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    return typeof v === 'string' && v.trim() !== '' ? v : whole;
  });
}

/** The variables that still have no value (what Send refuses before any request). */
export function missingValues(
  variables: readonly string[],
  values: Readonly<Record<string, string>>,
): string[] {
  return variables.filter((name) => (Object.hasOwn(values, name) ? (values[name] ?? '') : '').trim() === '');
}

/** One field of the Contact that can fill a variable ("Pick from contact"). */
export interface ContactField {
  key: string;
  label: string;
  value: string;
}

/** The first word of a name: what a greeting uses. */
export const firstNameOf = (name: string): string => name.trim().split(/\s+/)[0] ?? '';

const GREETING = /(?:^|[\s,.!])(?:hi|hello|hey|dear|hai|namaste|salaam|marhaba)[\s,]*$/i;

/**
 * Values filled in before staff type: only where the meaning is plain. A variable named like a first name takes the
 * first name; one named like a name takes the full name; the first variable right after a greeting ("Hi {{variable_1}}")
 * takes the first name. Everything else is left for staff.
 */
export function prefill(
  variables: readonly string[],
  body: string,
  contact: { name?: string | undefined },
): Record<string, string> {
  const name = contact.name?.trim() ?? '';
  const out: Record<string, string> = {};
  if (name === '') return out;
  for (const v of variables) {
    if (/first[\s_-]?name/i.test(v)) out[v] = firstNameOf(name);
    else if (/name/i.test(v) && !/(business|company|clinic|doctor|location|branch|product|team)/i.test(v))
      out[v] = name;
  }
  // a greeting right before a variable: "Hi {{variable_1}}," means the person's first name
  for (const m of body.matchAll(VARIABLE)) {
    const v = m[1] as string;
    if (out[v] !== undefined || !variables.includes(v)) continue;
    if (GREETING.test(body.slice(0, m.index))) out[v] = firstNameOf(name);
  }
  return out;
}

/** A search over the template list: by name (machine name or spaced), case ignored. */
export function matchesSearch(name: string, query: string): boolean {
  const q = query
    .trim()
    .toLowerCase()
    .replace(/[_\s-]+/g, ' ');
  if (q === '') return true;
  return name
    .toLowerCase()
    .replace(/[_\s-]+/g, ' ')
    .includes(q);
}

// --- the header file and the link buttons (M15-TPL-SEND follow-up, 2027-01-02) ---------------------------------------------

/** The kinds of header that take a file at send time. */
export type HeaderKind = 'image' | 'video' | 'document';

/** The header kind of a template that needs a file, or null (no header, a text header, or one this screen cannot fill). */
export const headerKindOf = (template: { header?: string; unsupported?: string }): HeaderKind | null =>
  template.unsupported === undefined &&
  (template.header === 'image' || template.header === 'video' || template.header === 'document')
    ? template.header
    : null;

/** The document types the inbox's upload takes (the server decides). A PDF is the safe choice for a template header. */
const DOCUMENT_TYPES = [
  'application/pdf',
  'text/plain',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
];

/** What the file picker and the quick check take in each kind of header: the kinds the inbox's own upload takes. */
export const HEADER_TYPES: Readonly<Record<HeaderKind, readonly string[]>> = {
  image: ['image/jpeg', 'image/png'],
  video: ['video/mp4', 'video/3gpp'],
  document: DOCUMENT_TYPES,
};

/** Why a file cannot be the header file, as a code, or null when it may be tried (the type is checked again by the server). */
export function headerFileProblem(
  kind: HeaderKind,
  file: { type: string; size: number },
): 'wrong_type' | 'too_big' | 'empty' | null {
  if (file.size === 0) return 'empty';
  if (!HEADER_TYPES[kind].includes(file.type)) return 'wrong_type';
  // the same limits as the inbox's own uploads: 5 MB for a photo, 16 MB for anything else
  return file.size > (kind === 'image' ? 5 : 16) * 1024 * 1024 ? 'too_big' : null;
}

/** A document that is not a PDF is allowed but warned about: whether Meta accepts another type there is not confirmed (PADR-112). */
export const headerFileWarns = (kind: HeaderKind, file: { type: string }): boolean =>
  kind === 'document' && file.type !== 'application/pdf';

/** The typed text as it goes in the address: special characters percent-encoded, as Meta asks for a link button's value. */
export const linkEnding = (text: string): string => encodeURIComponent(text.trim());
/** The longest ending the API takes (after encoding). */
export const LINK_ENDING_MAX = 512;

/** A link button's address with its variable replaced by the typed text; it stays `{{1}}` while nothing is typed. */
export const fillLink = (url: string, text: string): string =>
  text.trim() === '' ? url : url.replace(VARIABLE, () => linkEnding(text));
