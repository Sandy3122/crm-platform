// What the further Reports sections show of an API answer (M7-14): outcomes, the referral report, the queues and the
// workflow runs. Pure (relative imports only) so it runs in plain node. Like rows.ts, every row is copied field by
// field: anything else in an answer (above all a `revenue` key) never reaches a component.
import type { TabId } from '../settings/attention-rules';
import { STEPS, type Step } from './rows';

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

/* ---- outcomes ---- */

export interface OutcomeRowView {
  period: string;
  locationId: string;
  total: number;
  open: number;
  won: number;
  lost: number;
  /** the lost ones by why: the person closed it, the inactivity rule did, or an automation did */
  lostBy: { explicit: number; inactivity: number; automation: number };
  /** the inactivity rule versions behind the automatic closes, lowest first, each once */
  ruleVersions: number[];
  pending: boolean;
}

/** Whole positive numbers, each once, lowest first. Anything else in the list is dropped. */
export function versionList(v: unknown): number[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<number>();
  for (const n of v) if (typeof n === 'number' && Number.isInteger(n) && n > 0) out.add(n);
  return [...out].sort((a, b) => a - b);
}

export function pickOutcomeRow(row: Record<string, unknown>): OutcomeRowView {
  const by = (row.lost_by ?? {}) as Record<string, unknown>;
  return {
    period: String(row.period ?? ''),
    locationId: String(row.location_id ?? ''),
    total: count(row.total),
    open: count(row.open),
    won: count(row.won),
    lost: count(row.lost),
    lostBy: {
      explicit: count(by.explicit),
      inactivity: count(by.inactivity),
      automation: count(by.automation),
    },
    ruleVersions: versionList(row.rule_versions),
    pending: row.pending === true,
  };
}

/* ---- referral report ---- */

export type PatientKind = 'new' | 'existing';
export const PATIENT_KINDS: readonly PatientKind[] = ['new', 'existing'];

export interface KindCounts {
  new: number;
  existing: number;
}

export interface ReferralRowView {
  /** null: no referrer */
  referrerId: string | null;
  /** only when the viewer may read the referrer's Contact (the API omits it otherwise) */
  referrerName?: string;
  enquiries: KindCounts;
  booked: KindCounts;
  attended: KindCounts;
}

export interface AdjustmentView {
  sourceMonth: string;
  referrerId: string | null;
  /** only when the viewer may read the referrer's Contact */
  referrerName?: string;
  step: Step;
  kind: PatientKind;
  /** a whole number, not zero: +1 or -1 per change, summed */
  delta: number;
}

function kindCounts(v: unknown): KindCounts {
  const o = (v ?? {}) as Record<string, unknown>;
  return { new: count(o.new), existing: count(o.existing) };
}

const idOrNull = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
/** A name the API gave, or nothing: a missing, empty or non-text name falls back to the referrer's number. */
const nameOf = (v: unknown): { referrerName?: string } =>
  typeof v === 'string' && v.trim() !== '' ? { referrerName: v } : {};

export function pickReferralRow(row: Record<string, unknown>): ReferralRowView {
  return {
    referrerId: idOrNull(row.referrer_id),
    ...nameOf(row.referrer_name),
    enquiries: kindCounts(row.enquiries),
    booked: kindCounts(row.booked),
    attended: kindCounts(row.attended),
  };
}

/** A line the screen cannot read (an unknown step or patient kind, a zero or a non-number) is dropped, not guessed. */
export function pickAdjustment(row: Record<string, unknown>): AdjustmentView | null {
  const step = STEPS.find((s) => s === row.step);
  const kind = PATIENT_KINDS.find((k) => k === row.patient_kind);
  const delta = row.delta;
  if (!step || !kind || typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0) return null;
  return {
    sourceMonth: String(row.source_month ?? ''),
    referrerId: idOrNull(row.referrer_id),
    ...nameOf(row.referrer_name),
    step,
    kind,
    delta,
  };
}

/**
 * The referrers of a month as the table lists them: the named ones first, by name in the UI language; then the numbered
 * ones in the API's order (so their numbers run 1, 2, 3 down the table); "no referrer" last.
 */
export function orderReferralRows(rows: readonly ReferralRowView[], locale?: string): ReferralRowView[] {
  const collator = new Intl.Collator(locale);
  const named = rows.filter((r) => r.referrerId !== null && r.referrerName !== undefined);
  named.sort((a, b) => collator.compare(a.referrerName as string, b.referrerName as string));
  return [
    ...named,
    ...rows.filter((r) => r.referrerId !== null && r.referrerName === undefined),
    ...rows.filter((r) => r.referrerId === null),
  ];
}

/**
 * Each referrer's place, counted from 1, in the order given: the table's rows first, then any referrer only an
 * adjustment line has. An id is never shown as a name: given only the referrers WITHOUT a name, these are the shown
 * numbers ("Referrer 2"), so a table row and an adjustment line of one referrer say the same number; given every
 * referrer in table order, it is the order the adjustment lines follow. "No referrer" has no place here.
 */
export function referrerNumbers(
  rows: readonly { referrerId: string | null }[],
  adjustments: readonly { referrerId: string | null }[],
): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const r of [...rows, ...adjustments]) {
    if (r.referrerId !== null && !numbers.has(r.referrerId)) numbers.set(r.referrerId, numbers.size + 1);
  }
  return numbers;
}

/** Adjustment lines by the month they come from (oldest first), then in the table's referrer order, "no referrer" last. */
export function orderAdjustments(
  lines: readonly AdjustmentView[],
  numbers: ReadonlyMap<string, number>,
): AdjustmentView[] {
  const place = (l: AdjustmentView): number =>
    l.referrerId === null
      ? Number.POSITIVE_INFINITY
      : (numbers.get(l.referrerId) ?? Number.POSITIVE_INFINITY);
  return lines
    .map((l, i) => ({ l, i }))
    .sort((a, b) => {
      const month = a.l.sourceMonth.localeCompare(b.l.sourceMonth);
      if (month !== 0) return month;
      const pa = place(a.l);
      const pb = place(b.l);
      return pa === pb ? a.i - b.i : pa < pb ? -1 : 1;
    })
    .map((x) => x.l);
}

/* ---- queues ---- */

/** The day-one queues, in the order the cards are shown. A key not in this list is still drawn, under a neutral word. */
export const QUEUE_KEYS = [
  'needs_attention',
  'missing',
  'possible_rebooking',
  'sync_other',
  'lead_attention',
  'unmapped_answers',
  'unresolved_identity',
  'dead_clinic_needs_attention',
  'dead_tenant_admin',
  'import_review',
] as const;
export type QueueKey = (typeof QUEUE_KEYS)[number];

export interface QueueView {
  /** one of QUEUE_KEYS, or null for a queue this version does not know */
  key: QueueKey | null;
  status: 'ok' | 'not_available';
  /** null when the queue is not available: never a zero that was not counted */
  count: number | null;
  /** the true number is at least `count` */
  capped: boolean;
  oldestAt: string | null;
}

export function pickQueue(row: Record<string, unknown>): QueueView {
  const key = QUEUE_KEYS.find((k) => k === row.key) ?? null;
  const available = row.status === 'ok';
  return {
    key,
    status: available ? 'ok' : 'not_available',
    count: available && typeof row.count === 'number' && Number.isFinite(row.count) ? count(row.count) : null,
    capped: available && row.capped === true,
    oldestAt: available && typeof row.oldest_at === 'string' ? row.oldest_at : null,
  };
}

/**
 * The Needs attention tab that holds a sync queue (the screen's own tab ids): `needs_attention` is in "Needs a
 * decision", `missing` and `possible_rebooking` have a tab each, and `sync_other` is every other kind, which spans
 * several tabs, so it opens the "all" tab. The other queues have no list screen yet: no link.
 */
export const SYNC_TAB: Partial<Record<QueueKey, TabId>> = {
  needs_attention: 'decision',
  missing: 'missing',
  possible_rebooking: 'rebooking',
  sync_other: 'all',
};

/**
 * Leads that need attention (M16-07): the Needs attention page, on its "Leads not added yet" tab that lists both kinds, the deliveries of
 * incoming webhooks and the Meta leads and website forms (the queue counts the two together).
 */
export const LEAD_ATTENTION_PAGE = '/integrations/attention?tab=leads';

/** The staff address a queue's list is at, or null where there is none. Only a tab id ever goes in the address. */
export function queueLink(key: QueueKey | null): string | null {
  if (key === 'lead_attention') return LEAD_ATTENTION_PAGE;
  const tab = key ? SYNC_TAB[key] : undefined;
  if (!tab) return null;
  return tab === 'all' ? '/integrations/attention' : `/integrations/attention?tab=${tab}`;
}

export const QUEUE_GROUPS: readonly { group: 'sync' | 'leads' | 'admin'; keys: readonly QueueKey[] }[] = [
  { group: 'sync', keys: ['needs_attention', 'missing', 'possible_rebooking', 'sync_other'] },
  { group: 'leads', keys: ['lead_attention', 'unmapped_answers', 'unresolved_identity'] },
  { group: 'admin', keys: ['dead_clinic_needs_attention', 'dead_tenant_admin', 'import_review'] },
];

export type KnownQueue = QueueView & { key: QueueKey };

/** A queue this version has words for. One it does not know is left out: it has no name to show. */
export const isKnownQueue = (q: QueueView): q is KnownQueue => q.key !== null;

/** Known queues in the fixed order, unknown ones after them in the answer's order. */
export function orderQueues(queues: readonly QueueView[]): QueueView[] {
  const rank = (q: QueueView): number => (q.key === null ? QUEUE_KEYS.length : QUEUE_KEYS.indexOf(q.key));
  return queues
    .map((q, i) => ({ q, i }))
    .sort((a, b) => rank(a.q) - rank(b.q) || a.i - b.i)
    .map((x) => x.q);
}

export interface Age {
  unit: 'second' | 'minute' | 'hour' | 'day';
  /** negative for a time in the past */
  value: number;
}

/** How long ago `then` is, in the largest whole unit; null for a date that cannot be read. Under 45 s reads as "now". */
export function ageOf(then: string, now: number): Age | null {
  const at = Date.parse(then);
  if (Number.isNaN(at)) return null;
  const seconds = Math.round((at - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 45) return { unit: 'second', value: 0 };
  if (abs < 3600) return { unit: 'minute', value: Math.round(seconds / 60) };
  if (abs < 86400) return { unit: 'hour', value: Math.round(seconds / 3600) };
  return { unit: 'day', value: Math.round(seconds / 86400) };
}

/* ---- workflows ---- */

export interface WorkflowRowView {
  period: string;
  workflowId: string;
  /** null: the workflow has no name any more (the screen numbers it) */
  name: string | null;
  version: number;
  state: string;
  reason: string | null;
  origin: string;
  runs: number;
}

export function pickWorkflowRow(row: Record<string, unknown>): WorkflowRowView {
  return {
    period: String(row.period ?? ''),
    workflowId: String(row.workflow_id ?? ''),
    name: typeof row.workflow_name === 'string' && row.workflow_name.trim() !== '' ? row.workflow_name : null,
    version: count(row.workflow_version),
    state: typeof row.state === 'string' ? row.state : '',
    reason: typeof row.reason === 'string' && row.reason !== '' ? row.reason : null,
    origin: typeof row.origin === 'string' ? row.origin : '',
    runs: count(row.runs),
  };
}

export interface WorkflowGroup {
  workflowId: string;
  /** the name, or null when it has none (then `number` says which "Workflow n") */
  name: string | null;
  /** 1, 2, 3 ... among the workflows with no name, in id order; 0 for a named one */
  number: number;
  rows: WorkflowRowView[];
}

/**
 * Rows by workflow. The answer splits a month further by chain depth, which the screen does not show, so rows that
 * read the same (month, version, state, reason, who started it) are added up. Named workflows come first, by name; the
 * unnamed ones after them in id order, numbered 1, 2, ... (an id is never shown). Inside a group: month, version.
 */
export function groupWorkflows(rows: readonly WorkflowRowView[]): WorkflowGroup[] {
  const merged = new Map<string, WorkflowRowView>();
  for (const r of rows) {
    const key = [r.workflowId, r.period, r.version, r.state, r.reason ?? '', r.origin].join('|');
    const seen = merged.get(key);
    if (seen) seen.runs += r.runs;
    else merged.set(key, { ...r });
  }
  const groups = new Map<string, WorkflowGroup>();
  for (const r of merged.values()) {
    const g = groups.get(r.workflowId);
    if (g) g.rows.push(r);
    else groups.set(r.workflowId, { workflowId: r.workflowId, name: r.name, number: 0, rows: [r] });
  }
  const all = [...groups.values()];
  const named = all
    .filter((g) => g.name !== null)
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || a.workflowId.localeCompare(b.workflowId));
  const unnamed = all.filter((g) => g.name === null).sort((a, b) => a.workflowId.localeCompare(b.workflowId));
  unnamed.forEach((g, i) => {
    g.number = i + 1;
  });
  for (const g of all) {
    g.rows = g.rows
      .map((r, i) => ({ r, i }))
      .sort((a, b) => a.r.period.localeCompare(b.r.period) || a.r.version - b.r.version || a.i - b.i)
      .map((x) => x.r);
  }
  return [...named, ...unnamed];
}

/** The names the API gave, by referrer id (from the table rows and the adjustment lines). */
export function referrerNames(
  rows: readonly { referrerId: string | null; referrerName?: string }[],
  adjustments: readonly { referrerId: string | null; referrerName?: string }[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const r of [...rows, ...adjustments])
    if (r.referrerId !== null && r.referrerName !== undefined && !names.has(r.referrerId))
      names.set(r.referrerId, r.referrerName);
  return names;
}
