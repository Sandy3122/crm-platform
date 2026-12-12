// Service-client JWTs (M10-05, PADR-092). The pure part: no database, no HTTP.
//  - A client authenticates at the token endpoint with a JWT it signs with its OWN private key (RFC 7523 section 2.2):
//    `verifyClientAssertion` checks it against the client's registered PUBLIC key.
//  - The platform answers with a 15-minute access token signed by the platform key (`signAccessToken`); the one bearer
//    verifier (`createJoseVerifier` in src/platform/http/identity.ts) checks those against `platformKeySet`.
//  - `thumbprintOf` is the RFC 7638 thumbprint (the key's id); `assertPublicJwkOnly` refuses any private member.
// Every time is read from the injected Clock, never the wall clock, so the rules are testable on a TestClock.
// Algorithms: ES256 (P-256), EdDSA (Ed25519), RS256 with at least 2048 bits; the algorithm follows from the registered
// key, never from the token's header, so `none`, HS256 "algorithm confusion" and a mismatched header are refused.
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  importJWK,
  type JWK,
  type JWTVerifyGetKey,
  jwtVerify,
  SignJWT,
} from 'jose';
import type { Clock } from '../clock/index.ts';
import type { ConfigJwk, ServiceTokenConfig } from '../config/index.ts';

export type AllowedAlg = 'ES256' | 'EdDSA' | 'RS256';

/** the longest life a client assertion may claim (exp - iat), PADR-092 Decision 1 */
export const MAX_ASSERTION_SECONDS = 300;
/** how far a client's `iat` may run ahead of the platform clock (clock skew between two machines) */
const IAT_SKEW_SECONDS = 60;
export const MIN_RSA_BITS = 2048;

/** JWK members that only a private or symmetric key has (RFC 7518 section 6). */
const PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth', 'r', 't'] as const;

/** A JWK that is not a usable public key of an allowed kind. Carries no key material. */
export class InvalidJwkError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`not a usable public key: ${reason}`);
    this.reason = reason;
  }
}

type AnyJwk = JWK | ConfigJwk | Record<string, unknown>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Throws unless the JWK is an object with no private member (d, p, q, dp, dq, qi, k, ...). Never echoes a value. */
export function assertPublicJwkOnly(jwk: unknown): void {
  if (!isPlainObject(jwk)) throw new InvalidJwkError('not_an_object');
  for (const m of PRIVATE_MEMBERS) if (m in jwk) throw new InvalidJwkError('private_member');
}

function rsaBits(n: unknown): number {
  if (typeof n !== 'string') return 0;
  const bytes = Buffer.from(n, 'base64url');
  let i = 0;
  while (i < bytes.length && bytes[i] === 0) i++;
  if (i === bytes.length) return 0;
  return (bytes.length - i - 1) * 8 + Math.floor(Math.log2(bytes[i] as number)) + 1;
}

/** The one algorithm a public key may sign with, or null when the key is not of an allowed kind. */
export function algorithmOf(jwk: AnyJwk): AllowedAlg | null {
  const k = jwk as Record<string, unknown>;
  if (k.kty === 'EC' && k.crv === 'P-256' && typeof k.x === 'string' && typeof k.y === 'string')
    return 'ES256';
  if (k.kty === 'OKP' && k.crv === 'Ed25519' && typeof k.x === 'string') return 'EdDSA';
  if (k.kty === 'RSA' && typeof k.e === 'string' && rsaBits(k.n) >= MIN_RSA_BITS) return 'RS256';
  return null;
}

/** RFC 7638 thumbprint (SHA-256, base64url) of a key: only its required members count. */
export function thumbprintOf(jwk: AnyJwk): Promise<string> {
  return calculateJwkThumbprint(jwk as JWK, 'sha256');
}

/** The registered members of a public key: what is stored, nothing else the caller sent. */
function publicMembers(jwk: Record<string, unknown>): JWK {
  if (jwk.kty === 'EC') return { kty: 'EC', crv: jwk.crv as string, x: jwk.x as string, y: jwk.y as string };
  if (jwk.kty === 'OKP') return { kty: 'OKP', crv: jwk.crv as string, x: jwk.x as string };
  return { kty: 'RSA', n: jwk.n as string, e: jwk.e as string };
}

/**
 * A client's key as it may be registered: a public JWK of an allowed kind that imports. Answers the members to store
 * (the key's own members only) and its thumbprint; throws InvalidJwkError otherwise.
 */
export async function checkClientKey(
  jwk: unknown,
): Promise<{ jwk: JWK; thumbprint: string; alg: AllowedAlg }> {
  assertPublicJwkOnly(jwk);
  const raw = jwk as Record<string, unknown>;
  const alg = algorithmOf(raw);
  if (!alg) throw new InvalidJwkError('unsupported_key');
  const clean = publicMembers(raw);
  try {
    await importJWK(clean, alg);
  } catch {
    throw new InvalidJwkError('unusable_key');
  }
  return { jwk: clean, thumbprint: await thumbprintOf(clean), alg };
}

/**
 * RFC 7523 section 3 for the token endpoint (PADR-092 Decision 1): signed by the registered key with its one allowed
 * algorithm; `iss` = `sub` = the client id; `aud` = the configured token endpoint URL; `iat` and `exp` present,
 * `exp - iat` at most 5 minutes, `exp` after the platform clock's now and `iat` not more than a minute ahead of it.
 * Resolves when valid; rejects (with no detail for the caller) otherwise.
 */
export async function verifyClientAssertion(
  jwt: string,
  publicJwk: AnyJwk,
  clock: Clock,
  expect: { clientId: string; audience: string },
): Promise<void> {
  assertPublicJwkOnly(publicJwk);
  const alg = algorithmOf(publicJwk);
  if (!alg) throw new InvalidJwkError('unsupported_key');
  const key = await importJWK(publicMembers(publicJwk as Record<string, unknown>), alg);
  const now = clock.now();
  const { payload } = await jwtVerify(jwt, key, {
    algorithms: [alg],
    issuer: expect.clientId,
    subject: expect.clientId,
    audience: expect.audience,
    currentDate: now,
    requiredClaims: ['iss', 'sub', 'aud', 'iat', 'exp'],
  });
  const iat = payload.iat as number;
  const exp = payload.exp as number;
  if (!Number.isFinite(iat) || !Number.isFinite(exp)) throw new Error('assertion times missing');
  if (exp - iat > MAX_ASSERTION_SECONDS || exp <= iat) throw new Error('assertion lives too long');
  if (iat > Math.floor(now.getTime() / 1000) + IAT_SKEW_SECONDS)
    throw new Error('assertion issued in the future');
}

// ---------- the platform's own signing key ----------

function privateAlgorithmOf(jwk: ConfigJwk): AllowedAlg {
  const pub = algorithmOf(publicMembers(jwk as Record<string, unknown>) as Record<string, unknown>);
  if (!pub) throw new Error('the service-token signing key is not ES256, EdDSA or RS256 (2048 bits or more)');
  return pub;
}

/** The platform's signer: imported once, signs every access token with its kid. */
export interface PlatformSigner {
  issuer: string;
  audience: string;
  kid: string;
  alg: AllowedAlg;
  key: Awaited<ReturnType<typeof importJWK>>;
}

export async function createPlatformSigner(cfg: ServiceTokenConfig): Promise<PlatformSigner> {
  if (typeof cfg.signingKey.d !== 'string')
    throw new Error('the service-token signing key must be a private key');
  const alg = privateAlgorithmOf(cfg.signingKey);
  const key = await importJWK(cfg.signingKey as JWK, alg);
  return { issuer: cfg.issuer, audience: cfg.audience, kid: cfg.signingKid, alg, key };
}

/** The claims of an access token: identity only (one tenant, one client, the client key that obtained it). */
export interface AccessTokenClaims {
  tenantId: string;
  clientId: string;
  keyThumbprint: string;
}

/** A platform access token, its `iat` and `exp` from the injected clock (never the wall clock). */
export function signAccessToken(
  claims: AccessTokenClaims,
  signer: PlatformSigner,
  clock: Clock,
  lifetimeSeconds: number,
): Promise<string> {
  const iat = Math.floor(clock.now().getTime() / 1000);
  return new SignJWT({
    tenant_id: claims.tenantId,
    client_id: claims.clientId,
    key_thumbprint: claims.keyThumbprint,
  })
    .setProtectedHeader({ alg: signer.alg, kid: signer.kid, typ: 'at+jwt' })
    .setIssuer(signer.issuer)
    .setAudience(signer.audience)
    .setSubject(claims.clientId)
    .setIssuedAt(iat)
    .setExpirationTime(iat + lifetimeSeconds)
    .sign(signer.key);
}

/**
 * The local JWKS of the platform's current and previous PUBLIC keys, for the one bearer verifier
 * (`createJoseVerifier`): a token signed by either verifies, chosen by its kid. Private members never enter it.
 */
export function platformKeySet(cfg: ServiceTokenConfig): JWTVerifyGetKey {
  const entry = (jwk: ConfigJwk, kid: string): JWK => ({
    ...publicMembers(jwk as Record<string, unknown>),
    kid,
    alg: privateAlgorithmOf(jwk),
    use: 'sig',
  });
  const keys = [entry(cfg.signingKey, cfg.signingKid)];
  if (cfg.previousKey && cfg.previousKid) keys.push(entry(cfg.previousKey, cfg.previousKid));
  return createLocalJWKSet({ keys });
}
