// What the ads, lost-leads and activity sections show of an API answer (M7-18). Pure (relative imports only) so it
// runs in plain node. Like rows.ts, every row is copied field by field: anything else in an answer (above all a
// `revenue` key) never reaches a component. Ids and codes are carried as they are; money is not part of these reports.
import type { Steps } from './rows';

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

function stepsOf(v: unknown): Steps {
  const o = (v ?? {}) as Record<string, unknown>;
  return { inquiries: count(o.inquiries), booked: count(o.booked), attended: count(o.attended) };
}

/* ---- where leads came from (ads) ---- */

export interface AttributionRowView {
  period: string;
  locationId: string;
  /** null at each level that is not known; all three null: an organic or untagged lead */
  campaignId: string | null;
  adsetId: string | null;
  adId: string | null;
  /** the ad's name as Meta answered it at read time (M7-15); null when not known */
  adName: string | null;
  activity: Steps;
  cohort: Steps;
  pending: boolean;
}

export function pickAttributionRow(row: Record<string, unknown>): AttributionRowView {
  return {
    period: String(row.period ?? ''),
    locationId: String(row.location_id ?? ''),
    campaignId: textOrNull(row.campaign_id),
    adsetId: textOrNull(row.adset_id),
    adId: textOrNull(row.ad_id),
    adName: textOrNull(row.ad_name),
    activity: stepsOf(row.activity),
    cohort: stepsOf(row.cohort),
    pending: row.pending === true,
  };
}

/** A lead that no ad tagged: organic, or a link without tags. */
export const isUntagged = (r: Pick<AttributionRowView, 'campaignId' | 'adsetId' | 'adId'>): boolean =>
  r.campaignId === null && r.adsetId === null && r.adId === null;

/* ---- lost leads ---- */

export type LostWhy =
  /** the clinic's own code for the reason staff chose, as it is */
  | { kind: 'reason'; key: string }
  /** an automation closed it: the workflow's id (never shown whole) and version */
  | { kind: 'workflow'; id: string; version: number }
  /** neither (or both) of the two was set: the screen cannot say why */
  | { kind: 'unknown' };

export interface LostRowView {
  period: string;
  locationId: string;
  why: LostWhy;
  lost: number;
  pending: boolean;
}

export function pickLostRow(row: Record<string, unknown>): LostRowView {
  const key = textOrNull(row.reason_key);
  const wf = row.workflow;
  const workflow =
    wf && typeof wf === 'object' && !Array.isArray(wf) ? (wf as Record<string, unknown>) : null;
  const id = workflow ? textOrNull(workflow.id) : null;
  const version = workflow ? count(workflow.version) : 0;
  let why: LostWhy = { kind: 'unknown' };
  if (key !== null && id === null) why = { kind: 'reason', key };
  else if (key === null && id !== null) why = { kind: 'workflow', id, version };
  return {
    period: String(row.period ?? ''),
    locationId: String(row.location_id ?? ''),
    why,
    lost: count(row.lost),
    pending: row.pending === true,
  };
}

const whyKey = (w: LostWhy): string =>
  w.kind === 'reason' ? `r|${w.key}` : w.kind === 'workflow' ? `w|${w.id}|${w.version}` : 'u';

const whyRank = (w: LostWhy): number => (w.kind === 'reason' ? 0 : w.kind === 'workflow' ? 1 : 2);

function compareWhy(a: LostWhy, b: LostWhy): number {
  if (whyRank(a) !== whyRank(b)) return whyRank(a) - whyRank(b);
  if (a.kind === 'reason' && b.kind === 'reason') return a.key.localeCompare(b.key);
  if (a.kind === 'workflow' && b.kind === 'workflow')
    return a.id.localeCompare(b.id) || a.version - b.version;
  return 0;
}

/**
 * Rows that read the same (Location, month, reason) are added up, so a reason is never drawn twice in a month. Inside
 * a month the clinic's reasons come first (by code), then workflows (by id, then version), then "reason not recorded".
 */
export function mergeLostRows(rows: readonly LostRowView[]): LostRowView[] {
  const merged = new Map<string, LostRowView>();
  for (const r of rows) {
    const key = `${r.locationId}|${r.period}|${whyKey(r.why)}`;
    const seen = merged.get(key);
    if (seen) {
      seen.lost += r.lost;
      seen.pending = seen.pending || r.pending;
    } else merged.set(key, { ...r });
  }
  return [...merged.values()]
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.period.localeCompare(b.r.period) || compareWhy(a.r.why, b.r.why) || a.i - b.i)
    .map((x) => x.r);
}

/* ---- what was done, and who started it ---- */

/** The origins this version has a word for, in the order they are listed (staff first). Any other reads as "other". */
export const ORIGINS = [
  'user',
  'integration',
  'automation',
  'assistant',
  'sync',
  'system',
  'import',
  'migration',
  'restore',
] as const;
export type Origin = (typeof ORIGINS)[number] | 'other';

export interface OriginRowView {
  period: string;
  locationId: string;
  origin: Origin;
  stageChanges: number;
  referrerChanges: number;
  tasksCreated: number;
  pending: boolean;
}

export function pickOriginRow(row: Record<string, unknown>): OriginRowView {
  const raw = typeof row.origin === 'string' ? row.origin : '';
  return {
    period: String(row.period ?? ''),
    locationId: String(row.location_id ?? ''),
    origin: ORIGINS.find((o) => o === raw) ?? 'other',
    stageChanges: count(row.stage_changes),
    referrerChanges: count(row.referrer_changes),
    tasksCreated: count(row.tasks_created),
    pending: row.pending === true,
  };
}

const originRank = (o: Origin): number => (o === 'other' ? ORIGINS.length : ORIGINS.indexOf(o));

/**
 * Origins this version does not know all read "other", so they are added up into one row per Location and month (two
 * rows with the same word would read as a mistake). Inside a month the origins keep the fixed order, "other" last.
 */
export function mergeOriginRows(rows: readonly OriginRowView[]): OriginRowView[] {
  const merged = new Map<string, OriginRowView>();
  for (const r of rows) {
    const key = `${r.locationId}|${r.period}|${r.origin}`;
    const seen = merged.get(key);
    if (seen) {
      seen.stageChanges += r.stageChanges;
      seen.referrerChanges += r.referrerChanges;
      seen.tasksCreated += r.tasksCreated;
      seen.pending = seen.pending || r.pending;
    } else merged.set(key, { ...r });
  }
  return [...merged.values()]
    .map((r, i) => ({ r, i }))
    .sort(
      (a, b) =>
        a.r.period.localeCompare(b.r.period) || originRank(a.r.origin) - originRank(b.r.origin) || a.i - b.i,
    )
    .map((x) => x.r);
}
