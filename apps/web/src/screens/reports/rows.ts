// What the Reports screen shows of an API answer: pure (relative imports only) so it runs in plain node.
// Rows are copied field by field. Anything else in an answer (above all a `revenue` key) is never carried into the
// screen: money is not part of these reports, and a column that is not asked for cannot appear.

export interface FunnelRowView {
  period: string;
  locationId: string;
  inquiries: number;
  booked: number;
  attended: number;
  pending: boolean;
}

export interface Steps {
  inquiries: number;
  booked: number;
  attended: number;
}

export interface SourceRowView {
  period: string;
  locationId: string;
  /** null: the source is not known */
  source: string | null;
  activity: Steps;
  captured: Steps;
  imported: Steps;
  cohort: Steps;
  maturityMonths: number;
  pending: boolean;
}

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;

function stepsOf(v: unknown): Steps {
  const o = (v ?? {}) as Record<string, unknown>;
  return { inquiries: count(o.inquiries), booked: count(o.booked), attended: count(o.attended) };
}

export function pickFunnelRow(row: Record<string, unknown>): FunnelRowView {
  return {
    period: String(row.period ?? ''),
    locationId: String(row.location_id ?? ''),
    inquiries: count(row.inquiries),
    booked: count(row.booked),
    attended: count(row.attended),
    pending: row.pending === true,
  };
}

export function pickSourceRow(row: Record<string, unknown>): SourceRowView {
  return {
    period: String(row.period ?? ''),
    locationId: String(row.location_id ?? ''),
    source: typeof row.source_category === 'string' ? row.source_category : null,
    activity: stepsOf(row.activity),
    captured: stepsOf(row.captured),
    imported: stepsOf(row.imported),
    cohort: stepsOf(row.cohort),
    maturityMonths: count(row.maturity_months),
    pending: row.pending === true,
  };
}

/** The funnel's step as the cells endpoint names it (the row says `inquiries`, the query says `enquiries`). */
export type Step = 'enquiries' | 'booked' | 'attended';
export const STEPS: readonly Step[] = ['enquiries', 'booked', 'attended'];

export function stepCount(row: FunnelRowView, step: Step): number {
  return step === 'enquiries' ? row.inquiries : row[step];
}

export interface LocationGroup<T> {
  locationId: string;
  /** null when the Locations lookup does not know the id: the screen shows a neutral word, never the id */
  name: string | null;
  rows: T[];
}

/**
 * Rows grouped by Location. Known Locations come first by name, the rest after them in the order of their ids (a
 * stable order only; the id is never shown). Inside a group the months run oldest to newest, a stable sort, so the
 * API's own order of sources stays.
 */
export function groupByLocation<T extends { locationId: string; period: string }>(
  rows: readonly T[],
  nameOf: (locationId: string) => string | undefined,
): LocationGroup<T>[] {
  const groups = new Map<string, LocationGroup<T>>();
  for (const row of rows) {
    const group = groups.get(row.locationId);
    if (group) group.rows.push(row);
    else
      groups.set(row.locationId, {
        locationId: row.locationId,
        name: nameOf(row.locationId) ?? null,
        rows: [row],
      });
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.rows = g.rows
      .map((r, i) => ({ r, i }))
      .sort((a, b) => a.r.period.localeCompare(b.r.period) || a.i - b.i)
      .map((x) => x.r);
  }
  return out.sort((a, b) => {
    if (a.name !== null && b.name !== null)
      return a.name.localeCompare(b.name) || a.locationId.localeCompare(b.locationId);
    if (a.name !== null) return -1;
    if (b.name !== null) return 1;
    return a.locationId.localeCompare(b.locationId);
  });
}
