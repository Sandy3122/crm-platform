// The one place the light/dark choice lives. 'system' follows the operating system (no attribute on <html>, so the
// `prefers-color-scheme` rule in index.css applies); 'light' and 'dark' set `data-theme` on <html>, which overrides it.
// The choice is a device preference, not personal data and not tenant data: it sits in localStorage under
// `crm-theme` (like `crm-locale`), is NOT cleared on logout, tenant switch or lock (api/clear.ts never touches
// localStorage), and the app works without storage: when it is unavailable the choice holds for the session only.
// Reading at start-up never writes; only a user choice (setTheme) writes.

export type Theme = 'light' | 'dark' | 'system';

export const THEME_KEY = 'crm-theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

let current: Theme | null = null;
const listeners = new Set<() => void>();

const isTheme = (v: unknown): v is Theme => v === 'light' || v === 'dark' || v === 'system';

function readStored(): Theme | null {
  try {
    const v = window.localStorage.getItem(THEME_KEY);
    return isTheme(v) ? v : null;
  } catch {
    return null; // storage can throw (blocked, private mode) or be empty
  }
}

function notify(): void {
  for (const l of listeners) l();
}

function apply(theme: Theme): void {
  const html = document.documentElement;
  if (theme === 'system') html.removeAttribute('data-theme');
  else html.setAttribute('data-theme', theme);
}

/** The saved choice, or 'system' when nothing was saved or storage is unavailable. */
export function getStoredTheme(): Theme {
  current ??= readStored() ?? 'system';
  return current;
}

/** What the screen shows now: the choice itself, or for 'system' what the operating system asks for. */
export function effectiveTheme(): 'light' | 'dark' {
  const theme = getStoredTheme();
  if (theme !== 'system') return theme;
  const dark = typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches;
  return dark ? 'dark' : 'light';
}

/** A user choice: show it now and remember it on this device. */
export function setTheme(theme: Theme): void {
  current = theme;
  apply(theme);
  try {
    if (theme === 'system') window.localStorage.removeItem(THEME_KEY);
    else window.localStorage.setItem(THEME_KEY, theme);
  } catch {
    // no storage: the choice still holds until the page is closed
  }
  notify();
}

/** Subscribe to changes (for useSyncExternalStore): a choice made anywhere, or the OS changing under 'system'. */
export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Before the first render (main.tsx): show the saved choice, and follow the OS while the choice is 'system'. */
export function initTheme(): void {
  apply(getStoredTheme());
  if (typeof window.matchMedia !== 'function') return;
  // the CSS already follows the OS; this tells screens that read effectiveTheme()
  window.matchMedia(DARK_QUERY).addEventListener('change', () => {
    if (getStoredTheme() === 'system') notify();
  });
}

/** Test seam: forget the in-memory choice. */
export function resetThemeForTests(): void {
  current = null;
  listeners.clear();
}
