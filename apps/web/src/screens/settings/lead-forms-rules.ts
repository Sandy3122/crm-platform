// The pure rules of the Lead forms settings (M5-09), without React or words so they run in plain node
// (lead-forms-rules.test.ts). They mirror what the server checks (hosted-forms.ts, form-mapping.ts) so a person is told
// before a send; the server still decides. Nothing here holds an answer a lead gave.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The `?form=` value is an id and nothing else: anything else is ignored and the list is shown. */
export const isFormId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && UUID.test(value);

export const MAX_ORIGINS = 20;
export const MAX_ORIGIN_CHARS = 200;
export const MAX_FORM_RATE = 10_000;
export const MAX_SOURCE_RATE = 1_000;
export const DEFAULT_FORM_RATE = 60;
export const DEFAULT_SOURCE_RATE = 10;
/** the field a bot fills; a form can never map it (hosted-submission.ts) */
export const HONEYPOT = 'website';

export type OriginCheck = 'ok' | 'format' | 'tooLong';

/** An origin exactly as a browser sends it: `https://host[:port]`, no path; http only for localhost. */
export function checkOrigin(value: string): OriginCheck {
  if (value.length > MAX_ORIGIN_CHARS) return 'tooLong';
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return 'format';
  }
  if (u.origin !== value) return 'format';
  if (u.protocol === 'https:') return 'ok';
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
    ? 'ok'
    : 'format';
}

/** One origin to a line or separated by spaces or commas; blanks and repeats drop out. */
export function originLines(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\s,]+/)) if (part !== '') seen.add(part);
  return [...seen];
}

export type OriginsCheck =
  | { kind: 'ok' }
  | { kind: 'none' }
  | { kind: 'tooMany' }
  | { kind: 'bad'; value: string; why: 'format' | 'tooLong' };

export function checkOrigins(list: readonly string[]): OriginsCheck {
  if (list.length === 0) return { kind: 'none' };
  if (list.length > MAX_ORIGINS) return { kind: 'tooMany' };
  for (const value of list) {
    const c = checkOrigin(value);
    if (c !== 'ok') return { kind: 'bad', value, why: c };
  }
  return { kind: 'ok' };
}

export type NumberCheck = 'ok' | 'required' | 'range';

/** A whole number from 1 up to `max`. */
export function checkLimit(text: string, max: number): NumberCheck {
  const s = text.trim();
  if (s === '') return 'required';
  if (!/^\d+$/.test(s)) return 'range';
  const n = Number(s);
  return n >= 1 && n <= max ? 'ok' : 'range';
}

const FIELD_KEY = /^[a-z][a-z0-9_]{0,99}$/;
export type KeyCheck = 'ok' | 'required' | 'format' | 'reserved';

/** A key of a form's field, as the website names it (the same pattern the submission body is held to). */
export function checkFieldKey(key: string): KeyCheck {
  const k = key.trim();
  if (k === '') return 'required';
  if (k === HONEYPOT) return 'reserved';
  return FIELD_KEY.test(k) ? 'ok' : 'format';
}

export const REASONS = [
  'no_mapping',
  'unknown_option',
  'unknown_location',
  'extra_value',
  'checkbox_no_mapping',
  'consent_without_contact_point',
  'duplicate_key',
] as const;
export type Reason = (typeof REASONS)[number];

/** A reason the person can fix by mapping (or mapping again) the field: the page offers "Map this field" for these. */
export const fixableByMapping = (reason: Reason): boolean =>
  reason === 'no_mapping' ||
  reason === 'unknown_option' ||
  reason === 'unknown_location' ||
  reason === 'checkbox_no_mapping';

export const CONTACT_FIELDS = ['full_name', 'first_name', 'last_name', 'phone', 'email'] as const;
export type ContactField = (typeof CONTACT_FIELDS)[number];
export const CHANNELS = ['whatsapp', 'sms', 'email'] as const;
export type Channel = (typeof CHANNELS)[number];
export type MapKind = 'contact' | 'inquiry_field' | 'location' | 'consent' | 'ignore' | 'visit';
/**
 * What the person picks under "Where the answer goes". `ad_sharing` (M16-11a) is a tick box that is the person's yes or no to
 * sharing results with ad platforms. The API has no kind of that name: it is a `consent` with the purpose `ad_sharing`
 * (`{purpose: 'ad_sharing', choice}`), which `pickOf` and `bodyOf` translate in both directions.
 */
export type PickKind = MapKind | 'ad_sharing';
/** What a hosted form's question can be mapped to. An incoming webhook also has `visit` (SOURCE_KINDS). */
export const KINDS: readonly PickKind[] = [
  'contact',
  'inquiry_field',
  'location',
  'consent',
  'ad_sharing',
  'ignore',
];
export const SOURCE_KINDS: readonly PickKind[] = [...KINDS, 'visit'];

/** What a ticked box means for sharing results with ad platforms. */
export const SHARING_CHOICES = ['yes', 'no'] as const;
export type SharingChoice = (typeof SHARING_CHOICES)[number];

/** The kind a saved mapping shows as: a consent whose purpose is `ad_sharing` is its own pick. */
export function pickOf(map: { kind: string; target?: unknown }): PickKind {
  const target = (map.target ?? {}) as Record<string, unknown>;
  if (map.kind === 'consent' && target.purpose === 'ad_sharing') return 'ad_sharing';
  return SOURCE_KINDS.find((k) => k === map.kind) ?? 'contact';
}

/** The body the API takes for a pick: the sharing choice is sent as a consent with the purpose `ad_sharing`. */
export function sharingBody(choice: SharingChoice): { kind: 'consent'; target: Record<string, unknown> } {
  return { kind: 'consent', target: { purpose: 'ad_sharing', choice } };
}

/** A part of the lead's visit an incoming webhook can fill (M16-05); a URL value or a click id names itself. */
export const VISIT_PARTS = ['value', 'click_id', 'page', 'referrer', 'visitor_id', 'clicked_at'] as const;
export type VisitPart = (typeof VISIT_PARTS)[number];
export type Touch = 'first' | 'latest';
/** Parts that keep the first or the latest touch. */
export const hasTouch = (part: VisitPart): boolean =>
  part === 'value' || part === 'page' || part === 'referrer';
/** The click ids the server holds apart (click-ids.ts): never a URL value. */
export const CLICK_ID_NAMES = [
  'gclid',
  'gbraid',
  'wbraid',
  'fbclid',
  'fbc',
  'fbp',
  'ctwa_clid',
  'msclkid',
  'ttclid',
  'twclid',
  'li_fat_id',
  'dclid',
  'yclid',
  'srsltid',
  'epik',
  'sccid',
  'irclickid',
  'rdt_cid',
] as const;
const URL_VALUE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
export type UrlNameCheck = 'ok' | 'required' | 'format' | 'click_id';
/** The name of a URL value as the server holds it: lower case, up to 64, and never a click id. */
export function checkUrlValueName(name: string): UrlNameCheck {
  const n = name.trim();
  if (n === '') return 'required';
  if (!URL_VALUE_NAME.test(n)) return 'format';
  return (CLICK_ID_NAMES as readonly string[]).includes(n) ? 'click_id' : 'ok';
}

/** Answer-to-value pairs typed one to a line as `answer = value`; a line with no `=` is reported by its number. */
export function parsePairs(text: string): { pairs: Record<string, string>; badLine: number | null } {
  const pairs: Record<string, string> = Object.create(null) as Record<string, string>;
  let badLine: number | null = null;
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    const at = line.indexOf('=');
    const left = at < 0 ? '' : line.slice(0, at).trim();
    const right = at < 0 ? '' : line.slice(at + 1).trim();
    if (left === '' || right === '') {
      badLine ??= i + 1;
      return;
    }
    pairs[left] = right;
  });
  return { pairs, badLine };
}

const attribute = (v: string) =>
  v
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');

/**
 * The one line a web developer puts on every page of the website (docs/runbooks/website-tracking.md, section 1). The
 * address is the CRM's own; the key is public (it sits in the page source).
 */
export function scriptTag(origin: string, websiteKey: string): string {
  return `<script async src="${origin}/t/v1.js" data-website="${attribute(websiteKey)}" referrerpolicy="no-referrer"></script>`;
}

/**
 * The snippet a business pastes on its own page. Text only: the page shows it in a code block and never runs it.
 * Its body is our own contract (hosted-submission.ts): `fields` are string arrays (a repeated name keeps every answer),
 * consent boxes (marked `data-consent`) go in `consents` as true or false and never in `fields`; every other tick box is
 * an answer and stays in `fields` (a group of boxes with one name keeps every ticked value), `submission_id` and `elapsed_ms` are always sent,
 * and `website` is the honeypot, always empty for a person.
 * The visit (M16-04) is optional, see docs/runbooks/website-tracking.md: the form asks the tracking script for it inside a `try`,
 * and sends it only when there is one, so a missing, blocked or broken script leaves the body exactly as it was. With a website key the code starts with
 * the script line for every page of the website; without one (the person may not read the websites, or none was chosen) it has no script line.
 */
export function embedSnippet(formKey: string, origin: string, websiteKey?: string): string {
  // the address sits in a single-quoted string below: encodeURIComponent leaves an apostrophe as it is
  const url = `${origin}/v1/public/forms/${encodeURIComponent(formKey).replace(/'/g, '%27')}/submissions`;
  const script =
    websiteKey === undefined
      ? ''
      : `<!-- Put this line on every page of your website, not only on the page with the form. The first page's
     campaign values are lost if it is missing there. -->
${scriptTag(origin, websiteKey)}
`;
  return `${script}<form id="lead-form">
  <label>Full name <input name="full_name" required></label>
  <label>Phone <input name="phone" type="tel" required></label>
  <!-- A consent box: mark it data-consent; its name is the key you map, as consent or as sharing with ad platforms. Other tick boxes are answers.
  <label><input type="checkbox" name="offers_ok" data-consent> I agree to be contacted about offers</label>
  -->
  <input type="text" name="${HONEYPOT}" value="" autocomplete="off" tabindex="-1" aria-hidden="true"
    style="position:absolute;inset-inline-start:-10000px">
  <button type="submit">Send</button>
</form>
<script>
(function () {
  var form = document.getElementById('lead-form');
  var shownAt = Date.now();
  var submissionId = crypto.randomUUID();
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    if (!form.reportValidity()) return;
    var fields = Object.create(null);
    var consents = Object.create(null);
    form.querySelectorAll('input[type="checkbox"][data-consent]').forEach(function (box) {
      consents[box.name] = box.checked;
    });
    new FormData(form).forEach(function (value, key) {
      if (key === '${HONEYPOT}' || key in consents) return;
      (fields[key] = fields[key] || []).push(String(value));
    });
    var body = {
      submission_id: submissionId,
      elapsed_ms: Date.now() - shownAt,
      ${HONEYPOT}: form.elements.${HONEYPOT}.value,
      fields: fields,
      consents: consents
    };
    try {
      // Optional: the visit from the CRM tracking script, if it is on this page (see the website tracking guide).
      // The form is sent the same without it.
      var visit = window.crmTracking.getVisit();
      if (visit) body.visit = visit;
    } catch (e) {}
    fetch('${url}', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (response) {
      if (response.ok) {
        // Show your own thank-you message here.
      } else {
        // Show your own message here: the entry was not sent.
      }
    }).catch(function () {
      // Show your own message here: the entry was not sent.
    });
  });
})();
</script>`;
}
