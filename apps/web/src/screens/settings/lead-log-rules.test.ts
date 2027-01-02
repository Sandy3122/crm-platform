import { describe, expect, it } from 'vitest';
import { filterFromState, linkState, NO_FILTER, queryOf, rangeOf } from './lead-log-rules';

const ID = '0b6b1f0e-3c1a-4a0e-9d3e-5a6f3d0c9a11';

describe('the Lead log filter', () => {
  it('a range stays inside the 90 days the API allows', () => {
    const now = Date.parse('2026-12-31T10:00:00.000Z');
    const { from, to } = rangeOf(90, now);
    expect(Date.parse(to) - Date.parse(from)).toBeLessThanOrEqual(90 * 86_400_000);
    expect(to).toBe('2026-12-31T10:00:00.000Z');
  });

  it('a link opens the page on a known source kind, id and result, and ignores anything else', () => {
    expect(
      filterFromState(linkState({ sourceKind: 'incoming_webhook', sourceId: ID, result: 'failed' })),
    ).toEqual({ ...NO_FILTER, sourceKind: 'incoming_webhook', sourceId: ID, result: 'failed' });
    expect(filterFromState({ leadLog: { sourceKind: 'nope', sourceId: 'Jane Doe', result: 'x' } })).toEqual(
      NO_FILTER,
    );
    expect(filterFromState(null)).toEqual(NO_FILTER);
  });

  it('the query holds only the codes that were chosen', () => {
    const q = queryOf({ ...NO_FILTER, result: 'spam' }, 0);
    expect(q.result).toBe('spam');
    expect('source_kind' in q).toBe(false);
  });
});
