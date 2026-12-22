// Encryption at rest of the files helper (M11-10, PADR-030/058). AES-256-GCM, one stream per object:
//
//   version (1 byte, 0x01) | key id (1 byte) | IV (12 random bytes, fresh per object) | ciphertext | GCM tag (16 bytes)
//
// The additional authenticated data is the version, the key id, the tenant id and the key, so a stored object copied to
// another tenant's folder, or moved to another key of the same tenant, or given another header, fails the tag check
// instead of decrypting. The key id names which configured key sealed the object: today there is one (id 1); a key
// rotation adds a key ring looked up by this byte, so old objects stay readable while new ones use the new key.
// Decryption never releases plaintext before the tag has been verified: `open` decrypts into memory chunks and only
// returns them after `final()` succeeded (on failure the chunks are zero-filled and dropped). Holding one object's
// plaintext in memory is the chosen trade-off (plan option "buffer"); a verified-temp-file path is the later step if a
// measured export ever outgrows it.
import { createCipheriv, createDecipheriv, type DecipherGCM, randomBytes } from 'node:crypto';
import { asFilesError, FilesError } from './errors.ts';

const VERSION = 0x01;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEAD_BYTES = 2 + IV_BYTES;
/** the id of the one configured key; a rotation gives the next key the next id */
export const CURRENT_KEY_ID = 0x01;
const ALGORITHM = 'aes-256-gcm';

function aad(keyId: number, tenantId: string, key: string): Buffer {
  return Buffer.concat([
    Buffer.from('crm.files\0', 'utf8'),
    Buffer.from([VERSION, keyId]),
    Buffer.from(`\0${tenantId}\0${key}`, 'utf8'),
  ]);
}

function checkKey(encryptionKey: Buffer): void {
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32)
    throw new Error('the files encryption key must be exactly 32 bytes');
}

/** Encrypts a stream of plaintext chunks into the stored format (header, ciphertext chunks, tag). */
export async function* seal(
  encryptionKey: Buffer,
  tenantId: string,
  key: string,
  plaintext: AsyncIterable<Uint8Array | string>,
): AsyncGenerator<Buffer> {
  checkKey(encryptionKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, encryptionKey, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(CURRENT_KEY_ID, tenantId, key));
  yield Buffer.concat([Buffer.from([VERSION, CURRENT_KEY_ID]), iv]);
  for await (const chunk of plaintext) {
    const out = cipher.update(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    if (out.length > 0) yield out;
  }
  const last = cipher.final();
  if (last.length > 0) yield last;
  yield cipher.getAuthTag();
}

function integrityFailure(chunks: Buffer[]): FilesError {
  for (const c of chunks) c.fill(0);
  chunks.length = 0;
  return new FilesError('integrity');
}

/**
 * Decrypts a stored object. Returns the plaintext only after the tag verified; a wrong version, a short file, a changed
 * byte, a different tenant or a different key all end in FilesError('integrity') with no plaintext released.
 */
export async function open(
  encryptionKey: Buffer,
  tenantId: string,
  key: string,
  stored: AsyncIterable<Buffer>,
): Promise<Buffer> {
  checkKey(encryptionKey);
  const plain: Buffer[] = [];
  let decipher: DecipherGCM | undefined;
  // the last TAG_BYTES seen so far are held back: they may be the tag
  let pending: Buffer = Buffer.alloc(0);
  // true while a crypto call runs, so a thrown error is told apart from a read error of the storage
  let decrypting = false;
  try {
    for await (const chunk of stored) {
      let buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      if (!decipher) {
        if (buf.length < HEAD_BYTES) {
          pending = buf;
          continue;
        }
        if (buf[0] !== VERSION || buf[1] !== CURRENT_KEY_ID) throw integrityFailure(plain);
        decrypting = true;
        decipher = createDecipheriv(ALGORITHM, encryptionKey, buf.subarray(2, HEAD_BYTES), {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(aad(CURRENT_KEY_ID, tenantId, key));
        decrypting = false;
        buf = buf.subarray(HEAD_BYTES);
      }
      if (buf.length > TAG_BYTES) {
        decrypting = true;
        plain.push(decipher.update(buf.subarray(0, buf.length - TAG_BYTES)));
        decrypting = false;
        pending = Buffer.from(buf.subarray(buf.length - TAG_BYTES));
      } else {
        pending = buf;
      }
    }
    if (!decipher || pending.length !== TAG_BYTES) throw integrityFailure(plain);
    decrypting = true;
    decipher.setAuthTag(pending);
    plain.push(decipher.final());
  } catch (e) {
    // a failed tag check or malformed input becomes 'integrity'; a read failure stays a FilesError (not_found, or
    // 'storage' with only its error code). Never the cause. Either way the plaintext decrypted so far is wiped.
    const failure = decrypting && !(e instanceof FilesError) ? new FilesError('integrity') : asFilesError(e);
    integrityFailure(plain);
    throw failure;
  }
  return Buffer.concat(plain);
}
