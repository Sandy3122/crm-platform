// What a person types into a value, and how it is read (M16-08d). Pure: no React, no network.
//
// The rule behind every typed value of the builder: the control keeps the text exactly as it was typed while the person is in it,
// reads it on every change, and only a text that reads cleanly is handed to the automation. What does not read stays on the screen
// with a sentence beside it and keeps the page from saving; nothing is ever turned into another value without being said.

/** A decimal number as people type it: "5", "-2.5", ".5". A comma is taken as the decimal mark when it is the only separator. */
export function parseNumber(text: string): number | null {
  const typed = text.trim();
  // "3,5" is 3.5; "1,000" could be a thousand or one, so it is not guessed
  if (/^[-+]?\d{1,3},\d{3}$/.test(typed)) return null;
  const plain = /^[^.]*,[^.,]*$/.test(typed) ? typed.replace(',', '.') : typed;
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(plain)) return null;
  const n = Number(plain);
  return Number.isFinite(n) ? n : null;
}

/** A whole number from `min` to `max`, as typed digits only. */
export function parseWhole(text: string, min: number, max: number): number | null {
  const typed = text.trim();
  if (!/^\d+$/.test(typed)) return null;
  const n = Number(typed);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/* ---- lists ---- */

/**
 * A list of values as one line of text: separated by commas, and a value that holds a comma (or a quote, or the space around it)
 * is put in double quotes, so reading the line back gives the same values. "New York, "Smith, John"".
 */
export function formatList(values: readonly string[]): string {
  return values.map((v) => (/[,"]|^\s|\s$/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)).join(', ');
}

/** The values of one line of text: commas separate, double quotes keep a comma inside a value, empty pieces are dropped. */
export function parseList(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quoted = false;
  let wasQuoted = false;
  const push = () => {
    const value = wasQuoted ? current : current.trim();
    if (value !== '') out.push(value);
    current = '';
    wasQuoted = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"' && text.charAt(i + 1) === '"') {
        current += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else current += c;
    } else if (c === '"' && current.trim() === '') {
      quoted = true;
      wasQuoted = true;
      current = '';
    } else if (c === ',') push();
    else current += c;
  }
  push();
  return out;
}

/* ---- dates ---- */

/** A calendar date as the server holds it: `YYYY-MM-DD`, and a real day. */
export function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

/* ---- lengths of time ---- */

export type Unit = 'minutes' | 'hours' | 'days';
export const UNIT_MS: Record<Unit, number> = { minutes: 60_000, hours: 3_600_000, days: 86_400_000 };

/** The unit a length of time is best said in: whole days, else whole hours, else minutes. */
export function unitOf(ms: number): Unit {
  const abs = Math.abs(ms);
  if (abs > 0 && abs % UNIT_MS.days === 0) return 'days';
  if (abs > 0 && abs % UNIT_MS.hours === 0) return 'hours';
  return 'minutes';
}

export type Length =
  | { ok: true; ms: number }
  | { ok: false; reason: 'not_a_number' | 'too_short' | 'too_long' };

/** A number and a unit as milliseconds, held to `min` and `max`: nothing is cut to fit, a value outside says so. */
export function lengthOf(size: string, unit: Unit, min: number, max: number): Length {
  const n = parseNumber(size);
  if (n === null || n < 0) return { ok: false, reason: 'not_a_number' };
  const ms = Math.round(n * UNIT_MS[unit]);
  if (ms < min) return { ok: false, reason: 'too_short' };
  if (ms > max) return { ok: false, reason: 'too_long' };
  return { ok: true, ms };
}

/** A length of time as the text of a number in its unit (`90 minutes` is `90`, `2 hours` is `2`). */
export const sizeText = (ms: number, unit: Unit): string =>
  String(Math.round((Math.abs(ms) / UNIT_MS[unit]) * 1000) / 1000);
