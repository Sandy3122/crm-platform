import { describe, expect, it } from 'vitest';
import {
  type CampaignRowView,
  chooseGroup,
  isBusy,
  isRebuilding,
  leftOut,
  readsAfterNo,
  visibleRows,
} from './campaigns-rules';

const row = (kind: CampaignRowView['kind'], leads: number): CampaignRowView => ({
  kind,
  optionId: null,
  label: null,
  retired: false,
  leads,
  qualified: 0,
  booked: 0,
  visited: 0,
  customers: 0,
});

describe('the campaign report rules', () => {
  it('falls back to the first grouping when the chosen one is gone', () => {
    const groups = [
      { field_id: 'a', label: 'Source' },
      { field_id: 'b', label: 'Campaign' },
    ];
    expect(chooseGroup(groups, 'b')).toBe('b');
    expect(chooseGroup(groups, 'gone')).toBe('a');
    expect(chooseGroup([], 'a')).toBeNull();
  });

  it('says in words only the left-out rows that hold leads', () => {
    expect(leftOut([row('option', 5), row('not_mapped', 2), row('no_value', 0), row('held', 1)])).toEqual([
      'not_mapped',
      'held',
    ]);
  });

  it('tells a busy answer and a rebuilding index from other failures', () => {
    expect(isBusy(429)).toBe(true);
    expect(isBusy(503)).toBe(true);
    expect(isBusy(500)).toBe(false);
    expect(isRebuilding(400, 'index_building')).toBe(true);
    expect(isRebuilding(400, 'validation_failed')).toBe(false);
  });

  it('draws a left-out row only when it holds leads, so rows and notes agree', () => {
    const rows = [row('option', 0), row('not_mapped', 0), row('no_value', 3), row('held', 0)];
    expect(visibleRows(rows).map((r) => r.kind)).toEqual(['option', 'no_value']);
    expect(leftOut(rows)).toEqual(['no_value']);
  });

  it('says "No {group}" only when the group name reads well after it', () => {
    expect(readsAfterNo('Campaign')).toBe(true);
    expect(readsAfterNo('First page')).toBe(true);
    expect(readsAfterNo('How did you hear about us?')).toBe(false);
    expect(readsAfterNo('Where did the customer see the offer first')).toBe(false);
  });
});
