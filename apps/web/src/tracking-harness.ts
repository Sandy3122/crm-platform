// The small fake browser the tracking script's tests run it in (M16-04b, M16-06c), as lead-forms-rules.test.ts runs the copied
// form code. One `Site` is one visitor's browser on one website: its storage, its clock and its cookies are shared by every
// page it opens; `open()` runs public/t/v1.js on one page. Made-up addresses, names and values only. No real browser here
// (Playwright runs at the milestone close).
import { readFileSync } from 'node:fs';

export const SCRIPT = readFileSync(new URL('../public/t/v1.js', import.meta.url), 'utf8');
export const ORIGIN = 'https://crm.example';
export const KEY = 'SITEKEY_TEST_1';
export const STORE = 'crm_tracking';
export const MIN = 60_000;
export const DAY = 86_400_000;

export interface Touch {
  at: string;
  page?: string;
  referrer?: string;
  values?: Record<string, string>;
}
export interface Visit {
  visitor_id?: string;
  first?: Touch;
  latest?: Touch;
  click_ids?: Record<string, string>;
  clicked_at?: string;
}
export interface Tracking {
  version: number;
  getVisit(): Visit | null;
  consent(yes: unknown): void;
  whatsapp(url: string): string;
}
export interface Settings {
  consent: string;
  values: string[];
  clicks: string[];
}
export type Answer = Settings | 'down' | 'hang' | 'bad-json' | number;

export const IMMEDIATE: Settings = {
  consent: 'immediate',
  values: ['utm_source', 'utm_medium', 'utm_campaign'],
  clicks: ['gclid', 'fbclid'],
};
export const WAIT: Settings = { ...IMMEDIATE, consent: 'wait' };
// as the server lists them (keptTrackingNames): the standard names; fbc and fbp are never in `clicks`
export const SERVER: Settings = {
  consent: 'immediate',
  values: ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'],
  clicks: ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid'],
};

export class Site {
  data = new Map<string, string>();
  now = Date.UTC(2026, 11, 1, 10, 0, 0);
  cookies = '';
  blocked = false;
  full = false;
  reads = 0;
  writes = 0;
  removes = 0;
  cookieReads = 0;
  get touched(): number {
    return this.reads + this.writes + this.removes;
  }
}

export interface Page {
  win: { crmTracking?: Tracking; crmTrackingConsent?: boolean };
  sent: { url: string; init: Record<string, unknown> }[];
  tracking: Tracking;
  visit(): Visit | null;
  /** the requests to the tap route */
  taps(): { url: string; init: Record<string, unknown> }[];
  /** how many times the script stopped a click (it must never) */
  stopped(): number;
  /** a person presses a link (an <a data-crm-whatsapp> by default): the address it has afterwards */
  press(href: string, opts?: { marked?: boolean; type?: string }): string;
  /** the stored record, parsed */
  record(): Record<string, unknown> | undefined;
}

export const settle = () => new Promise<void>((r) => setTimeout(r, 0));

/** Opens one page of the website and lets the script's settings request finish. */
export async function open(
  site: Site,
  url: string,
  opts: {
    referrer?: string;
    answer?: Answer;
    consentFlag?: boolean;
    consentOff?: boolean;
    key?: string | null;
    win?: Page['win'];
    wait?: boolean;
    /** the browser has no secure random source */
    noCrypto?: boolean;
    /** what a request to the tap route does instead of answering 204 */
    tapFetch?: 'throws' | 'down' | 'hang';
  } = {},
): Promise<Page> {
  const sent: Page['sent'] = [];
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a: [] | [number | string]) {
      super(a.length > 0 ? (a[0] as number) : site.now);
    }
    static override now() {
      return site.now;
    }
  }
  const storage = {
    getItem: (k: string) => {
      site.reads++;
      if (site.blocked) throw new DOMException('denied', 'SecurityError');
      return site.data.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      site.writes++;
      if (site.blocked || site.full) throw new DOMException('full', 'QuotaExceededError');
      site.data.set(k, v);
    },
    removeItem: (k: string) => {
      site.removes++;
      if (site.blocked) throw new DOMException('denied', 'SecurityError');
      site.data.delete(k);
    },
  };
  const win = (opts.win ?? {}) as Page['win'] & Record<string, unknown>;
  win.crypto = opts.noCrypto ? undefined : globalThis.crypto;
  win.btoa = globalThis.btoa;
  Object.defineProperty(win, 'localStorage', {
    configurable: true,
    get() {
      if (site.blocked) throw new DOMException('denied', 'SecurityError');
      return storage;
    },
  });
  if (opts.consentFlag) win.crmTrackingConsent = true;
  if (opts.consentOff) win.crmTrackingConsent = false;
  const key = opts.key === undefined ? KEY : opts.key;
  let stopped = 0;
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const doc = {
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      listeners[type] = [...(listeners[type] ?? []), fn];
    },
    currentScript: {
      getAttribute: (n: string) => (n === 'data-website' ? key : null),
      src: `${ORIGIN}/t/v1.js`,
    },
    querySelector: () => null,
    referrer: opts.referrer ?? '',
    get cookie() {
      site.cookieReads++;
      return site.cookies;
    },
  };
  const answer = opts.answer ?? IMMEDIATE;
  const fakeFetch = (u: string, init: Record<string, unknown>) => {
    sent.push({ url: u, init });
    if (u.endsWith('/whatsapp-taps')) {
      if (opts.tapFetch === 'throws') throw new TypeError('fetch is not allowed');
      if (opts.tapFetch === 'down') return Promise.reject(new TypeError('network'));
      if (opts.tapFetch === 'hang') return new Promise(() => {});
      return Promise.resolve({ ok: true, status: 204 });
    }
    if (answer === 'down') return Promise.reject(new TypeError('network'));
    if (answer === 'hang') return new Promise(() => {});
    if (typeof answer === 'number') return Promise.resolve({ ok: false, status: answer });
    if (answer === 'bad-json')
      return Promise.resolve({ ok: true, json: () => Promise.reject(new SyntaxError('x')) });
    return Promise.resolve({ ok: true, json: () => Promise.resolve(answer) });
  };
  const loc = new URL(url);
  // the script must never throw into the page, whatever happens inside it
  new Function('window', 'document', 'location', 'fetch', 'Date', SCRIPT)(win, doc, loc, fakeFetch, FakeDate);
  await settle();
  return {
    win,
    sent,
    get tracking() {
      return win.crmTracking as Tracking;
    },
    visit: () => (win.crmTracking as Tracking).getVisit(),
    taps: () => sent.filter((r) => r.url.endsWith('/whatsapp-taps')),
    press: (href, o = {}) => {
      // as a browser: the click goes to the link, whose address is read after the page's listeners ran
      const a = {
        href,
        closest: (sel: string) => (sel === 'a[data-crm-whatsapp]' && o.marked !== false ? a : null),
      };
      const e = { target: a, preventDefault: () => stopped++, stopPropagation: () => stopped++ };
      for (const fn of listeners[o.type ?? 'click'] ?? []) fn(e);
      return a.href;
    },
    stopped: () => stopped,
    record: () => {
      const raw = site.data.get(STORE);
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    },
  };
}
