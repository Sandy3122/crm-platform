// The console's i18n runtime, the same pattern as apps/web/src/lib/i18n.ts with the console's own locales and catalogues.
// The shared components of apps/web import `@/lib/i18n`; the console's Vite alias sends that import here.
// The chosen language is a device preference, not personal data: it is the only key besides the theme that the console
// keeps in localStorage.
import { i18n } from '@lingui/core';
import { compileIcu } from '@ops/lib/icu';

export const SUPPORTED_LOCALES = ['en', 'ar'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const LOCALE_KEY = 'crm-ops-locale';

const RTL_LOCALES = new Set<string>(['ar']);

export function isRtl(locale: string): boolean {
  return RTL_LOCALES.has(locale);
}

// A production build of @lingui/core has no message compiler, and the console has no build-time compile step, so an ICU
// message ("{seconds} s") would show its braces. The compiler is set here once, for every build: the console's own small
// one (lib/icu.ts), which compiles every console message exactly as @lingui/message-utils does without its 6 kB parser.
i18n.setMessagesCompiler(compileIcu as Parameters<typeof i18n.setMessagesCompiler>[0]);

const isSupported = (v: string | null | undefined): v is SupportedLocale =>
  v != null && (SUPPORTED_LOCALES as readonly string[]).includes(v);

export async function loadCatalog(locale: SupportedLocale): Promise<void> {
  const { messages } = await import(`../locales/${locale}/messages.ts`);
  i18n.load(locale, messages);
  i18n.activate(locale);
  if (typeof document === 'undefined') return;
  document.documentElement.lang = locale;
  document.documentElement.dir = isRtl(locale) ? 'rtl' : 'ltr';
}

export function getDefaultLocale(): SupportedLocale {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(LOCALE_KEY);
  } catch {
    // storage blocked: fall back to the browser language
  }
  if (isSupported(stored)) return stored;
  const nav = navigator.language.split('-')[0];
  return isSupported(nav) ? nav : 'en';
}

/** A person's choice: show it now and remember it on this device. */
export async function setLocale(locale: SupportedLocale): Promise<void> {
  try {
    localStorage.setItem(LOCALE_KEY, locale);
  } catch {
    // no storage: the choice holds until the page is closed
  }
  await loadCatalog(locale);
}

/** main.tsx waits for this before the first render, so no screen draws before a language is active. */
export const ready = loadCatalog(getDefaultLocale());

export { i18n };
