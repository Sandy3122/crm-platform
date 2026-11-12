// Saved views of the Leads list (UI1-07): the three list filters a view can hold (the API's `stage_id`, `outcome` and
// `source_category`), turned to and from a saved view's `filters`. A key this screen does not know (a custom field, a
// contact id) is ignored on reading and never written, so a view made elsewhere still opens, with what it can.
import { OUTCOMES, type Outcome } from '../../records/outcome-values';
import { SOURCE_CATEGORIES, type SourceCategory } from './source-categories';

export interface LeadFilters {
  stageId: string | null;
  source: SourceCategory | null;
  outcome: Outcome | null;
}

export const NO_LEAD_FILTERS: LeadFilters = { stageId: null, source: null, outcome: null };

/** The `filters` object to save: only what is chosen. */
export function toViewFilters(f: LeadFilters): Record<string, string> {
  return {
    ...(f.stageId ? { stage_id: f.stageId } : {}),
    ...(f.outcome ? { outcome: f.outcome } : {}),
    ...(f.source ? { source_category: f.source } : {}),
  };
}

/** The generated type of a view's `filters` is an empty object; the real shape is only what the API validated. */
export function fromView(view: { filters: object }): LeadFilters {
  const raw = view.filters as Record<string, unknown>;
  const stage = raw.stage_id;
  return {
    stageId: typeof stage === 'string' ? stage : null,
    outcome: OUTCOMES.find((o) => o === raw.outcome) ?? null,
    source: SOURCE_CATEGORIES.find((c) => c === raw.source_category) ?? null,
  };
}

export const sameFilters = (a: LeadFilters, b: LeadFilters): boolean =>
  a.stageId === b.stageId && a.outcome === b.outcome && a.source === b.source;
