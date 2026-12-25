// Which field names of an incoming webhook delivery hold a person's data themselves (M16-05; privacy review of part 05a): a name
// that looks like an e-mail address or a phone number (7 to 15 digits) is never kept as a test's field name and never shown in the
// settings; staff can type such a path by hand. Pure, no input is logged.
// a name that holds a person's address or number is never kept as a field name (privacy review of 05a)
// the classes do not overlap with their separators (`@`, `.`), so the pattern cannot backtrack without end
const EMAIL_LIKE = /[^\s@\\]+@[^\s@\\.]+\.[^\s@\\]{2,}/;
const PHONE_LIKE = /^\+?[\d\s().-]{7,}$/;
/** Whether a field path holds a name that looks like an e-mail address or a phone number (7 to 15 digits): never kept or shown. */
export function looksPersonal(path: string): boolean {
  if (path.includes('@') && EMAIL_LIKE.test(path)) return true;
  for (const step of path.replace(/\\(.)/g, '$1').split(/[.[\]=]/)) {
    const digits = step.replace(/\D/g, '').length;
    if (PHONE_LIKE.test(step.trim()) && digits >= 7 && digits <= 15) return true;
  }
  return false;
}
