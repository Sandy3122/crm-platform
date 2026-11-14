// Central redaction (PADR-059 A, 05e §2.7 fix 4). Every string that reaches a log line, metric label or
// trace attribute passes through here. This is the safety net: the allow-lists keep personal data out
// by construction, redaction catches what slips into an allowed field (for example an error code).

const PATTERNS: [RegExp, string][] = [
  // credentials in a query string or a form: Unite's authorize call carries app_id and app_key in the URL
  [
    /\b(app_id|app_key|initial_token|api_key|apikey|password|secret|token|access_token|refresh_token)=[^&\s"']+/gi,
    '$1=[redacted]',
  ],
  // the query of any URL: it may carry names, phones or keys (PADR-053)
  [/(\bhttps?:\/\/[^\s?"'#]+)\?[^\s"'#]*/gi, '$1?[query]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, '[token]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '[token]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[email]'],
  // international or local phone numbers: 7+ digits, optionally with + ( ) spaces . -
  [/(?<![\w.])\+?\d[\d\s().-]{5,}\d(?![\w])/g, '[phone]'],
  // long unbroken secrets: hex or base64url, 32+ characters
  [/\b[A-Fa-f0-9]{32,}\b/g, '[token]'],
  [/\b[A-Za-z0-9_-]{40,}\b/g, '[token]'],
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function redact(text: string): string {
  if (UUID.test(text)) return text; // identifiers are allowed and must stay readable
  let out = text;
  for (const [re, label] of PATTERNS) out = out.replace(re, label);
  return out;
}
