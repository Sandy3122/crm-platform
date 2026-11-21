// The platform's opt-out and opt-in keywords for inbound messages (PADR-048: "an opt-out keyword or request stops
// marketing at once"; M4-05). The decision gives no list, so this is the common WhatsApp and SMS set. This is the ONE
// place the words live (a repository-rule test checks it).
//
// A keyword counts only when it is the whole message: trimmed and case folded, nothing else around it. A sentence that
// contains a keyword ("please stop calling") is a message for staff, not a keyword. Which way a word errs: an opt-out
// only stops marketing, never a transactional message, so a false opt-out is the safe mistake. `cancel` and `end` are
// NOT on the list on purpose: in a clinic they are the ordinary answer to "reply CANCEL to cancel your appointment".

export type Keyword = 'opt_out' | 'opt_in';

const OPT_OUT: ReadonlySet<string> = new Set(['stop', 'stopall', 'unsubscribe', 'quit']);
const OPT_IN: ReadonlySet<string> = new Set(['start', 'unstop', 'subscribe']);

/** The keyword a whole message is, or undefined. Locale-independent case folding, so a Turkish locale reads it alike. */
export function keywordOf(text: string | undefined): Keyword | undefined {
  if (text === undefined) return undefined;
  // whole message only, but ordinary punctuation around it does not change what was said ("STOP!", "Stop.")
  const word = text
    .trim()
    .replace(/^[\s.!?,;:'"“”‘’¡¿-]+|[\s.!?,;:'"“”‘’¡¿-]+$/g, '')
    .toLowerCase();
  if (OPT_OUT.has(word)) return 'opt_out';
  if (OPT_IN.has(word)) return 'opt_in';
  return undefined;
}
