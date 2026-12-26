import { i18n } from '@lingui/core';

/** Translate through the Lingui runtime; the English text is the fallback until the catalogues are filled. */
export const t = (id: string, message: string, values?: Record<string, unknown>): string =>
  i18n._(id, values, { message });
