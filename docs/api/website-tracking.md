# Website tracking: the script, `getVisit()` and your own forms

## In four sentences (for the business owner)

1. The tracking script remembers how a visitor first came to your website and how they came the last time (for example from an
   advert), and adds that to the lead when the visitor sends a form.
2. To switch it on, your web developer puts one line of code on every page of your website; the form works the same with or
   without it.
3. The visitor's browser keeps a small record for your website only: a random number, the first and the latest visit, and the
   click numbers of your adverts. No cookie is set and nothing is sent to us before the visitor sends a form.
4. If you chose "wait for cookie consent", nothing new is kept in the browser until your page says the visitor agreed.
   A record made before you chose to wait stays there, unused, until the visitor agrees (it is then replaced) or refuses (it is
   deleted).

Everything below is **for your web developer**.

## What is live, and where the website key is

Live with M16-04: the script (`/t/v1.js`), its settings address (`GET /v1/public/websites/{key}/tracking`), the optional `visit` on
`POST /v1/public/forms/{form_key}/submissions` and `POST /v1/form-submissions`, and the copied form code.
Not built yet: the screen that shows the website key. It will be under Ads, Websites. Until it exists the app cannot fill the key
into the copied form code, so the script line below has to be written with the key you were given.

## 1. The script line (every page)

```html
<script async src="https://YOUR-CRM-ADDRESS/t/v1.js" data-website="YOUR-WEBSITE-KEY" referrerpolicy="no-referrer"></script>
```

- Put it on every page, not only on the page with the form. The campaign values of the first page are in its address; a page
  without the script never sees them.
- The key is public (it is in your page source). It gives out only a list of URL names and a mode. The page's origin must be in
  the website's allowed origins, or the settings request gets a 404 and nothing is kept.
- The script calls only the address it came from. It sends no cookie, no `Referer` and no page address. Nothing about the visitor
  leaves the browser until the visitor sends a form. No third-party request. Allow `script-src` and `connect-src` for the CRM
  address in your content security policy.
- The script is `v1.js`. A change that could break pages gets a new file (`v2.js`). A repair of `v1.js` reaches websites within
  about an hour (the file is cached for one hour); it is not instant. There is no `integrity` hash, because every repair would
  break the pages that carry the old one.

## 2. What the browser keeps

One `localStorage` entry (`crm_tracking`) on your website only: a random visitor id, the first and the latest visit (address
without query or fragment, referrer, kept values), the kept click ids and when they came. No cookie is set.

- Only the names the business keeps in its settings are kept. An empty value is never kept. A click id is never a value. A page
  address or referrer longer than 500 characters is left out, never cut.
- The first visit stays. The latest is replaced by a visit with a kept value or click id, or by a visit from another website after
  30 quiet minutes. A direct visit, or one from your own pages, does not replace it. A new click id replaces all older ones together.
- Browser storage has no expiry of its own. The script stops using a record 90 days after the visitor's last page view, or 13
  months after the first visit, whichever comes first, and click ids 90 days after the click. The record is removed at the next
  visit after that, when the script runs and storing is allowed. A visitor who never returns keeps the old entry in the browser
  until they clear it. Safari may forget script-written storage after 7 days without a visit, and Private Browsing can hide
  campaign values. The script does not work around either.
- The Facebook cookies `_fbc` and `_fbp` (set by your Meta pixel) are read only when a kept `fbclid` is in the visit. `_fbc` is used
  only when it ends with that `fbclid`. The business does not list them; they follow the `fbclid`.

## 3. Waiting for consent

When the business chose "wait for cookie consent", the script keeps nothing new in the browser until your page says the visitor agreed.
Without consent it neither reads nor writes the browser storage on that page, and `getVisit()` gives `null` once the settings are
known (before they arrive, see section 4). The choice counts for one page load: on every load where the visitor has already agreed,
say so again. Outdated records are cleaned up at that call. A record
made before the business chose to wait stays in the browser, unused, until the visitor agrees (it is then replaced) or your page
calls `consent(false)` (it is deleted).

```js
// The visitor has agreed (set it before the script loads), and again when they agree on this page.
// Safe on pages where the script is blocked or missing.
window.crmTrackingConsent = true;
if (window.crmTracking) window.crmTracking.consent(true);
```

```js
// The visitor withdraws: deletes the record and stops on this page.
window.crmTrackingConsent = false;
if (window.crmTracking) window.crmTracking.consent(false);
```

`window.crmTrackingConsent = false` set before the script loads has the same effect as `consent(false)`; `true` set before it loads
counts as `consent(true)`. A value set after the script has loaded changes nothing by itself, so call `consent()` too. In the
mode "immediate" nothing needs to be called, but `consent(false)` still deletes the record and stops. Some countries ask for
consent first.

## 4. `getVisit()` for your own form

```js
var visit = null;
try { visit = window.crmTracking ? window.crmTracking.getVisit() : null; } catch (e) {}
var body = { /* your answers as before */ };
if (visit) body.visit = visit;
```

`getVisit()` answers at once from memory, gives a copy and never throws. It gives `null` when there is no visit to give: the business
waits for consent and the page has not given it, the page called `consent(false)`, or the visit is over 8 KiB. Send the visit with the
form to `POST /v1/public/forms/{form_key}/submissions` (browser) or `POST /v1/form-submissions` (your server, pass on what the browser
gave you). A missing or broken visit never stops the form.

Shape: `{ visitor_id, first, latest, click_ids, clicked_at }`; `first` and `latest` are `{ at, page, referrer, values }`.

Before the settings arrive (slow, blocked, 429 or an error) the mode is not known. Then `getVisit()` gives only the `utm_` values of
this page from memory, also when the business waits for consent: no click id, no visitor id, no cookie, and nothing is read or kept in
the browser. After `consent(false)` it gives `null`.

A hidden form field named like a click id (for example `gclid`) is moved into the visit by the server and is not kept among the
answers unless your form map uses it.

## 5. Limits to know

- A page that changes its address without loading (a single-page app) is read once, at load.
- The settings request carries an `Origin` header only when the page is on another origin than the CRM. Host your pages on your own
  website (the normal case) and list that origin in the website's allowed origins.
- The server host should not keep the visitor's IP address or `Referer` for `/t/` requests in its access logs.
- Visits are public input that anybody can invent: they change a marketing label, never access or consent.
