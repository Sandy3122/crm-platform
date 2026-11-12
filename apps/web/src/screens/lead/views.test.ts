import { describe, expect, it } from 'vitest';
import { fromView, NO_LEAD_FILTERS, sameFilters, toViewFilters } from './views';

describe('saved views of the Leads list', () => {
  it('saves only the chosen filters', () => {
    expect(toViewFilters(NO_LEAD_FILTERS)).toEqual({});
    expect(toViewFilters({ stageId: 's1', outcome: 'won', source: 'website' })).toEqual({
      stage_id: 's1',
      outcome: 'won',
      source_category: 'website',
    });
  });

  it('reads a view back the same, and ignores unknown keys and values', () => {
    const f = { stageId: 's1', outcome: 'lost', source: 'referral' } as const;
    expect(sameFilters(fromView({ filters: toViewFilters(f) }), f)).toBe(true);
    expect(fromView({ filters: { outcome: 'maybe', source_category: 'x', field_id: 'f', eq: '1' } })).toEqual(
      NO_LEAD_FILTERS,
    );
  });
});
