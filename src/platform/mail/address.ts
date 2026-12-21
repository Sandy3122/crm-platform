// The one plain-address rule of the mail helper (PADR-094): a recipient, a sign-in address and the sender address are ONE
// plain address. A mail library PARSES its address fields, so a comma or semicolon would add recipients, angle brackets or
// a colon a display name or a group, quotes, brackets and parentheses a quoted part or a comment: all refused. No
// whitespace (no header line break) and no control or format character (a NUL a library drops, a right-to-left override
// that disguises an address on screen). Letters outside ASCII stay allowed, as the sign-in always allowed them.
const CONTROL_OR_FORMAT = /[\p{Cc}\p{Cf}]/u;
const PLAIN_ADDRESS = /^[^\s@,;:<>"()[\]\\]{1,64}@[^\s@,;:<>"()[\]\\]+\.[^\s@,;:<>"()[\]\\]{2,}$/;

export function isPlainAddress(value: string): boolean {
  return value.length <= 254 && !CONTROL_OR_FORMAT.test(value) && PLAIN_ADDRESS.test(value);
}
