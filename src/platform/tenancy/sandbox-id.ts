// The tenant id of a partner's sandbox (M12-19), computed from the partner's code and a number. So the operator command can be
// repeated: a second run, or two at once, meets the primary key of platform.tenant instead of making a second sandbox. A
// reset takes the next number (owner decision 14 of M12). The id is no secret: it gives no access to anything.
import { createHash } from 'node:crypto';

const PARTNER = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

/** The code is stored in the tenant's name and the audit log: a short code, never a person or an address. */
export const isPartnerCode = (v: string): boolean => PARTNER.test(v);

export function sandboxTenantId(partner: string, number: number): string {
  if (!isPartnerCode(partner)) throw new Error('the partner must be a short code: a-z, 0-9 and -');
  if (!Number.isSafeInteger(number) || number < 1 || number > 999)
    throw new Error('the sandbox number must be 1 to 999');
  // UUID version 8 (RFC 9562): an id with the application's own content
  const b = createHash('sha256').update(`crm-sandbox:${partner}:${number}`).digest().subarray(0, 16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x80;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
