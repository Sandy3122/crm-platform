// Helpers for the M10-04c passkey tests (PADR-091). A SYNTHETIC authenticator, written from the W3C WebAuthn level 2
// wire formats with node:crypto only: a P-256 key pair, a hand-made CBOR encoder, and the two objects a browser hands the
// server (a "none" attestation and a signed assertion). Nothing here calls @simplewebauthn/server or any other library,
// so a test that builds a response (or a deliberately broken one: wrong key, wrong origin, wrong relying-party hash)
// does not depend on the module under test being right, and nothing in the system is mocked.
//
// The contract these helpers assume (the plan, .orchestration/M10-04b-04c-ui/03-plan.md "M10-04c", fixes the paths and
// the rules, not every field name; a name that must change is changed in ONE place, here, with a reason):
//   POST   /v1/me/second-factor/passkey/register/options     {}                -> 2xx { challenge (base64url), rp: { id }, ... }
//   POST   /v1/me/second-factor/passkey/register/verify      <RegistrationResponseJSON>   -> 2xx { id } the new credential's
//                                                                                  row id; active at once (the attestation is the proof)
//   POST   /v1/me/second-factor/passkey/authenticate/options {}                -> 2xx { challenge (base64url), rpId, ... }
//   POST   /v1/me/second-factor/passkey/authenticate/verify  <AuthenticationResponseJSON> -> 2xx { kind: 'passkey', verified_at }
//   DELETE /v1/me/second-factor/passkey/{id}                                    -> 204
//   The body of a verify call is exactly what @simplewebauthn/browser's startRegistration / startAuthentication returns.
//   The relying-party id is read from the options answer; the origin is the platform-wide one from config (env), which the
//   test environment must set to PASSKEY_ORIGIN below (override with TEST_WEBAUTHN_ORIGIN when it differs).
// Synthetic data only.
import { createHash, createSign, generateKeyPairSync, type KeyObject, randomBytes } from 'node:crypto';
import { type Api, sfCall } from './second-factor.ts';

// biome-ignore lint/suspicious/noExplicitAny: loose JSON
type Json = any;

export const PASSKEY = '/v1/me/second-factor/passkey';
export const PASSKEY_ROUTES = {
  registerOptions: `${PASSKEY}/register/options`,
  registerVerify: `${PASSKEY}/register/verify`,
  authOptions: `${PASSKEY}/authenticate/options`,
  authVerify: `${PASSKEY}/authenticate/verify`,
  remove: (id: string) => `${PASSKEY}/${id}`,
} as const;
export const PASSKEY_ORIGIN = process.env.TEST_WEBAUTHN_ORIGIN ?? 'http://localhost:5173';
const DEFAULT_RP_ID = new URL(PASSKEY_ORIGIN).hostname;

const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
const sha256 = (b: Uint8Array | string): Buffer => createHash('sha256').update(b).digest();

// ---------- a minimal CBOR encoder (RFC 8949): unsigned/negative ints, byte strings, text strings, maps ----------

type Cbor = number | Uint8Array | string | Map<number | string, Cbor>;

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}
export function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') {
    const s = Buffer.from(v, 'utf8');
    return Buffer.concat([head(3, s.length), s]);
  }
  if (v instanceof Map) {
    return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, val]) => [cbor(k), cbor(val)])]);
  }
  return Buffer.concat([head(2, v.length), Buffer.from(v)]);
}

// ---------- the authenticator ----------

export interface Authenticator {
  credentialId: Buffer;
  privateKey: KeyObject;
  /** COSE_Key (ES256) of the public half, as stored in the attested credential data */
  cosePublicKey: Buffer;
  aaguid: Buffer;
}

export function makeAuthenticator(): Authenticator {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const cose = new Map<number, Cbor>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]);
  return { credentialId: randomBytes(32), privateKey, cosePublicKey: cbor(cose), aaguid: Buffer.alloc(16) };
}

export interface Flaws {
  rpId?: string; // hash a different relying-party id into authenticatorData
  origin?: string; // a different origin in clientDataJSON
  type?: string; // a different clientData type
  /** sign with this key instead of the authenticator's own (a different device claiming the same credential id) */
  signWith?: KeyObject;
  /** answer under this credential id instead of the authenticator's own */
  credentialId?: Buffer;
}
const FLAGS_UP_UV = 0x05;
const FLAGS_UP_UV_AT = 0x45;

const counter = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

/** what navigator.credentials.create() yields for a "none" attestation, as @simplewebauthn/browser serialises it */
export function attestation(
  a: Authenticator,
  challenge: string,
  rpId = DEFAULT_RP_ID,
  signCount = 0,
  flaws: Flaws = {},
): Json {
  const credId = flaws.credentialId ?? a.credentialId;
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(credId.length);
  const authData = Buffer.concat([
    sha256(flaws.rpId ?? rpId),
    Buffer.from([FLAGS_UP_UV_AT]),
    counter(signCount),
    a.aaguid,
    idLen,
    credId,
    a.cosePublicKey,
  ]);
  const clientData = JSON.stringify({
    type: flaws.type ?? 'webauthn.create',
    challenge,
    origin: flaws.origin ?? PASSKEY_ORIGIN,
    crossOrigin: false,
  });
  const attestationObject = cbor(
    new Map<string, Cbor>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]),
  );
  return {
    id: b64u(credId),
    rawId: b64u(credId),
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64u(Buffer.from(clientData)),
      attestationObject: b64u(attestationObject),
      transports: ['internal'],
    },
  };
}

/** what navigator.credentials.get() yields: authenticatorData + clientDataJSON signed with the credential's key */
export function assertion(
  a: Authenticator,
  challenge: string,
  signCount: number,
  rpId = DEFAULT_RP_ID,
  flaws: Flaws = {},
): Json {
  const credId = flaws.credentialId ?? a.credentialId;
  const authData = Buffer.concat([
    sha256(flaws.rpId ?? rpId),
    Buffer.from([FLAGS_UP_UV]),
    counter(signCount),
  ]);
  const clientData = Buffer.from(
    JSON.stringify({
      type: flaws.type ?? 'webauthn.get',
      challenge,
      origin: flaws.origin ?? PASSKEY_ORIGIN,
      crossOrigin: false,
    }),
  );
  const signer = createSign('sha256');
  signer.update(Buffer.concat([authData, sha256(clientData)]));
  const signature = signer.sign(flaws.signWith ?? a.privateKey); // DER, as WebAuthn requires for ES256
  return {
    id: b64u(credId),
    rawId: b64u(credId),
    type: 'public-key',
    clientExtensionResults: {},
    response: {
      authenticatorData: b64u(authData),
      clientDataJSON: b64u(clientData),
      signature: b64u(signature),
    },
  };
}

// ---------- over HTTP ----------

export const registerOptions = (api: Api, cookie: string) =>
  sfCall(api, cookie, 'POST', PASSKEY_ROUTES.registerOptions, {});
export const registerVerify = (api: Api, cookie: string, body: unknown) =>
  sfCall(api, cookie, 'POST', PASSKEY_ROUTES.registerVerify, body);
export const authOptions = (api: Api, cookie: string) =>
  sfCall(api, cookie, 'POST', PASSKEY_ROUTES.authOptions, {});
export const authVerify = (api: Api, cookie: string, body: unknown) =>
  sfCall(api, cookie, 'POST', PASSKEY_ROUTES.authVerify, body);
export const removePasskey = (api: Api, cookie: string, id: string) =>
  sfCall(api, cookie, 'DELETE', PASSKEY_ROUTES.remove(id));

export interface Registered {
  authenticator: Authenticator;
  /** the credential row id (what DELETE takes) */
  id: string;
}

/**
 * Options then verify. Returns the FIRST response that is not a success (the options call or the verify call), so a
 * refusal at either step reads the same to the caller; on success the verify response.
 */
export async function tryRegister(
  api: Api,
  cookie: string,
  authenticator = makeAuthenticator(),
  signCount = 0,
  flaws: Flaws = {},
): Promise<{ res: Response; authenticator: Authenticator }> {
  const opts = await registerOptions(api, cookie);
  if (!opts.ok) return { res: opts, authenticator };
  const o = (await opts.json()) as Json;
  const res = await registerVerify(
    api,
    cookie,
    attestation(authenticator, o.challenge, o.rp?.id ?? DEFAULT_RP_ID, signCount, flaws),
  );
  return { res, authenticator };
}

/** registers a passkey; both steps must succeed */
export async function registerPasskey(
  api: Api,
  cookie: string,
  authenticator = makeAuthenticator(),
  signCount = 0,
): Promise<Registered> {
  const { res } = await tryRegister(api, cookie, authenticator, signCount);
  if (!res.ok) throw new Error(`registerPasskey: answered ${res.status}: ${await res.text()}`);
  return { authenticator, id: ((await res.json()) as Json).id as string };
}

/** options then an assertion with `signCount`; returns the options answer's challenge and the verify response */
export async function tryAuthenticate(
  api: Api,
  cookie: string,
  authenticator: Authenticator,
  signCount: number,
  flaws: Flaws = {},
): Promise<{ res: Response; challenge?: string; body?: Json }> {
  const opts = await authOptions(api, cookie);
  if (!opts.ok) return { res: opts };
  const o = (await opts.json()) as Json;
  const body = assertion(authenticator, o.challenge, signCount, o.rpId ?? o.rp?.id ?? DEFAULT_RP_ID, flaws);
  return { res: await authVerify(api, cookie, body), challenge: o.challenge, body };
}
