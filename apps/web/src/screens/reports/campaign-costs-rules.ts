// The pure rules of the campaign costs (M16-16, web part): sums per currency, the cost per lead, and when a cell is a dash.
// Sums are exact: whole minor units added as BigInt, never a float, and one currency is never added to another (one line
// each). A cell is a dash (null) when the cost is missing, or the count is missing, hidden or 0: never 0 and never infinity.
// No DOM, no words, relative imports only, so it runs in plain node (campaign-costs-rules.test.ts).
import { formatMoney, type Place, parseMoneyInput } from '../../lib/format';

export interface CostRow {
  id: string;
  optionId: string;
  month: string;
  currency: string;
  amountMinor: number;
  version: number;
  optionRetired: boolean;
}

/** One amount in one currency, exact. */
export interface Money {
  currency: string;
  minor: bigint;
}

/** The amounts of the rows, added per currency, in the order of the currency codes. Empty when nothing was typed. */
export function sumByCurrency(rows: readonly Pick<CostRow, 'currency' | 'amountMinor'>[]): Money[] {
  const by = new Map<string, bigint>();
  for (const r of rows) by.set(r.currency, (by.get(r.currency) ?? 0n) + BigInt(r.amountMinor));
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, minor]) => ({ currency, minor }));
}

/** The cost of one option over the months shown, one line per currency. */
export const costOf = (rows: readonly CostRow[], optionId: string): Money[] =>
  sumByCurrency(rows.filter((r) => r.optionId === optionId));

/**
 * The cost per lead (or per qualified lead): the amount divided by the count, rounded to the nearest minor unit (half up).
 * Null (a dash) when the count is missing (hidden from this person, or no stage marked) or 0.
 */
export function perCount(m: Money, count: number | null | undefined): Money | null {
  if (count === null || count === undefined || !Number.isInteger(count) || count <= 0) return null;
  const n = BigInt(count);
  return { currency: m.currency, minor: (m.minor * 2n + n) / (2n * n) };
}

/** Money in its currency's own decimals and the page language. Exact also above 2^53 (Intl reads a decimal string). */
export function money(m: Money, place?: Place | null): string {
  if (m.minor <= BigInt(Number.MAX_SAFE_INTEGER)) return formatMoney(Number(m.minor), m.currency, place);
  let digits = 2;
  try {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency: m.currency }).resolvedOptions()
      .maximumFractionDigits as number;
  } catch {
    // an unknown code: shown with 2 decimals, as formatMoney does
  }
  const text = m.minor.toString().padStart(digits + 1, '0');
  const decimal = digits === 0 ? text : `${text.slice(0, -digits)}.${text.slice(-digits)}`;
  const tag = place?.formatLocale ?? undefined;
  return new Intl.NumberFormat(tag, { style: 'currency', currency: m.currency }).format(
    decimal as unknown as number,
  );
}

/** Cost rows of options the report has no row for (taken out of the field): they stay visible and can be removed. */
export function strayOptions(rows: readonly CostRow[], shown: readonly string[]): string[] {
  const seen = new Set(shown);
  return [...new Set(rows.map((r) => r.optionId))].filter((o) => !seen.has(o)).sort();
}

/** The first-of-month dates from `from` to `to` (both `YYYY-MM-01`), in order. */
export function monthsOf(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const end = Number(to.slice(0, 4)) * 12 + Number(to.slice(5, 7));
  while (y * 12 + m <= end && out.length < 36) {
    out.push(`${y}-${String(m).padStart(2, '0')}-01`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/**
 * After a 412 or 428: the rows of the month someone else changed since the person began, with what they hold now. A row
 * the person started from that is gone now is listed with `now: null`; a row that is new is listed with `before: null`.
 */
export function changedSince(
  before: readonly CostRow[],
  now: readonly CostRow[],
): { optionId: string; currency: string; now: CostRow | null }[] {
  const key = (r: CostRow) => `${r.optionId}\u0000${r.currency}`;
  const was = new Map(before.map((r) => [key(r), r]));
  const is = new Map(now.map((r) => [key(r), r]));
  const out: { optionId: string; currency: string; now: CostRow | null }[] = [];
  for (const [k, r] of is) {
    const b = was.get(k);
    if (!b || b.version !== r.version) out.push({ optionId: r.optionId, currency: r.currency, now: r });
  }
  for (const [k, b] of was)
    if (!is.has(k)) out.push({ optionId: b.optionId, currency: b.currency, now: null });
  return out;
}

/** The counts of one choice the report still offers. `qualified` is null when no stage is marked as qualified. */
export interface OfferedCounts {
  optionId: string;
  leads: number;
  qualified: number | null;
}

/**
 * The total row, one entry per currency. The cost adds every amount, also of choices no longer offered. The cost per lead
 * and per qualified lead divide only the amounts of choices the report still offers, by the leads of those of them that
 * carry an amount in that currency: a choice no longer offered has no count, so its amount is left out there.
 */
export function totals(
  rows: readonly CostRow[],
  offered: readonly OfferedCounts[],
): { cost: Money; perLead: Money | null; perQualified: Money | null }[] {
  return sumByCurrency(rows).map((cost) => {
    const counted = offered.filter((o) =>
      rows.some((r) => r.optionId === o.optionId && r.currency === cost.currency),
    );
    const ids = new Set(counted.map((o) => o.optionId));
    const [part] = sumByCurrency(rows.filter((r) => r.currency === cost.currency && ids.has(r.optionId)));
    const qualified = counted.every((o) => o.qualified !== null)
      ? counted.reduce((n, o) => n + (o.qualified ?? 0), 0)
      : null;
    return {
      cost,
      perLead: part
        ? perCount(
            part,
            counted.reduce((n, o) => n + o.leads, 0),
          )
        : null,
      perQualified: part ? perCount(part, qualified) : null,
    };
  });
}

/** The key of one typed box: month, currency and choice, so typing in one month is kept when the person looks at another. */
export const draftKey = (month: string, currency: string, optionId: string): string =>
  `${month}|${currency}|${optionId}`;

export type Drafts = Readonly<Record<string, string>>;
type Put = { option_id: string; currency: string; amount_minor: number; version: number | null };

/**
 * What saving one month and currency sends: changed and new amounts with the version they were read at (null for a new
 * one), and the rows whose box was emptied. Boxes of other months are not touched. `bad` names the first box that is
 * not an amount, and then nothing is sent.
 */
export function planSave(
  drafts: Drafts,
  from: readonly CostRow[],
  month: string,
  currency: string,
  ids: readonly string[],
): { put: Put[]; gone: CostRow[]; bad: string | null } {
  const put: Put[] = [];
  const gone: CostRow[] = [];
  for (const id of ids) {
    const typed = drafts[draftKey(month, currency, id)];
    if (typed === undefined) continue;
    const now = from.find((r) => r.optionId === id && r.month === month && r.currency === currency);
    const v = typed.trim();
    if (v === '') {
      if (now) gone.push(now);
      continue;
    }
    const p = parseMoneyInput(v, currency);
    if (!p.ok) return { put: [], gone: [], bad: id };
    if (!now || now.amountMinor !== p.minor)
      put.push({ option_id: id, currency, amount_minor: p.minor, version: now?.version ?? null });
  }
  return { put, gone, bad: null };
}

/** The drafts without the boxes of one month and currency (after they were saved). */
export const withoutMonth = (drafts: Drafts, month: string, currency: string): Record<string, string> =>
  Object.fromEntries(Object.entries(drafts).filter(([k]) => !k.startsWith(`${month}|${currency}|`)));

/** The drafts without the boxes in conflict ("Use theirs"): every other box keeps what the person typed. */
export const withoutConflicts = (
  drafts: Drafts,
  month: string,
  conflict: readonly { optionId: string; currency: string }[],
): Record<string, string> => {
  const drop = new Set(conflict.map((c) => draftKey(month, c.currency, c.optionId)));
  return Object.fromEntries(Object.entries(drafts).filter(([k]) => !drop.has(k)));
};

/** The rows after a write: a written row replaces the one with its key (choice, month, currency), a new one is added. */
export function merged(from: readonly CostRow[], written: readonly CostRow[]): CostRow[] {
  const key = (r: CostRow) => `${r.month}|${r.currency}|${r.optionId}`;
  const by = new Map(from.map((r) => [key(r), r]));
  for (const r of written) by.set(key(r), r);
  return [...by.values()];
}

/** True when boxes of another month or currency hold typing that saving would send (so the screen says it). */
export function unsavedElsewhere(
  drafts: Drafts,
  from: readonly CostRow[],
  month: string,
  currency: string,
): boolean {
  return Object.keys(drafts).some((k) => {
    const [m = '', c = '', id = ''] = k.split('|');
    if (m === month && c === currency) return false;
    const plan = planSave(drafts, from, m, c, [id]);
    return plan.bad !== null || plan.put.length > 0 || plan.gone.length > 0;
  });
}
