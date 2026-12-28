// The notice form's draft and its checks (M17-22), kept free of React so they can be tested on their own. The server checks
// everything again (src/platform/notices): these checks only spare a round trip and use the same codes.
import type { Audience, Notice, NoticeAudience, NoticeInput } from '@ops/api/notices';

export const TITLE_MAX = 120;
export const TEXT_MAX = 2000;

export interface NoticeDraft {
  title: string;
  text: string;
  /** a datetime-local value, in the operator's own time zone */
  startsAt: string;
  endsAt: string;
  audience: NoticeAudience | '';
  planCodes: string[];
  countryCodes: string[];
  businessIds: string[];
  emailAdmins: boolean;
  reason: string;
}

/** an HTML tag, comment or doctype: the server refuses it (the text is plain text, shown and mailed as typed) */
const HTML = /<\s*\/?\s*[a-z!?][^>]*>/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the server refuses control characters
const CONTROL_TITLE = /[\u0000-\u001f\u007f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: new lines are fine in the text, nothing else
const CONTROL_TEXT = /[\u0000-\u0009\u000b-\u001f\u007f]/;

const pad = (n: number) => String(n).padStart(2, '0');

/** An ISO moment as a datetime-local value in the operator's own zone (minutes). */
export function toLocalInput(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A datetime-local value (the operator's own zone) as an ISO moment; null when it is not a date and time. */
export function fromLocalInput(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null;
  const d = new Date(value); // a value without a zone is read in the local zone
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** A new notice: starts now, ends in a day, no audience chosen yet (nothing is picked for the operator). */
export function emptyDraft(now: Date): NoticeDraft {
  return {
    title: '',
    text: '',
    startsAt: toLocalInput(now),
    endsAt: toLocalInput(new Date(now.getTime() + 86_400_000)),
    audience: '',
    planCodes: [],
    countryCodes: [],
    businessIds: [],
    emailAdmins: false,
    reason: '',
  };
}

/** A saved notice in the form (the reason is asked again: every change has its own). */
export const draftOf = (n: Notice): NoticeDraft => ({
  title: n.title,
  text: n.text,
  startsAt: toLocalInput(n.startsAt),
  endsAt: toLocalInput(n.endsAt),
  audience: n.audience,
  planCodes: n.planCodes,
  countryCodes: n.countryCodes,
  businessIds: n.businessIds,
  emailAdmins: n.emailAdmins,
  reason: '',
});

function words(field: 'title' | 'text', value: string, max: number): string | null {
  const v = field === 'title' ? value.trim() : value.replace(/\r\n?/g, '\n').trim();
  if (!v) return 'required';
  if (v.length > max) return 'too_long';
  if ((field === 'title' ? CONTROL_TITLE : CONTROL_TEXT).test(v)) return 'control_characters';
  if (HTML.test(v)) return 'html_not_allowed';
  return null;
}

/** The problems of a draft, by field, in the order of the form (empty: it may be sent). */
export function checkNotice(d: NoticeDraft, now: Date): Record<string, string> {
  const e: Record<string, string> = {};
  const title = words('title', d.title, TITLE_MAX);
  if (title) e.title = title;
  const text = words('text', d.text, TEXT_MAX);
  if (text) e.text = text;
  const starts = fromLocalInput(d.startsAt);
  const ends = fromLocalInput(d.endsAt);
  if (!starts) e.startsAt = d.startsAt ? 'format' : 'required';
  if (!ends) e.endsAt = d.endsAt ? 'format' : 'required';
  else if (starts && ends <= starts) e.endsAt = 'before_start';
  else if (new Date(ends).getTime() <= now.getTime()) e.endsAt = 'in_past';
  if (!d.audience) e.audience = 'required';
  if (d.audience === 'plan' && d.planCodes.length === 0) e.planCodes = 'required';
  if (d.audience === 'country' && d.countryCodes.length === 0) e.countryCodes = 'required';
  if (d.audience === 'businesses' && d.businessIds.length === 0) e.businessIds = 'required';
  if (!d.reason) e.reason = 'required';
  return e;
}

/** Only the list the audience names goes to the server. */
export function audienceOf(d: NoticeDraft): Audience | null {
  switch (d.audience) {
    case 'all':
      return { audience: 'all' };
    case 'plan':
      return d.planCodes.length ? { audience: 'plan', planCodes: d.planCodes } : null;
    case 'country':
      return d.countryCodes.length ? { audience: 'country', countryCodes: d.countryCodes } : null;
    case 'businesses':
      return d.businessIds.length ? { audience: 'businesses', businessIds: d.businessIds } : null;
    default:
      return null;
  }
}

/** The request body of a checked draft. */
export function noticeBody(d: NoticeDraft): NoticeInput {
  return {
    title: d.title.trim(),
    text: d.text.replace(/\r\n?/g, '\n').trim(),
    startsAt: fromLocalInput(d.startsAt) as string,
    endsAt: fromLocalInput(d.endsAt) as string,
    ...(audienceOf(d) as Audience),
    emailAdmins: d.emailAdmins,
    reason: d.reason,
  };
}

/** The short name of the operator's own time zone (shown next to every date and time field). */
export function zoneName(locale: string, at = new Date()): string {
  try {
    return (
      new Intl.DateTimeFormat(locale, { timeZoneName: 'short' })
        .formatToParts(at)
        .find((p) => p.type === 'timeZoneName')?.value ?? ''
    );
  } catch {
    return '';
  }
}
