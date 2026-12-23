import { describe, expect, it } from 'vitest';
import {
  countByTab,
  fits,
  hasDeadline,
  inTab,
  isId,
  isOverdue,
  KINDS,
  needsConfirm,
  resolutionsFor,
  tabFromParam,
  tabOf,
} from './attention-rules';
import { itemSays, itemTitle, kindSays, kindTitle } from './attention-words';

describe('tabs', () => {
  it('puts every kind in exactly one named tab', () => {
    expect(KINDS).toHaveLength(11);
    expect(tabOf('missing')).toBe('missing');
    expect(tabOf('needs_attention')).toBe('decision');
    expect(tabOf('operation_conflict')).toBe('decision');
    expect(tabOf('operation_unknown')).toBe('decision');
    expect(tabOf('possible_rebooking')).toBe('rebooking');
    expect(tabOf('unknown_status')).toBe('unknown');
    for (const k of ['bad_time', 'no_pin', 'erased_patient', 'reopened', 'attendance_reverted'] as const) {
      expect(tabOf(k)).toBe('other');
    }
  });

  it('"all" holds every kind; a named tab holds only its own', () => {
    for (const k of KINDS) expect(inTab(k, 'all')).toBe(true);
    expect(inTab('missing', 'decision')).toBe(false);
    expect(inTab('operation_unknown', 'decision')).toBe(true);
  });

  it('counts each tab', () => {
    const items = [
      { kind: 'missing' as const },
      { kind: 'missing' as const },
      { kind: 'operation_conflict' as const },
      { kind: 'no_pin' as const },
    ];
    expect(countByTab(items)).toEqual({
      all: 4,
      missing: 2,
      decision: 1,
      rebooking: 0,
      unknown: 0,
      other: 1,
    });
    expect(countByTab([]).all).toBe(0);
  });
});

describe('which resolution fits which kind (the API refuses the others with 400)', () => {
  it('missing and needs_attention: confirmed_gone first, then dismissed', () => {
    expect(resolutionsFor('missing')).toEqual(['confirmed_gone', 'dismissed']);
    expect(resolutionsFor('needs_attention')).toEqual(['confirmed_gone', 'dismissed']);
  });

  it('possible_rebooking: linked, then dismissed', () => {
    expect(resolutionsFor('possible_rebooking')).toEqual(['linked', 'dismissed']);
  });

  it('every other kind, including the "needs a decision" operation kinds, may only be dismissed', () => {
    for (const k of KINDS) {
      if (['missing', 'needs_attention', 'possible_rebooking'].includes(k)) continue;
      expect(resolutionsFor(k), k).toEqual(['dismissed']);
    }
    expect(fits('operation_conflict', 'confirmed_gone')).toBe(false);
    expect(fits('operation_unknown', 'confirmed_gone')).toBe(false);
  });

  it('dismissed fits every kind; linked only a possible rebooking; confirmed_gone only missing and needs_attention', () => {
    for (const k of KINDS) expect(fits(k, 'dismissed'), k).toBe(true);
    expect(KINDS.filter((k) => fits(k, 'linked'))).toEqual(['possible_rebooking']);
    expect(KINDS.filter((k) => fits(k, 'confirmed_gone'))).toEqual(['missing', 'needs_attention']);
  });

  it('only confirmed_gone asks first', () => {
    expect(needsConfirm('confirmed_gone')).toBe(true);
    expect(needsConfirm('dismissed')).toBe(false);
    expect(needsConfirm('linked')).toBe(false);
  });
});

describe('the due time', () => {
  it('is said for a missing item that has one, and for nothing else', () => {
    expect(hasDeadline({ kind: 'missing', due_at: '2030-03-10T10:00:00.000Z' })).toBe(true);
    expect(hasDeadline({ kind: 'missing', due_at: null })).toBe(false);
    expect(hasDeadline({ kind: 'no_pin', due_at: '2030-03-10T10:00:00.000Z' })).toBe(false);
  });

  it('is overdue only when it is in the past', () => {
    const now = Date.parse('2030-03-10T12:00:00.000Z');
    expect(isOverdue('2030-03-10T11:00:00.000Z', now)).toBe(true);
    expect(isOverdue('2030-03-10T13:00:00.000Z', now)).toBe(false);
    expect(isOverdue(null, now)).toBe(false);
    expect(isOverdue('not a date', now)).toBe(false);
  });
});

describe('ids', () => {
  it('accepts a UUID only', () => {
    expect(isId('01900000-0000-7000-8000-e00000000001')).toBe(true);
    expect(isId('test.person@example.test')).toBe(false);
    expect(isId(null)).toBe(false);
  });
});

describe('the tab in the address', () => {
  it("takes only this screen's own tab ids; anything else is the all tab", () => {
    for (const id of ['all', 'missing', 'decision', 'rebooking', 'unknown', 'other']) {
      expect(tabFromParam(id)).toBe(id);
    }
    for (const bad of [null, '', 'Missing', 'missing ', '<b>x</b>', 'needs_attention', '../x']) {
      expect(tabFromParam(bad)).toBe('all');
    }
  });
});

describe('an item found after a restore', () => {
  it("says so for the values it knows; a missing or unknown value reads as the item's kind", () => {
    const kind = 'operation_conflict' as const;
    expect(itemTitle({ kind, after_restore: 'new' })).not.toBe(kindTitle(kind));
    expect(itemSays({ kind, after_restore: 'changed' })).not.toBe(itemSays({ kind, after_restore: 'new' }));
    const both = itemSays({ kind, after_restore: 'conflict_new' });
    expect(both).toContain(kindSays(kind));
    expect(both).toContain(itemSays({ kind, after_restore: 'new' }));
    for (const item of [{ kind }, { kind, after_restore: 'from_a_newer_server' }]) {
      expect(itemTitle(item)).toBe(kindTitle(kind));
      expect(itemSays(item)).toBe(kindSays(kind));
    }
  });
});
