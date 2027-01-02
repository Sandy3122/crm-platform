import { describe, expect, it } from 'vitest';
import { canConfirm, deleteView, MOVE_CAP, type UsageCount, usageOfProblem } from './delete-rules';

const u = (kind: string, count: number, action: UsageCount['action']): UsageCount => ({
  kind,
  count,
  action,
});

describe('delete dialog: usage to view (PADR-107)', () => {
  it('plain when nothing uses it, blocked only by block lines, move otherwise; warnings never block', () => {
    // nothing: a plain confirm that can go on
    const plain = deleteView({ usage: [], replacements: 0 });
    expect(plain.mode).toBe('plain');
    expect(canConfirm(plain, false)).toBe(true);

    // a block line wins over everything else, and the action is off
    const blocked = deleteView({
      usage: [u('leads', 4, 'move'), u('future_bookings', 2, 'block')],
      replacements: 3,
    });
    expect(blocked).toMatchObject({ mode: 'blocked', blocks: [u('future_bookings', 2, 'block')] });
    expect(canConfirm(blocked, true)).toBe(false);

    // records move: counts, roles said apart, removes listed; a replacement must be chosen first
    const move = deleteView({
      usage: [u('leads', 42, 'move'), u('initial_stage', 1, 'move'), u('location_access', 2, 'remove')],
      replacements: 2,
    });
    expect(move).toMatchObject({
      mode: 'move',
      moves: [u('leads', 42, 'move')],
      roles: [u('initial_stage', 1, 'move')],
      removes: [u('location_access', 2, 'remove')],
      noReplacement: false,
      tooMany: false,
    });
    expect(canConfirm(move, false)).toBe(false);
    expect(canConfirm(move, true)).toBe(true);

    // no other item to move to, or more than the cap: the action stays off
    expect(canConfirm(deleteView({ usage: [u('leads', 1, 'move')], replacements: 0 }), true)).toBe(false);
    expect(canConfirm(deleteView({ usage: [u('leads', MOVE_CAP + 1, 'move')], replacements: 1 }), true)).toBe(
      false,
    );

    // a kind whose plain delete only refuses some uses (a field: its stored values): the rest are warnings
    const field = deleteView({
      usage: [u('draft_automations', 1, 'move')],
      replacements: 0,
      refusesDelete: (x) => x.kind === 'stored_values',
    });
    expect(field).toEqual({ mode: 'plain', notes: [u('draft_automations', 1, 'move')] });

    // the last Location and built-in items are refused whatever the counts
    expect(deleteView({ usage: [], replacements: 0, refused: 'last_location' }).mode).toBe('refused');

    // the counts of a 409 `in_use` body, and nothing from a body without them
    expect(usageOfProblem({ code: 'in_use', usage: [u('notification_types', 1, 'block')] })).toEqual([
      u('notification_types', 1, 'block'),
    ]);
    expect(usageOfProblem({ code: 'in_use' })).toBeNull();
    expect(usageOfProblem({ usage: [{ kind: 'x', count: '1', action: 'move' }] })).toBeNull();
  });
});
