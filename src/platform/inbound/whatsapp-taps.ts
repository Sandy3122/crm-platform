// The code of a tap on a business's WhatsApp button (M16-06; PADR-101 amendment). The tracking script on the business's page
// makes a random code in the browser (10 signs of the 32 without I, L, O and U, shown as `XXXXX-XXXXX`), puts it in the WhatsApp
// message as its last line, and sends the code with the visit to the public tap route. We keep only the SHA-256 of the code, with
// the cleaned visit, in inbound.whatsapp_tap for at most 7 days (an unused one is deleted by tap-purge.ts).
//
// The message that carries the code takes its row at once (`takeWhatsappTap`, a `delete ... returning`): two messages with one
// code at the same time give the visit to one of them, and a used code leaves nothing behind. Another business's code is not
// found (row level security: the message's own tenant), an expired, invented or used one is not either; none of these is told
// to the sender, logged or counted by value.
// Nothing here logs. A code, its hash and a visit are never in a log, a metric, an error, an audit row, a work item, the change
// feed, an event or an address.
import { createHash } from 'node:crypto';
import { sql, type TenantTx } from '../db/index.ts';

/** How long an unused code waits for its message. */
export const WHATSAPP_TAP_TTL_MS = 7 * 86_400_000;
/** How many codes one message may try: a longer list in a text is a guess, not a tap. */
export const TAP_CODES_PER_MESSAGE = 3;
/** The signs of a code (Crockford's base 32: no I, L, O or U), in upper case. */
const SIGN = '[0-9A-HJKMNP-TV-Z]';
const CODE = new RegExp(`^${SIGN}{5}-?${SIGN}{5}$`, 'i');
/** A code anywhere in a text, with its dash, not inside a longer word or number. */
const IN_TEXT = new RegExp(`(?<![0-9A-Za-z])(${SIGN}{5})-(${SIGN}{5})(?![0-9A-Za-z])`, 'gi');

/** The code as it is hashed: upper case, as it is shown (`XXXXX-XXXXX`); undefined when it is no code. */
export function normalTapCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 11 || !CODE.test(raw)) return undefined;
  const plain = raw.replace('-', '').toUpperCase();
  return `${plain.slice(0, 5)}-${plain.slice(5)}`;
}

/** The SHA-256 of a normal code (32 bytes): the only form a code is ever stored in. */
export const tapCodeHash = (normal: string): Buffer => createHash('sha256').update(normal, 'utf8').digest();

/** The codes in a message's text (case ignored), in their normal form, each once, at most three. Never throws. */
export function tapCodesIn(text: string | null | undefined): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const out: string[] = [];
  for (const m of text.matchAll(IN_TEXT)) {
    const code = `${m[1]}-${m[2]}`.toUpperCase();
    if (!out.includes(code)) out.push(code);
    if (out.length >= TAP_CODES_PER_MESSAGE) break;
  }
  return out;
}

/**
 * Stores a tap: the hash, the website and the cleaned visit, for 7 days from `now`. A code that is there already stays as it
 * is (`on conflict do nothing`): nobody can replace another visitor's visit. True when a row was written.
 */
export async function storeWhatsappTap(
  tx: TenantTx,
  t: { websiteId: string; codeHash: Buffer; visit: object; now: Date },
): Promise<boolean> {
  const r = await tx.db
    .insertInto('inbound.whatsapp_tap')
    .values({
      code_hash: t.codeHash,
      website_id: t.websiteId,
      visit: JSON.stringify(t.visit),
      created_at: t.now,
      expires_at: new Date(t.now.getTime() + WHATSAPP_TAP_TTL_MS),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'code_hash']).doNothing())
    .returning('website_id')
    .executeTakeFirst();
  return r !== undefined;
}

/** How many codes of a website wait for their message (expired ones not yet deleted included). */
export async function waitingTaps(tx: TenantTx, websiteId: string): Promise<number> {
  const r = await tx.db
    .selectFrom('inbound.whatsapp_tap')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('website_id', '=', websiteId)
    .executeTakeFirst();
  return Number(r?.n ?? 0);
}

export interface TakenTap {
  readonly websiteId: string;
  /** the code in its normal form (`XXXXX-XXXXX`), written on the chat as its reference (M15-S7); never logged */
  readonly code: string;
  /** the visit as it was stored (cleaned when it was stored; the caller cleans it again) */
  readonly visit: unknown;
}

/**
 * Takes the tap of the first code in the text that names one still waiting when the message was SENT (so a message held in
 * maintenance still joins while the row exists). The row is deleted in the caller's transaction: exactly one message takes it.
 * Undefined: no code, or none that is known, in time and of this business.
 */
export async function takeWhatsappTap(
  tx: TenantTx,
  text: string | null | undefined,
  sentAt: Date,
): Promise<TakenTap | undefined> {
  for (const code of tapCodesIn(text)) {
    const r = await sql<{ website_id: string; visit: unknown }>`
      delete from inbound.whatsapp_tap
       where code_hash = ${tapCodeHash(code)} and expires_at > ${sentAt}
      returning website_id, visit`.execute(tx.db);
    const row = r.rows[0];
    if (row) return { websiteId: row.website_id, code, visit: row.visit };
  }
  return undefined;
}
