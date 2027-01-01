// M15-IB (owner, 2027-01-01): the body of a customer's message as it is saved on the staff thread. A website in `site_id` mode
// (PADR-105 decision 4) puts its own visitor id at the start of the WhatsApp text; the inbox reads it from the message as it
// came in (process.ts hands the raw text to the join), and the staff thread keeps the words without it. The id the chat
// matched is still shown on the chat and its lead (decision 7). Only an id at the very start is cut, and only one that a
// website of this business in `site_id` mode would take (its own pattern); our own `Ref: XXXXX-XXXXX` line stays. A body
// that would be left empty stays as it came. Nothing here logs: a body and an id are personal.
import type { TenantTx } from '../db/index.ts';
import { type CompiledSiteIdPattern, isSiteId, SITE_ID_MAX, SITE_ID_MIN } from './site-id-pattern.ts';
import { siteIdWebsites } from './websites.ts';

/** The first word of a text when it could be an id at all: the signs a stored id may have, 6 to 100 of them. */
const LEADING = new RegExp(`^\\s*([A-Za-z0-9._:-]{${SITE_ID_MIN},${SITE_ID_MAX}})(?:\\s+|$)`);

/** The text without a leading id of one of these patterns; the text as it is otherwise. Pure. */
export function withoutLeadingSiteId(patterns: readonly CompiledSiteIdPattern[], text: string): string {
  const m = LEADING.exec(text);
  const word = m?.[1];
  if (!m || !word || !patterns.some((p) => isSiteId(p, word))) return text;
  const rest = text.slice(m[0].length);
  return rest.trim() === '' ? text : rest;
}

/** The body to save: as `withoutLeadingSiteId` with the business's `site_id` websites (one read, only for a body that could start with an id). */
export async function staffBody(tx: TenantTx, body: string | null): Promise<string | null> {
  if (body === null || !LEADING.test(body)) return body;
  const sites = await siteIdWebsites(tx);
  if (sites.length === 0) return body;
  return withoutLeadingSiteId(
    sites.map((s) => s.pattern),
    body,
  );
}
