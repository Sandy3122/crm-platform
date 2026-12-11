// The pure rules of the Unite "Needs attention" queue (M3-13), without React or words so they run in plain node
// (attention-rules.test.ts). The screen (attention.tsx) puts words on them through the i18n layer.
//
// - Which tab a kind belongs to. The API's `kind` filter takes ONE kind and a tab holds several, so the screen reads
//   the open or the resolved items and groups them here.
// - Which resolutions fit which kind. The API refuses a resolution that does not fit with 400 `resolution_not_allowed`,
//   so the screen never offers one: it asks this table. `operation_conflict` and `operation_unknown` sit in the
//   "Needs a decision" tab but only `dismissed` fits them: `confirmed_gone` would cancel a booking for them.
// - The id in the address is not used by this screen; nothing here reads a name, a PIN or free text (items carry ids
//   and codes only).

export type Kind =
  | 'missing'
  | 'needs_attention'
  | 'possible_rebooking'
  | 'unknown_status'
  | 'bad_time'
  | 'no_pin'
  | 'erased_patient'
  | 'reopened'
  | 'attendance_reverted'
  | 'operation_conflict'
  | 'operation_unknown';

export type Resolution = 'dismissed' | 'linked' | 'confirmed_gone';
/** Every resolution an item can carry, including the two the screen never sends (`restored`, `retried`). */
export type ResolutionShown = Resolution | 'restored' | 'retried';

export type TabId = 'all' | 'missing' | 'decision' | 'rebooking' | 'unknown' | 'other';

export const KINDS: readonly Kind[] = [
  'missing',
  'needs_attention',
  'possible_rebooking',
  'unknown_status',
  'bad_time',
  'no_pin',
  'erased_patient',
  'reopened',
  'attendance_reverted',
  'operation_conflict',
  'operation_unknown',
];

export const TABS: readonly TabId[] = ['all', 'missing', 'decision', 'rebooking', 'unknown', 'other'];

const TAB_OF: Record<Kind, Exclude<TabId, 'all'>> = {
  missing: 'missing',
  needs_attention: 'decision',
  operation_conflict: 'decision',
  operation_unknown: 'decision',
  possible_rebooking: 'rebooking',
  unknown_status: 'unknown',
  bad_time: 'other',
  no_pin: 'other',
  erased_patient: 'other',
  reopened: 'other',
  attendance_reverted: 'other',
};

export const tabOf = (kind: Kind): Exclude<TabId, 'all'> => TAB_OF[kind];

/**
 * The tab in the address (`?tab=`), for a link from another screen. Only this screen's own tab ids count; anything
 * else (a missing value, another word, markup) is the "all" tab. Nothing but a tab id is ever in the address.
 */
export function tabFromParam(value: string | null): TabId {
  return TABS.find((id) => id === value) ?? 'all';
}

export const inTab = (kind: Kind, tab: TabId): boolean => tab === 'all' || TAB_OF[kind] === tab;

/** How many items each tab holds (the "all" tab holds them all). */
export function countByTab(items: readonly { kind: Kind }[]): Record<TabId, number> {
  const out: Record<TabId, number> = {
    all: items.length,
    missing: 0,
    decision: 0,
    rebooking: 0,
    unknown: 0,
    other: 0,
  };
  for (const item of items) out[TAB_OF[item.kind]] += 1;
  return out;
}

/**
 * The resolutions to offer for an open item of this kind, the main one first. `confirmed_gone` cancels the CRM
 * booking, so it is offered only where the API allows it (`missing`, `needs_attention`); `linked` only for
 * `possible_rebooking`; `dismissed` fits every open item.
 */
export function resolutionsFor(kind: Kind): Resolution[] {
  switch (kind) {
    case 'missing':
    case 'needs_attention':
      return ['confirmed_gone', 'dismissed'];
    case 'possible_rebooking':
      return ['linked', 'dismissed'];
    default:
      return ['dismissed'];
  }
}

/** The resolutions that change something in the CRM ask first; "dismissed" and "linked" are reversible by hand. */
export const needsConfirm = (resolution: Resolution): boolean => resolution === 'confirmed_gone';

/** A time-bound item: only `missing` carries a "check before" time worth saying. */
export const hasDeadline = (item: { kind: Kind; due_at: string | null }): boolean =>
  item.kind === 'missing' && item.due_at !== null;

/** Whether the due time has passed (an ISO instant against the platform clock's "now"). */
export function isOverdue(dueAt: string | null, nowMs: number): boolean {
  if (!dueAt) return false;
  const due = Date.parse(dueAt);
  return Number.isFinite(due) && due < nowMs;
}

/** The action-fitting rule as a check, for a screen that must never send a resolution the API would refuse. */
export const fits = (kind: Kind, resolution: Resolution): boolean =>
  resolutionsFor(kind).includes(resolution);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
