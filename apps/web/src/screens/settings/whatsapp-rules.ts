// The pure rules of the WhatsApp settings (M4-10), without React or words so they run in plain node
// (whatsapp-rules.test.ts). Nothing here ever holds a key, a secret or a token: those exist only in the connect form.
// Every switch over a server enum is exhaustive, so a value added to the contract stops the type check here.

export type ConnectionStatus = 'active' | 'disabled' | 'removed';
export type RequestKind = 'connect' | 'pause' | 'resume' | 'rotate' | 'remove';
export type ErrorCode =
  | 'keys_refused'
  | 'channel_unavailable'
  | 'provider_failed'
  | 'invalid_input'
  | 'not_found';
export type BlockedReason = 'awaiting_platform_category' | 'not_approved' | 'recategorized_to_marketing';
export type Preference = 'any' | 'morning' | 'afternoon' | 'evening';
export type WindowName = 'morning' | 'afternoon' | 'evening';

interface ConnectionLike {
  status: ConnectionStatus;
  checklist_complete: boolean;
  health: {
    unhealthy: boolean;
    needs_rotation: boolean;
    quality_rating: 'high' | 'medium' | 'low' | null;
  } | null;
}

/** What one number needs from a person, most urgent first. `ok` only when the server reported nothing wrong. */
export type Attention = 'needs_rotation' | 'unhealthy' | 'low_quality' | 'checklist' | 'ok';

export function attentionOf(c: ConnectionLike): Attention {
  if (c.health?.needs_rotation) return 'needs_rotation';
  if (c.health?.unhealthy) return 'unhealthy';
  if (c.health?.quality_rating === 'low') return 'low_quality';
  if (!c.checklist_complete) return 'checklist';
  return 'ok';
}

/**
 * The state of the WhatsApp card on the Integrations overview. It is built only from a list the server answered:
 * while loading, refused or failed it is `unknown`, which the card words as "State not available", never "Connected".
 */
export type OverviewState =
  | { kind: 'unknown' }
  | { kind: 'none' }
  | { kind: 'connected'; count: number }
  | { kind: 'paused'; count: number }
  | { kind: 'attention'; count: number };

export function overviewState(list: readonly ConnectionLike[] | undefined): OverviewState {
  if (!list) return { kind: 'unknown' };
  const live = list.filter((c) => c.status !== 'removed');
  if (live.length === 0) return { kind: 'none' };
  if (live.some((c) => c.status === 'active' && attentionOf(c) !== 'ok')) {
    return { kind: 'attention', count: live.length };
  }
  if (live.every((c) => c.status === 'disabled')) return { kind: 'paused', count: live.length };
  return { kind: 'connected', count: live.length };
}

/** Pause while it runs, Resume while it is paused; nothing for a removed one. */
export function actionsOf(status: ConnectionStatus): {
  pause: boolean;
  resume: boolean;
  rotate: boolean;
  remove: boolean;
} {
  switch (status) {
    case 'active':
      return { pause: true, resume: false, rotate: true, remove: true };
    case 'disabled':
      return { pause: false, resume: true, rotate: true, remove: true };
    case 'removed':
      return { pause: false, resume: false, rotate: false, remove: false };
  }
}

/** The effective category and why: the platform's own choice wins; otherwise what the provider says. */
export type CategoryWhy = 'platform_set' | 'follows_provider' | 'waiting' | 'recategorized';

export function categoryWhy(t: {
  awaiting_platform_category: boolean;
  platform_category: 'transactional' | 'marketing';
  provider_category: 'UTILITY' | 'MARKETING' | 'AUTHENTICATION';
  effective_category: 'transactional' | 'marketing';
}): CategoryWhy {
  if (t.awaiting_platform_category) return 'waiting';
  if (t.effective_category !== t.platform_category) return 'recategorized';
  const providerSays = t.provider_category === 'MARKETING' ? 'marketing' : 'transactional';
  return t.platform_category === providerSays ? 'follows_provider' : 'platform_set';
}

export const CHECKLIST_ORDER = [
  'bots',
  'auto_reply',
  'welcome_message',
  'away_message',
  're_engagement',
  'working_hours',
  'assignment_rules',
  'agent_inbox',
  'opt_in_out_update',
  'opt_in_out_reply',
] as const;
export type ChecklistItem = (typeof CHECKLIST_ORDER)[number];

/* ---- ids and keys: the checks the connect form makes before anything is sent ---- */

const SAFE_ID = /^[A-Za-z0-9_-]{1,255}$/;
export type Check = 'required' | 'format' | 'tooLong' | null;

export const checkId = (value: string): Check => {
  const v = value.trim();
  if (v === '') return 'required';
  return SAFE_ID.test(v) ? null : 'format';
};
export const checkSecret = (value: string): Check =>
  value === '' ? 'required' : value.length > 500 ? 'tooLong' : null;
export const checkPhone = (value: string): Check => {
  const v = value.trim();
  return v === '' ? 'required' : v.length > 50 ? 'tooLong' : null;
};

/* ---- contact-time windows (minutes after local midnight) ---- */

/** The bounds the server holds each window to (PADR-035); the client checks first and the server stays final. */
export const BOUNDS: Record<WindowName, { min: number; max: number }> = {
  morning: { min: 6 * 60, max: 13 * 60 },
  afternoon: { min: 11 * 60, max: 18 * 60 },
  evening: { min: 16 * 60, max: 22 * 60 },
};
export const MIN_LENGTH = 60;
export const WINDOWS: readonly WindowName[] = ['morning', 'afternoon', 'evening'];

export const minutesToTime = (m: number): string => {
  const h = Math.floor(m / 60) % 24;
  return `${String(h).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** "HH:MM" to minutes, or null when it is not a time. */
export function timeToMinutes(value: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h > 23 || min > 59 ? null : h * 60 + min;
}

export type WindowCheck = 'ok' | 'invalid' | 'out_of_bounds' | 'too_short';

export function checkWindowMinutes(name: WindowName, a: number, b: number): WindowCheck {
  const { min, max } = BOUNDS[name];
  if (a < min || b > max || a >= b) return 'out_of_bounds';
  return b - a < MIN_LENGTH ? 'too_short' : 'ok';
}

export function checkWindow(name: WindowName, start: string, end: string): WindowCheck {
  const a = timeToMinutes(start);
  const b = timeToMinutes(end);
  return a === null || b === null ? 'invalid' : checkWindowMinutes(name, a, b);
}

/**
 * The half-hour choices for one end of a window, inside its bounds (a start leaves an hour for the window, an end
 * starts an hour after the earliest start). A value the server already holds that is off the grid stays choosable.
 */
export function slots(name: WindowName, end: 'start' | 'end', current: number): number[] {
  const { min, max } = BOUNDS[name];
  const from = end === 'start' ? min : min + MIN_LENGTH;
  const to = end === 'start' ? max - MIN_LENGTH : max;
  const out: number[] = [];
  for (let m = from; m <= to; m += 30) out.push(m);
  if (!out.includes(current)) out.push(current);
  return out.sort((x, y) => x - y);
}
