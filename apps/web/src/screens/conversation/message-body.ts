// M15-IB (owner, 2027-01-01): the website's own visitor id that a website in `site_id` mode puts at the start of the customer's
// WhatsApp message (PADR-105 decision 4) is for matching, not for the staff. New messages are saved without it (the inbox
// processor cuts it after reading it); messages saved before that still have it, so it is hidden here too. The id the chat
// matched comes with the thread (`website_match.site_visitor_id`, for the same readers who see the bodies). Pure.

/** The body without that id at its start; the body as it is when it does not start with it or would be left empty. */
export function withoutSiteId(body: string, siteId: string | null | undefined): string {
  if (!siteId) return body;
  const rest = body.trimStart();
  if (!rest.startsWith(siteId)) return body;
  const after = rest.slice(siteId.length);
  if (after !== '' && !/^\s/.test(after)) return body; // only a whole word: "v_ab_cd1x" is not "v_ab_cd1"
  const left = after.trimStart();
  return left === '' ? body : left;
}
