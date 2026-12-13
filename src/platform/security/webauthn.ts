// WebAuthn (passkeys) for the second factor (M10-04c, PADR-091): a thin wrapper over @simplewebauthn/server. It makes
// the options a browser needs and verifies what the browser answers against a challenge and a credential the caller
// read from the database. It never touches the database, never logs, and answers null for anything it does not accept
// (the caller counts and audits the refusal). The challenge is made here (32 random bytes) and stored by the caller.
//
// Two rules the library would decide differently are kept by the caller instead:
//   * the signature counter: the library refuses an EQUAL non-zero count; the plan refuses only a decrease. So the
//     library is given counter 0 (its check is then a no-op) and the caller compares with the stored count.
//   * single use and expiry of the challenge: the caller consumes the stored row atomically before calling verify.
import { randomBytes } from 'node:crypto';
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';

/** The one platform-wide relying party (config: CRM_WEBAUTHN_ORIGIN / CRM_WEBAUTHN_RP_ID). */
export interface WebAuthnSite {
  rpId: string;
  origin: string;
}

/** The name an authenticator shows for the site and the account: never a tenant, a person or an address. */
const RP_NAME = 'CRM';
const USER_NAME = 'CRM account';
const CHALLENGE_BYTES = 32;
/** what the browser is told to wait; the stored challenge lives as long (the caller's TTL) */
export const WEBAUTHN_TIMEOUT_MS = 5 * 60_000;
const KNOWN_TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const B64U = /^[A-Za-z0-9_-]+$/;

export const newChallenge = (): Buffer => randomBytes(CHALLENGE_BYTES);

const bytes = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b);
const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');

/** base64url text to bytes, or null when it is not base64url (or empty, or longer than `max` bytes) */
function fromB64u(v: unknown, max = 1024): Buffer | null {
  if (typeof v !== 'string' || v.length === 0 || v.length > Math.ceil((max * 4) / 3) + 4 || !B64U.test(v))
    return null;
  const b = Buffer.from(v, 'base64url');
  return b.length > 0 && b.length <= max ? b : null;
}

/** The challenge the browser signed, read from clientDataJSON (to find the stored row), or null. Not yet trusted. */
export function challengeOf(response: unknown): Buffer | null {
  const r = response as { response?: { clientDataJSON?: unknown } } | null;
  const raw = fromB64u(r?.response?.clientDataJSON, 4096);
  if (!raw) return null;
  try {
    const c = fromB64u((JSON.parse(raw.toString('utf8')) as { challenge?: unknown }).challenge, 64);
    return c && c.length >= 16 ? c : null;
  } catch {
    return null;
  }
}

/** The credential id the browser answered with (rawId), or null. Not yet trusted. */
export function credentialIdOf(response: unknown): Buffer | null {
  const r = response as { id?: unknown; rawId?: unknown } | null;
  const raw = fromB64u(r?.rawId, 1023);
  return raw && r?.id === r?.rawId ? raw : null;
}

export function registrationOptions(
  site: WebAuthnSite,
  input: { challenge: Buffer; userId: Buffer; exclude: { id: Buffer; transports: string[] }[] },
): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: site.rpId,
    userName: USER_NAME,
    userDisplayName: USER_NAME,
    userID: bytes(input.userId),
    challenge: bytes(input.challenge),
    timeout: WEBAUTHN_TIMEOUT_MS,
    attestationType: 'none',
    excludeCredentials: input.exclude.map((c) => ({ id: b64u(c.id), transports: c.transports })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  });
}

export function authenticationOptions(
  site: WebAuthnSite,
  input: { challenge: Buffer; allow: { id: Buffer; transports: string[] }[] },
): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: site.rpId,
    challenge: bytes(input.challenge),
    timeout: WEBAUTHN_TIMEOUT_MS,
    userVerification: 'preferred',
    allowCredentials: input.allow.map((c) => ({ id: b64u(c.id), transports: c.transports })),
  });
}

export interface RegisteredPasskey {
  credentialId: Buffer;
  publicKey: Buffer;
  signCount: number;
  transports: string[];
  aaguid: string;
}

/** Verifies a registration (attestation) for `challenge` at this site; null when it is not accepted. */
export async function verifyRegistration(
  site: WebAuthnSite,
  response: unknown,
  challenge: Buffer,
): Promise<RegisteredPasskey | null> {
  try {
    const out = await verifyRegistrationResponse({
      response: response as RegistrationResponseJSON,
      expectedChallenge: b64u(challenge),
      expectedOrigin: site.origin,
      expectedRPID: site.rpId,
      expectedType: 'webauthn.create',
      // a second factor after the e-mail code: possession of the authenticator is the factor (user presence is still
      // required); a PIN or biometric is asked for ('preferred') but not demanded, so a plain security key works too
      requireUserVerification: false,
    });
    if (!out.verified) return null;
    const { credential, aaguid } = out.registrationInfo;
    const credentialId = fromB64u(credential.id, 1023);
    if (!credentialId) return null;
    return {
      credentialId,
      publicKey: Buffer.from(credential.publicKey),
      signCount: credential.counter,
      transports: (credential.transports ?? []).filter((t) => KNOWN_TRANSPORTS.has(t)),
      aaguid,
    };
  } catch {
    return null;
  }
}

/**
 * Verifies an assertion for `challenge` with a stored credential; the counter the authenticator reported, or null when
 * it is not accepted. The counter is NOT compared here (see the top of this file).
 */
export async function verifyAssertion(
  site: WebAuthnSite,
  response: unknown,
  challenge: Buffer,
  credential: { id: Buffer; publicKey: Buffer },
): Promise<{ signCount: number } | null> {
  try {
    const out = await verifyAuthenticationResponse({
      response: response as AuthenticationResponseJSON,
      expectedChallenge: b64u(challenge),
      expectedOrigin: site.origin,
      expectedRPID: site.rpId,
      expectedType: 'webauthn.get',
      credential: { id: b64u(credential.id), publicKey: bytes(credential.publicKey), counter: 0 },
      requireUserVerification: false,
    });
    return out.verified ? { signCount: out.authenticationInfo.newCounter } : null;
  } catch {
    return null;
  }
}
