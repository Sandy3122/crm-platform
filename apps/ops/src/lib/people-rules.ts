// The checks the People, Our team and activity log screens make before they ask the server. The server is the judge
// (it refuses the same things); these only say what is wrong sooner. Kept free of React so they can be tested alone.

/** A whole sign-in address: one @, a dot in the domain, no wildcard or space. A partial address is never sent. */
export function isExactAddress(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (v.length < 3 || v.length > 254) return false;
  if (/[*%?\s]|\.\./.test(v)) return false;
  const at = v.indexOf('@');
  if (at <= 0 || at !== v.lastIndexOf('@') || at === v.length - 1) return false;
  const domain = v.slice(at + 1);
  return domain.includes('.') && !domain.startsWith('.') && !domain.endsWith('.');
}

/**
 * The address the operator typed, masked for the result heading (f•••@domain.example): enough to see which search this
 * is, kept in the page's memory only and never sent or stored. Empty when it is not a whole address.
 */
export function maskAddress(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (!isExactAddress(v)) return '';
  const at = v.indexOf('@');
  return `${v.slice(0, 1)}\u2022\u2022\u2022${v.slice(at)}`;
}

/** A ticket reference like OPS-1234 (letters, a dash, digits); typed in any case, sent in capitals. */
export const normalTicket = (raw: string): string => raw.trim().toUpperCase();
export const isTicket = (raw: string): boolean => /^[A-Z]{2,10}-[0-9]{1,10}$/.test(normalTicket(raw));

/** The short reason codes the screens offer (the server takes any lower-case code; free text is never sent). */
export const STAFF_REASONS = [
  'locked_out',
  'lost_device',
  'security_concern',
  'left_business',
  'business_request',
] as const;
export const TEAM_REASONS = [
  'new_hire',
  'role_change',
  'left_team',
  'lost_device',
  'security_concern',
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const isUuid = (v: string): boolean => UUID.test(v.trim());

export interface ActivityFilters {
  operatorId: string;
  action: string;
  businessId: string;
  from: string;
  to: string;
}
export const NO_FILTERS: ActivityFilters = { operatorId: '', action: '', businessId: '', from: '', to: '' };

/** The first filter that is not well formed, or null. Empty filters are fine (they mean "any"). */
export function badFilter(f: ActivityFilters): keyof ActivityFilters | null {
  if (f.businessId.trim() && !isUuid(f.businessId)) return 'businessId';
  if (f.action.trim() && !/^[a-z_]+\.[a-z_]+$/.test(f.action.trim())) return 'action';
  if (f.from && !DAY.test(f.from)) return 'from';
  if (f.to && !DAY.test(f.to)) return 'to';
  if (f.from && f.to && f.from > f.to) return 'to';
  return null;
}

/** The query string for the activity log (ids, codes and dates only; never an address). */
export function activityQuery(
  f: ActivityFilters,
  extra: { cursor?: string | null; limit?: number } = {},
): string {
  const q = new URLSearchParams();
  for (const key of ['operatorId', 'action', 'businessId', 'from', 'to'] as const) {
    const v = f[key].trim();
    if (v) q.set(key, v);
  }
  if (extra.cursor) q.set('cursor', extra.cursor);
  if (extra.limit) q.set('limit', String(extra.limit));
  const s = q.toString();
  return s ? `?${s}` : '';
}
