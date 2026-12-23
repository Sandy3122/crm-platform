// The id a caller sees for a phone or e-mail of a Contact (M12-27). The point itself belongs to the clinic: two Contacts with
// one number share it, and its id (a uuidv7) holds the time the clinic first saw that number. So an answer never carries the
// point's own id. It carries a uuid (version 8) made from the Contact's id and the point's id: the same for the same Contact and
// point, different for every Contact, with no time in it. The point id has random bits of its own, and nothing secret is
// needed only because real point ids never reach a limited caller (an answer carries this id, never the real one). A later
// route that shows real point ids needs a keyed HMAC here instead of a plain hash.
// Nothing takes this id as input; the full export keeps the real ids.
import { createHash } from 'node:crypto';

export function pointAnswerId(contactId: string, pointId: string): string {
  const b = createHash('sha256').update(`contact-point:${contactId}:${pointId}`).digest().subarray(0, 16);
  b[6] = ((b[6] as number) & 0x0f) | 0x80;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
