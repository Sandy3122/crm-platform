// The Platform pages' own rules, without words or React so they can be tested on their own (M17-20, M17-21). The server
// checks everything again; these only stop a request that would be refused and say which field to fix.

/** The reason codes the Platform pages offer (the server takes any short lower-case code; these are the common ones). */
export const REASONS = [
  'routine_check',
  'incident',
  'customer_request',
  'key_rotation',
  'abuse',
  'partner_onboarding',
  'other',
] as const;
export type ReasonCode = (typeof REASONS)[number];

const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const TICKET = /^[A-Z]{2,10}-[0-9]{1,10}$/;

export interface ReasonInput {
  reason: string;
  ticket: string;
}

export interface ReasonProblems {
  reason?: 'required';
  ticket?: 'required' | 'format';
}

/** A reason is always needed; a ticket when the action says so, and when given it must look like ABC-123. */
export function checkReason(input: ReasonInput, ticketRequired: boolean): ReasonProblems {
  const out: ReasonProblems = {};
  if (!REASON.test(input.reason)) out.reason = 'required';
  const ticket = input.ticket.trim();
  if (ticket === '') {
    if (ticketRequired) out.ticket = 'required';
  } else if (!TICKET.test(ticket)) out.ticket = 'format';
  return out;
}

/** The body fields of a sensitive action: the reason, and the ticket only when one was typed. */
export function reasonBody(input: ReasonInput): { reason: string; ticket?: string } {
  const ticket = input.ticket.trim();
  return ticket ? { reason: input.reason, ticket } : { reason: input.reason };
}

/**
 * ONE whole address (the e-mail lookup and the test send): something before and after a single @, a dot in the part after
 * it, no spaces. A part of an address is refused here as it is on the server, which finds the address by its hash only.
 */
export function isWholeAddress(value: string): boolean {
  const v = value.trim();
  if (v.length > 254 || /\s/.test(v)) return false;
  const at = v.indexOf('@');
  if (at < 1 || at !== v.lastIndexOf('@')) return false;
  const domain = v.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 2;
}

/** A business id as the API takes it (a uuid). Never a name. */
export function isBusinessId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
}

/** The sign-up daily limit as typed: a whole number from 0 to 100000, else null. */
export function parseSignupLimit(value: string): number | null {
  const v = value.trim();
  if (!/^[0-9]{1,6}$/.test(v)) return null;
  const n = Number(v);
  return n <= 100000 ? n : null;
}

/** A whole number typed in a box, inside [min, max]; null for anything else. */
export function parseWhole(value: string, min: number, max: number): number | null {
  const v = value.trim();
  if (!/^[0-9]{1,6}$/.test(v)) return null;
  const n = Number(v);
  return n >= min && n <= max ? n : null;
}

/** A platform key as typed: at least 8 characters, no spaces (the server holds each key's own minimum). */
export function isKeyValue(value: string): boolean {
  return value.length >= 8 && value.length <= 4096 && !/\s/.test(value);
}

export type UniteHostProblem =
  | 'format'
  | 'not_https'
  | 'credentials'
  | 'port'
  | 'path'
  | 'query'
  | 'fragment'
  | 'host_not_allowed';

const UNITE_DOMAINS = ['uniteuae.care', 'uniteemr.org'];

/**
 * A Unite API address as typed (M15-S2), the same rule the server applies: https, a host on uniteuae.care or uniteemr.org (or
 * a subdomain), no user, port, path, query or fragment. Empty is allowed (it clears the value). Null when it is fine.
 */
export function uniteHostProblem(value: string): UniteHostProblem | null {
  const v = value.trim();
  if (v === '') return null;
  if (v.length > 300 || /\s/.test(v)) return 'format';
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return 'format';
  }
  if (url.protocol !== 'https:') return 'not_https';
  if (url.username !== '' || url.password !== '' || v.includes('@')) return 'credentials';
  if (url.port !== '') return 'port';
  if (url.search !== '' || v.includes('?')) return 'query';
  if (url.hash !== '' || v.includes('#')) return 'fragment';
  if (url.pathname !== '/') return 'path';
  const host = url.hostname;
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) return 'format';
  return UNITE_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`)) ? null : 'host_not_allowed';
}

export type SwitchState = 'none' | 'running' | 'stopped_business' | 'stopped_platform';

/** Whether a switch can be stopped or resumed from the page (a platform-wide stop is resumed for every business only). */
export function switchAction(state: SwitchState): 'stop' | 'resume' | null {
  if (state === 'running') return 'stop';
  if (state === 'stopped_business') return 'resume';
  return null;
}

/** Totals over a job's per-business lines: the number of businesses, how many failed, and the sum of each count. */
export function totalsOf(lines: Record<string, unknown>[]): {
  businesses: number;
  failed: number;
  sums: Record<string, number>;
} {
  const sums: Record<string, number> = {};
  let failed = 0;
  for (const line of lines) {
    if (line.failed === true) failed++;
    for (const [k, v] of Object.entries(line)) if (typeof v === 'number') sums[k] = (sums[k] ?? 0) + v;
  }
  return { businesses: lines.length, failed, sums };
}

/**
 * A run is offered only after a preview of the SAME inputs: the key of what was previewed, compared with what is on the
 * form now (a changed business id or mode means a new preview).
 */
export const previewKey = (job: string, inputs: Record<string, string>): string =>
  `${job}|${Object.entries(inputs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v.trim()}`)
    .join('&')}`;
