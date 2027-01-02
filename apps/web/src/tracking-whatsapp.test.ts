// M16-06c: the WhatsApp button of the tracking script (public/t/v1.js) on the fake browser of tracking-harness.ts. The code
// is made in the browser, goes into the link's message text at once, and goes with the visit to the server in the background;
// whatever goes wrong, the link opens as it was. Made-up numbers, addresses and values only. The server's side (the route, the
// join) is tested against the real script in test/whatsapp-button.test.ts.
import { describe, expect, it } from 'vitest';
import {
  DAY,
  IMMEDIATE,
  ORIGIN,
  open,
  SCRIPT,
  SERVER,
  type Settings,
  Site,
  settle,
  WAIT,
  type WhatsappPart,
} from './tracking-harness';

const PAGE = 'https://shop.example/landing?utm_source=google&utm_medium=cpc&gclid=G1AbC&secret=zzz';
const LINK = 'https://wa.me/971500000000?text=Hello%20there&utm=keep#frag';
const CODE = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;

/** the code in an address's message text, and the text */
function textOf(href: string): { text: string | null; code: string | null } {
  const text = new URL(href).searchParams.get('text');
  return { text, code: /Ref: (\S+)$/.exec(text ?? '')?.[1] ?? null };
}

describe('a tap on a marked link', () => {
  it('puts a code at the end of the message at once and sends code and visit in the background', async () => {
    const p = await open(new Site(), PAGE);
    const after = p.press(LINK);
    const { text, code } = textOf(after);
    expect(code).toMatch(CODE);
    expect(text).toBe(`Hello there\nRef: ${code}`); // the business's own text stays; the code is a new last line
    // everything else in the address is as it was written
    expect(after).toBe(`https://wa.me/971500000000?text=Hello%20there%0ARef%3A%20${code}&utm=keep#frag`);
    expect(p.stopped()).toBe(0);
    expect(p.taps()).toHaveLength(1);
    const [req] = p.taps();
    expect(req?.url).toBe(`${ORIGIN}/v1/public/websites/SITEKEY_TEST_1/whatsapp-taps`);
    expect(req?.init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      mode: 'cors',
      keepalive: true,
    });
    expect(req?.init.headers).toBeUndefined(); // a plain text body needs no preflight
    const body = JSON.parse(String(req?.init.body));
    expect(body.code).toBe(code);
    expect(body.visit.first.values).toEqual({ utm_source: 'google', utm_medium: 'cpc' });
    expect(body.visit.click_ids).toEqual({ gclid: 'G1AbC' });
    expect(body.visit.visitor_id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    // the code and the page are never in the address of the request
    expect(req?.url).not.toMatch(/shop\.example|landing|utm_/);
    expect(req?.url).not.toContain(String(code));
  });

  it('adds the message when the link has none, or an empty one', async () => {
    const p = await open(new Site(), PAGE);
    const none = p.press('https://wa.me/971500000000');
    const code = textOf(none).code;
    expect(none).toBe(`https://wa.me/971500000000?text=Ref%3A%20${code}`);
    const p2 = await open(new Site(), PAGE);
    const empty = p2.press('https://api.whatsapp.com/send/?phone=971500000000&text=&app_absent=0#x');
    expect(textOf(empty).text).toBe(`Ref: ${textOf(empty).code}`);
    expect(empty).toContain('phone=971500000000');
    expect(empty.endsWith('#x')).toBe(true);
    const p3 = await open(new Site(), PAGE);
    expect(textOf(p3.press('whatsapp://send?phone=971500000000&text=Hi')).text).toMatch(/^Hi\nRef: /);
  });

  it('a second tap on the page uses the same code and sends nothing again', async () => {
    const p = await open(new Site(), PAGE);
    const first = p.press(LINK);
    expect(p.press(first)).toBe(first); // the same link again: no second Ref line
    const other = p.press('https://wa.me/971500000001');
    expect(textOf(other).code).toBe(textOf(first).code);
    expect(p.taps()).toHaveLength(1);
    // the next page makes its own code
    const site = new Site();
    const a = await open(site, PAGE);
    const b = await open(site, 'https://shop.example/contact');
    expect(textOf(b.press(LINK)).code).not.toBe(textOf(a.press(LINK)).code);
  });

  it('also sees a middle click, and never stops a click', async () => {
    const p = await open(new Site(), PAGE);
    expect(textOf(p.press(LINK, { type: 'auxclick' })).code).toMatch(CODE);
    expect(p.stopped()).toBe(0);
  });

  it('a right click changes nothing and sends nothing: "copy link address" gives the clean address', async () => {
    const p = await open(new Site(), PAGE);
    const a = p.link(LINK);
    expect(p.press(a, { type: 'contextmenu' })).toBe(LINK);
    // Chromium also sends "auxclick" for the right button (button 2)
    expect(p.press(a, { type: 'auxclick', button: 2 })).toBe(LINK);
    expect(a.writes).toEqual([]);
    expect(p.taps()).toHaveLength(0);
  });

  it('leaves other links alone: unmarked, other hosts, other schemes, strange addresses', async () => {
    const p = await open(new Site(), PAGE);
    expect(p.press(LINK, { marked: false })).toBe(LINK);
    for (const href of [
      'https://example.com/share?text=Hi',
      'https://wa.me.evil.example/971500000000?text=Hi',
      'https://evil.example/wa.me/971500000000',
      'http://wa.me/971500000000',
      'https://user:pw@wa.me/971500000000',
      'mailto:sales@shop.example',
      'javascript:void(0)',
      'not an address',
      '',
    ])
      expect(p.press(href)).toBe(href);
    expect(p.taps()).toHaveLength(0);
    // the code is made only for a link that takes it
    expect(textOf(p.press(LINK)).code).toMatch(CODE);
    expect(p.taps()).toHaveLength(1);
  });
});

describe('whatever goes wrong, the link opens as before, without a code', () => {
  it('no secure random source: no code and no request; a fetch that refuses at once: one try, never again per tap', async () => {
    const noRandom = await open(new Site(), PAGE, { noCrypto: true });
    expect(noRandom.press(LINK)).toBe(LINK);
    expect(noRandom.taps()).toHaveLength(0);
    const refusing = await open(new Site(), PAGE, { tapFetch: 'throws' });
    // a request that cannot even be made: the code is in the message (it joins nothing), the page is not touched, no retry per tap
    const code = textOf(refusing.press(LINK)).code;
    expect(code).toMatch(CODE);
    expect(textOf(refusing.press(LINK)).code).toBe(code);
    expect(refusing.taps()).toHaveLength(1);
    expect(refusing.stopped()).toBe(0);
  });

  it('a server that is down or never answers: the code is in the link, the link does not wait', async () => {
    for (const tapFetch of ['down', 'hang'] as const) {
      const p = await open(new Site(), PAGE, { tapFetch });
      expect(textOf(p.press(LINK)).code).toMatch(CODE); // the answer is never waited for
      await new Promise((r) => setTimeout(r, 0)); // a rejected request raises nothing
    }
  });

  it('no settings, no visit or no consent: no code and no request', async () => {
    for (const answer of ['down', 'hang', 'bad-json', 500, 404, 429] as const) {
      const p = await open(new Site(), PAGE, { answer });
      expect(p.press(LINK)).toBe(LINK);
      expect(p.taps()).toHaveLength(0);
    }
    const waiting = await open(new Site(), PAGE, { answer: WAIT });
    expect(waiting.press(LINK)).toBe(LINK);
    expect(waiting.taps()).toHaveLength(0);
    waiting.tracking.consent(true);
    expect(textOf(waiting.press(LINK)).code).toMatch(CODE);
    expect(waiting.taps()).toHaveLength(1);
    const refused = await open(new Site(), PAGE, { answer: IMMEDIATE, consentOff: true });
    expect(refused.press(LINK)).toBe(LINK);
    expect(refused.taps()).toHaveLength(0);
  });

  it('blocked storage still works from memory; a key the page does not have sends nothing', async () => {
    const site = new Site();
    site.blocked = true;
    const p = await open(site, PAGE);
    expect(textOf(p.press(LINK)).code).toMatch(CODE);
    expect(JSON.parse(String(p.taps()[0]?.init.body)).visit.visitor_id).toBeUndefined();
    const noKey = await open(new Site(), PAGE, { key: null });
    expect(noKey.press(LINK)).toBe(LINK);
    expect(noKey.taps()).toHaveLength(0);
  });

  it('a click the script cannot read does nothing', async () => {
    const p = await open(new Site(), PAGE);
    expect(() => p.win.crmTracking && p.tracking.consent(undefined)).not.toThrow();
    expect(p.press(LINK, { type: 'keydown' })).toBe(LINK); // no listener for it
  });
});

describe('crmTracking.whatsapp(url) for the business’s own button', () => {
  it('gives the address with the code, or the same address on any fault', async () => {
    const p = await open(new Site(), PAGE, { answer: SERVER });
    const out = p.tracking.whatsapp('https://wa.me/971500000000?text=Hi');
    expect(textOf(out).text).toMatch(/^Hi\nRef: [0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(p.taps()).toHaveLength(1);
    expect(p.tracking.whatsapp('https://wa.me/971500000001')).toContain(`Ref%3A%20${textOf(out).code}`);
    expect(p.taps()).toHaveLength(1);
    for (const bad of ['https://example.com/', 'nonsense', '', null, undefined, 5, {}]) {
      const given = p.tracking.whatsapp(bad as unknown as string);
      expect(given).toBe(bad);
    }
    const late = await open(new Site(), PAGE, { answer: 'hang' });
    expect(late.tracking.whatsapp('https://wa.me/971500000000')).toBe('https://wa.me/971500000000');
    const noRandom = await open(new Site(), PAGE, { noCrypto: true });
    expect(noRandom.tracking.whatsapp('https://wa.me/971500000000')).toBe('https://wa.me/971500000000');
  });
});

describe('the code stays in the opened address only', () => {
  it('the link on the page has its own address back right after the event, every time', async () => {
    const p = await open(new Site(), PAGE);
    const a = p.link(LINK);
    const opened = p.press(a); // what the browser follows
    expect(textOf(opened).code).toMatch(CODE);
    expect(a.href).toBe(opened); // still the same moment: the browser reads it after the listeners
    await settle(); // the timer of the script
    expect(a.href).toBe(LINK); // "copy link address" and "open in a new tab" now see the clean address
    const again = p.press(a, { type: 'auxclick' });
    expect(textOf(again).code).toBe(textOf(opened).code); // the same code, sent once
    await settle();
    expect(a.href).toBe(LINK);
    expect(p.taps()).toHaveLength(1);
  });

  it('an address the page itself changed in between is left as the page made it', async () => {
    const p = await open(new Site(), PAGE);
    const a = p.link(LINK);
    p.press(a);
    a.setAttribute('href', 'https://wa.me/971500000099?text=Other');
    await settle();
    expect(a.href).toBe('https://wa.me/971500000099?text=Other');
  });

  it('an address the page added to in between keeps the addition and loses the code', async () => {
    const p = await open(new Site(), PAGE);
    const a = p.link(LINK);
    p.press(a);
    a.setAttribute('href', `${a.href}&x=1`);
    expect(a.href).toContain('Ref%3A%20');
    await settle();
    expect(a.href).toBe(`${LINK}&x=1`);
  });

  it('a link without an address is left alone', async () => {
    const p = await open(new Site(), PAGE);
    const a = p.link(null);
    expect(p.press(a)).toBe('');
    expect(a.writes).toEqual([]);
    expect(p.taps()).toHaveLength(0);
  });

  it('refusing consent forgets code and sent, gives a link its address back, and a new consent makes a new code', async () => {
    const p = await open(new Site(), PAGE);
    const a = p.link(LINK);
    const first = textOf(p.press(a)).code;
    p.tracking.consent(false); // before the timer ran
    expect(a.href).toBe(LINK);
    expect(p.press(LINK)).toBe(LINK); // nothing is made while refused
    expect(p.taps()).toHaveLength(1);
    p.tracking.consent(true);
    const second = textOf(p.press(LINK)).code;
    expect(second).toMatch(CODE);
    expect(second).not.toBe(first);
    expect(p.taps()).toHaveLength(2);
    expect(JSON.parse(String(p.taps()[1]?.init.body)).code).toBe(second);
  });
});

describe('a page that stays open, and odd pages', () => {
  it('a fetch that gives no promise back sends once and keeps the code', async () => {
    const p = await open(new Site(), PAGE, { tapFetch: 'nopromise' });
    const first = textOf(p.press(LINK)).code;
    expect(first).toMatch(CODE);
    expect(textOf(p.press('https://wa.me/971500000001')).code).toBe(first);
    expect(p.taps()).toHaveLength(1);
  });

  it('a code older than a day is replaced by a new one, sent again', async () => {
    const site = new Site();
    const p = await open(site, PAGE);
    const first = textOf(p.press(LINK)).code;
    site.now += DAY - 1000;
    expect(textOf(p.press(LINK)).code).toBe(first);
    site.now += 2000;
    const next = textOf(p.press(LINK)).code;
    expect(next).toMatch(CODE);
    expect(next).not.toBe(first);
    expect(p.taps()).toHaveLength(2);
  });

  it('the limits are checked when the visit is taken, not only when the page loaded', async () => {
    const site = new Site();
    const p = await open(site, PAGE);
    expect(p.visit()?.click_ids).toEqual({ gclid: 'G1AbC' });
    site.now += 91 * DAY; // the page was left open
    expect(p.visit()).toBeNull();
    expect(p.press(LINK)).toBe(LINK);
    expect(p.taps()).toHaveLength(0);
    // click ids: 90 days after the click, though the visit is still used
    const s2 = new Site();
    await open(s2, PAGE);
    s2.now += 60 * DAY;
    const q = await open(s2, 'https://shop.example/later?utm_source=mail');
    s2.now += 40 * DAY; // 100 days after the click, 40 after the last page view
    expect(q.visit()?.click_ids).toBeUndefined();
    expect(q.visit()?.first?.values).toEqual({ utm_source: 'google', utm_medium: 'cpc' });
    // the first visit: 13 months, with page views often enough to keep the record
    const s3 = new Site();
    await open(s3, PAGE);
    for (let i = 0; i < 4; i++) {
      s3.now += 80 * DAY;
      await open(s3, 'https://shop.example/again');
    }
    const last = await open(s3, 'https://shop.example/last');
    expect(last.visit()?.first).toBeTruthy(); // 320 days
    s3.now += 80 * DAY; // 400 days after the first visit
    expect(last.visit()).toBeNull();
  });

  it('a name written another way (te%78t, TEXT) with no plain text= leaves the link as written', async () => {
    const p = await open(new Site(), PAGE);
    for (const href of [
      'https://wa.me/971500000000?te%78t=Hi',
      'https://wa.me/971500000000?TEXT=Hi',
      'https://wa.me/971500000000?phone=1&Text=Hi',
    ])
      expect(p.press(href)).toBe(href);
    expect(p.taps()).toHaveLength(0);
  });

  it('the line goes to the first text= only', async () => {
    const p = await open(new Site(), PAGE);
    const out = p.press('https://wa.me/971500000000?text=A&x=1&text=B');
    const code = textOf(out).code;
    expect(out).toBe(`https://wa.me/971500000000?text=A%0ARef%3A%20${code}&x=1&text=B`);
    const mixed = p.press('https://wa.me/971500000000?TEXT=Z&text=A');
    expect(mixed).toContain(`text=A%0ARef%3A%20${code}`);
    expect(mixed).toContain('TEXT=Z&');
  });

  it('ten equal random bytes make no code: the link opens as it was', async () => {
    const p = await open(new Site(), PAGE, { flatRandom: true });
    expect(p.press(LINK)).toBe(LINK);
    expect(p.taps()).toHaveLength(0);
  });
});

// M15-S7 (PADR-105): the WhatsApp modes of a website. "auto" finds WhatsApp links with a phone number by itself; "site_id"
// changes no link and sends the website's own visitor id with the visit; without the settings' WhatsApp part, all is as before.
const OURS = '971500000000';
const SITE_VID = 'v_abc123def_x9';
const V_PATTERN = '\\bv_[0-9a-z]{6,64}_[0-9a-z]{1,9}\\b'; // as the server sends the preset, counts closed
const withWa = (whatsapp: WhatsappPart, base: Settings = IMMEDIATE): Settings => ({ ...base, whatsapp });
const AUTO = withWa({ mode: 'auto', numbers: [OURS], site_id: null });
const siteIdIn = (source: string, name: string, base: Settings = IMMEDIATE) =>
  withWa({ mode: 'site_id', numbers: [], site_id: { source, name, pattern: V_PATTERN } }, base);
const bodyOf = (p: { taps(): { init: Record<string, unknown> }[] }, i = 0) =>
  JSON.parse(String(p.taps()[i]?.init.body)) as Record<string, unknown> & { visit: Record<string, unknown> };

describe('mode auto: every WhatsApp link with a number of the business', () => {
  it('tags unmarked links and window.open to our numbers, and leaves share links and other numbers alone', async () => {
    const p = await open(new Site(), PAGE, { answer: AUTO });
    const code = textOf(p.press(`https://wa.me/${OURS}?text=Hi`, { marked: false })).code;
    expect(code).toMatch(CODE);
    for (const href of [
      `https://api.whatsapp.com/send?phone=${OURS}`,
      `whatsapp://send?phone=%2B${OURS}&text=Hi`,
    ])
      expect(textOf(p.press(href, { marked: false })).code).toBe(code);
    // share links (no phone), another number, other hosts: never touched
    for (const href of [
      'https://wa.me/?text=Look%20at%20this',
      'https://api.whatsapp.com/send?text=Look',
      'whatsapp://send?text=Look',
      'https://wa.me/971500000001?text=Hi',
      'https://chat.whatsapp.com/AbCdEfGhIjK',
      'https://shop.example/contact',
    ])
      expect(p.press(href, { marked: false })).toBe(href);
    // window.open of our number: the browser opens the address with the same code, the other arguments as given
    const opened = p.openWindow(`https://wa.me/${OURS}`, '_blank', 'noopener');
    expect(opened[0]).toEqual([`https://wa.me/${OURS}?text=Ref%3A%20${code}`, '_blank', 'noopener']);
    p.openWindow('https://wa.me/?text=Share', '_blank');
    expect(opened[1]).toEqual(['https://wa.me/?text=Share', '_blank']);
    expect(p.taps()).toHaveLength(1);
    expect(bodyOf(p).code).toBe(code);
    expect(p.stopped()).toBe(0);
    // a form sent after the tap carries this page's code
    expect(p.visit()?.whatsapp_ref).toBe(code);
    expect(p.visit()?.site_visitor_id).toBeUndefined();
  });

  it('with no numbers listed, any number is tagged; a share link still never is', async () => {
    const p = await open(new Site(), PAGE, { answer: withWa({ mode: 'auto', numbers: [], site_id: null }) });
    expect(textOf(p.press('https://wa.me/971500000123', { marked: false })).code).toMatch(CODE);
    expect(p.press('https://wa.me/?text=Look', { marked: false })).toBe('https://wa.me/?text=Look');
    // the link on the page gets its own address back, as for a marked link
    const a = p.link('https://wa.me/971500000123', { marked: false });
    p.press(a);
    await settle();
    expect(a.href).toBe('https://wa.me/971500000123');
  });
});

describe('mode site_id: the website’s own visitor id, no link ever changed', () => {
  it('sends {site_id, visit} at the click and changes no link, marked links included', async () => {
    const site = new Site();
    site.data.set('other_vid', SITE_VID);
    const p = await open(site, PAGE, { answer: siteIdIn('local_storage', 'other_vid') });
    const a = p.link(LINK); // marked with data-crm-whatsapp
    expect(p.press(a)).toBe(LINK);
    await settle();
    expect(a.writes).toEqual([]);
    expect(p.press(`https://wa.me/${OURS}`, { marked: false })).toBe(`https://wa.me/${OURS}`);
    await settle();
    expect(p.taps()).toHaveLength(2); // one per click
    const [req] = p.taps();
    expect(req?.url).toBe(`${ORIGIN}/v1/public/websites/SITEKEY_TEST_1/whatsapp-taps`);
    expect(req?.init).toMatchObject({
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      keepalive: true,
    });
    expect(req?.init.headers).toBeUndefined();
    const body = bodyOf(p);
    expect(Object.keys(body).sort()).toEqual(['site_id', 'visit']);
    expect(body.site_id).toBe(SITE_VID);
    expect(body.visit.first).toBeTruthy();
    expect(body.visit.site_visitor_id).toBeUndefined(); // the raw id is never stored with the visit on the server
    expect(req?.url).not.toContain(SITE_VID);
    // window.open of a WhatsApp address: opened as given, the visit recorded
    const opened = p.openWindow(`https://wa.me/${OURS}?text=Hi`, '_blank');
    expect(opened[0]).toEqual([`https://wa.me/${OURS}?text=Hi`, '_blank']);
    await settle();
    expect(p.taps()).toHaveLength(3);
    // a share link is no WhatsApp click of the business; getVisit() reads the id fresh
    p.press('https://wa.me/?text=Look', { marked: false });
    await settle();
    expect(p.taps()).toHaveLength(3);
    expect(p.visit()?.site_visitor_id).toBe(SITE_VID);
    site.data.set('other_vid', 'v_newer9876_a1');
    expect(p.visit()?.site_visitor_id).toBe('v_newer9876_a1');
    expect(p.visit()?.whatsapp_ref).toBeUndefined();
  });

  it('reads the id at the click, at the end of the click and a moment later, from each kind of place', async () => {
    // another tracker makes the id in its own click code: read at the end of the same click, sent once
    const s1 = new Site();
    const p1 = await open(s1, PAGE, { answer: siteIdIn('session_storage', 'vid') });
    p1.press(LINK, { during: () => s1.session.set('vid', SITE_VID) });
    await settle();
    expect(p1.taps()).toHaveLength(1);
    expect(bodyOf(p1).site_id).toBe(SITE_VID);
    // a cookie
    const s2 = new Site();
    s2.cookies = `_ga=made-up; vid=${SITE_VID}`;
    const p2 = await open(s2, PAGE, { answer: siteIdIn('cookie', 'vid') });
    p2.press(LINK);
    await settle();
    expect(bodyOf(p2).site_id).toBe(SITE_VID);
    // a page function, called with no arguments
    const p3 = await open(new Site(), PAGE, { answer: siteIdIn('global', 'tracker.visitor') });
    let args = -1;
    p3.win.tracker = {
      visitor(...a: unknown[]) {
        args = a.length;
        return SITE_VID;
      },
    };
    p3.press(LINK);
    await settle();
    expect(args).toBe(0);
    expect(bodyOf(p3).site_id).toBe(SITE_VID);
    // never the browser's own objects or a built-in function through a page variable
    let cookieReads = 0;
    const p4 = await open(new Site(), PAGE, { answer: siteIdIn('global', 'document.cookie') });
    p4.win.document = {
      get cookie() {
        cookieReads++;
        return SITE_VID;
      },
    };
    p4.press(LINK);
    const p5 = await open(new Site(), PAGE, { answer: siteIdIn('global', 'tracker.visitor') });
    p5.win.tracker = { visitor: String.prototype.toString.bind(SITE_VID) }; // a built-in: never called
    p5.press(LINK);
    await settle();
    expect(cookieReads).toBe(0);
    expect(p4.taps()).toHaveLength(0);
    expect(p5.taps()).toHaveLength(0);
    // a value that does not match the whole pattern, or is too long: nothing sent
    for (const bad of ['v_ABC123DEF_X9', `x ${SITE_VID}`, `v_${'a'.repeat(120)}_b`, '']) {
      const s = new Site();
      s.data.set('other_vid', bad);
      const p = await open(s, PAGE, { answer: siteIdIn('local_storage', 'other_vid') });
      p.press(LINK);
      await settle();
      expect(p.taps()).toHaveLength(0);
      expect(p.visit()?.site_visitor_id).toBeUndefined();
    }
  });

  it('page hide keeps the id in the browser only; the next click uses it when the place is empty', async () => {
    const site = new Site();
    const p = await open(site, PAGE, { answer: siteIdIn('local_storage', 'other_vid') });
    site.data.set('other_vid', SITE_VID);
    p.hide();
    expect(p.taps()).toHaveLength(0); // never sent at page hide
    expect(p.record()?.sid).toBe(SITE_VID);
    site.data.delete('other_vid');
    p.press(LINK);
    await settle();
    expect(p.taps()).toHaveLength(1);
    expect(bodyOf(p).site_id).toBe(SITE_VID);
  });

  it('respects consent as taps do: without it nothing is read, kept or sent', async () => {
    const site = new Site();
    site.data.set('other_vid', SITE_VID);
    site.reads = 0;
    const p = await open(site, PAGE, { answer: siteIdIn('local_storage', 'other_vid', WAIT) });
    p.press(LINK);
    p.hide();
    await settle();
    expect(p.taps()).toHaveLength(0);
    expect(site.touched).toBe(0);
    expect(p.visit()).toBeNull();
    p.tracking.consent(true);
    p.press(LINK);
    await settle();
    expect(bodyOf(p).site_id).toBe(SITE_VID);
    p.tracking.consent(false);
    p.press(LINK);
    await settle();
    expect(p.taps()).toHaveLength(1);
  });
});

// Review 2026-12-31: the first customer's site keeps its id in localStorage, puts it at the start of the WhatsApp text, wraps
// window.open itself AND writes the link's address in its own click code. In mode site_id the script must see the click
// whichever wrapper came first, never change the arguments, and send once per click. Made-up number and id.
describe('mode site_id on a page that wraps window.open and writes its links at the click', () => {
  const SEND = `https://api.whatsapp.com/send?phone=${OURS}&text=${encodeURIComponent(`${SITE_VID} Hello`)}`;
  const page = async () => {
    const site = new Site();
    site.data.set('_site_vid', SITE_VID);
    return open(site, PAGE, { answer: siteIdIn('local_storage', '_site_vid') });
  };

  it('a page wrapper set after the script (calling it) and one set from the browser’s own open (not calling it)', async () => {
    // after: the page's wrapper calls the script's one
    const p1 = await page();
    const before = p1.win.open as (...a: unknown[]) => unknown;
    p1.win.open = function (this: unknown, ...a: unknown[]) {
      return before.apply(this, a);
    };
    p1.openWindow(SEND, '_blank', 'noopener');
    await settle();
    expect(p1.opened[0]).toEqual([SEND, '_blank', 'noopener']);
    expect(p1.taps()).toHaveLength(1);
    expect(bodyOf(p1).site_id).toBe(SITE_VID);
    // from the browser's own: the page's wrapper never calls the script's; the next click wraps it again, before the page's code
    const p2 = await page();
    p2.win.open = (...a: unknown[]) => {
      p2.opened.push(a);
      return null;
    };
    const a = p2.link('#', { marked: false });
    p2.press(a, { during: () => (p2.win.open as (...x: unknown[]) => unknown)(SEND, '_blank') });
    await settle();
    expect(p2.opened).toEqual([[SEND, '_blank']]);
    expect(a.writes).toEqual([]);
    expect(p2.taps()).toHaveLength(1);
    expect(bodyOf(p2).site_id).toBe(SITE_VID);
  });

  it('a link the page writes in its own click code counts; a link and window.open in one click send once', async () => {
    const p = await page();
    const a = p.link('#', { marked: false });
    expect(p.press(a, { during: () => a.setAttribute('href', SEND) })).toBe(SEND);
    await settle();
    expect(p.taps()).toHaveLength(1);
    // the same click both follows a WhatsApp link and calls window.open: one request
    p.press(SEND, { marked: false, during: () => p.openWindow(SEND, '_blank') });
    await settle();
    expect(p.taps()).toHaveLength(2);
    expect(p.opened.at(-1)).toEqual([SEND, '_blank']);
    // a link the page writes to another place is no WhatsApp click
    const other = p.link('#', { marked: false });
    p.press(other, { during: () => other.setAttribute('href', 'https://shop.example/contact') });
    await settle();
    expect(p.taps()).toHaveLength(2);
    expect(p.stopped()).toBe(0);
  });
});

describe('without the settings’ WhatsApp part, all is exactly as before', () => {
  it('only marked links, window.open untouched, getVisit() without the new keys', async () => {
    for (const answer of [
      IMMEDIATE,
      withWa({ mode: 'weird', numbers: [], site_id: null }),
      withWa({ mode: 'marked', numbers: [OURS], site_id: null }),
    ]) {
      const p = await open(new Site(), PAGE, { answer });
      const realOpen = p.win.open;
      expect(p.press(`https://wa.me/${OURS}`, { marked: false })).toBe(`https://wa.me/${OURS}`);
      const code = textOf(p.press(LINK)).code;
      expect(code).toMatch(CODE);
      expect(p.win.open).toBe(realOpen); // never wrapped
      expect(p.openWindow(`https://wa.me/${OURS}`)[0]).toEqual([`https://wa.me/${OURS}`]);
      expect(p.taps()).toHaveLength(1);
      expect(Object.keys(bodyOf(p)).sort()).toEqual(['code', 'visit']);
      const v = p.visit();
      expect(v && 'site_visitor_id' in v).toBe(false);
      expect(v && 'whatsapp_ref' in v).toBe(false);
    }
  });
});

describe('when the script fails, the link and window.open are unchanged', () => {
  it('no random source, a broken page variable or a refusing fetch: the address as given, nothing thrown', async () => {
    const p = await open(new Site(), PAGE, { answer: AUTO, noCrypto: true });
    expect(p.press(`https://wa.me/${OURS}`, { marked: false })).toBe(`https://wa.me/${OURS}`);
    expect(p.openWindow(`https://wa.me/${OURS}`, '_blank')[0]).toEqual([`https://wa.me/${OURS}`, '_blank']);
    expect(p.taps()).toHaveLength(0);
    // window.open given something that is no address: the original gets exactly that
    const odd = {
      toString: () => {
        throw new Error('no');
      },
    };
    expect(p.openWindow(odd)[1]).toEqual([odd]);
    // the browser's own window.open throws: the page sees the same error, it is called once
    const broken = await open(new Site(), PAGE, { answer: AUTO, openThrows: true });
    expect(() => broken.openWindow(`https://wa.me/${OURS}`)).toThrow(TypeError);
    expect(broken.opened).toHaveLength(1);
    // a page variable that throws, and a fetch that throws: no link changes and nothing reaches the page
    const g = await open(new Site(), PAGE, {
      answer: siteIdIn('global', 'tracker.visitor'),
      tapFetch: 'throws',
    });
    g.win.tracker = {
      visitor() {
        throw new Error('not ready');
      },
    };
    const a = g.link(LINK);
    expect(g.press(a)).toBe(LINK);
    await settle();
    expect(a.writes).toEqual([]);
    expect(g.taps()).toHaveLength(0);
    g.win.tracker = { visitor: () => SITE_VID };
    expect(g.press(a)).toBe(LINK); // the fetch throws: nothing reaches the page
    await settle();
    expect(g.taps()).toHaveLength(1);
  });
});

describe('crmTracking.ready(cb), and the console', () => {
  it('calls back once the settings are known, at once after that, and never throws', async () => {
    const p = await open(new Site(), PAGE, { answer: AUTO });
    const seen: unknown[] = [];
    p.tracking.ready(() => {
      throw new Error('page bug');
    });
    p.tracking.ready((info) => seen.push(info));
    expect(seen).toEqual([{ loaded: true, whatsapp: 'auto' }]);
    expect(() => p.tracking.ready('nope' as unknown as () => void)).not.toThrow();
    const down = await open(new Site(), PAGE, { answer: 'down' });
    down.tracking.ready((info) => seen.push(info));
    expect(seen[1]).toEqual({ loaded: false, whatsapp: 'marked' });
  });

  it('the script writes nothing to the console', () => {
    expect(SCRIPT).not.toMatch(/\bconsole\b/);
  });
});
