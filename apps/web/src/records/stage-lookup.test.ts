// The stage lookup (M1-18b): one hook serves the Leads list, the stage history and a Contact's Leads, so the
// pure part is tested once here. Plain node.
import { describe, expect, it } from 'vitest';
import { buildStageLookup } from './stage-lookup';

const STAGES = [
  { id: 's1', label: 'New', category: 'open' as const },
  { id: 's2', label: 'Booked', category: 'won' as const },
];

describe('buildStageLookup', () => {
  const lookup = buildStageLookup(STAGES);
  it('names a stage id and gives its category', () => {
    expect(lookup.nameOf('s1')).toBe('New');
    expect(lookup.categoryOf('s2')).toBe('won');
  });
  it('an unknown, null or undefined id has no name (the screen says "Unknown stage")', () => {
    expect(lookup.nameOf('nope')).toBeUndefined();
    expect(lookup.nameOf(null)).toBeUndefined();
    expect(lookup.categoryOf(undefined)).toBeUndefined();
  });
  it('keeps the list for the stage filter', () => {
    expect(lookup.stages).toHaveLength(2);
  });
  it('no stages (the call was refused): every name is unknown and the list is empty', () => {
    const none = buildStageLookup([]);
    expect(none.stages).toHaveLength(0);
    expect(none.nameOf('s1')).toBeUndefined();
  });
});
