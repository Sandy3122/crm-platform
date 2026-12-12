// The TOTP verifier (M10-04, PADR-091 point 3): protocol code on node:crypto, not hand-written cryptography. The HMAC
// comes from node:crypto; this file does only RFC 4226 dynamic truncation, RFC 6238 time stepping and RFC 4648 Base32
// (for the otpauth:// secret an authenticator app scans). Proven against the RFC 6238 Appendix B vectors
// (test/totp.test.ts). Fixed for stored credentials: SHA-1, 6 digits, 30-second steps, a window of +-1 step, 20-byte
// secrets, one-time acceptance (a code is accepted only for a step after the last accepted one). Nothing here logs,
// stores or throws a secret or a code.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_SECRET_BYTES = 20;
/** steps either side of now that are still accepted (clock drift between the server and the phone) */
export const TOTP_WINDOW_STEPS = 1;

export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

/** A new secret: 20 bytes from the CSPRNG (RFC 4226 section 4 recommends 160 bits). */
export function generateSecret(): Buffer {
  return randomBytes(TOTP_SECRET_BYTES);
}

/** The step index of a time (RFC 6238: T0 = 0, X = 30 s). */
export function stepAt(now: Date, periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(now.getTime() / 1000 / periodSeconds);
}

/** RFC 4226 HOTP for one counter value, with dynamic truncation; the code keeps its leading zeros. */
export function totpCode(
  secret: Uint8Array,
  stepIndex: number,
  digits = TOTP_DIGITS,
  algorithm: TotpAlgorithm = 'sha1',
): string {
  if (!Number.isSafeInteger(stepIndex) || stepIndex < 0)
    throw new RangeError('step must be a whole number >= 0');
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new RangeError('digits must be 6 to 8');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(stepIndex));
  const h = createHmac(algorithm, secret).update(counter).digest();
  const offset = (h[h.length - 1] as number) & 0x0f;
  const binary =
    (((h[offset] as number) & 0x7f) << 24) |
    ((h[offset + 1] as number) << 16) |
    ((h[offset + 2] as number) << 8) |
    (h[offset + 3] as number);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/**
 * Checks a code against the steps now-1, now and now+1 and answers the step it matched, or null. A step at or below
 * `lastAcceptedStep` is refused (one-time acceptance, RFC 6238 section 5.2): the caller stores the answered step with
 * an update guarded by `last_accepted_step < step`, so two requests with one code cannot both win. Anything that is
 * not exactly `digits` ASCII digits is refused without throwing. Every candidate is compared in constant time.
 */
export function verifyCode(
  secret: Uint8Array,
  code: string,
  lastAcceptedStep: number,
  now: Date,
  opts: { digits?: number; periodSeconds?: number; algorithm?: TotpAlgorithm } = {},
): number | null {
  const digits = opts.digits ?? TOTP_DIGITS;
  if (typeof code !== 'string' || code.length !== digits || !/^[0-9]+$/.test(code)) return null;
  const current = stepAt(now, opts.periodSeconds ?? TOTP_PERIOD_SECONDS);
  const supplied = Buffer.from(code, 'utf8');
  let matched: number | null = null;
  for (let step = current - TOTP_WINDOW_STEPS; step <= current + TOTP_WINDOW_STEPS; step++) {
    if (step < 0) continue;
    const expected = Buffer.from(totpCode(secret, step, digits, opts.algorithm ?? 'sha1'), 'utf8');
    // every step is computed and compared, so the time taken does not tell which step matched
    const equal = timingSafeEqual(supplied, expected);
    if (equal && step > lastAcceptedStep && matched === null) matched = step;
  }
  return matched;
}

// ---------- Base32 (RFC 4648 section 6) ----------

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Base32 without padding (the form an otpauth:// URI carries). */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Base32 decoding; trailing padding is optional; any character outside the alphabet throws. */
export function base32Decode(text: string): Buffer {
  const body = text.replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of body) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new RangeError('not a Base32 string');
    value = ((value << 5) | index) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
