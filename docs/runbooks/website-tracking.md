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

A fifth thing, if the business has a WhatsApp button: when a customer taps it, the message the customer is about to send gets a
short reference code on its last line (for example `Ref: K7M2Q-9XWRT`). The customer can delete the code before sending; then the
message still arrives, but without the campaign it came from. The code only joins the message to the visit and is worthless after
that. Under Integrations, WhatsApp, Website tracking, each website picks one of three setups (section 5): only the buttons your
developer marked (the default), every WhatsApp button the script finds by itself, or no code at all because your website already
puts its own visitor ID in the message.

Everything below is **for your web developer**.

## What is live, and where the website key is

Live with M16-04: the script (`/t/v1.js`), its settings address (`GET /v1/public/websites/{key}/tracking`), the optional `visit` on
`POST /v1/public/forms/{form_key}/submissions` and `POST /v1/form-submissions`, the copied form code, and with M16-06 the WhatsApp
button of the script (section 5; its address is `POST /v1/public/websites/{key}/whatsapp-taps`) and "Link to a lead" in the inbox.
Not built yet: the screen that shows the website key. It will be under Ads, Websites. Until it exists the app cannot fill the key
into the copied form code, so the script line below has to be written with the key you were given.

## 1. The script line (every page)

```html
<script async src="https://crm.example.com/t/v1.js" data-website="YOUR-WEBSITE-KEY" referrerpolicy="no-referrer"></script>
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

Shape: `{ visitor_id, first, latest, click_ids, clicked_at, site_visitor_id, whatsapp_ref }`; `first` and `latest` are
`{ at, page, referrer, values }`. The last two are there only when known (section 5): `site_visitor_id` is your website's own
visitor ID (setup "my site has its own ID"), read again at every call; `whatsapp_ref` is this page's WhatsApp code after a tap
(setup "find my buttons"). A server from before M15-S7 drops both.

Before the settings arrive (slow, blocked, 429 or an error) the mode is not known. Then `getVisit()` gives only the `utm_` values of
this page from memory, also when the business waits for consent: no click id, no visitor id, no cookie, and nothing is read or kept in
the browser. After `consent(false)` it gives `null`.

A hidden form field named like a click id (for example `gclid`) is moved into the visit by the server and is not kept among the
answers unless your form map uses it.

## 5. The WhatsApp button

Each website has one WhatsApp setup (Integrations, WhatsApp, Website tracking). The script line is the same for all three.

| Setup | Mode | What the script does |
|---|---|---|
| Only marked buttons (default) | `marked` | Links marked `data-crm-whatsapp` get the code (5.1). Nothing else. |
| Find my WhatsApp buttons by itself | `auto` | As `marked`, and also every other WhatsApp link with a phone number, and `window.open` of one (5.2). |
| My site already adds its own visitor ID | `site_id` | No link and no text ever changes. At a WhatsApp click the script reads your ID and sends it with the visit (5.3). |
| My developer will connect it | any | The JavaScript calls of 5.4, in every mode. |

A copy of the script from before this change behaves as `marked` in every setup; it is replaced within about an hour.

### 5.1 Marked links (every mode but `site_id`)

Mark the business's own WhatsApp link with `data-crm-whatsapp`. Only marked links are changed, so a share button or somebody else's
number is never touched:

```html
<a href="https://wa.me/971500000000?text=Hello%20there" data-crm-whatsapp>Chat with us on WhatsApp</a>
```

What happens when a visitor clicks it (also with the keyboard or a middle click; "open in a new tab" from the right-click menu carries no code):

- The script makes a random code in the browser (`XXXXX-XXXXX`, 10 signs without I, L, O and U) and adds it to the message as a new
  last line: the text `Hello there` becomes `Hello there`, a line break and `Ref: K7M2Q-9XWRT`. Text you wrote in the link stays, and so does the
  rest of the address. A link with no text gets only the reference line. If the address has a `text` written another way
  (`te%78t=`, `TEXT=`) and no plain `text=`, the link is left as it was written. With two `text=` the line goes to the first.
- The code is in the opened address only. The script gives the link its own address back right after the click (a moment later,
  before anyone can look at it), so "copy link address" and "open in a new tab" give the clean address. A right click changes nothing.
- At the same moment the script sends the code and the visit to the CRM in the background (`keepalive`, no cookie, no `Referer`).
  The link never waits for it and is never stopped: WhatsApp opens at once.
- The CRM keeps the visit for at most 7 days under the code's fingerprint (never the code itself). When the customer's message
  with that code arrives, the visit joins that conversation, once. Only the names the business keeps are stored.
- The same page makes one code: a second tap, or a second marked link, uses it again and sends nothing more. A page left open for
  more than a day makes a new code at the next tap and sends it. A visit is used only inside its limits (90 days after the last page
  view, 13 months after the first visit, click ids 90 days after the click), also on a page that stays open.
- A visitor who refuses (`consent(false)`) after a tap: the script forgets the code, and the visit already on the server stays there
  for up to 7 days. It is used only if that message is sent. After a new consent the next tap makes a new code.
- People who share one browser share its visit: the script cannot tell them apart.
- Accepted addresses: `https://wa.me/...`, `https://api.whatsapp.com/...`, `https://web.whatsapp.com/...` and `whatsapp://...`.
  Anything else opens unchanged.

### 5.2 `auto`: the script finds the WhatsApp buttons

Nothing to mark. At every click (and middle click) the script looks at the link that was pressed, also links your page adds later
and links in a single-page app, because it listens once on the whole document:

- A link to `https://wa.me/<number>`, `https://api.whatsapp.com/send?phone=<number>`, `https://web.whatsapp.com/send?phone=<number>`
  or `whatsapp://send?phone=<number>` gets the code exactly as a marked link (5.1), and the link gets its own address back right
  after the click. The number is read as digits (a `+`, spaces, brackets or dashes in `phone=` are ignored), 7 to 15 of them.
- If the business listed its WhatsApp numbers, only links to those numbers get the code. With no number listed, any number does.
- A link **without a phone number** is never touched: "share on WhatsApp" links (`wa.me/?text=...`, `send?text=...`), group invites
  (`chat.whatsapp.com`) and anything that is not WhatsApp.
- A link marked `data-crm-whatsapp` still gets the code, whatever its number: you marked it.
- `window.open` of such an address (most chat widgets) gets the same code: the script wraps `window.open` once and calls the original
  with the same arguments, only the address changed. Any fault inside the script calls the original with the original arguments.
- A page that sets `location.href` to WhatsApp cannot be seen. Use `crmTracking.whatsapp(url)` there (5.4).

### 5.3 `site_id`: your site already adds its own visitor ID

For a website whose own tracker already writes a visitor ID into the WhatsApp message. The script **never changes any link or
text**, marked links included: no `Ref:` line ever.

Set in the CRM, per website: where the ID is, and its pattern.

- Where: a `localStorage` key, a `sessionStorage` key, a cookie name, or a page variable (`global`): a dotted path of at most 5
  names, such as `myTracker.visitorId`, from `window`. If the path ends at a function, the script calls it once with no arguments,
  inside try/catch, and uses a string answer only. A path may not start at the browser's own objects (`window`, `document`,
  `location`, `navigator`, the storages and the like), and a built-in function is never called. A variable made with `let` or
  `const` at the top of a script is not on `window` and cannot be read; put it on an object, or use a storage key.
- The pattern: the server checks it and gives the script the checked form. The ID is used only when the **whole** value matches it
  and has 6 to 100 signs of `A-Z a-z 0-9 . _ : -`.

What happens at a click on a WhatsApp link of the business (the same links as 5.2, a marked WhatsApp link, `window.open` of one, or
`crmTracking.whatsapp(url)`):

- The script reads the ID at once, again at the end of the same click (after your tracker's own click code, which may make the ID
  only then) and once more a moment later. When one of them finds it, the ID and the visit go to the CRM in the background
  (`{"site_id": "...", "visit": {...}}`, `keepalive`, no cookie, no `Referer`), once per click. The link is never waited for or
  stopped.
- When the page is hidden or closed, the script only reads the ID into this browser's own record, so the next click has it even if
  your tracker is slow then. **Nothing is sent when the page is hidden or closed**, and nothing is sent for a visitor who never
  clicks WhatsApp or sends a form.
- The CRM keeps only a fingerprint of (website, ID) with the visit, for at most 7 days. When the customer's message carrying that
  ID arrives, it joins the newest visit recorded before the message, once.
- `getVisit()` carries the ID as `site_visitor_id` (read again at every call), so a form lead has it too.
- Consent is the same as for codes: with "wait for cookie consent" and no consent yet, the ID is not read, kept or sent.

### 5.4 For your developer: the JavaScript calls

Guard every call with `window.crmTracking ?` (the script may be blocked). None of them ever throws.

`crmTracking.ready(callback)` calls `callback({ loaded, whatsapp })` once the settings request is over (at once if it already is):
`loaded` is `false` when the settings did not load (then nothing is tracked), `whatsapp` is `marked`, `auto` or `site_id`. A
callback that throws does not stop the others. If the settings request never ends, the callback is not called.

```js
if (window.crmTracking) window.crmTracking.ready(function (info) { /* info.whatsapp: 'marked' | 'auto' | 'site_id' */ });
```

For a button the script cannot reach (a button that opens WhatsApp from your own code), ask for the address instead:

```js
var url = window.crmTracking ? window.crmTracking.whatsapp('https://wa.me/971500000000?text=Hello') : 'https://wa.me/971500000000?text=Hello';
window.open(url, '_blank', 'noopener');
```

`whatsapp(url)` gives the address with the code at once, or the same address when anything is missing. In `site_id` it gives the
same address and records the visit with your ID, as a click does. Use it also when your page stops
the click and opens the link itself a moment later ("count the click, then go"): by then the link has its clean address again.

When there is **no code**, the link opens exactly as before: the script is blocked or broken, the settings did not load, the business
waits for consent and the page has not given it (section 3), there is no visit, the browser has no secure random source, the address is
not a WhatsApp address, or the random source is broken (ten equal bytes). A request that cannot be made or fails later (the server is
down) changes nothing for the customer: the code is in the message and joins nothing.

A customer who deletes or changes the code arrives **without the campaign**. The conversation works as usual. The campaign can still
be linked later by staff: in the conversation, More actions, "Link to a lead" fills the lead's empty campaign details from the
conversation when the conversation already has them (for example from an ad click). It never overwrites what the lead has and never
changes its first source. A person who may not change leads gets the link only.

Say to your customers what the code is: the message will hold a short reference code, and the customer can delete it.

Not proven yet: how reliably a phone finishes the background request while it switches to the WhatsApp app. Test it once on a real
iPhone and a real Android phone before relying on the numbers. Whether Gallabox passes on the ad data of a click-to-WhatsApp ad is
unproven until a real ad click.

## 6. Limits to know

- A page that changes its address without loading (a single-page app) is read once, at load. Its WhatsApp clicks are still seen.
- The script writes nothing to the browser console, ever; check a setup with the live check on the Website tracking page.
- The settings request carries an `Origin` header only when the page is on another origin than the CRM. Host your pages on your own
  website (the normal case) and list that origin in the website's allowed origins.
- The server host should not keep the visitor's IP address or `Referer` for `/t/` requests in its access logs.
- Visits are public input that anybody can invent: they change a marketing label, never access or consent.
