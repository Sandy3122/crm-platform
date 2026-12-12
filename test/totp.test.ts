// M10-04 (PADR-091): the TOTP verifier, written from the approved plan (.orchestration/M10-04/03-plan.md, step 5 and
// "Tests") BEFORE src/platform/security/totp.ts exists. Protocol code on node:crypto, proven against the RFC vectors.
// The interface these tests assume (the plan names the first three; the rest is the smallest reading of it):
//   generateSecret()                      -> 20 random bytes (a Buffer / Uint8Array)
//   totpCode(secret, stepIndex, digits=6) -> the code string for one 30-second step; `digits` (default 6) is how the
//                                            RFC 6238 Appendix B vectors, which are 8 digits, reach the primitive
//   verifyCode(secret, code, lastAcceptedStep, now: Date) -> the matched step (number) or null; window +-1 step;
//                                            a step <= lastAcceptedStep is refused (one-time acceptance)
//   base32Encode(bytes) / base32Decode(text) for the otpauth:// secret (RFC 4648 section 6; padding optional on output)
// The tests compute their expected codes with test/support/second-factor.ts (their own reference), not with the module.
import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateSecret,
  totpCode,
  verifyCode,
} from '../src/platform/security/totp.ts';
import { b32decode, hotp, stepOf } from './support/second-factor.ts';

// RFC 6238 Appendix B: the SHA-1 seed is the ASCII string "12345678901234567890"
const RFC_SEED = Buffer.from('3132333435363738393031323334353637383930', 'hex');
const RFC_VECTORS: [number, string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];
const bytes = (x: unknown): Buffer => {
  if (!(x instanceof Uint8Array))
    throw new Error('generateSecret must return bytes (a Buffer or Uint8Array)');
  return Buffer.from(x);
};
const asNumber = (x: unknown): number | null => (x === null || x === undefined ? null : Number(x));

describe('RFC 6238 Appendix B (the primitive)', () => {
  it('the test reference itself reproduces every RFC vector (so the later comparisons mean something)', () => {
    for (const [t, want] of RFC_VECTORS) expect(hotp(RFC_SEED, Math.floor(t / 30), 8), `T=${t}`).toBe(want);
  });

  it('totpCode with 8 digits gives the RFC 8-digit code for every Appendix B time', () => {
    for (const [t, want] of RFC_VECTORS)
      expect(totpCode(RFC_SEED, Math.floor(t / 30), 8), `T=${t}`).toBe(want);
  });

  it('the default totpCode (6 digits, what a stored credential uses) is the last six digits of each RFC code', () => {
    for (const [t, want] of RFC_VECTORS) {
      const code = totpCode(RFC_SEED, Math.floor(t / 30));
      expect(code, `T=${t}`).toMatch(/^\d{6}$/);
      expect(code, `T=${t}`).toBe(want.slice(-6));
    }
  });

  it('mutation: a different seed, or a step one off, does not give the RFC code', () => {
    const other = Buffer.from('3132333435363738393031323334353637383931', 'hex');
    expect(totpCode(other, 1, 8)).not.toBe('94287082');
    expect(totpCode(RFC_SEED, 2, 8)).not.toBe('94287082');
  });

  it('keeps leading zeros (RFC vector 07081804 and its six-digit form 081804)', () => {
    expect(totpCode(RFC_SEED, Math.floor(1111111109 / 30), 8)).toBe('07081804');
    expect(totpCode(RFC_SEED, Math.floor(1111111109 / 30))).toBe('081804');
  });
});

describe('generateSecret', () => {
  it('is 20 bytes, and two calls differ', () => {
    const a = bytes(generateSecret());
    const b = bytes(generateSecret());
    expect(a.length).toBe(20);
    expect(b.length).toBe(20);
    expect(a.equals(b)).toBe(false);
  });
});

describe('verifyCode: window, one-time acceptance, bad input', () => {
  const secret = RFC_SEED;
  const now = new Date('2026-12-14T08:00:10Z');
  const s = stepOf(now);
  const code = (offset: number) => hotp(secret, s + offset);

  it('accepts the current step and +-1 step, and answers the step that matched', () => {
    expect(asNumber(verifyCode(secret, code(0), 0, now))).toBe(s);
    expect(asNumber(verifyCode(secret, code(-1), 0, now))).toBe(s - 1);
    expect(asNumber(verifyCode(secret, code(1), 0, now))).toBe(s + 1);
  });

  it('refuses +-2 steps and anything further', () => {
    for (const off of [-2, 2, -5, 5])
      expect(verifyCode(secret, code(off), 0, now), `offset ${off}`).toBeNull();
  });

  it('refuses a replayed step: the same code twice, and any step at or below the last accepted one', () => {
    const first = asNumber(verifyCode(secret, code(0), 0, now));
    expect(first).toBe(s);
    expect(verifyCode(secret, code(0), first as number, now)).toBeNull(); // same code again
    expect(verifyCode(secret, code(-1), first as number, now)).toBeNull(); // an older code after a newer one
    // control: the next step is still welcome
    expect(asNumber(verifyCode(secret, code(1), first as number, now))).toBe(s + 1);
    // a code that is in the window but at or below an accepted step ahead of the clock is refused too
    expect(verifyCode(secret, code(0), s + 1, now)).toBeNull();
  });

  it('refuses a code for another secret, and malformed input, without throwing', () => {
    const other = Buffer.from('00112233445566778899aabbccddeeff00112233', 'hex');
    expect(verifyCode(other, code(0), 0, now)).toBeNull();
    for (const bad of [
      '',
      '12345',
      '1234567',
      'abcdef',
      '12 456',
      '１２３４５６',
      `${code(0)} `,
      ' '.repeat(6),
    ])
      expect(verifyCode(secret, bad, 0, now), JSON.stringify(bad)).toBeNull();
  });

  it('the code is checked as the exact six digits: a code that matches only after trimming or case folding is refused', () => {
    expect(verifyCode(secret, `0${code(0)}`, 0, now)).toBeNull();
  });
});

describe('Base32 (RFC 4648 section 10 vectors)', () => {
  const VECTORS: [string, string][] = [
    ['', ''],
    ['f', 'MY======'],
    ['fo', 'MZXQ===='],
    ['foo', 'MZXW6==='],
    ['foob', 'MZXW6YQ='],
    ['fooba', 'MZXW6YTB'],
    ['foobar', 'MZXW6YTBOI======'],
  ];
  it('encodes every vector (trailing padding is optional)', () => {
    for (const [plain, want] of VECTORS)
      expect(base32Encode(Buffer.from(plain)).replace(/=+$/, ''), JSON.stringify(plain)).toBe(
        want.replace(/=+$/, ''),
      );
  });
  it('decodes every vector, with and without padding', () => {
    for (const [plain, enc] of VECTORS) {
      expect(Buffer.from(base32Decode(enc)).toString(), enc).toBe(plain);
      expect(Buffer.from(base32Decode(enc.replace(/=+$/, ''))).toString(), enc).toBe(plain);
    }
  });
  it('round-trips random secrets, and agrees with the reference decoder', () => {
    for (let i = 0; i < 25; i++) {
      const sec = bytes(generateSecret());
      const text = base32Encode(sec);
      expect(text).toMatch(/^[A-Z2-7]+=*$/);
      expect(Buffer.from(base32Decode(text)).equals(sec)).toBe(true);
      expect(b32decode(text).equals(sec)).toBe(true);
    }
  });
  it('refuses characters outside the alphabet (mutation: 0, 1, 8, 9 and lower-case-only garbage)', () => {
    for (const bad of ['MZXW6YT1', 'MZXW6YT0', 'MZXW6YT8', 'MZXW6YT9', 'MZXW6Y!B'])
      expect(() => base32Decode(bad), bad).toThrow();
  });
});
