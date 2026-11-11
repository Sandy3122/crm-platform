// A free code from the API (`call_back`, `billing_contact`, `intake.form:v2`) as words for a person: separators
// become spaces and the first letter is capital, so "Call back". It is a fallback until tenants can name their
// own codes (no definitions API yet): the code itself is never shown with its underscores. Pure, no DOM.
import { i18n } from '@lingui/core';

export function codeLabel(code: string): string {
  const words = code.replace(/[_.:-]+/g, ' ').trim();
  if (!words) return code;
  const locale = i18n.locale || undefined;
  return words.charAt(0).toLocaleUpperCase(locale) + words.slice(1);
}
