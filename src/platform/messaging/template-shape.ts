// M15-TPL-SEND (owner, 2027-01-02): what a WhatsApp template needs before it can be sent: its body text with the variables
// named as the provider names them ("Hi {{variable_1}}, ..."), the header kind, and whether our send can fill it yet.
// The template sync keeps this in the registry row's `params` column (jsonb, default '[]' = not read yet), so no
// migration is needed. Gallabox keys `bodyValues` by these NAMES (its Postman collection, read 2027-01-02:
// https://documenter.getpostman.com/view/17087523/Tzz7QJTJ, "Message with Variables": `bodyValues: {CustomerName: ...}`);
// a send without a value for each one is accepted by Gallabox and then refused by WhatsApp (132000).
// A template body is the business's own text, never a customer's: it may be stored and shown.

/** The header of a template: none, text, or a file that must be given with every send. */
export type TemplateHeader = 'none' | 'text' | 'image' | 'video' | 'document' | 'other';
/** What our send cannot fill yet: a media header (needs a file), a variable in the header, a button with a value, a carousel or other layout. */
export type TemplateUnsupported = 'media_header' | 'header_variable' | 'buttons' | 'layout';

export interface TemplateShape {
  /** the body text, variables written {{name}} */
  readonly body: string;
  /** the body's variable names in order of first use, without braces ("variable_1", "Team", "1") */
  readonly variables: readonly string[];
  readonly header: TemplateHeader;
  /** a provider's sample template (Gallabox `isSystemTemplate`) */
  readonly sample: boolean;
  readonly unsupported: TemplateUnsupported | null;
}

const BODY_MAX = 4096;
const NAME_MAX = 64;
const VARIABLES_MAX = 50; // the reply route takes at most 50 body values
const VARIABLE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const HEADERS: readonly TemplateHeader[] = ['none', 'text', 'image', 'video', 'document', 'other'];
const UNSUPPORTED: readonly TemplateUnsupported[] = ['media_header', 'header_variable', 'buttons', 'layout'];

/** The variable names of a text, in order of first use, each once. */
export function variablesIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(VARIABLE)) {
    const name = m[1] as string;
    if (name.length <= NAME_MAX && !out.includes(name)) out.push(name);
  }
  return out;
}

/** The body with each variable replaced by its value; a variable without a value stays as {{name}}. */
export function fillTemplate(body: string, values: Readonly<Record<string, string>>): string {
  return body.replace(VARIABLE, (whole, name: string) => {
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    return typeof v === 'string' && v.trim() !== '' ? v : whole;
  });
}

/** The variables of a shape that have no non-empty value. */
export function missingVariables(shape: TemplateShape, values: Readonly<Record<string, string>>): string[] {
  return shape.variables.filter((name) => {
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    return typeof v !== 'string' || v.trim() === '';
  });
}

/** A shape as it is stored in the registry's `params`. */
export function shapeToParams(s: TemplateShape): Record<string, unknown> {
  return {
    v: 1,
    body: s.body,
    variables: [...s.variables],
    header: s.header,
    sample: s.sample,
    unsupported: s.unsupported,
  };
}

/** A stored `params` read back; undefined when the sync has not read the template yet (the default '[]') or it is damaged. */
export function shapeFromParams(p: unknown): TemplateShape | undefined {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return undefined;
  const o = p as Record<string, unknown>;
  if (o.v !== 1 || typeof o.body !== 'string' || o.body.length > BODY_MAX) return undefined;
  if (!Array.isArray(o.variables) || o.variables.length > VARIABLES_MAX) return undefined;
  if (!o.variables.every((v) => typeof v === 'string' && v.length > 0 && v.length <= NAME_MAX))
    return undefined;
  const header = HEADERS.includes(o.header as TemplateHeader) ? (o.header as TemplateHeader) : 'other';
  const unsupported =
    o.unsupported === null
      ? null
      : UNSUPPORTED.includes(o.unsupported as TemplateUnsupported)
        ? (o.unsupported as TemplateUnsupported)
        : 'layout';
  return {
    body: o.body,
    variables: o.variables as string[],
    header,
    sample: o.sample === true,
    unsupported,
  };
}

/** A shape built from its parts; undefined when the body is missing, too long, or has more variables than a send takes. */
export function makeShape(parts: {
  body: string | undefined;
  header: TemplateHeader;
  sample: boolean;
  unsupported: TemplateUnsupported | null;
}): TemplateShape | undefined {
  if (parts.body === undefined || parts.body.length > BODY_MAX) return undefined;
  const variables = variablesIn(parts.body);
  if (variables.length > VARIABLES_MAX) return undefined;
  return {
    body: parts.body,
    variables,
    header: parts.header,
    sample: parts.sample,
    unsupported: parts.unsupported,
  };
}
