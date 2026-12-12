// Key and assertion helpers for the M10-05 tests (PADR-092: service clients sign a JWT with their own key, RFC 7523). Pure
// node:crypto, no jose and no database: the tests' OWN reference for the RFC 7638 thumbprint and for signing, so a test
// that builds an assertion (or a deliberately broken one: alg none, HS256, a 1024-bit RSA key, a six-minute life) does not
// depend on the module under test being right, and jose's own guards (which refuse small keys) cannot stop a bad case
// from being built. Imported by test/support/api.ts, so it must not import api.ts. Synthetic data only.
//
// ---- THE CONTRACT THESE TESTS ASSUME (the approved plan .orchestration/M10-05/03-plan.md fixes the rules, the paths and the
// ---- function names; it leaves the following open. Each is a judgment call by the test-writer; a name that must change is
// ---- changed HERE (or in test/support/service-client.ts) with a reason in the builder's note) ----
//  1. Config shape handed to buildServer (the plan: "tests inject harness-generated keys and a harness issuer/URL via the
//     same config shape"): `serviceTokens: { issuer, audience, endpointUrl, signingKey: <private JWK>, signingKid }`.
//     issuer = the access token's `iss`; audience = its `aud` (the existing bearer verifier requires one); endpointUrl = the
//     configured token-endpoint URL an assertion's `aud` is checked against (never built from the Host header; the
//     harness uses a URL that is NOT the listener's address, so a host-derived check fails the happy path).
//  2. The thumbprint claim of an access token is named `key_thumbprint` (THUMBPRINT_CLAIM).
//  3. verifyClientAssertion(jwt, publicJwk, clock, { clientId, audience }): the plan names three parameters but the check
//     needs the expected client id and audience; they are a fourth `expect` object. It resolves (any value) when valid and
//     rejects (or throws) otherwise. thumbprintOf(jwk) returns the RFC 7638 string (sync or Promise).
//     assertPublicJwkOnly(jwk) returns nothing and throws for a JWK holding d, p, q, dp, dq, qi or k.
//  4. Token endpoint: POST /v1/oauth/token, application/x-www-form-urlencoded with grant_type=client_credentials,
//     client_id, client_assertion_type, client_assertion. 200 { access_token, token_type: 'Bearer', expires_in: 900 }.
//     Every refusal of the six "identical" cases is one status (400 or 401, not pinned) with body.code and body.error
//     both 'invalid_client'.
//  5. client_id = `sc1.<tenant uuid>.<random>` (PADR-092 Decision 2).
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  type JsonWebKey,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';

export const TOKEN_ENDPOINT_URL = 'https://api.test.invalid/v1/oauth/token';
export const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const THUMBPRINT_CLAIM = 'key_thumbprint';
export const OVERLAP_MS = 24 * 3_600_000;
export const ACCESS_TOKEN_SECONDS = 900;

export type Alg = 'ES256' | 'EdDSA' | 'RS256';
export interface TestKey {
  alg: Alg;
  privateKey: KeyObject;
  /** what a client registers: public members only */
  publicJwk: JsonWebKey;
  /** what must never be registered */
  privateJwk: JsonWebKey;
  /** RFC 7638, computed here */
  thumbprint: string;
}

/** RFC 7638 section 3: the required members only, in lexicographic order, no whitespace, SHA-256, base64url. */
export function thumbprintRef(jwk: JsonWebKey): string {
  const members =
    jwk.kty === 'EC'
      ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
      : jwk.kty === 'RSA'
        ? { e: jwk.e, kty: jwk.kty, n: jwk.n }
        : { crv: jwk.crv, kty: jwk.kty, x: jwk.x };
  return createHash('sha256').update(JSON.stringify(members)).digest('base64url');
}

function fromPair(alg: Alg, privateKey: KeyObject, publicKey: KeyObject): TestKey {
  const publicJwk = publicKey.export({ format: 'jwk' });
  return {
    alg,
    privateKey,
    publicJwk,
    privateJwk: privateKey.export({ format: 'jwk' }),
    thumbprint: thumbprintRef(publicJwk),
  };
}

let rsa2048: TestKey | undefined;
export function makeKey(alg: Alg = 'ES256'): TestKey {
  if (alg === 'ES256') {
    const k = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    return fromPair(alg, k.privateKey, k.publicKey);
  }
  if (alg === 'EdDSA') {
    const k = generateKeyPairSync('ed25519');
    return fromPair(alg, k.privateKey, k.publicKey);
  }
  // RSA generation is slow: a fresh 2048-bit key per call would dominate the suite, so it is made once per process
  // (every RS256 caller gets the same key: tests that need two distinct keys use ES256 or EdDSA)
  if (!rsa2048) {
    const k = generateKeyPairSync('rsa', { modulusLength: 2048 });
    rsa2048 = fromPair(alg, k.privateKey, k.publicKey);
  }
  return rsa2048;
}

/** keys the allow-list must refuse: RSA below 2048 bits and an EC curve other than P-256 */
export function makeWeakRsaKey(): TestKey {
  const k = generateKeyPairSync('rsa', { modulusLength: 1024 });
  return fromPair('RS256', k.privateKey, k.publicKey);
}
export function makeP384Key(): { privateKey: KeyObject; publicJwk: JsonWebKey } {
  const k = generateKeyPairSync('ec', { namedCurve: 'P-384' });
  return { privateKey: k.privateKey, publicJwk: k.publicKey.export({ format: 'jwk' }) };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

/**
 * Signs `header.payload` by hand: any header (so `alg: none` and HS256 can be built), any payload. `key` is the signing key,
 * or for HS256 the HMAC secret, or null for `none`.
 */
export function signJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject | Buffer | null,
): string {
  const input = `${b64(header)}.${b64(payload)}`;
  const alg = String(header.alg);
  let sig: Buffer;
  if (alg === 'none') sig = Buffer.alloc(0);
  else if (alg === 'HS256')
    sig = createHmac('sha256', key as Buffer)
      .update(input)
      .digest();
  else if (alg === 'EdDSA') sig = sign(null, Buffer.from(input), key as KeyObject);
  else if (alg === 'RS256') sig = sign('sha256', Buffer.from(input), key as KeyObject);
  else if (alg === 'ES256')
    sig = sign('sha256', Buffer.from(input), { key: key as KeyObject, dsaEncoding: 'ieee-p1363' });
  else if (alg === 'ES384')
    sig = sign('sha384', Buffer.from(input), { key: key as KeyObject, dsaEncoding: 'ieee-p1363' });
  else throw new Error(`signJwt: no signer for ${alg}`);
  return `${input}.${sig.toString('base64url')}`;
}

export interface AssertionOptions {
  clientId: string;
  /** the platform clock's now */
  now: Date;
  audience?: string | string[];
  iss?: string;
  sub?: string;
  /** seconds from iat to exp (default 300: the 5 minute maximum) */
  lifetimeSeconds?: number;
  /** seconds added to iat (negative: issued in the past) */
  iatOffsetSeconds?: number;
  header?: Record<string, unknown>;
  omit?: ('iat' | 'exp' | 'aud' | 'iss' | 'sub')[];
  /** sign with this instead of key.privateKey (a wrong key of the same kind) */
  signWith?: KeyObject | Buffer | null;
}

/** A client assertion (RFC 7523 section 2.2) built at the given platform time. */
export function makeAssertion(key: Pick<TestKey, 'alg' | 'privateKey'>, o: AssertionOptions): string {
  const iat = Math.floor(o.now.getTime() / 1000) + (o.iatOffsetSeconds ?? 0);
  const payload: Record<string, unknown> = {
    iss: o.iss ?? o.clientId,
    sub: o.sub ?? o.clientId,
    aud: o.audience ?? TOKEN_ENDPOINT_URL,
    iat,
    exp: iat + (o.lifetimeSeconds ?? 300),
    jti: randomBytes(12).toString('base64url'),
  };
  for (const k of o.omit ?? []) delete payload[k];
  const header = { alg: key.alg, typ: 'JWT', ...o.header };
  return signJwt(header, payload, o.signWith === undefined ? key.privateKey : o.signWith);
}

export const newClientId = (tenantId: string): string =>
  `sc1.${tenantId}.${randomBytes(18).toString('base64url')}`;

// ---- the harness's own memory of the key each makeServiceClient() client registered, so api.token() can add the claim ----
const registered = new Map<string, TestKey>();
export const rememberClientKey = (clientId: string, key: TestKey): void => void registered.set(clientId, key);
export const keyOfClient = (clientId: string): TestKey | undefined => registered.get(clientId);
