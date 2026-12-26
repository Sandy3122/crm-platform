import { i18n } from '@lingui/core';

/** Translate through the Lingui runtime; the English text is the fallback until the catalogues are filled. */
export const t = (id: string, message: string, values?: Record<string, unknown>): string =>
  i18n._(id, values, { message });

/**
 * A value set inside a translated sentence, isolated from the sentence's direction (FSI ... PDI, the text form of <bdi>):
 * a plan code, a date or an id keeps its own order in a right-to-left sentence.
 */
export const isolate = (value: string | number): string => `\u2068${value}\u2069`;
