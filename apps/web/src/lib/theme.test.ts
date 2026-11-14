// The light/dark choice: applied to <html>, remembered on the device, safe without storage, follows the OS on 'system'.
// There is no DOM in these tests (like api/clear.test.ts): document, window.localStorage and matchMedia are small fakes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  effectiveTheme,
  getStoredTheme,
  initTheme,
  resetThemeForTests,
  setTheme,
  subscribeTheme,
  THEME_KEY,
} from './theme';

let attr: string | null;
let store: Map<string, string>;
let osDark: boolean;
let osListeners: (() => void)[];
let storageBroken: boolean;
let writes: string[];

beforeEach(() => {
  attr = null;
  store = new Map();
  osDark = false;
  osListeners = [];
  storageBroken = false;
  writes = [];
  resetThemeForTests();
  vi.stubGlobal('document', {
    documentElement: {
      setAttribute: (k: string, v: string) => {
        if (k === 'data-theme') attr = v;
      },
      removeAttribute: (k: string) => {
        if (k === 'data-theme') attr = null;
      },
    },
  });
  const storage = {
    getItem: (k: string) => {
      if (storageBroken) throw new Error('blocked');
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (storageBroken) throw new Error('blocked');
      writes.push(k);
      store.set(k, v);
    },
    removeItem: (k: string) => {
      if (storageBroken) throw new Error('blocked');
      store.delete(k);
    },
  };
  vi.stubGlobal('window', {
    localStorage: storage,
    matchMedia: () => ({
      get matches() {
        return osDark;
      },
      addEventListener: (_: string, fn: () => void) => osListeners.push(fn),
    }),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('theme', () => {
  it('starts as system with no attribute and writes nothing at start-up', () => {
    initTheme();
    expect(getStoredTheme()).toBe('system');
    expect(attr).toBeNull();
    expect(writes).toEqual([]);
  });

  it('applies a saved choice before the first render without writing it again', () => {
    store.set(THEME_KEY, 'dark');
    initTheme();
    expect(attr).toBe('dark');
    expect(getStoredTheme()).toBe('dark');
    expect(writes).toEqual([]);
  });

  it('ignores a saved value it does not know', () => {
    store.set(THEME_KEY, 'purple');
    initTheme();
    expect(getStoredTheme()).toBe('system');
    expect(attr).toBeNull();
  });

  it('light and dark set the attribute and are remembered; system removes both', () => {
    setTheme('light');
    expect([attr, store.get(THEME_KEY)]).toEqual(['light', 'light']);
    setTheme('dark');
    expect([attr, store.get(THEME_KEY)]).toEqual(['dark', 'dark']);
    setTheme('system');
    expect([attr, store.has(THEME_KEY)]).toEqual([null, false]);
  });

  it('effectiveTheme is the choice, or the OS under system', () => {
    osDark = true;
    expect(effectiveTheme()).toBe('dark');
    setTheme('light');
    expect(effectiveTheme()).toBe('light');
    setTheme('system');
    expect(effectiveTheme()).toBe('dark');
    osDark = false;
    expect(effectiveTheme()).toBe('light');
  });

  it('works when storage throws: the choice holds for the session', () => {
    storageBroken = true;
    initTheme();
    expect(getStoredTheme()).toBe('system');
    expect(() => setTheme('dark')).not.toThrow();
    expect(attr).toBe('dark');
    expect(getStoredTheme()).toBe('dark');
    expect(effectiveTheme()).toBe('dark');
  });

  it('works when matchMedia does not exist', () => {
    vi.stubGlobal('window', {
      localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    });
    expect(() => initTheme()).not.toThrow();
    expect(effectiveTheme()).toBe('light');
  });

  it('tells subscribers about a choice, and about the OS changing only under system', () => {
    initTheme();
    const seen = vi.fn();
    const off = subscribeTheme(seen);
    setTheme('dark');
    expect(seen).toHaveBeenCalledTimes(1);
    for (const fn of osListeners) fn(); // the OS changes while the choice is dark: nothing to tell
    expect(seen).toHaveBeenCalledTimes(1);
    setTheme('system');
    expect(seen).toHaveBeenCalledTimes(2);
    for (const fn of osListeners) fn();
    expect(seen).toHaveBeenCalledTimes(3);
    off();
    setTheme('light');
    expect(seen).toHaveBeenCalledTimes(3);
  });
});
