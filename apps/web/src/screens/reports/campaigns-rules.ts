// The pure rules of the campaign report (M16-09, web part): which grouping is chosen, which rows were left out of the
// options and need a plain word, and which answers mean "busy" or "being rebuilt". No DOM, no words, relative imports
// only, so it runs in plain node (campaigns-rules.test.ts). Nothing here holds a click id, a visitor id or a page: the API
// never sends them to this report.

export type RowKind = 'option' | 'not_mapped' | 'no_value' | 'held';

export interface Counts {
  leads: number;
  qualified: number;
  booked: number;
  visited: number;
  customers: number;
}

export interface CampaignRowView extends Counts {
  kind: RowKind;
  optionId: string | null;
  label: string | null;
  retired: boolean;
}

export interface CampaignGroup {
  field_id: string;
  label: string;
}

/** The grouping to show: the one chosen when it is still offered, else the first (the list comes by label). */
export function chooseGroup(groups: readonly CampaignGroup[], chosen: string | null): string | null {
  return groups.find((g) => g.field_id === chosen)?.field_id ?? groups[0]?.field_id ?? null;
}

/** A left-out row is drawn only when it holds leads; an option is always drawn (0 when none), so rows and notes agree. */
export function visibleRows(rows: readonly CampaignRowView[]): CampaignRowView[] {
  return rows.filter((r) => r.kind === 'option' || r.leads > 0);
}

/**
 * Whether "No {group}" reads well: a short plain name of one to three words ("Campaign", "First page"). A longer or
 * odd label (a question, a sentence) would read badly, so the row says "No value" instead.
 */
export function readsAfterNo(label: string): boolean {
  const words = label.trim().split(/\s+/);
  return words.length <= 3 && /^[\p{L}\p{N}][\p{L}\p{N} _-]{0,30}$/u.test(label.trim());
}

/** Rows that are not an option of the field and hold leads: the report says in plain words what each one is. */
export function leftOut(rows: readonly CampaignRowView[]): RowKind[] {
  const shown = visibleRows(rows);
  return (['not_mapped', 'no_value', 'held'] as const).filter((k) => shown.some((r) => r.kind === k));
}

/** The server was busy (one live report per person, or the 10 second limit): one automatic try, then a button. */
export const isBusy = (status: number): boolean => status === 429 || status === 503;

/** The field's index is being built: never wrong numbers, so the page says to come back. */
export const isRebuilding = (status: number, code: string): boolean =>
  status === 400 && code === 'index_building';

/** A range with no lead at all (every number of the total is 0). */
export const isEmptyReport = (total: { leads: number }): boolean => total.leads === 0;
