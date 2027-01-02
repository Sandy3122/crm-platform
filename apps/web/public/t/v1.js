/*! CRM tracking script, version 1 (M16-04, M16-06, M15-S7). Plain JavaScript, no dependency. Guide: docs/runbooks/website-tracking.md
 * On every page: <script async src="https://CRM-ADDRESS/t/v1.js" data-website="WEBSITE-KEY" referrerpolicy="no-referrer"></script>
 * Rules (a change to one is a new file, v2.js): never breaks, delays or blocks the page or a link; requests go to our own origin
 * with no cookie and no Referer; "wait" mode stores nothing before crmTracking.consent(true); no settings: nothing stored; only
 * kept names, never an empty value; first visit kept, latest replaced; not used 90 days after the last page view, 13 months after
 * the first visit; click ids 90 days after the click; the script logs nothing, ever.
 * WhatsApp, by the website's mode (settings "whatsapp"; absent: "marked"):
 * - marked: on a click or middle click of <a data-crm-whatsapp> (or crmTracking.whatsapp(url)) to wa.me, api.whatsapp.com,
 *   web.whatsapp.com or whatsapp:, the opened address gets "Ref: XXXXX-XXXXX" as the last text line and code and visit are sent
 *   in the background; the page's link gets its own address back right after the event. Any fault: the link opens unchanged.
 * - auto: the same, also for every other WhatsApp link with a phone number (only the business's numbers when it lists them)
 *   and for window.open of one; a link without a phone number (a share link) is never touched.
 * - site_id: no link and no text is ever changed; at a click on a WhatsApp link (or window.open of one) the website's own
 *   visitor id is read from its place and, when it matches the pattern, sent with the visit. A page that wraps window.open
 *   itself, or writes the link's address in its own click code, is still seen, whichever wrapper came first. At page hide it
 *   is only kept in this browser's record, never sent.
 */
(function (win, doc) {
  'use strict';

  var STORE = 'crm_tracking';
  var DAY = 864e5;
  var NAME = /^[a-z][a-z0-9_]{0,63}$/;
  var CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  var STANDARD = [
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'utm_id', 'utm_source_platform', 'utm_creative_format', 'utm_marketing_tactic'
  ];

  var key = '';
  var base = '';
  var here = null;
  var mode = '';
  var values = null;
  var clicks = null;
  var consent = false;
  var stopped = false;
  var rec = null;
  var saved = false;
  var done = false;
  var tapCode = '';
  var tapSent = false;
  var tapAt = 0;
  var touched = [];
  // WhatsApp mode of the website (PADR-105): 'marked' unless the settings say otherwise
  var waMode = 'marked';
  var waNumbers = [];
  var siteSource = '';
  var siteName = '';
  var siteRe = null;
  var siteClick = null;
  var known = false;
  var waiting = [];
  var PHONE = /^[0-9]{7,15}$/;
  var GLOBAL_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,4}$/;
  var COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
  // a page variable never starts at the browser's own objects (so document.cookie is never read through it)
  var NOT_PAGE = /^(window|self|globalThis|top|parent|opener|frames|document|location|history|navigator|localStorage|sessionStorage)$/;
  // the signs the server accepts for a website visitor id
  var ID_SIGNS = /^[A-Za-z0-9._:-]{6,100}$/;

  function has(o, k) {
    return Object.prototype.hasOwnProperty.call(o, k);
  }

  function ok(v) {
    return typeof v === 'string' && v.trim() !== '' && v.length <= 500 && !CONTROL.test(v);
  }

  /** scheme://host/path without query, fragment, user or password; '' for anything but a web address */
  function address(u) {
    try {
      var a = new URL(u);
      if (a.protocol !== 'http:' && a.protocol !== 'https:') return '';
      var out = a.origin + a.pathname;
      return out.length <= 500 ? out : '';
    } catch (e) {
      return '';
    }
  }

  function host(u) {
    try {
      return new URL(u).hostname.replace(/^www\./, '');
    } catch (e) {
      return '';
    }
  }

  /** the first usable value of each kept name (name lower-cased, value exact) */
  function pick(pairs, names, max) {
    var out = {};
    var n = 0;
    if (!names) return out;
    for (var i = 0; i < pairs.length && n < max; i++) {
      var k = String(pairs[i][0]).toLowerCase();
      if (names[k] === 1 && !has(out, k) && ok(pairs[i][1])) {
        out[k] = pairs[i][1];
        n++;
      }
    }
    return out;
  }

  /** the stored entries still kept and not empty, or null */
  function keep(obj, names, max) {
    var o = {};
    var n = 0;
    if (!obj || !names) return null;
    for (var k in obj) {
      if (n < max && has(obj, k) && names[k] === 1 && ok(obj[k])) {
        o[k] = obj[k];
        n++;
      }
    }
    return n > 0 ? o : null;
  }

  function nameSet(list) {
    if (!Array.isArray(list) || list.length > 200) return null;
    var o = Object.create(null);
    for (var i = 0; i < list.length; i++) if (typeof list[i] === 'string' && NAME.test(list[i])) o[list[i]] = 1;
    return o;
  }

  var standard = nameSet(STANDARD);

  function iso(ms) {
    return new Date(ms).toISOString();
  }

  function newId() {
    var bytes = new Uint8Array(16);
    try {
      win.crypto.getRandomValues(bytes);
    } catch (e) {
      for (var i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    var s = '';
    for (var j = 0; j < 16; j++) s += String.fromCharCode(bytes[j]);
    return win.btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function store() {
    try {
      return win.localStorage;
    } catch (e) {
      return null;
    }
  }

  function drop() {
    try {
      store().removeItem(STORE);
    } catch (e) {
      /* storage is blocked: nothing to delete */
    }
  }

  function save() {
    try {
      store().setItem(STORE, JSON.stringify(rec));
      saved = true;
    } catch (e) {
      saved = false;
    }
  }

  function touchOk(t) {
    return t && typeof t === 'object' && typeof t.t === 'number' && typeof t.p === 'string';
  }

  /** the stored record, checked, with what has run out removed; null when none or not ours */
  function load() {
    try {
      var r = JSON.parse(store().getItem(STORE));
      var now = here.at;
      if (!r || r.v !== 1 || typeof r.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(r.id) || !touchOk(r.f) || !touchOk(r.l)) return null;
      if (typeof r.s !== 'number' || now - r.s > 90 * DAY || now - r.f.t > 395 * DAY) {
        drop();
        return null;
      }
      if (r.c && (typeof r.ca !== 'number' || now - r.ca > 90 * DAY)) {
        delete r.c;
        delete r.ca;
        try {
          store().setItem(STORE, JSON.stringify(r));
        } catch (e) {
          /* blocked */
        }
      }
      return r;
    } catch (e) {
      return null;
    }
  }

  /** put this page into the record: the first visit stays, the latest is replaced by a marked visit */
  function commit() {
    if (stopped || done || !mode) return;
    var v = pick(here.params, values, 50);
    var c = pick(here.params, clicks, 20);
    var hasV = Object.keys(v).length > 0;
    var hasC = Object.keys(c).length > 0;
    var t = { t: here.at, p: here.page };
    if (here.referrer) t.r = here.referrer;
    if (hasV) t.v = v;
    var r = rec;
    if (!r) {
      r = { v: 1, id: newId(), k: 0, s: here.at, f: t, l: t };
    } else {
      // a direct visit never replaces the latest; one from another website does after 30 quiet minutes
      if (hasV || hasC || (here.other && here.at - r.l.t > 30 * 60000)) r.l = t;
      r.s = here.at;
    }
    if (hasC) {
      r.c = c;
      r.ca = here.at;
    }
    if (consent) r.k = 1;
    rec = r;
    done = true;
    save();
  }

  function cookie(name) {
    var all = String(doc.cookie).split('; ');
    for (var i = 0; i < all.length; i++) {
      if (all[i].indexOf(name + '=') === 0) return all[i].slice(name.length + 1);
    }
    return '';
  }

  /** the Meta cookies, only with a kept and stored fbclid (the cookie must belong to that click) */
  function meta(c) {
    var id = c.fbclid;
    if (!id) return;
    var fbc = cookie('_fbc');
    if (ok(fbc) && /^fb\.\d+\.\d+\./.test(fbc) && fbc.slice(-id.length) === id) c.fbc = fbc;
    var fbp = cookie('_fbp');
    if (ok(fbp) && /^fb\.\d+\.\d+\.\d+$/.test(fbp)) c.fbp = fbp;
  }

  /** a visit over 8 KiB is left out whole, as the server does */
  function fit(v) {
    var j = JSON.stringify(v);
    var n = typeof TextEncoder === 'function' ? new TextEncoder().encode(j).length : j.length;
    return n > 8192 ? null : v;
  }

  function touchOut(t) {
    var o = { at: iso(t.t) };
    if (t.p) o.page = t.p;
    if (t.r) o.referrer = t.r;
    var v = keep(t.v, values, 50);
    if (v) o.values = v;
    return o;
  }

  /** the full visit; null without settings or without consent. The one place that decides. */
  function stored() {
    if (stopped || !mode || !done || (mode === 'wait' && !consent)) return null;
    // a page left open for days: the limits are checked now, not only when the page loaded
    var now = Date.now();
    if (now - rec.s > 90 * DAY || now - rec.f.t > 395 * DAY) return null;
    var out = {};
    if (saved) out.visitor_id = rec.id;
    out.first = touchOut(rec.f);
    out.latest = touchOut(rec.l);
    var c = rec.c && now - rec.ca <= 90 * DAY ? keep(rec.c, clicks, 20) : null;
    if (c) {
      meta(c);
      out.click_ids = c;
      out.clicked_at = iso(rec.ca);
    }
    return fit(out);
  }

  /** what getVisit() gives: the full visit, with the website's own visitor id (site_id) and this page's code (auto) when known */
  function visit() {
    if (mode || stopped) {
      var v = stored();
      if (!v) return null;
      var id = waMode === 'site_id' ? siteId() : '';
      if (id) v.site_visitor_id = id;
      if (waMode === 'auto' && tapCode) v.whatsapp_ref = tapCode;
      return fit(v);
    }
    // mode unknown: this page's campaign values only
    var u = pick(here.params, standard, 50);
    return Object.keys(u).length > 0 ? fit({ latest: { at: iso(here.at), values: u } }) : null;
  }

  /** XXXXX-XXXXX: 10 random signs of 32 (no I, L, O, U); throws without secure random */
  function makeCode() {
    var a = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    var b = new Uint8Array(10);
    var c = '';
    win.crypto.getRandomValues(b);
    // ten equal bytes cannot come from a working random source: no code
    for (var i = 1; i < 10 && b[i] === b[0]; i++);
    if (i === 10) throw new Error('no random');
    for (i = 0; i < 10; i++) c += a.charAt(b[i] & 31);
    return c.slice(0, 5) + '-' + c.slice(5);
  }

  /** the decoded, lower-cased name of one query part ('' when it cannot be decoded) */
  function named(part) {
    try {
      return decodeURIComponent(part.split('=')[0].replace(/\+/g, ' ')).toLowerCase();
    } catch (e) {
      return '';
    }
  }

  /** the parsed address when it is a WhatsApp one (no user or password), else null; throws for what is no address */
  function waUrl(href) {
    var u = new URL(href);
    var wa = u.protocol === 'whatsapp:' || (u.protocol === 'https:' && /^(wa\.me|api\.whatsapp\.com|web\.whatsapp\.com)$/.test(u.hostname));
    return wa && !u.username && !u.password ? u : null;
  }

  function isWa(href) {
    try {
      return waUrl(href) !== null;
    } catch (e) {
      return false;
    }
  }

  /** the phone number a WhatsApp address opens a chat with (digits only), '' for a share link or any other address */
  function phoneOf(href) {
    try {
      var u = waUrl(href);
      var p = '';
      if (!u) return '';
      if (u.protocol === 'https:' && u.hostname === 'wa.me') {
        var m = /^\/\+?([0-9]{7,15})\/?$/.exec(u.pathname);
        p = m ? m[1] : '';
      } else if (/^\/*send\/?$/.test(u.protocol === 'whatsapp:' ? u.hostname + u.pathname : u.pathname)) {
        // whatsapp://send?phone=: newer browsers read "send" as the host, older ones as the path
        p = (u.searchParams.get('phone') || '').replace(/[\s+().-]/g, '');
      }
      return PHONE.test(p) ? p : '';
    } catch (e) {
      return '';
    }
  }

  /** a WhatsApp address with a phone number of the business (any number when it lists none) */
  function ours(href) {
    var p = phoneOf(href);
    return p !== '' && (waNumbers.length === 0 || waNumbers.indexOf(p) > -1);
  }

  /** a WhatsApp address with 'Ref: code' as the last line of its text, the rest as written; '' for any other address */
  function addRef(href, code) {
    var u = waUrl(href);
    if (!u) return '';
    var h = href.indexOf('#');
    var rest = h < 0 ? href : href.slice(0, h);
    var hash = h < 0 ? '' : href.slice(h);
    var q = rest.indexOf('?');
    var ref = encodeURIComponent('Ref: ' + code);
    if (q < 0) return rest + '?text=' + ref + hash;
    var parts = rest.slice(q + 1) ? rest.slice(q + 1).split('&') : [];
    var at = -1;
    var odd = false;
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].slice(0, 5) === 'text=') {
        if (at < 0) at = i;
      } else if (named(parts[i]) === 'text') {
        odd = true;
      }
    }
    // "te%78t=" or "TEXT=" with no plain "text=": the receiver may read that one, so the link stays as written
    if (at < 0 && odd) return '';
    if (at < 0) parts.push('text=' + ref);
    else parts[at] += (parts[at].length > 5 ? '%0A' : '') + ref;
    return rest.slice(0, q + 1) + parts.join('&') + hash;
  }

  /** one request to the tap route: in the background, no cookie, no Referer, no header (no preflight); never waited for */
  function send(body) {
    var p = fetch(base + '/v1/public/websites/' + encodeURIComponent(key) + '/whatsapp-taps', {
      method: 'POST',
      body: JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      mode: 'cors',
      keepalive: true
    });
    if (p && typeof p.catch === 'function') p.catch(function () {});
  }

  /** the address with this page's code, code and visit sent in the background; '' when anything is missing. `any`: every
   *  WhatsApp address (a marked link, crmTracking.whatsapp); else only one with a phone number of the business */
  function tap(href, any) {
    // checked first: in mode auto every link click of the page comes here
    if (!any && !ours(href)) return '';
    var v = stored();
    if (!v || !key || !base) return '';
    // a page left open for days: a code older than a day is replaced by a new one, sent again
    if (tapCode && Date.now() - tapAt > DAY) {
      tapCode = '';
      tapSent = false;
    }
    var code = tapCode || makeCode();
    var out = addRef(href, code);
    if (!out) return '';
    if (!tapSent) {
      // marked as sent before the call: a page whose fetch gives no promise back must not send again at every tap
      tapSent = true;
      tapCode = code;
      tapAt = Date.now();
      try {
        send({ code: code, visit: v });
      } catch (e) {
        /* the code stays in the link; the server will not know it */
      }
    }
    return out;
  }

  /** the page's own address back on a link we changed; if the page changed it meanwhile, only our line is taken out */
  function undo(item) {
    var i = touched.indexOf(item);
    if (i > -1) touched.splice(i, 1);
    try {
      var now = item.a.getAttribute('href');
      if (now === item.out) item.a.setAttribute('href', item.was);
      else if (now && now.indexOf(item.ref) > -1) item.a.setAttribute('href', now.replace('%0A' + item.ref, '').replace(item.ref, ''));
    } catch (e) {}
  }

  /** a click on a marked link: the address gets the code before the browser follows it, and is given back right after */
  function onTap(e) {
    try {
      // the browser also sends "auxclick" for a right click (button 2): that is no tap
      if (e.button > 1) return;
      var t = e.target;
      if (!t || !t.closest) return;
      var m = t.closest('a[data-crm-whatsapp]');
      if (waMode === 'site_id') {
        // a page that set its own window.open after this script did (from an earlier copy of the browser's one) is wrapped
        // again here, before the page's click code runs: in this mode the wrapper never changes the arguments, so the order of
        // the wrappers does not matter, and one click sends at most once
        wrapOpen();
        // no link and no text changes, marked links included: only the id is read and sent
        var l = m || t.closest('a[href]');
        if (l && (m ? isWa(l.href) : ours(l.href))) siteStart();
        return;
      }
      var a = m || (waMode === 'auto' ? t.closest('a[href]') : null);
      if (!a || (tapCode && a.href.indexOf(encodeURIComponent('Ref: ' + tapCode)) > -1)) return;
      var was = a.getAttribute('href');
      var out = was !== null && tap(a.href, !!m);
      if (!out) return;
      var item = { a: a, was: was, out: out, ref: encodeURIComponent('Ref: ' + tapCode) };
      touched.push(item);
      a.setAttribute('href', out);
      setTimeout(function () {
        undo(item);
      }, 0);
    } catch (x) {}
  }

  // ---- mode site_id: the website's own visitor id (PADR-105) ----

  /** a value that is exactly one id of the website's pattern, 6 to 100 signs of [A-Za-z0-9._:-] */
  function idOk(v) {
    return typeof v === 'string' && ID_SIGNS.test(v) && siteRe !== null && siteRe.test(v);
  }

  /** a dotted page variable the page made itself; a function there (never a built-in one) is called once, with no arguments
   *  (page code: the caller catches) */
  function fromPage(path) {
    var parts = path.split('.');
    if (NOT_PAGE.test(parts[0])) return null;
    var o = win;
    var up = null;
    for (var i = 0; i < parts.length; i++) {
      if (o === null || (typeof o !== 'object' && typeof o !== 'function')) return null;
      up = o;
      o = o[parts[i]];
    }
    if (typeof o !== 'function') return o;
    if (Function.prototype.toString.call(o).indexOf('[native code]') > -1) return null;
    return o.call(up);
  }

  /** the id from its place now, when it matches; '' otherwise. Never throws */
  function liveId() {
    var v = null;
    try {
      if (siteSource === 'local_storage') v = store().getItem(siteName);
      else if (siteSource === 'session_storage') v = win.sessionStorage.getItem(siteName);
      else if (siteSource === 'global') v = fromPage(siteName);
      else if (siteSource === 'cookie') {
        v = cookie(siteName);
        if (v && !idOk(v)) {
          try {
            v = decodeURIComponent(v);
          } catch (x) {
            v = null;
          }
        }
      }
    } catch (e) {
      v = null;
    }
    return idOk(v) ? v : '';
  }

  /** keep the id in this browser's record (never sent from here) */
  function keepId(id) {
    if (rec && rec.sid !== id) {
      rec.sid = id;
      save();
    }
  }

  /** the id now, else the one this browser's record kept at an earlier click or page hide */
  function siteId() {
    var id = liveId();
    if (id) {
      keepId(id);
      return id;
    }
    return rec && idOk(rec.sid) ? rec.sid : '';
  }

  /** one read of a click; the last one may take the kept id. Sent at most once per click */
  function siteTry(c, last) {
    try {
      if (c.sent) return;
      var id = liveId();
      if (id) keepId(id);
      else if (last && rec && idOk(rec.sid)) id = rec.sid;
      var v = id && stored();
      if (!v) return;
      c.sent = true;
      send({ site_id: id, visit: v });
    } catch (e) {}
  }

  /** a WhatsApp click (or window.open, or crmTracking.whatsapp): the id is read at once, at the end of this click (another
   *  tracker may make it in its own click code) and a moment later */
  function siteStart() {
    if (siteClick || siteRe === null || !key || !base || !stored()) return;
    var c = { sent: false };
    siteClick = c;
    siteTry(c, false);
    setTimeout(function () {
      siteTry(c, true);
      if (siteClick === c) siteClick = null;
    }, 0);
  }

  /** the end of the same click (a bubble listener on window): the id read again, after the page's own click code; and a link
   *  the page's click code made a WhatsApp one (some sites write the address at the click) still counts, once per click */
  function siteEnd(e) {
    if (siteClick) {
      siteTry(siteClick, false);
      return;
    }
    try {
      if (waMode !== 'site_id' || !e || e.button > 1 || !e.target || !e.target.closest) return;
      var l = e.target.closest('a[href]');
      if (l && ours(l.href)) siteStart();
    } catch (x) {}
  }

  /** page hide: the id is read into this browser's record only, so the next click has it; nothing is sent */
  function onHide() {
    try {
      if (waMode !== 'site_id' || siteRe === null || stopped || !mode || !done || (mode === 'wait' && !consent)) return;
      var id = liveId();
      if (id) keepId(id);
    } catch (e) {}
  }

  // ---- window.open (modes auto and site_id) ----

  /** what window.open of this address does: auto, the address with the code; site_id, the visit recorded; '' unchanged */
  function opening(u) {
    if (u === null || u === undefined) return '';
    var href = String(u);
    if (waMode === 'site_id') {
      if (ours(href)) siteStart();
      return '';
    }
    return waMode === 'auto' ? tap(href, false) : '';
  }

  /** wraps window.open (again when the page replaced it); any fault calls the original with the original arguments */
  function wrapOpen() {
    var real = win.open;
    if (typeof real !== 'function' || real.crmTracking === 1) return;
    var wrapped = function () {
      var args = arguments;
      try {
        var out = opening(arguments[0]);
        if (out) {
          args = Array.prototype.slice.call(arguments);
          args[0] = out;
        }
      } catch (e) {
        args = arguments;
      }
      return real.apply(this === undefined || this === null ? win : this, args);
    };
    wrapped.crmTracking = 1;
    win.open = wrapped;
  }

  // ---- settings ----

  /** a place of that kind the script may read (as the server checks it) */
  function placeOk(src, name) {
    if (typeof name !== 'string' || name.length < 1 || name.length > 100) return false;
    if (src === 'local_storage' || src === 'session_storage') return !CONTROL.test(name) && name.trim() === name;
    if (src === 'cookie') return COOKIE_NAME.test(name);
    if (src === 'global') return GLOBAL_PATH.test(name) && !/(^|\.)(__proto__|prototype|constructor)(\.|$)/.test(name);
    return false;
  }

  /** the settings' WhatsApp part; absent or of another shape: mode marked, as before */
  function applyWhatsapp(w) {
    if (!w || typeof w !== 'object' || (w.mode !== 'auto' && w.mode !== 'site_id')) return;
    var list = Array.isArray(w.numbers) ? w.numbers : [];
    var n = [];
    for (var i = 0; i < list.length && n.length < 10; i++) {
      if (typeof list[i] === 'string' && /^[1-9][0-9]{6,14}$/.test(list[i])) n.push(list[i]);
    }
    // numbers listed but none readable: no number matches (never "any number")
    if (list.length > 0 && n.length === 0) n.push('-');
    var s = w.site_id;
    if (w.mode === 'site_id' && s && typeof s === 'object' && placeOk(s.source, s.name) && typeof s.pattern === 'string' && s.pattern !== '' && s.pattern.length <= 1000) {
      try {
        siteRe = new RegExp('^(?:' + s.pattern + ')$', 'u');
        siteSource = s.source;
        siteName = s.name;
      } catch (e) {
        siteRe = null;
      }
    }
    waNumbers = n;
    waMode = w.mode;
    wrapOpen();
  }

  function readyInfo() {
    return { loaded: mode !== '', whatsapp: waMode };
  }

  function callReady(cb) {
    try {
      cb(readyInfo());
    } catch (e) {}
  }

  /** the settings request is over (answered or not): every ready() callback once */
  function settled() {
    known = true;
    var list = waiting;
    waiting = [];
    for (var i = 0; i < list.length; i++) callReady(list[i]);
  }

  function setConsent(yes) {
    if (yes === true) {
      consent = true;
      stopped = false;
      if (!mode) return; // applied when the settings arrive
      if (done) {
        rec.k = 1;
        save();
      } else {
        begin();
      }
    } else if (yes === false) {
      consent = false;
      stopped = true;
      // the code and what was sent are forgotten, and any link still carrying a code gets its own address back
      tapCode = '';
      tapSent = false;
      tapAt = 0;
      touched.slice().forEach(undo);
      done = false;
      rec = null;
      saved = false;
      drop();
    }
  }

  /** the settings answer: used only when it has the expected shape */
  function apply(d) {
    var m = d && d.consent;
    var v = d && nameSet(d.values);
    var c = d && nameSet(d.clicks);
    if ((m !== 'immediate' && m !== 'wait') || !v || !c) return;
    mode = m;
    values = v;
    clicks = c;
    try {
      applyWhatsapp(d.whatsapp);
    } catch (e) {
      /* a WhatsApp part that cannot be read: mode marked */
    }
    if (!stopped && (mode === 'immediate' || consent)) begin();
  }

  /** the first touch of storage: only when storing is allowed (immediate mode, or consent given) */
  function begin() {
    rec = load();
    // a record from before the business chose to wait has no consent mark: it goes
    if (mode === 'wait' && rec && !rec.k) {
      drop();
      rec = null;
    }
    commit();
  }

  function init() {
    var s = doc.currentScript || doc.querySelector('script[data-website][src*="/t/v1."]');
    key = (s && s.getAttribute('data-website')) || '';
    try {
      base = new URL(s.src).origin;
    } catch (e) {
      base = '';
    }
    var ref = address(doc.referrer);
    here = {
      at: Date.now(),
      page: address(location.href),
      referrer: ref,
      other: ref !== '' && host(ref) !== host(location.href),
      params: Array.from(new URLSearchParams(location.search)).slice(0, 300)
    };
    win.crmTracking = {
      version: 1,
      getVisit: function () {
        try {
          return visit();
        } catch (e) {
          return null;
        }
      },
      whatsapp: function (u) {
        try {
          if (waMode === 'site_id') {
            if (isWa(String(u))) siteStart();
            return u;
          }
          return tap(String(u), true) || u;
        } catch (e) {
          return u;
        }
      },
      ready: function (cb) {
        try {
          if (typeof cb !== 'function') return;
          if (known) callReady(cb);
          else if (waiting.length < 100) waiting.push(cb);
        } catch (e) {}
      },
      consent: function (yes) {
        try {
          setConsent(yes);
        } catch (e) {}
      }
    };
    // not "contextmenu", and "auxclick" of the right button is skipped in onTap: a right click changes nothing and sends nothing
    ['click', 'auxclick'].forEach(function (n) {
      doc.addEventListener(n, onTap, true);
      // the end of the same click, after the page's own click code (mode site_id)
      if (typeof win.addEventListener === 'function') win.addEventListener(n, siteEnd);
    });
    if (typeof win.addEventListener === 'function') win.addEventListener('pagehide', onHide);
    doc.addEventListener('visibilitychange', function () {
      if (doc.visibilityState === 'hidden') onHide();
    });
    if (win.crmTrackingConsent === true) consent = true;
    else if (win.crmTrackingConsent === false) setConsent(false);
    if (!key || key.length > 100 || !base) {
      settled();
      return;
    }
    var o = { credentials: 'omit', referrerPolicy: 'no-referrer', mode: 'cors' };
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) o.signal = AbortSignal.timeout(5000);
    fetch(base + '/v1/public/websites/' + encodeURIComponent(key) + '/tracking', o)
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(apply)
      .catch(function () {})
      .then(settled);
  }

  try {
    if (!(win.crmTracking && win.crmTracking.version)) init(); // a second copy of this file stops here
  } catch (e) {
    /* the page never notices */
  }
})(window, document);
