// What the shared Delete dialog shows (PADR-107 points 3, 6 and 14), from the counts `GET …/{id}/usage` answers, without
// React (so it runs in plain node: delete-rules.test.ts). Relative imports only.
//
// - Nothing uses the item: a plain confirm ("This cannot be undone").
// - Something blocks (future bookings, a live automation, a connection): the blockers are listed with what to do, and the
//   action is off. Only these block; every other line is a warning that lets the business go on (owner, 2026-12-23).
// - Otherwise records move: the counts per kind, a replacement picker and "Move and delete".
// The server's answer is final: it counts again inside its lock, and a 409 `in_use` puts its own counts here.

export type UsageAction = 'move' | 'remove' | 'block';

export interface UsageCount {
  /** a snake_case code (`contacts`, `future_bookings`, …), never a name */
  kind: string;
  count: number;
  action: UsageAction;
}

/** The most records one "move and delete" moves (the server's cap, PADR-107 point 13). */
export const MOVE_CAP = 10_000;

/** Roles the item plays that pass to the replacement (a stage that is the first stage): said as warnings, not counted. */
export const ROLE_KINDS: ReadonlySet<string> = new Set(['initial_stage', 'inactivity_target']);

/** A refusal that no move can mend: the last Location, a built-in item. */
export type FixedRefusal = 'last_location' | 'built_in';

export type DeleteView =
  | { mode: 'refused'; reason: FixedRefusal }
  | { mode: 'blocked'; blocks: UsageCount[]; others: UsageCount[] }
  /** `notes`: uses a plain delete leaves behind (a field's drafts and saved views stop using it); warnings only */
  | { mode: 'plain'; notes: UsageCount[] }
  | {
      mode: 'move';
      moves: UsageCount[];
      removes: UsageCount[];
      roles: UsageCount[];
      /** no live item of the same kind to move to: the person adds one first */
      noReplacement: boolean;
      /** more than MOVE_CAP records would move: refused by the server, so the action is off */
      tooMany: boolean;
    };

export function deleteView(input: {
  usage: readonly UsageCount[];
  /** how many live items of the same kind could take its place */
  replacements: number;
  refused?: FixedRefusal | null;
  /** which uses a plain DELETE refuses; all of them unless the kind says otherwise (a field: only its stored values) */
  refusesDelete?: (u: UsageCount) => boolean;
}): DeleteView {
  if (input.refused) return { mode: 'refused', reason: input.refused };
  const live = input.usage.filter((u) => u.count > 0);
  const blocks = live.filter((u) => u.action === 'block');
  if (blocks.length > 0) return { mode: 'blocked', blocks, others: live.filter((u) => u.action !== 'block') };
  const refuses = input.refusesDelete ?? (() => true);
  if (!live.some(refuses)) return { mode: 'plain', notes: live };
  const moves = live.filter((u) => u.action === 'move' && !ROLE_KINDS.has(u.kind));
  return {
    mode: 'move',
    moves,
    removes: live.filter((u) => u.action === 'remove'),
    roles: live.filter((u) => ROLE_KINDS.has(u.kind)),
    noReplacement: input.replacements === 0,
    tooMany: moves.reduce((n, u) => n + u.count, 0) > MOVE_CAP,
  };
}

/** Whether the main button may be pressed: never while something blocks; a move needs a replacement first. */
export function canConfirm(view: DeleteView, replacementChosen: boolean): boolean {
  switch (view.mode) {
    case 'refused':
    case 'blocked':
      return false;
    case 'plain':
      return true;
    case 'move':
      return !view.noReplacement && !view.tooMany && replacementChosen;
  }
}

/** Reads the counts out of a 409 `in_use` body (the server's own, counted inside its lock); null when it has none. */
export function usageOfProblem(body: unknown): UsageCount[] | null {
  if (!body || typeof body !== 'object') return null;
  const usage = (body as { usage?: unknown }).usage;
  if (!Array.isArray(usage)) return null;
  const rows = usage.filter(
    (u): u is UsageCount =>
      typeof u?.kind === 'string' &&
      typeof u?.count === 'number' &&
      (u.action === 'move' || u.action === 'remove' || u.action === 'block'),
  );
  return rows.length > 0 ? rows : null;
}
