// M10-05 (PADR-092): src/platform/security/jwt.ts, the pure part of service-client authentication. Written from the approved
// plan (.orchestration/M10-05/03-plan.md, "src/platform/security/jwt.ts" and "Tests") and PADR-092 Decisions 1 and 3, BEFORE
// the code exists. No database. The signing, the thumbprint and the deliberately broken assertions are the tests' own
// (test/support/service-client-keys.ts): a client assertion's `exp` is read against the injected clock, never the wall clock.
// The parameter shapes are the test-writer's reading of the plan: see the header of service-client-keys.ts (point 3).
import { describe, expect, it } from 'vitest';
import { TestClock } from '../src/platform/clock/index.ts';
import { assertPublicJwkOnly, thumbprintOf, verifyClientAssertion } from '../src/platform/security/jwt.ts';
import {
  makeAssertion,
  makeKey,
  makeP384Key,
  makeWeakRsaKey,
  newClientId,
  signJwt,
  TOKEN_ENDPOINT_URL,
  thumbprintRef,
} from './support/service-client-keys.ts';

const TENANT = '0194c1de-1111-7000-8000-000000000001';
const CLIENT = newClientId(TENANT);
const START = '2026-12-14T08:00:00Z';

// a sync throw and a rejected promise are both "refused"
const refused = (f: () => unknown) => expect((async () => f())()).rejects.toThrow();
const accepted = async (f: () => unknown) => {
  await f();
};

const verify = (
  jwt: string,
  jwk: object,
  clock: TestClock,
  o: { clientId?: string; audience?: string } = {},
) =>
  verifyClientAssertion(jwt, jwk as never, clock, {
    clientId: o.clientId ?? CLIENT,
    audience: o.audience ?? TOKEN_ENDPOINT_URL,
  } as never);

describe('thumbprintOf (RFC 7638)', () => {
  it('reproduces the RFC 7638 section 3.1 example', async () => {
    const jwk = {
      kty: 'RSA',
      n: '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw',
      e: 'AQAB',
      alg: 'RS256',
      kid: '2011-04-29',
    };
    expect(await thumbprintOf(jwk as never)).toBe('NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs');
  });

  it.each(['ES256', 'EdDSA', 'RS256'] as const)(
    'matches the independent computation for a %s key',
    async (alg) => {
      const k = makeKey(alg);
      expect(await thumbprintOf(k.publicJwk as never)).toBe(k.thumbprint);
    },
  );

  it('ignores members that are not part of the key (kid, alg, use) and differs between two keys', async () => {
    const a = makeKey('ES256');
    const b = makeKey('ES256');
    const decorated = { ...a.publicJwk, kid: 'any', alg: 'ES256', use: 'sig' };
    expect(await thumbprintOf(decorated as never)).toBe(thumbprintRef(a.publicJwk));
    expect(await thumbprintOf(a.publicJwk as never)).not.toBe(await thumbprintOf(b.publicJwk as never));
  });
});

describe('assertPublicJwkOnly', () => {
  it.each(['ES256', 'EdDSA', 'RS256'] as const)('accepts a public %s key', (alg) => {
    expect(() => assertPublicJwkOnly(makeKey(alg).publicJwk as never)).not.toThrow();
  });

  // one case per private member: a guard that checked only `d` would pass an RSA key's p, q, dp, dq, qi and an oct key's k
  it.each(['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'])(
    'refuses a JWK carrying the private member "%s"',
    (member) => {
      const jwk = { ...makeKey('ES256').publicJwk, [member]: 'AQAB' };
      expect(() => assertPublicJwkOnly(jwk as never)).toThrow();
    },
  );

  it('refuses a real private key of each kind and a symmetric key', () => {
    for (const alg of ['ES256', 'EdDSA', 'RS256'] as const)
      expect(() => assertPublicJwkOnly(makeKey(alg).privateJwk as never), alg).toThrow();
    expect(() => assertPublicJwkOnly({ kty: 'oct', k: 'c2VjcmV0LWJ5dGVzLWZvci10ZXN0cw' } as never)).toThrow();
  });
});

describe('verifyClientAssertion: the validity window is read from the injected clock', () => {
  it('accepts an assertion with a 5 minute life, and one second less', async () => {
    const clock = new TestClock(START);
    const key = makeKey('ES256');
    for (const lifetimeSeconds of [300, 299, 60])
      await accepted(() =>
        verify(
          makeAssertion(key, { clientId: CLIENT, now: clock.now(), lifetimeSeconds }),
          key.publicJwk,
          clock,
        ),
      );
  });

  it('refuses an assertion that lives longer than 5 minutes (exp = iat + 301 s)', async () => {
    const clock = new TestClock(START);
    const key = makeKey('ES256');
    await refused(() =>
      verify(
        makeAssertion(key, { clientId: CLIENT, now: clock.now(), lifetimeSeconds: 301 }),
        key.publicJwk,
        clock,
      ),
    );
  });

  it('refuses an assertion once the clock passes its exp, and accepts it one second before', async () => {
    const clock = new TestClock(START);
    const key = makeKey('ES256');
    const jwt = makeAssertion(key, { clientId: CLIENT, now: clock.now() });
    clock.advance(299_000);
    await accepted(() => verify(jwt, key.publicJwk, clock));
    clock.advance(2_000); // 301 s after iat: past exp
    await refused(() => verify(jwt, key.publicJwk, clock));
  });

  it('refuses an assertion with no exp, or no iat (the lifetime cannot be checked)', async () => {
    const clock = new TestClock(START);
    const key = makeKey('ES256');
    for (const omit of [['exp'], ['iat']] as const)
      await refused(() =>
        verify(
          makeAssertion(key, { clientId: CLIENT, now: clock.now(), omit: [...omit] }),
          key.publicJwk,
          clock,
        ),
      );
  });

  it('uses the injected clock, not the wall clock (a past and a future platform time)', async () => {
    const key = makeKey('ES256');
    // 2020: an assertion made "now" for this clock is long expired by the wall clock, and must be accepted
    const past = new TestClock('2020-03-01T00:00:00Z');
    await accepted(() =>
      verify(makeAssertion(key, { clientId: CLIENT, now: past.now() }), key.publicJwk, past),
    );
    // 2035: an assertion that is valid for the wall clock (made now) is long expired for this clock, and must be refused
    const future = new TestClock('2035-03-01T00:00:00Z');
    await refused(() =>
      verify(makeAssertion(key, { clientId: CLIENT, now: new Date() }), key.publicJwk, future),
    );
  });
});

describe('verifyClientAssertion: who it is for and who signed it', () => {
  const clock = new TestClock(START);
  const key = makeKey('ES256');
  const ok = (o: Parameters<typeof makeAssertion>[1]) => makeAssertion(key, o);
  const base = { clientId: CLIENT, now: clock.now() };

  it('accepts the control: iss = sub = client_id, aud = the configured token endpoint URL', async () => {
    await accepted(() => verify(ok(base), key.publicJwk, clock));
  });

  it.each([
    ['iss is not the client', { iss: newClientId(TENANT) }],
    ['sub is not the client', { sub: newClientId(TENANT) }],
    ['iss and sub agree but are another client', { iss: newClientId(TENANT), sub: newClientId(TENANT) }],
    ['aud is another URL', { audience: 'https://api.test.invalid/v1/other' }],
    [
      'aud is the listener address, not the configured URL',
      { audience: 'http://127.0.0.1:3000/v1/oauth/token' },
    ],
    ['aud is missing', { omit: ['aud' as const] }],
    ['iss is missing', { omit: ['iss' as const] }],
    ['sub is missing', { omit: ['sub' as const] }],
  ])('refuses an assertion whose %s', async (_name, o) => {
    await refused(() => verify(ok({ ...base, ...o }), key.publicJwk, clock));
  });

  it('refuses a signature made by another key, and a payload changed after signing', async () => {
    const other = makeKey('ES256');
    await refused(() => verify(ok({ ...base, signWith: other.privateKey }), key.publicJwk, clock));
    const [h, , s] = ok(base).split('.') as [string, string, string];
    const forged = Buffer.from(
      JSON.stringify({ iss: CLIENT, sub: newClientId(TENANT), aud: TOKEN_ENDPOINT_URL, iat: 1, exp: 2 }),
    ).toString('base64url');
    await refused(() => verify(`${h}.${forged}.${s}`, key.publicJwk, clock));
  });
});

describe('verifyClientAssertion: the algorithm allow-list (ES256, EdDSA, RS256 of at least 2048 bits)', () => {
  const clock = new TestClock(START);
  const base = { clientId: CLIENT, now: clock.now() };

  it.each(['ES256', 'EdDSA', 'RS256'] as const)('accepts %s', async (alg) => {
    const key = makeKey(alg);
    await accepted(() => verify(makeAssertion(key, base), key.publicJwk, clock));
  });

  it('refuses RS256 with a 1024-bit key', async () => {
    const weak = makeWeakRsaKey();
    await refused(() => verify(makeAssertion(weak, base), weak.publicJwk, clock));
  });

  it('refuses alg none, whatever the registered key', async () => {
    const key = makeKey('ES256');
    const jwt = makeAssertion(key, { ...base, header: { alg: 'none' }, signWith: null });
    await refused(() => verify(jwt, key.publicJwk, clock));
  });

  it('refuses HS256 signed with a secret derived from the public key (algorithm confusion)', async () => {
    const key = makeKey('ES256');
    const secret = Buffer.from(JSON.stringify(key.publicJwk));
    const jwt = makeAssertion(key, { ...base, header: { alg: 'HS256' }, signWith: secret });
    await refused(() => verify(jwt, key.publicJwk, clock));
  });

  it('refuses ES384 even from a valid P-384 key (not on the list)', async () => {
    const k = makeP384Key();
    const payload = {
      iss: CLIENT,
      sub: CLIENT,
      aud: TOKEN_ENDPOINT_URL,
      iat: Math.floor(clock.now().getTime() / 1000),
      exp: Math.floor(clock.now().getTime() / 1000) + 300,
    };
    await refused(() =>
      verify(signJwt({ alg: 'ES384', typ: 'JWT' }, payload, k.privateKey), k.publicJwk, clock),
    );
  });

  it('refuses an assertion whose header names RS256 when the registered key is an EC key', async () => {
    const ec = makeKey('ES256');
    const rsa = makeKey('RS256');
    await refused(() => verify(makeAssertion(rsa, base), ec.publicJwk, clock));
  });
});
