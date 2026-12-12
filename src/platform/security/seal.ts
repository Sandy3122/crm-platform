// The one AES-256-GCM seal/open helper (PADR-041): every value the platform stores encrypted goes through it, each
// kind of value under its OWN 32-byte key (the sign-in address under the identity key, a TOTP secret under the second-
// factor key). Layout: 12-byte random IV | 16-byte tag | ciphertext. Optional additional authenticated data (AAD) binds
// a ciphertext to its row: sealed with a credential's id, it does not open under any other id, so bytes copied into
// another row are refused. A failed open throws without saying why; callers never log the bytes or the plaintext.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

export function seal(key: Buffer, plaintext: Buffer | string, aad?: Buffer | string): Buffer {
  if (key.length !== 32) throw new RangeError('the seal key must be 32 bytes');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([
    cipher.update(typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

/** Opens what `seal` made with the same key and AAD; throws on any other key, AAD or a changed byte. */
export function open(key: Buffer, sealed: Uint8Array, aad?: Buffer | string): Buffer {
  const bytes = Buffer.from(sealed);
  if (bytes.length < IV_BYTES + TAG_BYTES) throw new Error('sealed value too short');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES));
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}
