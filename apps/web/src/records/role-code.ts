// A Company link's role, typed as words ("Billing contact"), sent as the short code the API takes
// (`^[a-z][a-z0-9_.:-]{0,63}$`: "billing_contact"). Pure, so it runs in plain node (role-code.test.ts).
export const ROLE_MAX = 64;
const SHAPE = /^[a-z][a-z0-9_.:-]*$/;

export type RoleCode = { ok: true; code: string | null } | { ok: false; reason: 'shape' | 'long' };

export function roleCode(text: string): RoleCode {
  const code = text.trim().toLowerCase().replace(/\s+/g, '_');
  if (code === '') return { ok: true, code: null };
  if (code.length > ROLE_MAX) return { ok: false, reason: 'long' };
  return SHAPE.test(code) ? { ok: true, code } : { ok: false, reason: 'shape' };
}
