// M16-04b: the tracking script (public/t/v1.js) run against a small fake browser, as lead-forms-rules.test.ts runs the
// copied form code. One `Site` is one visitor's browser on one website: its storage, its clock and its cookies are shared by
// every page it opens; `open()` runs the script on one page. Made-up addresses, names and values only. No real browser here
// (Playwright runs at the milestone close).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const SCRIPT = readFileSync(new URL('../public/t/v1.js', import.meta.url), 'utf8');
const ORIGIN = 'https://crm.example';
const KEY = 'SITEKEY_TEST_1';
const STORE = 'crm_tracking';
const MIN = 60_000;
const DAY = 86_400_000;

interface Touch {
  at: string;
  page?: string;
  referrer?: string;
  values?: Record<string, string>;
}
interface Visit {
  visitor_id?: string;
  first?: Touch;
  latest?: Touch;
  click_ids?: Record<string, string>;
  clicked_at?: string;
}
interface Tracking {
  version: number;
  getVisit(): Visit | null;
  consent(yes: unknown): void;
}
interface Settings {
  consent: string;
  values: string[];
  clicks: string[];
}
type Answer = Settings | 'down' | 'hang' | 'bad-json' | number;

const IMMEDIATE: Settings = {
  consent: 'immediate',
  values: ['utm_source', 'utm_medium', 'utm_campaign'],
  clicks: ['gclid', 'fbclid'],
};
const WAIT: Settings = { ...IMMEDIATE, consent: 'wait' };
// as the server lists them (keptTrackingNames): the standard names; fbc and fbp are never in `clicks`
const SERVER: Settings = {
  consent: 'immediate',
  values: ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'],
  clicks: ['gclid', 'gbraid', 'wbraid', 'fbclid', 'msclkid'],
};

class Site {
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

interface Page {
  win: { crmTracking?: Tracking; crmTrackingConsent?: boolean };
  sent: { url: string; init: Record<string, unknown> }[];
  tracking: Tracking;
  visit(): Visit | null;
  /** the stored record, parsed */
  record(): Record<string, unknown> | undefined;
}

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

/** Opens one page of the website and lets the script's settings request finish. */
async function open(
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
  win.crypto = globalThis.crypto;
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
  const doc = {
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
    record: () => {
      const raw = site.data.get(STORE);
      return raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    },
  };
}

describe('one visitor, two pages of one website', () => {
  it('keeps the first page’s campaign values and click id for a form sent from the second page', async () => {
    const site = new Site();
    const p1 = await open(
      site,
      'https://shop.example/landing?utm_source=google&utm_medium=cpc&gclid=G1AbC&secret=zzz#top',
      {
        referrer: 'https://www.search.example/results?q=made-up',
      },
    );
    const id = p1.visit()?.visitor_id;
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    site.now += 5 * MIN;
    const p2 = await open(site, 'https://shop.example/contact', {
      referrer: 'https://shop.example/landing?utm_source=google',
    });
    const v = p2.visit();
    expect(v?.visitor_id).toBe(id);
    expect(v?.first?.values).toEqual({ utm_source: 'google', utm_medium: 'cpc' });
    expect(v?.latest?.values).toEqual({ utm_source: 'google', utm_medium: 'cpc' }); // a visit inside the site does not replace it
    expect(v?.click_ids).toEqual({ gclid: 'G1AbC' }); // exactly as it came
    expect(v?.clicked_at).toBe(new Date(Date.UTC(2026, 11, 1, 10)).toISOString());
    expect(v?.first?.page).toBe('https://shop.example/landing');
    expect(v?.first?.referrer).toBe('https://www.search.example/results');
    // a name the business does not keep, and every query and fragment, never reach the record
    const stored = JSON.stringify(v) + (site.data.get(STORE) ?? '');
    expect(stored).not.toMatch(/secret|zzz|made-up|#top|\?/);
  });

  it('keeps the first visit and replaces the latest; a new click id replaces all older ones', async () => {
    const site = new Site();
    await open(site, 'https://shop.example/a?utm_source=google&gclid=G1');
    site.now += 2 * DAY;
    const p2 = await open(site, 'https://shop.example/b?utm_source=newsletter&utm_campaign=spring&gclid=G2');
    let v = p2.visit();
    expect(v?.first?.values).toEqual({ utm_source: 'google' });
    expect(v?.latest?.values).toEqual({ utm_source: 'newsletter', utm_campaign: 'spring' });
    expect(v?.click_ids).toEqual({ gclid: 'G2' });
    site.now += DAY;
    const p3 = await open(site, 'https://shop.example/c?fbclid=F1');
    v = p3.visit();
    expect(v?.click_ids).toEqual({ fbclid: 'F1' }); // one click time: the older gclid goes
    expect(v?.first?.values).toEqual({ utm_source: 'google' });
  });

  it('a link without campaign values stores no empty value, and the visit still exists', async () => {
    const site = new Site();
    const p = await open(site, 'https://shop.example/a?utm_source=&utm_medium=%20%20&utm_campaign=&gclid=');
    const v = p.visit();
    expect(v?.first).toEqual({ at: expect.any(String), page: 'https://shop.example/a' });
    expect(v?.click_ids).toBeUndefined();
    expect(site.data.get(STORE)).not.toMatch(/""|"v":\{\}|"c":\{\}/);
    site.now += MIN;
    const p2 = await open(site, 'https://shop.example/b?utm_source=real');
    expect(p2.visit()?.latest?.values).toEqual({ utm_source: 'real' });
    expect(p2.visit()?.first?.values).toBeUndefined();
  });

  it('drops a name the business stopped keeping, and never makes a value of a name like __proto__', async () => {
    const site = new Site();
    await open(site, 'https://shop.example/a?utm_source=g&utm_medium=cpc&__proto__=x&constructor=y');
    const p2 = await open(site, 'https://shop.example/b', {
      answer: { consent: 'immediate', values: ['utm_source', '__proto__'], clicks: [] },
    });
    const v = p2.visit();
    expect(v?.first?.values).toEqual({ utm_source: 'g' });
    expect(Object.keys(v ?? {})).not.toContain('__proto__');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('a visit that comes back', () => {
  it('replaces the latest after a quiet half hour only when it comes from another website', async () => {
    const site = new Site();
    await open(site, 'https://shop.example/a?utm_source=google');
    site.now += 10 * MIN; // a return from a payment page inside the half hour
    let p = await open(site, 'https://shop.example/b', { referrer: 'https://pay.example/done' });
    expect(p.visit()?.latest?.values).toEqual({ utm_source: 'google' });
    site.now += 50 * MIN;
    p = await open(site, 'https://shop.example/c', { referrer: 'https://pay.example/done' });
    expect(p.visit()?.latest?.page).toBe('https://shop.example/c');
    expect(p.visit()?.latest?.values).toBeUndefined();
    expect(p.visit()?.first?.values).toEqual({ utm_source: 'google' });
    site.now += 3 * 60 * MIN; // a visit from inside the site, or a direct visit, never replaces it
    p = await open(site, 'https://shop.example/d', { referrer: 'https://www.shop.example/c' });
    p = await open(site, 'https://shop.example/e');
    expect(p.visit()?.latest?.page).toBe('https://shop.example/c');
  });

  it('forgets after 90 days without a visit, and 13 months after the first at the latest; click ids after 90 days', async () => {
    const site = new Site();
    const p1 = await open(site, 'https://shop.example/a?utm_source=google&gclid=G1');
    const id = p1.visit()?.visitor_id;
    site.now += 60 * DAY;
    let p = await open(site, 'https://shop.example/b');
    expect(p.visit()?.visitor_id).toBe(id);
    expect(p.visit()?.click_ids).toEqual({ gclid: 'G1' });
    site.now += 40 * DAY; // 100 days after the click, 40 after the last page
    p = await open(site, 'https://shop.example/c');
    expect(p.visit()?.visitor_id).toBe(id);
    expect(p.visit()?.click_ids).toBeUndefined();
    expect(p.visit()?.first?.values).toEqual({ utm_source: 'google' });
    for (let i = 0; i < 6; i++) {
      site.now += 60 * DAY; // always seen within 90 days, but the first visit is now more than 13 months old
      p = await open(site, 'https://shop.example/d');
    }
    expect(p.visit()?.visitor_id).not.toBe(id);
    expect(p.visit()?.first?.values).toBeUndefined();
    const p2 = await open(site, 'https://shop.example/e');
    site.now += 91 * DAY;
    p = await open(site, 'https://shop.example/f');
    expect(p.visit()?.visitor_id).not.toBe(p2.visit()?.visitor_id);
  });

  it('the Meta cookies follow a kept fbclid in the visit, and _fbc only when it ends with that click id', async () => {
    const site = new Site();
    site.cookies = '_ga=made-up; _fbc=fb.1.1700000000000.ABC123; _fbp=fb.1.1700000000000.1234567890';
    let p = await open(site, 'https://shop.example/a?fbclid=ABC123', { answer: SERVER });
    expect(p.visit()?.click_ids).toEqual({
      fbclid: 'ABC123',
      fbc: 'fb.1.1700000000000.ABC123',
      fbp: 'fb.1.1700000000000.1234567890',
    });
    site.cookies = '_fbc=fb.1.1700000000000.OTHER';
    p = await open(site, 'https://shop.example/b', { answer: SERVER });
    expect(p.visit()?.click_ids).toEqual({ fbclid: 'ABC123' });
    // no Facebook click: the cookies are not even read
    const plain = new Site();
    plain.cookies = site.cookies;
    p = await open(plain, 'https://shop.example/a?gclid=G1', { answer: SERVER });
    p.visit();
    expect(plain.cookieReads).toBe(0);
  });

  it('leaves out a page address or referrer longer than 500 characters, never cuts one', async () => {
    const long = (n: number) => `https://shop.example/${'a'.repeat(n - 'https://shop.example/'.length)}`;
    const p = await open(new Site(), `${long(501)}?utm_source=g`, { referrer: `${long(500)}?x=1` });
    expect(p.visit()?.first?.page).toBeUndefined();
    expect(p.visit()?.first?.referrer).toBe(long(500));
    expect(p.visit()?.first?.values).toEqual({ utm_source: 'g' });
  });

  it('leaves a visit over 8 KiB out whole', async () => {
    const names = Array.from({ length: 50 }, (_, i) => `utm_x${i}`);
    const query = names.map((n) => `${n}=${'v'.repeat(500)}`).join('&');
    const p = await open(new Site(), `https://shop.example/a?${query}`, {
      answer: { consent: 'immediate', values: names, clicks: [] },
    });
    expect(p.visit()).toBeNull();
  });
});

describe('waiting for consent', () => {
  it('stores nothing before the consent call, then keeps this page’s visit', async () => {
    const site = new Site();
    const p = await open(site, 'https://shop.example/a?utm_source=google&gclid=G1', { answer: WAIT });
    expect(p.visit()).toBeNull();
    expect(site.touched).toBe(0);
    expect(site.cookieReads).toBe(0);
    p.tracking.consent(true);
    expect(p.visit()?.first?.values).toEqual({ utm_source: 'google' });
    expect(p.visit()?.click_ids).toEqual({ gclid: 'G1' });
    expect(p.record()?.k).toBe(1);
    // the choice is made again on every page: a returning visitor is not tracked until the page says so
    const p2 = await open(site, 'https://shop.example/b', { answer: WAIT });
    expect(p2.visit()).toBeNull();
    const writes = site.writes;
    p2.tracking.consent(true);
    expect(site.writes).toBeGreaterThan(writes);
    expect(p2.visit()?.first?.values).toEqual({ utm_source: 'google' });
  });

  it('takes a consent call made before the settings arrived, or the flag set before the script loaded', async () => {
    const site = new Site();
    const p = await open(site, 'https://shop.example/a?utm_source=google', { answer: 'hang' });
    p.tracking.consent(true);
    expect(site.writes).toBe(0);
    const flagged = await open(new Site(), 'https://shop.example/a?utm_source=google', {
      answer: WAIT,
      consentFlag: true,
    });
    expect(flagged.visit()?.latest?.values).toEqual({ utm_source: 'google' });
  });

  it('consent(false) deletes the record and stops on that page; other values are ignored', async () => {
    const site = new Site();
    const p = await open(site, 'https://shop.example/a?utm_source=google', {
      answer: WAIT,
      consentFlag: true,
    });
    expect(site.data.size).toBe(1);
    p.tracking.consent('yes');
    p.tracking.consent(false);
    expect(site.data.size).toBe(0);
    expect(p.visit()).toBeNull();
    const writes = site.writes;
    const p2 = await open(site, 'https://shop.example/b', { answer: WAIT });
    expect(p2.visit()).toBeNull();
    expect(site.writes).toBe(writes);
  });

  it('without consent it neither reads nor writes storage; at the consent call a record from before waiting goes', async () => {
    const site = new Site();
    const first = await open(site, 'https://shop.example/a?utm_source=google');
    const id = first.visit()?.visitor_id;
    site.reads = 0;
    site.writes = 0;
    site.removes = 0;
    const p = await open(site, 'https://shop.example/b', { answer: WAIT });
    expect(site.touched).toBe(0);
    expect(p.visit()).toBeNull();
    p.tracking.consent(true);
    expect(p.visit()?.visitor_id).not.toBe(id);
    expect(p.visit()?.first?.values).toBeUndefined();
    expect(p.record()?.k).toBe(1);
  });

  it('a record that ran out is made smaller at once, also on a page that waits for the consent call', async () => {
    const site = new Site();
    const first = await open(site, 'https://shop.example/a?utm_source=google&gclid=G1', {
      consentFlag: true,
    });
    expect(first.record()?.c).toEqual({ gclid: 'G1' });
    site.now += 60 * DAY;
    await open(site, 'https://shop.example/mid');
    site.now += 40 * DAY; // 100 days after the click, 40 after the last page
    const writes = site.writes;
    const p = await open(site, 'https://shop.example/b', { answer: WAIT });
    expect(site.writes).toBe(writes);
    expect(p.visit()).toBeNull();
    p.tracking.consent(true);
    expect(p.record()?.c).toBeUndefined();
    expect(p.visit()?.click_ids).toBeUndefined();
    expect(p.visit()?.first?.values).toEqual({ utm_source: 'google' });
  });

  it('window.crmTrackingConsent = false at start-up is consent(false): the record goes and nothing is stored', async () => {
    const site = new Site();
    await open(site, 'https://shop.example/a?utm_source=google');
    expect(site.data.size).toBe(1);
    const writes = site.writes;
    const p = await open(site, 'https://shop.example/b?utm_source=other', { consentOff: true });
    expect(site.data.size).toBe(0);
    expect(site.writes).toBe(writes);
    expect(p.visit()).toBeNull();
    p.tracking.consent(true); // the visitor changes their mind on this page
    expect(p.visit()?.first?.values).toEqual({ utm_source: 'other' });
  });
});

describe('what goes wrong never reaches the page or the form', () => {
  it('blocked or full storage: the visit of this page from memory, no visitor id, no error', async () => {
    for (const mode of ['blocked', 'full'] as const) {
      const site = new Site();
      site[mode] = true;
      const p = await open(site, 'https://shop.example/a?utm_source=google&gclid=G1');
      const v = p.visit();
      expect(v?.visitor_id).toBeUndefined();
      expect(v?.first?.values).toEqual({ utm_source: 'google' });
      expect(v?.click_ids).toEqual({ gclid: 'G1' });
    }
  });

  it('a stored record that is not ours or is damaged is ignored and replaced', async () => {
    for (const junk of ['{not json', '{"v":1}', 'null', '[]', '{"v":1,"id":"x y","f":{},"l":{},"s":1}']) {
      const site = new Site();
      site.data.set(STORE, junk);
      const p = await open(site, 'https://shop.example/a?utm_source=google');
      expect(p.visit()?.first?.values).toEqual({ utm_source: 'google' });
      expect(p.record()?.v).toBe(1);
    }
  });

  it('settings that do not come: only this page’s campaign values from memory, nothing stored or read', async () => {
    const wrong = { consent: 'maybe', values: [], clicks: [] } as unknown as Settings;
    for (const answer of ['down', 'hang', 'bad-json', 500, 404, 429, wrong] as Answer[]) {
      const site = new Site();
      site.cookies = '_fbc=fb.1.1700000000000.G1; _fbp=fb.1.1.2';
      const p = await open(site, 'https://shop.example/a?utm_source=google&other=x&gclid=G1&fbclid=F1', {
        answer,
      });
      const v = p.visit();
      expect(v).toEqual({ latest: { at: expect.any(String), values: { utm_source: 'google' } } });
      expect(site.touched + site.cookieReads).toBe(0);
      const none = await open(new Site(), 'https://shop.example/a?gclid=G1', { answer });
      expect(none.visit()).toBeNull();
    }
  });

  it('the page is not changed when the script has no key, a second copy loads, or the page itself breaks the script', async () => {
    const site = new Site();
    const noKey = await open(site, 'https://shop.example/a?utm_source=google', { key: null });
    expect(noKey.sent).toHaveLength(0);
    expect(noKey.visit()?.latest?.values).toEqual({ utm_source: 'google' });
    const first = await open(site, 'https://shop.example/a');
    const second = await open(site, 'https://shop.example/a', { win: first.win });
    expect(second.sent).toHaveLength(0);
    expect(second.win.crmTracking).toBe(first.tracking);
    // a script that cannot even read the page address does nothing and throws nothing
    const broken = new Function('window', 'document', 'location', 'fetch', 'Date', SCRIPT);
    const win: Record<string, unknown> = {};
    expect(() =>
      broken(win, { currentScript: null, querySelector: () => null, referrer: '' }, null, () => {}, Date),
    ).not.toThrow();
    expect(win.crmTracking).toBeUndefined();
  });

  it('its one request goes to its own origin with the key only: no cookie, no Referer, no page address', async () => {
    const site = new Site();
    const p = await open(site, 'https://shop.example/private-page?utm_source=google&gclid=G1#frag', {
      referrer: 'https://other.example/where-from',
    });
    expect(p.sent).toHaveLength(1);
    const [req] = p.sent;
    expect(req?.url).toBe(`${ORIGIN}/v1/public/websites/${KEY}/tracking`);
    expect(req?.init).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors' });
    expect(req?.init.body).toBeUndefined();
    expect(req?.init.headers).toBeUndefined(); // a plain GET with no header of its own needs no preflight
    expect(JSON.stringify(req)).not.toMatch(
      /shop\.example|private-page|utm_source|G1|other\.example|where-from/,
    );
    // the script sets no cookie and starts no other request
    expect(site.cookieReads).toBe(0);
  });
});
