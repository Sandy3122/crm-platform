// The pure rules of "fill older leads" and "values waiting for a meaning" (M16-07, A3b), without React or words so they run in
// plain node (fill-rules.test.ts). API: POST /v1/tracking/fill/preview, GET and POST /v1/tracking/fill,
// GET /v1/tracking/unmapped-values. The server decides every right and every change; this only turns its answers into what
// the screen shows. Nothing here holds a lead's value except the list of waiting values, which is only shown, never kept.

/** How often the state of a running fill is read again (milliseconds). */
export const POLL_MS = 3000;

/** The next read of the state: only while it is running, so a finished or idle fill costs nothing. */
export const pollEvery = (state: string | undefined): number | false =>
  state === 'running' ? POLL_MS : false;

export interface PreviewLike {
  leads_scanned: number;
  would_fill: number;
  fields: readonly { field_id: string; would_fill: number }[];
  complete: boolean;
  settings_tag: string;
}

export interface FieldCount {
  id: string;
  /** null: the field is not in the list of fields a meaning may set (archived since), so only its count is known */
  label: string | null;
  count: number;
}

/**
 * The per-field counts, most first, then by name. A field with no name left (archived) is kept, since its leads would still
 * change, and goes last.
 */
export function fieldCounts(preview: PreviewLike, labels: ReadonlyMap<string, string>): FieldCount[] {
  return preview.fields
    .filter((f) => f.would_fill > 0)
    .map((f) => ({ id: f.field_id, label: labels.get(f.field_id) ?? null, count: f.would_fill }))
    .sort(
      (a, b) =>
        b.count - a.count ||
        (a.label === null ? 1 : 0) - (b.label === null ? 1 : 0) ||
        (a.label ?? '').localeCompare(b.label ?? ''),
    );
}

/** What a preview says to do: nothing to fill, or something to confirm. */
export const previewOutcome = (preview: PreviewLike): 'nothing' | 'ready' =>
  preview.would_fill > 0 ? 'ready' : 'nothing';

export type FillEnd = 'running' | 'done' | 'changed' | 'failed' | 'none';

/**
 * Where a fill is, from the state the API reports. `ran`: this screen has seen it run (or started it), so an `idle` now is
 * the end of that run. An `idle` or a `stopped` that was already there when the screen opened is an old run, not this one:
 * `none`, and the screen counts again.
 */
export function fillEnd(state: { state: string; reason: string | null }, ran: boolean): FillEnd {
  if (state.state === 'running') return 'running';
  if (!ran) return 'none';
  if (state.state === 'stopped') return state.reason === 'settings_changed' ? 'changed' : 'failed';
  return 'done';
}

/**
 * A run that stopped while the screen was closed. It is told above the new count (`idle` is not: nothing went wrong), so a
 * stop is never lost. A stop this screen saw itself is `fillEnd`'s `changed` or `failed`.
 */
export function earlierStop(
  state: { state: string; reason: string | null },
  ran: boolean,
): 'changed' | 'failed' | null {
  if (ran || state.state !== 'stopped') return null;
  return state.reason === 'settings_changed' ? 'changed' : 'failed';
}

/** A refusal for the person's rights: no right on every Location (403) is "not offered", never "failed". */
export const isRefusal = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { status?: number }).status === 403;

/* ---- values waiting for a meaning ---- */

/** The URL names a business may look for waiting values under: kept ones, no click id (a click id's value is private). */
export function waitingNames(
  values: readonly { name: string; state: string; click_id: boolean }[],
): string[] {
  return values.filter((v) => v.state === 'kept' && !v.click_id).map((v) => v.name);
}

/** The name to show first: the one chosen if it is still on the list, else the first. */
export function chosenName(names: readonly string[], chosen: string): string {
  return names.includes(chosen) ? chosen : (names[0] ?? '');
}
