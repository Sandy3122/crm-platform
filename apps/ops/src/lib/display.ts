// The two display choices of the console: theme (the staff UI's own theme store, key `crm-theme`) and language
// (`crm-ops-locale`). Both are device preferences, the only things the console keeps in browser storage.

import { i18n, type SupportedLocale } from '@ops/lib/i18n';
import { useSyncExternalStore } from 'react';

const subscribeLocale = (l: () => void) => i18n.on('change', l);
export function useLocale(): SupportedLocale {
  return useSyncExternalStore(subscribeLocale, () => (i18n.locale === 'ar' ? 'ar' : 'en'));
}
