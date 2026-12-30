// The visit that comes with a website form (M16-04; PADR-045, 101): the tracking script's record of the visitor's first and
// latest visit, sent as `visit` beside the answers by our form code, by a business's own form through `getVisit()`, or by
// its server through `POST /v1/form-submissions`.
//
// The main rule: a visit is an extra. It is public input that anybody who can send a form can invent, so it may change a
// marketing label, never access, and NO check, limit or fault of a visit may change the answer to a form or lose a lead.
// So everything here is pure and never throws: what breaks a rule is left out and counted (a code and a number only).
//
// What is kept, at most (the inquiry module's parseVisit and the business's kept names decide later what is STORED):
//   * known keys only: visitor_id, site_visitor_id, whatsapp_ref (M15-S7), first, latest (at, page, referrer, values), click_ids,
//     clicked_at;
//   * addresses without query, fragment, user and password (`scheme://host/path`), http and https only;
//   * names `^[a-z][a-z0-9_]{0,63}$` (lower-cased; `__proto__` and the like cannot match), 50 values a touch, 20 click ids;
//   * texts of 1 to 500 characters with no control character, no `\u0000` and no half surrogate pair (well-formed.ts): an
//     item that breaks this is dropped, never changed, because a changed click id or value would be wrong data;
//   * 8 KiB in all as JSON: a larger one is no visit at all.
// The visit is stored beside the answers (`answers.visit` of inbound.hosted_submission, never in `fields`) and deleted with
// them, when the entry is processed or after 30 days. Nothing here logs: a visit holds click ids and pages.

import type { Counter, MetricsRegistry } from '../log/index.ts';
import { CLICK_ID_NAMES } from './click-ids.ts';
import type { FormAnswer } from './form-mapping.ts';
import type { LeadVisit, LeadVisitTouch } from './port.ts';
import { isWellFormed } from './well-formed.ts';

/** A visit larger than this as JSON is left out (the copied form code and getVisit() leave it out too). */
export const VISIT_MAX_BYTES = 8 * 1024;
/** What both form routes allow on top of today's body limit for a visit; the answers alone keep today's limit. */
export const VISIT_ALLOWANCE_BYTES = 16 * 1024;
export const VISIT_VALUES_PER_TOUCH = 50;
export const VISIT_CLICK_IDS_MAX = 20;
const TEXT_MAX = 500;
const ADDRESS_MAX = 2000;
const RAW_ADDRESS_MAX = 8192;
const DATE_TEXT_MAX = 64;
const VISITOR = /^[A-Za-z0-9_-]{1,64}$/;
/** M15-S7: as the identifier rows' checks (current.sql, schema 108) */
const SITE_VISITOR = /^[A-Za-z0-9._:-]{6,100}$/;
const WHATSAPP_REF = /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/;
const NAME = /^[a-z][a-z0-9_]{0,63}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Why a visit, or part of it, was left out: the label of `tracking_visit_dropped_total` (a code, never a value). */
export type VisitDropOutcome =
  /** not an object */
  | 'unreadable'
  /** over 8 KiB */
  | 'too_large'
  /** single items that broke a rule */
  | 'item'
  /** the answers and the visit together would not fit the database's limit: the visit is left out */
  | 'no_room'
  /** an answer named like a click id that could not go into the visit */
  | 'answer_click_id';

const dropCounters = new WeakMap<MetricsRegistry, Counter>();

/**
 * The count of visits and visit items left out, `tracking_visit_dropped_total{outcome}`: one counter per registry, shared by
 * both form routes (a registry refuses a second counter of one name). A code and a number only, never a value.
 */
export function visitDropCounter(
  metrics: MetricsRegistry,
): (outcome: VisitDropOutcome, count: number) => void {
  let c = dropCounters.get(metrics);
  if (!c) {
    c = metrics.counter('tracking_visit_dropped_total', ['outcome']);
    dropCounters.set(metrics, c);
  }
  const counter = c;
  return (outcome, count) => {
    if (count > 0) counter.inc({ outcome }, count);
  };
}

export interface StoredTouch {
  readonly at?: string;
  readonly page?: string;
  readonly referrer?: string;
  readonly values?: Readonly<Record<string, string>>;
}

/** The visit as it is stored beside the answers: the wire shape, cleaned. */
export interface StoredVisit {
  readonly visitor_id?: string;
  /** M15-S7 decision 14: the website's own visitor id (getVisit(), mode `site_id`); 6-100 of `A-Za-z0-9._:-` */
  readonly site_visitor_id?: string;
  /** M15-S7 decision 14: this page's WhatsApp code after a tap (mode `auto`), in its normal form */
  readonly whatsapp_ref?: string;
  readonly first?: StoredTouch;
  readonly latest?: StoredTouch;
  readonly click_ids?: Readonly<Record<string, string>>;
  readonly clicked_at?: string;
}

export interface VisitEnvelope {
  /** the cleaned visit, or undefined (none came, or it was left out) */
  readonly visit: StoredVisit | undefined;
  /** how many items were left out (the whole visit counts 1) */
  readonly dropped: number;
  /** set when the whole visit was left out */
  readonly outcome?: 'unreadable' | 'too_large';
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** 1 to `max` characters (code points), no control character, nothing the database refuses. */
const textOk = (v: unknown, max = TEXT_MAX): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= max * 2 &&
  [...v].length <= max &&
  !CONTROL.test(v) &&
  isWellFormed(v);

/** The bytes a value takes as JSON (UTF-8). */
export const jsonBytes = (v: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(v) ?? '', 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/** A date as ISO text, or undefined. The range is the intake's to judge (it knows the clock). */
/** A time as text or a number, as an ISO string; undefined when it cannot be read (also the webhook's "submitted at"). */
export function dateText(v: unknown): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  if (typeof v === 'string' && (v.length === 0 || v.length > DATE_TEXT_MAX)) return undefined;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return undefined;
  try {
    return d.toISOString();
  } catch {
    return undefined;
  }
}

/** `scheme://host/path`: without query, fragment, user and password; undefined when it is not an http(s) address. */
export function cleanVisitAddress(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length === 0 || v.length > RAW_ADDRESS_MAX || !isWellFormed(v))
    return undefined;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  const out = `${u.protocol}//${u.host}${u.pathname}`;
  return textOk(out, ADDRESS_MAX) ? out : undefined;
}

/** Names and texts of a record, at most `max` (names lower-cased when `lower`). */
function readNamed(
  raw: unknown,
  max: number,
  lower: boolean,
): { kept: Record<string, string> | undefined; dropped: number } {
  if (raw === undefined || raw === null) return { kept: undefined, dropped: 0 };
  if (!isObj(raw)) return { kept: undefined, dropped: 1 };
  const kept: Record<string, string> = {};
  let n = 0;
  let dropped = 0;
  for (const [rawName, value] of Object.entries(raw)) {
    const name = lower ? rawName.toLowerCase() : rawName;
    if (n >= max || !NAME.test(name) || Object.hasOwn(kept, name) || !textOk(value)) {
      dropped++;
      continue;
    }
    kept[name] = value;
    n++;
  }
  return { kept: n > 0 ? kept : undefined, dropped };
}

function readTouch(raw: unknown): { touch: StoredTouch | undefined; dropped: number } {
  if (raw === undefined || raw === null) return { touch: undefined, dropped: 0 };
  if (!isObj(raw)) return { touch: undefined, dropped: 1 };
  let dropped = 0;
  const t: { at?: string; page?: string; referrer?: string; values?: Record<string, string> } = {};
  if (raw.at !== undefined && raw.at !== null) {
    const at = dateText(raw.at);
    if (at) t.at = at;
    else dropped++;
  }
  for (const k of ['page', 'referrer'] as const) {
    const v = raw[k];
    if (v === undefined || v === null || v === '') continue;
    const a = cleanVisitAddress(v);
    if (a) t[k] = a;
    else dropped++;
  }
  const values = readNamed(raw.values, VISIT_VALUES_PER_TOUCH, true);
  dropped += values.dropped;
  if (values.kept) t.values = values.kept;
  return { touch: Object.keys(t).length > 0 ? t : undefined, dropped };
}

/** The visit of a form body, cleaned; never throws. Absent (undefined or null): no visit and nothing counted. */
export function readVisitEnvelope(input: unknown): VisitEnvelope {
  try {
    if (input === undefined || input === null) return { visit: undefined, dropped: 0 };
    if (!isObj(input)) return { visit: undefined, dropped: 1, outcome: 'unreadable' };
    let dropped = 0;
    const v: {
      visitor_id?: string;
      site_visitor_id?: string;
      whatsapp_ref?: string;
      first?: StoredTouch;
      latest?: StoredTouch;
      click_ids?: Record<string, string>;
      clicked_at?: string;
    } = {};
    if (input.visitor_id !== undefined && input.visitor_id !== null) {
      if (typeof input.visitor_id === 'string' && VISITOR.test(input.visitor_id))
        v.visitor_id = input.visitor_id;
      else dropped++;
    }
    // M15-S7 decision 14 (review M6): the checked marks only, as the identifier rows' own checks; anything else is dropped
    if (input.site_visitor_id !== undefined && input.site_visitor_id !== null) {
      if (typeof input.site_visitor_id === 'string' && SITE_VISITOR.test(input.site_visitor_id))
        v.site_visitor_id = input.site_visitor_id;
      else dropped++;
    }
    if (input.whatsapp_ref !== undefined && input.whatsapp_ref !== null) {
      const ref = typeof input.whatsapp_ref === 'string' ? input.whatsapp_ref.trim().toUpperCase() : '';
      if (WHATSAPP_REF.test(ref)) v.whatsapp_ref = ref;
      else dropped++;
    }
    for (const kind of ['first', 'latest'] as const) {
      const r = readTouch(input[kind]);
      dropped += r.dropped;
      if (r.touch) v[kind] = r.touch;
    }
    // click ids are kept exactly as they came (the platforms match them byte for byte): no lower-casing of the value
    const clicks = readNamed(input.click_ids, VISIT_CLICK_IDS_MAX, false);
    dropped += clicks.dropped;
    if (clicks.kept) v.click_ids = clicks.kept;
    if (input.clicked_at !== undefined && input.clicked_at !== null) {
      const at = dateText(input.clicked_at);
      if (at) v.clicked_at = at;
      else dropped++;
    }
    if (Object.keys(v).length === 0) return { visit: undefined, dropped };
    if (jsonBytes(v) > VISIT_MAX_BYTES)
      return { visit: undefined, dropped: dropped + 1, outcome: 'too_large' };
    return { visit: v, dropped };
  } catch {
    // a getter or a proxy cannot reach here from JSON, but a visit never breaks a form
    return { visit: undefined, dropped: 1, outcome: 'unreadable' };
  }
}

/**
 * Answers named like a click id (a hidden `gclid` field in a business's own form). Run at processing, with the form's map of
 * that moment. The first usable value goes into the visit's click ids, unless the visit has that click id already; whether
 * the business keeps it is the intake's to say.
 *   * An answer the map names (any target but `ignore`) stays an answer, so the business's own mapping works as before,
 *     and its value is copied into the visit as well.
 *   * Any other such answer never stays an answer: the unmapped answers are not reached by the 90-day deletion of click
 *     ids. What does not go into the visit is dropped and counted.
 */
export function moveClickAnswers(
  answers: readonly FormAnswer[],
  visit: StoredVisit | undefined,
  /** whether the form's map names this answer (a target other than `ignore`) */
  mapped: (key: string) => boolean = () => false,
): { answers: FormAnswer[]; visit: StoredVisit | undefined; moved: number; dropped: number } {
  const kept: FormAnswer[] = [];
  const clicks: Record<string, string> = { ...(visit?.click_ids ?? {}) };
  let moved = 0;
  let dropped = 0;
  for (const a of answers) {
    if (!CLICK_ID_NAMES.has(a.key)) {
      kept.push(a);
      continue;
    }
    const keep = mapped(a.key);
    if (keep) kept.push(a);
    const value = a.values.find((x) => textOk(x));
    // a click id that would push the visit over its limit is left out: it must never cost the whole visit
    const room =
      value !== undefined &&
      Object.keys(clicks).length < VISIT_CLICK_IDS_MAX &&
      jsonBytes({ ...(visit ?? {}), click_ids: { ...clicks, [a.key]: value } }) <= VISIT_MAX_BYTES;
    if (value !== undefined && !Object.hasOwn(clicks, a.key) && room) {
      clicks[a.key] = value;
      moved++;
      if (!keep) dropped += a.values.length - 1;
    } else if (!keep) dropped += Math.max(a.values.length, 1);
  }
  if (moved === 0) return { answers: kept, visit, moved, dropped };
  return { answers: kept, visit: { ...(visit ?? {}), click_ids: clicks }, moved, dropped };
}

function leadTouch(t: StoredTouch | undefined): LeadVisitTouch | undefined {
  if (!t) return undefined;
  return {
    ...(t.at !== undefined ? { at: new Date(t.at) } : {}),
    ...(t.page !== undefined ? { page: t.page } : {}),
    ...(t.referrer !== undefined ? { referrer: t.referrer } : {}),
    ...(t.values !== undefined ? { values: { ...t.values } } : {}),
  };
}

/** The stored visit read back for the intake (cleaned again: the row is ours, but never trusted), or undefined. */
export function toLeadVisit(stored: unknown): LeadVisit | undefined {
  const v = readVisitEnvelope(stored).visit;
  if (!v) return undefined;
  const first = leadTouch(v.first);
  const latest = leadTouch(v.latest);
  return {
    ...(v.visitor_id !== undefined ? { visitorId: v.visitor_id } : {}),
    ...(v.site_visitor_id !== undefined ? { siteVisitorId: v.site_visitor_id } : {}),
    ...(v.whatsapp_ref !== undefined ? { whatsappRef: v.whatsapp_ref } : {}),
    ...(first ? { first } : {}),
    ...(latest ? { latest } : {}),
    ...(v.click_ids !== undefined ? { clickIds: { ...v.click_ids } } : {}),
    ...(v.clicked_at !== undefined ? { clickedAt: new Date(v.clicked_at) } : {}),
  };
}

// ------------------------------------------------------------------------------------------------------------------------
// M16-06: the visit of a WhatsApp tap
// ------------------------------------------------------------------------------------------------------------------------

/** The names a business keeps (the inquiry module's keptTrackingNames): URL values, and click ids. */
export interface KeptNames {
  readonly values: readonly string[];
  readonly clicks: readonly string[];
}

/**
 * A cleaned visit with only the names the business keeps (M16-06: a tap is stored for 7 days, of somebody who has not written
 * yet, so nothing else is kept even for that long). URL values: the kept ones. Click ids: the kept ones (`fbc` and `fbp` follow
 * `fbclid`), and a kept click id found among the URL values is moved to the click ids; the WhatsApp click id is never part of a
 * visit. Undefined when nothing is left. Pure; never throws.
 */
export function keepChosenNames(v: StoredVisit | undefined, kept: KeptNames): StoredVisit | undefined {
  if (!v) return undefined;
  const values = new Set(kept.values.filter((n) => !CLICK_ID_NAMES.has(n)));
  const clicksKept = new Set(kept.clicks.filter((n) => CLICK_ID_NAMES.has(n) && n !== 'ctwa_clid'));
  if (clicksKept.has('fbclid')) {
    clicksKept.add('fbc');
    clicksKept.add('fbp');
  }
  const clicks: Record<string, string> = {};
  for (const [name, value] of Object.entries(v.click_ids ?? {}))
    if (clicksKept.has(name)) clicks[name] = value;
  const touch = (t: StoredTouch | undefined): StoredTouch | undefined => {
    if (!t) return undefined;
    const vals: Record<string, string> = {};
    for (const [name, value] of Object.entries(t.values ?? {})) {
      if (values.has(name)) vals[name] = value;
      else if (clicksKept.has(name) && !Object.hasOwn(clicks, name)) clicks[name] = value;
    }
    const out: { at?: string; page?: string; referrer?: string; values?: Record<string, string> } = {
      ...(t.at !== undefined ? { at: t.at } : {}),
      ...(t.page !== undefined ? { page: t.page } : {}),
      ...(t.referrer !== undefined ? { referrer: t.referrer } : {}),
      ...(Object.keys(vals).length > 0 ? { values: vals } : {}),
    };
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const first = touch(v.first);
  const latest = touch(v.latest);
  const hasClicks = Object.keys(clicks).length > 0;
  const out: StoredVisit = {
    ...(v.visitor_id !== undefined ? { visitor_id: v.visitor_id } : {}),
    ...(first ? { first } : {}),
    ...(latest ? { latest } : {}),
    ...(hasClicks ? { click_ids: clicks } : {}),
    ...(hasClicks && v.clicked_at !== undefined ? { clicked_at: v.clicked_at } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** A visit kept without its click ids, and the click ids apart, as a thread holds them (conversation.conversation_visit). */
export interface SplitVisit {
  /** the visit without click ids: no `click_ids`, no `clicked_at`, no click-id name among the URL values */
  readonly visit: Omit<StoredVisit, 'click_ids' | 'clicked_at'>;
  /** the click ids, or null; never without `clickedAt` */
  readonly clickIds: Readonly<Record<string, string>> | null;
  readonly clickedAt: Date | null;
}

/** A click this old or older is not kept (the 90-day rule of PADR-101 point 9). */
export const CLICK_ID_MAX_AGE_MS = 90 * 86_400_000;
/** a click time later than this after the clock is not believed */
const CLICK_AHEAD_MS = 5 * 60_000;

/**
 * The visit as a thread keeps it (M16-06): cleaned again, click-id names taken out of the URL values (into the click ids when
 * not there yet), and the click ids kept only with the click time the visit itself gives, copied unchanged and never made up
 * (no time: no click ids). Click ids whose click is 90 days old or older at `now`, or whose time is in the future, are left out.
 * A visit without click ids has no click time. Pure; never throws.
 */
export function splitVisitClicks(raw: unknown, now: Date): SplitVisit | undefined {
  const v = readVisitEnvelope(raw).visit;
  if (!v) return undefined;
  const clicks: Record<string, string> = { ...(v.click_ids ?? {}) };
  const touch = (t: StoredTouch | undefined): StoredTouch | undefined => {
    if (!t) return undefined;
    const vals: Record<string, string> = {};
    for (const [name, value] of Object.entries(t.values ?? {})) {
      if (!CLICK_ID_NAMES.has(name)) vals[name] = value;
      else if (!Object.hasOwn(clicks, name) && name !== 'ctwa_clid') clicks[name] = value;
    }
    const out: { at?: string; page?: string; referrer?: string; values?: Record<string, string> } = {
      ...(t.at !== undefined ? { at: t.at } : {}),
      ...(t.page !== undefined ? { page: t.page } : {}),
      ...(t.referrer !== undefined ? { referrer: t.referrer } : {}),
      ...(Object.keys(vals).length > 0 ? { values: vals } : {}),
    };
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const first = touch(v.first);
  const latest = touch(v.latest);
  delete clicks.ctwa_clid;
  const at = v.clicked_at === undefined ? undefined : new Date(v.clicked_at);
  const inTime =
    at !== undefined &&
    !Number.isNaN(at.getTime()) &&
    at.getTime() > now.getTime() - CLICK_ID_MAX_AGE_MS &&
    at.getTime() <= now.getTime() + CLICK_AHEAD_MS;
  const keepClicks = inTime && Object.keys(clicks).length > 0;
  return {
    visit: {
      ...(v.visitor_id !== undefined ? { visitor_id: v.visitor_id } : {}),
      ...(first ? { first } : {}),
      ...(latest ? { latest } : {}),
    },
    clickIds: keepClicks ? clicks : null,
    clickedAt: keepClicks ? (at as Date) : null,
  };
}

/** The size of a form body without its visit, as JSON: the answers alone keep today's body limit. */
export function bytesWithoutVisit(body: unknown): number {
  if (!isObj(body)) return jsonBytes(body);
  const { visit: _visit, ...rest } = body;
  return jsonBytes(rest);
}
