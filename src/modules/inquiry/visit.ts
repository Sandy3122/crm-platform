// The visit of a Lead (M16-02; PADR-018, 029, 052, 101): its first and latest touch, the URL values kept with each, and the
// click ids. What a website sends is public and can be faked, so every part is checked here and whatever breaks a limit is
// DROPPED and counted: a visit never stops a Lead. The caller learns only how many items were dropped, never which or what.
// The checks match those of the database (migration 000083), so a visit accepted here is never refused there.
//
// Pages and referring sites are kept without their query, fragment and `;parameters`, and a path part that holds an e-mail
// address, a long number or an opaque token becomes `-`: such parts name a person or a session, not a page. Only the URL
// values the business chose are kept (without a choice, the nine standard UTM names). Click ids are kept exactly as they came (case, `+`, `/`, `%` and `=` included): the platforms match them
// byte for byte. Nothing here is logged, counted by name or put into an error text.
import { randomBytes } from 'node:crypto';
import type { TenantTx } from '../../platform/db/index.ts';

/** The click ids a visit can carry, besides the WhatsApp click id that comes with the Lead's identifiers. */
export const VISIT_CLICK_IDS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp'] as const;
export type VisitClickId = (typeof VISIT_CLICK_IDS)[number];

/**
 * M16-03a: the click ids of other platforms a business may keep. THE one list: the checks on inquiry.touch_click_id and
 * inquiry.touch_value (migration of M16-03a) hold the same eleven, and a test compares them. Such a value is never a URL
 * value: it has a table of its own, which reports and answers never read, and is deleted 90 days after the click.
 */
export const OTHER_CLICK_IDS = [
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
export type OtherClickId = (typeof OTHER_CLICK_IDS)[number];

/** The click ids that come as URL names and a business starts with (`fbc` and `fbp` are cookies that follow `fbclid`). */
export const STANDARD_CLICK_NAMES = ['gclid', 'gbraid', 'wbraid', 'fbclid'] as const;

export interface VisitTouchInput {
  /** when the visitor was there; absent: the platform clock */
  at?: Date;
  page?: string;
  referrer?: string;
  /** URL values by name; names are lower-cased */
  values?: Record<string, string>;
}

export interface VisitInput {
  /** the website's random id for this visitor: 1 to 64 of A-Z, a-z, 0-9, `_` and `-` */
  visitorId?: string;
  first?: VisitTouchInput;
  latest?: VisitTouchInput;
  /** our seven (without `ctwa_clid`), and those of OTHER_CLICK_IDS the business keeps */
  clickIds?: Partial<Record<VisitClickId | OtherClickId, string>>;
  /** when the ad was clicked, to the millisecond; absent: the 90 days count from when the Lead was stored */
  clickedAt?: Date;
  /**
   * the URL value names (lower case) the business keeps; absent: the nine standard UTM names. A name of OTHER_CLICK_IDS in
   * it is kept as such a click id, never as a URL value; one of our seven click ids never is a URL value.
   */
  keep?: ReadonlySet<string>;
  /** told how many items were dropped (once, when any was) */
  onDropped?: (count: number) => void;
}

const TEXT_MAX = 500;
/** an address longer than this is not even parsed */
const RAW_ADDRESS_MAX = 8192;
/** at most this many URL values a touch keeps, so at most this many names a business keeps (M16-03a) */
export const VALUES_PER_TOUCH = 50;
const VISITOR = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** never a URL value: a click id has its own column and is deleted after 90 days */
const CLICK_NAMES: ReadonlySet<string> = new Set([...VISIT_CLICK_IDS, 'ctwa_clid']);
const OTHER_CLICK_NAMES: ReadonlySet<string> = new Set(OTHER_CLICK_IDS);
/** at most this many names a lead brought that the business has not chosen yet are listed (by name only) */
const UNKNOWN_NAMES_MAX = 20;
/** the URL values kept when the business chose none (Google Analytics' nine UTM names) */
export const STANDARD_URL_VALUES: ReadonlySet<string> = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'utm_source_platform',
  'utm_creative_format',
  'utm_marketing_tactic',
]);
/** a date before this, or later than 5 minutes after the clock, is not believed (and the database holds no year 275000) */
const EARLIEST = Date.UTC(2000, 0, 1);
const AHEAD_MS = 5 * 60_000;
/** `;` starts a segment's parameters, also when it is encoded (once or twice) */
const PARAMS = /;|%3b|%253b/i;
const ESCAPE = /%[0-9a-f]{2}/i;
/** a character, `@`, a character: an e-mail address or a handle with a domain */
const AT = /[\s\S]@[\s\S]/;
/** 7 digits in a row, or 9 with only spaces, `-`, `.`, `(`, `)` or `+` between them: a phone, order or account number */
const NUMBER = /\d{7}|\d(?:[ \-.()+]*\d){8}/;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PIECE_SEPARATOR = /[-_.~]/;
/** a piece this long with both cases, or with two groups of digits among letters, is a token */
const TOKEN_PIECE = 16;
/** a piece this long with a digit or both cases, and no space or `+`, is a token */
const TOKEN_LONG = 32;

type Kind = 'first' | 'latest';

interface ParsedTouch {
  kind: Kind;
  page: string | null;
  referrer: string | null;
  touchedAt: Date;
  values: { name: string; value: string }[];
}

export interface ParsedVisit {
  visitorId: string | null;
  touches: ParsedTouch[];
  clickIds: Record<VisitClickId, string | null>;
  clickedAt: Date | null;
  /** M16-03a: the other platforms' click ids the business keeps (the latest touch beats the first, `clickIds` both) */
  otherClickIds: Partial<Record<OtherClickId, string>>;
  /**
   * M16-03a: valid names the business has not chosen (not kept, not a click id), at most 20, for the list of names seen.
   * A name that looks like a number or a token is only counted: a visitor may put a phone number there.
   */
  unknownNames: string[];
  dropped: number;
}

/** 1 to 500 characters (as the database counts them) and no control character */
const textOk = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && [...v].length <= TEXT_MAX && !CONTROL.test(v);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Set);
const isSet = (v: unknown): v is ReadonlySet<string> => v instanceof Set;

/** A real date from 2000-01-01 to 5 minutes after `now`; `undefined`: dropped. */
function validDate(v: unknown, now: Date): Date | undefined {
  const d = v instanceof Date ? v : typeof v === 'string' ? new Date(v) : undefined;
  const ms = d?.getTime() ?? Number.NaN;
  return ms >= EARLIEST && ms <= now.getTime() + AHEAD_MS ? d : undefined;
}

/** The segment decoded, twice when it was encoded twice; `undefined`: it cannot be decoded. */
function decodeSegment(part: string): string | undefined {
  try {
    const once = decodeURIComponent(part);
    return ESCAPE.test(once) ? decodeURIComponent(once) : once;
  } catch {
    return undefined;
  }
}

/** M16-03a: a text that holds an e-mail address or a long number (a phone, order or account number): a warning, never a refusal. */
export const looksLikePersonalText = (v: string): boolean => AT.test(v) || NUMBER.test(v);

const hasBothCases = (v: string): boolean => /[a-z]/.test(v) && /[A-Z]/.test(v);

/** `ThankYouForContactingUs`: written words, on average 4 or more letters long; in a random token the case changes sooner. */
const CAMEL_WORDS = /^(?:[a-z]{2,})?(?:[A-Z][a-z]+)+$/;
const isCamelWords = (piece: string): boolean =>
  CAMEL_WORDS.test(piece) && piece.length >= 4 * piece.replace(/[^A-Z]/g, '').length;

/** a name with this many digits in all (separators ignored) may be a phone, card or id number: `tel_971_50_123_4567` */
const NAME_DIGITS_MAX = 6;
/** the pieces of a mail address's domain a name may end with (`jane_doe_gmail_com`); `id` is left out: `ad_group_id` */
const MAIL_ENDINGS: ReadonlySet<string> = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'info',
  'biz',
  'co',
  'io',
  'me',
  'in',
  'ae',
  'uk',
  'us',
  'de',
  'fr',
  'au',
  'ca',
  'sa',
  'qa',
  'om',
  'kw',
  'bh',
  'pk',
  'lk',
  'bd',
  'np',
  'sg',
  'my',
]);
/** mail providers: such a piece names an address, not a value */
const MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail',
  'googlemail',
  'yahoo',
  'ymail',
  'hotmail',
  'outlook',
  'live',
  'msn',
  'icloud',
  'aol',
  'proton',
  'protonmail',
  'rediffmail',
  'zoho',
  'gmx',
  'yandex',
]);

/**
 * A URL name that may carry a person or a session instead of naming a value: seven or more digits in all, a token, or the shape
 * of a mail address (`_at_` before more pieces, a mail provider, or a domain ending after two or more pieces). When in doubt
 * the name is only counted, never listed: the business can still type such a name itself.
 */
function looksPersonal(name: string): boolean {
  if (name.replace(/\D/g, '').length > NAME_DIGITS_MAX) return true;
  const pieces = name.split(PIECE_SEPARATOR);
  if (pieces.some(isToken)) return true;
  if (pieces.some((p) => MAIL_DOMAINS.has(p))) return true;
  const at = pieces.indexOf('at');
  if (at > 0 && at < pieces.length - 1) return true;
  return pieces.length >= 3 && MAIL_ENDINGS.has(pieces[pieces.length - 1] as string);
}

/** Whether a piece of a segment (between `-`, `_`, `.` and `~`) is an opaque token. */
function isToken(piece: string): boolean {
  if (isCamelWords(piece)) return false;
  if (piece.length >= TOKEN_PIECE) {
    if (hasBothCases(piece)) return true;
    if (/\d+\D+\d/.test(piece) && /[A-Za-z]/.test(piece)) return true;
  }
  return piece.length >= TOKEN_LONG && !/[+ ]/.test(piece) && (/\d/.test(piece) || hasBothCases(piece));
}

/**
 * A path part without its `;parameters` (null: it was nothing else). A part that names a person or a session becomes `-`:
 * an e-mail address, a long number, a UUID or an opaque token, judged on the decoded text. The kept part stays encoded.
 */
function cleanSegment(part: string): string | null {
  const plain = part.split(PARAMS)[0] as string;
  if (plain === '' && part !== '') return null;
  const text = decodeSegment(plain);
  if (text === undefined) return '-';
  if (AT.test(text) || NUMBER.test(text) || UUID.test(text)) return '-';
  const pieces = text.split(PIECE_SEPARATOR);
  if (pieces.some(isToken)) return '-';
  // a token cut into short pieces (base64url joins them with `_`): the pieces with an upper and a lower case letter and a digit,
  // together 16 or more characters. `iPhone15-Pro-Max` has 8 such characters and stays
  const mixedLength = pieces.filter((p) => hasBothCases(p) && /\d/.test(p)).reduce((n, p) => n + p.length, 0);
  if (mixedLength >= TOKEN_PIECE) return '-';
  return plain;
}

/** The path of an address, cleaned part by part; a part that was only `;parameters` goes. */
const cleanPath = (path: string): string =>
  path
    .split('/')
    .map((part, i) => (i === 0 ? part : cleanSegment(part)))
    .filter((part): part is string => part !== null)
    .join('/');

/** An http(s) address without user, password, query or fragment; `undefined`: dropped. Empty means none was sent. */
function cleanAddress(raw: unknown): string | null | undefined {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > RAW_ADDRESS_MAX) return undefined;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  if (u.username !== '' || u.password !== '') return undefined;
  const out = `${u.origin}${cleanPath(u.pathname)}`;
  return out.length <= TEXT_MAX ? out : undefined;
}

/** Parse a visit: what is kept, and how many items were dropped. Never throws. */
export function parseVisit(input: unknown, now: Date): ParsedVisit {
  let dropped = 0;
  const v = isRecord(input) ? input : {};
  if (input !== undefined && !isRecord(input)) dropped++;

  let visitorId: string | null = null;
  if (v.visitorId !== undefined && v.visitorId !== null) {
    if (typeof v.visitorId === 'string' && VISITOR.test(v.visitorId)) visitorId = v.visitorId;
    else dropped++;
  }

  const keep = isSet(v.keep) ? v.keep : STANDARD_URL_VALUES;
  const otherClickIds: Partial<Record<OtherClickId, string>> = {};
  const unknown = new Set<string>();
  const touches: ParsedTouch[] = [];
  for (const kind of ['first', 'latest'] as const) {
    const raw = v[kind];
    if (raw === undefined || raw === null) continue;
    if (!isRecord(raw)) {
      dropped++;
      continue;
    }
    const page = cleanAddress(raw.page);
    const referrer = cleanAddress(raw.referrer);
    if (page === undefined) dropped++;
    if (referrer === undefined) dropped++;
    let touchedAt = now;
    if (raw.at !== undefined && raw.at !== null) {
      const at = validDate(raw.at, now);
      if (at) touchedAt = at;
      else dropped++;
    }
    const values: { name: string; value: string }[] = [];
    if (raw.values !== undefined && raw.values !== null) {
      if (!isRecord(raw.values)) dropped++;
      else {
        const seen = new Set<string>();
        for (const [rawName, value] of Object.entries(raw.values)) {
          const name = rawName.toLowerCase();
          if (OTHER_CLICK_NAMES.has(name) && keep.has(name) && textOk(value)) {
            otherClickIds[name as OtherClickId] = value; // `latest` comes after `first`
            continue;
          }
          if (
            NAME.test(name) &&
            !keep.has(name) &&
            !CLICK_NAMES.has(name) &&
            !OTHER_CLICK_NAMES.has(name) &&
            unknown.size < UNKNOWN_NAMES_MAX &&
            !looksPersonal(name)
          )
            unknown.add(name);
          const ok =
            values.length < VALUES_PER_TOUCH &&
            NAME.test(name) &&
            keep.has(name) &&
            !CLICK_NAMES.has(name) &&
            !seen.has(name) &&
            textOk(value);
          if (!ok) {
            dropped++;
            continue;
          }
          seen.add(name);
          values.push({ name, value });
        }
      }
    }
    touches.push({ kind, page: page ?? null, referrer: referrer ?? null, touchedAt, values });
  }

  const clickIds = Object.fromEntries(VISIT_CLICK_IDS.map((k) => [k, null])) as Record<
    VisitClickId,
    string | null
  >;
  if (v.clickIds !== undefined && v.clickIds !== null) {
    if (!isRecord(v.clickIds)) dropped++;
    else
      for (const [name, value] of Object.entries(v.clickIds)) {
        if (value === undefined || value === null) continue;
        if ((VISIT_CLICK_IDS as readonly string[]).includes(name) && textOk(value))
          clickIds[name as VisitClickId] = value;
        else if (OTHER_CLICK_NAMES.has(name) && keep.has(name) && textOk(value))
          otherClickIds[name as OtherClickId] = value;
        else dropped++;
      }
  }

  // a click far in the future would keep its ids past the 90 days
  let clickedAt: Date | null = null;
  if (v.clickedAt !== undefined && v.clickedAt !== null) {
    const at = validDate(v.clickedAt, now);
    if (at) clickedAt = at;
    else dropped++;
  }
  return { visitorId, touches, clickIds, clickedAt, otherClickIds, unknownNames: [...unknown], dropped };
}

/** A new Lead's random result seed (M16-11b makes its event ids from it): 32 bytes as hex, once per Lead, never shown. */
export const newResultSeed = (): string => randomBytes(32).toString('hex');

/** Store the touches and their values of a new Lead (inside createInquiry's transaction). */
export async function storeTouches(
  tx: TenantTx,
  inquiryId: string,
  visit: ParsedVisit,
  now: Date,
): Promise<void> {
  if (visit.touches.length === 0) return;
  await tx.db
    .insertInto('inquiry.touch')
    .values(
      visit.touches.map((t) => ({
        inquiry_id: inquiryId,
        kind: t.kind,
        visitor_id: visit.visitorId,
        page: t.page,
        referrer: t.referrer,
        touched_at: t.touchedAt,
        captured_at: now,
      })),
    )
    .execute();
  const values = visit.touches.flatMap((t) =>
    t.values.map((x) => ({ inquiry_id: inquiryId, kind: t.kind, name: x.name, value: x.value })),
  );
  if (values.length > 0) await tx.db.insertInto('inquiry.touch_value').values(values).execute();
}

/**
 * Store the other platforms' click ids of a new Lead (inside createInquiry's transaction). Their 90 days count from the
 * click, or from now when the visit did not say when it was.
 */
export async function storeOtherClickIds(
  tx: TenantTx,
  inquiryId: string,
  visit: ParsedVisit,
  now: Date,
): Promise<void> {
  const rows = Object.entries(visit.otherClickIds).map(([name, value]) => ({
    inquiry_id: inquiryId,
    name,
    value: value as string,
    clicked_at: visit.clickedAt ?? now,
  }));
  if (rows.length > 0) await tx.db.insertInto('inquiry.touch_click_id').values(rows).execute();
}
