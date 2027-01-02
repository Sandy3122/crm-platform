// The checks of the New business and New test business forms before they are sent (M17-07). The server checks the same
// again (it is the judge); these only save a round trip and point at the field. Kept free of words and React.
import type { FieldProblem } from '@ops/api/client';
import { isValidTimeZone } from '@/lib/time-zones';

export const TICKET = /^[A-Z]{2,10}-[0-9]{1,10}$/;
export const PARTNER = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;

export interface NewBusinessDraft {
  name: string;
  countryCode: string;
  timeZone: string;
  currency: string;
  planCode: string;
  locationName: string;
  adminEmail: string;
  reason: string;
  ticket: string;
}

export interface NewTestBusinessDraft {
  partner: string;
  number: string;
  countryCode: string;
  adminEmail: string;
  reason: string;
  ticket: string;
}

const supported = (kind: 'currency'): Set<string> => {
  try {
    return new Set(Intl.supportedValuesOf(kind));
  } catch {
    return new Set();
  }
};

/** The currencies this browser knows (the form's suggestions). Time zones have their own picker (lib/time-zones.ts). */
export const currencies = (): string[] => [...supported('currency')];

function why(d: { reason: string; ticket: string }, out: FieldProblem[]): void {
  if (!d.reason) out.push({ field: 'reason', code: 'required' });
  else if (!REASON.test(d.reason)) out.push({ field: 'reason', code: 'format' });
  if (!d.ticket.trim()) out.push({ field: 'ticket', code: 'required' });
  else if (!TICKET.test(d.ticket.trim())) out.push({ field: 'ticket', code: 'format' });
}

function address(v: string, out: FieldProblem[]): void {
  if (!v.trim()) out.push({ field: 'adminEmail', code: 'required' });
  else if (!EMAIL.test(v.trim()) || v.trim().length > 254) out.push({ field: 'adminEmail', code: 'format' });
}

export function checkNewBusiness(d: NewBusinessDraft, countries: readonly string[]): FieldProblem[] {
  const out: FieldProblem[] = [];
  if (!d.name.trim()) out.push({ field: 'name', code: 'required' });
  if (!countries.includes(d.countryCode)) out.push({ field: 'countryCode', code: 'required' });
  // valid = the browser can format with it, as the server checks; not "is in the browser's list" (Chrome lists Asia/Calcutta, not Asia/Kolkata)
  if (!d.timeZone) out.push({ field: 'timeZone', code: 'required' });
  else if (!isValidTimeZone(d.timeZone)) out.push({ field: 'timeZone', code: 'invalid' });
  const money = supported('currency');
  const cur = d.currency.trim().toUpperCase();
  if (!cur) out.push({ field: 'currency', code: 'required' });
  else if (!/^[A-Z]{3}$/.test(cur) || (money.size > 0 && !money.has(cur)))
    out.push({ field: 'currency', code: 'invalid' });
  address(d.adminEmail, out);
  why(d, out);
  return out;
}

export function checkNewTestBusiness(d: NewTestBusinessDraft): FieldProblem[] {
  const out: FieldProblem[] = [];
  if (!d.partner.trim()) out.push({ field: 'partner', code: 'required' });
  else if (!PARTNER.test(d.partner.trim())) out.push({ field: 'partner', code: 'format' });
  const n = Number(d.number);
  if (!Number.isInteger(n) || n < 1 || n > 999) out.push({ field: 'number', code: 'invalid' });
  if (d.countryCode !== 'AE' && d.countryCode !== 'IN') out.push({ field: 'countryCode', code: 'required' });
  address(d.adminEmail, out);
  why(d, out);
  return out;
}

/** The body of POST /businesses from a checked draft (the plan only when another than the starting plan). */
export function newBusinessBody(d: NewBusinessDraft, startingPlan: string) {
  return {
    name: d.name.trim(),
    countryCode: d.countryCode,
    timeZone: d.timeZone,
    currency: d.currency.trim().toUpperCase(),
    ...(d.planCode && d.planCode !== startingPlan ? { planCode: d.planCode } : {}),
    ...(d.locationName.trim() ? { locationName: d.locationName.trim() } : {}),
    adminEmail: d.adminEmail.trim(),
    reason: d.reason,
    ticket: d.ticket.trim(),
  };
}

/** Field problems as the form shows them: one code per field, the first one. */
export function byField(problems: readonly FieldProblem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of problems) if (!(p.field in out)) out[p.field] = p.code;
  return out;
}
