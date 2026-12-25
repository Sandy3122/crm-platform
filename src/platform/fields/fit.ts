// Does a value fit a custom field (M16-08c)? An automation step sets a field to a chosen or typed value (stored in the
// definition as text) and, from part 2 on, to a value read by a path. This pure function turns that text into the value
// the field stores, or says it does not fit. Nothing is ever cut, rounded or guessed: a value that is not plainly of the
// field's type does not fit. `typed()` (index.ts) stays the last judge when the value is written (length, minimum and
// maximum, an option retired in the meantime).
import type { FieldDefinition } from './index.ts';

/**
 * Why an automation may not set this custom field, or null (M16-08c): only active fields of class `normal`, owned by no
 * other system, and not a reference. Name, phone, e-mail, consent, first source and notes are no custom fields at all.
 * The one rule for the action, its publish checks and the editor's list of fields.
 */
export function settableProblem(
  def: Pick<FieldDefinition, 'status' | 'classification' | 'type' | 'externalOwner'> | undefined,
): 'missing' | 'not_allowed' | 'external' | null {
  if (def?.status !== 'active') return 'missing';
  if (def.classification !== 'normal' || def.type === 'reference') return 'not_allowed';
  if (def.externalOwner !== null) return 'external';
  return null;
}

/** Where the value comes from: typed or chosen in the definition, or read from the lead by a path (part 2). */
export type FitSource = 'value' | 'path';

export type Fit = { ok: true; value: string | number | boolean } | { ok: false };

const NO: Fit = { ok: false };
const yes = (value: string | number | boolean): Fit => ({ ok: true, value });

/** A plain number with `.` as the decimal sign. `1,234` does not fit: it is ambiguous. */
const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** An instant with its zone (`2026-12-24T09:30:00Z`, `2026-12-24T13:30+04:00`), at most microseconds as the database keeps. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

const realDate = (v: string): boolean =>
  DATE.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** The calendar day of an instant at a time zone (the lead's Location), as YYYY-MM-DD. */
function dayAt(instant: Date, timeZone: string): string | null {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(instant);
    const get = (t: string) => parts.find((p) => p.type === t)?.value;
    const day = `${get('year')}-${get('month')}-${get('day')}`;
    return realDate(day) ? day : null;
  } catch {
    return null; // an unknown time zone: the value does not fit rather than being guessed
  }
}

/**
 * The value `input` becomes in the field `def`, or `{ ok: false }`. `timeZone` is the lead's Location's, used only to
 * turn an instant read by a path into the day of a date field.
 */
export function fitValue(
  def: Pick<FieldDefinition, 'type' | 'options' | 'validation'>,
  input: string,
  timeZone: string,
  source: FitSource = 'value',
): Fit {
  if (typeof input !== 'string' || input.length === 0) return NO;
  switch (def.type) {
    case 'text': {
      const max = def.validation.maxLength;
      if (input.trim().length === 0) return NO;
      return max !== undefined && input.length > max ? NO : yes(input);
    }
    case 'number': {
      if (!NUMBER.test(input)) return NO;
      const n = Number(input);
      // a number past what is stored exactly would come back as another number: it does not fit
      return Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? yes(n) : NO;
    }
    case 'boolean': {
      const v = input.trim().toLowerCase();
      if (v === 'true') return yes(true);
      if (v === 'false') return yes(false);
      if (source === 'path' && (v === 'yes' || v === '1')) return yes(true);
      if (source === 'path' && (v === 'no' || v === '0')) return yes(false);
      return NO;
    }
    case 'date': {
      if (realDate(input)) return yes(input);
      if (source !== 'path' || !INSTANT.test(input)) return NO;
      const d = new Date(input);
      if (Number.isNaN(d.getTime())) return NO;
      const day = dayAt(d, timeZone);
      return day ? yes(day) : NO;
    }
    case 'datetime': {
      if (!INSTANT.test(input)) return NO;
      const d = new Date(input);
      return Number.isNaN(d.getTime()) ? NO : yes(input);
    }
    case 'choice': {
      const live = def.options.filter((o) => !o.retired);
      const byId = live.find((o) => o.id === input);
      if (byId) return yes(byId.id);
      if (source !== 'path') return NO;
      const wanted = input.trim().toLowerCase();
      const byLabel = live.filter((o) => o.label.trim().toLowerCase() === wanted);
      // two options with the same label: which one is meant cannot be told, so it does not fit
      return byLabel.length === 1 ? yes((byLabel[0] as { id: string }).id) : NO;
    }
    default:
      // a reference (and any type added later) is not offered
      return NO;
  }
}
