// M16-12a part 2b: the hashed phone and e-mail a platform may match a result by. `hashedKeysOf` is the ONLY function that holds a
// plain phone or e-mail of the sender: it reads the person's primary points through the Contact module (`adMatchPoints`, which
// leaves out a shared value one of its other holders refused), normalises each the platform's way and answers SHA-256 hex only.
// Nothing plain leaves it, nothing is logged but a code, and an error never carries a value.
//
// The rules, checked against the platforms' pages on 2026-12-26 (links and dates in .local/m16-plans/m16-12a2b-outline.md):
//   Meta (Conversions API, customer information parameters): e-mail trimmed and lower case, nothing else (no dot or plus rule,
//     also not for Gmail); phone digits only with the country code, no plus, no leading zeros.
//   Google (enhanced conversions for leads; Data Manager formatting): e-mail lower case with every whitespace removed, and ONLY for
//     gmail.com and googlemail.com every dot before the @ and the first plus with everything after it up to the @ removed; phone
//     E.164 with the plus.
// So the two platforms get two different hashes of the same value; one is never used for the other.
import { createHash } from 'node:crypto';
import type { TenantTx } from '../../platform/db/index.ts';
import { adMatchPointKinds, adMatchPoints } from '../contact/index.ts';
import type { AdPlatform } from './types.ts';

export interface HashedKeys {
  phoneSha256?: string;
  emailSha256?: string;
}

/** Why a stored value could not be normalised (a code for operations; never the value). */
export type MatchKeySkip = 'phone_not_e164' | 'email_unreadable';

const DAY_MS = 86_400_000;
/**
 * A result matched by the person's hashed phone or e-mail alone (no click id) is too old after this. Meta: its event window; Google:
 * 63 days (TASKS-M16, Google's rule for enhanced conversions for leads; read again by M16-14b).
 */
export const AD_MATCH_KEY_MAX_AGE_MS: Readonly<Record<AdPlatform, number>> = {
  meta: 7 * DAY_MS,
  google: 63 * DAY_MS,
};

const E164 = /^\+[1-9]\d{6,14}$/;
const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The phone the platform's way, from a stored number; null when it is not a full international number. */
export function normalisedPhone(platform: AdPlatform, stored: string): string | null {
  const e164 = `+${stored.replace(/\D/g, '').replace(/^0+/, '')}`;
  if (!stored.trim().startsWith('+') || !E164.test(e164)) return null;
  return platform === 'meta' ? e164.slice(1) : e164;
}

/** The e-mail the platform's way; null when it has no single @ with text on both sides. */
export function normalisedEmail(platform: AdPlatform, stored: string): string | null {
  const v = platform === 'google' ? stored.replace(/\s+/g, '').toLowerCase() : stored.trim().toLowerCase();
  const at = v.indexOf('@');
  if (at <= 0 || at !== v.lastIndexOf('@') || at === v.length - 1) return null;
  if (platform !== 'google') return v;
  const domain = v.slice(at + 1);
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return v;
  const local = (v.slice(0, at).split('+')[0] ?? '').replace(/\./g, '');
  return local === '' ? null : `${local}@${domain}`;
}

/**
 * The SHA-256 hex of the person's primary phone and primary e-mail, normalised for `platform`; only the keys in `want`, only what
 * the person has and nobody sharing it refused. A value that cannot be normalised is skipped (`skipped` hears its code only).
 */
export async function hashedKeysOf(
  tx: TenantTx,
  contactId: string,
  platform: AdPlatform,
  want: { phone: boolean; email: boolean },
  o: { skipped?: ((code: MatchKeySkip) => void) | undefined } = {},
): Promise<HashedKeys> {
  if (!want.phone && !want.email) return {};
  const points = await adMatchPoints(tx, contactId);
  const out: HashedKeys = {};
  if (want.phone && points.phone !== null) {
    const v = normalisedPhone(platform, points.phone);
    if (v === null) o.skipped?.('phone_not_e164');
    else out.phoneSha256 = sha256(v);
  }
  if (want.email && points.email !== null) {
    const v = normalisedEmail(platform, points.email);
    if (v === null) o.skipped?.('email_unreadable');
    else out.emailSha256 = sha256(v);
  }
  return out;
}

/** Which keys the person has (a primary phone, a primary e-mail): booleans only, for the decisions before the last look. */
export async function matchKeysPresent(
  tx: TenantTx,
  contactId: string,
): Promise<{ phone: boolean; email: boolean }> {
  return adMatchPointKinds(tx, contactId);
}
