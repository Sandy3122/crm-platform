// M15-IB (owner, 2027-01-01): the text of a customer's message as it is saved on the staff thread. A website in `site_id` mode
// (PADR-105 decision 4) puts its own visitor id at the start of the WhatsApp text. The inbox first joins the message by the raw
// text (process.ts), then saves the words without the id: only the EXACT id the chat recorded (isolation review, 2027-01-01:
// a loose pattern must never cost a customer's first word), only at the very start, as a whole word, and only for a text
// message. The id stays on the chat and its lead (decision 7); our own `Ref: XXXXX-XXXXX` line stays. A text that would be
// left empty stays as it came. Pure, no read; nothing here logs (a body and an id are personal).

/** The text without `id` at its start (after spaces, followed by a space or the end); the text as it is otherwise. */
export function withoutLeadingId(text: string | null, id: string | undefined): string | null {
  if (text === null || !id) return text;
  const rest = text.trimStart();
  if (!rest.startsWith(id)) return text;
  const after = rest.slice(id.length);
  if (after !== '' && !/^\s/.test(after)) return text; // a whole word only: "v_ab_cd1x" does not start with the id "v_ab_cd1"
  const left = after.trimStart();
  return left === '' ? text : left;
}
