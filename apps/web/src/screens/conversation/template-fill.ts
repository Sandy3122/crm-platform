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
