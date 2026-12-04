import { i18n } from '@lingui/core';

export const SUPPORTED_LOCALES = ['en', 'ar', 'hi'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

const RTL_LOCALES = new Set<string>(['ar']);

export function isRtl(locale: string): boolean {
  return RTL_LOCALES.has(locale);
}

export async function loadCatalog(locale: SupportedLocale): Promise<void> {
  const { messages } = await import(`../locales/${locale}/messages.ts`);
  i18n.load(locale, messages);
  i18n.activate(locale);
  // outside a browser (a unit test of the pure word rules) there is no document to mark, and that is not an error
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
  document.documentElement.dir = isRtl(locale) ? 'rtl' : 'ltr';
}

export function getDefaultLocale(): SupportedLocale {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem('crm-locale');
  } catch {
    // storage blocked or unavailable: fall back to the browser language
  }
  if (stored && SUPPORTED_LOCALES.includes(stored as SupportedLocale)) {
    return stored as SupportedLocale;
  }
  const nav = navigator.language.split('-')[0];
  if (nav && SUPPORTED_LOCALES.includes(nav as SupportedLocale)) {
    return nav as SupportedLocale;
  }
  return 'en';
}

loadCatalog(getDefaultLocale());

export { i18n };
