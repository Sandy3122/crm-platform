// A code the ad-result screens do not know never reaches a person as a bare code: each lookup ends in a neutral sentence.
import { describe, expect, it } from 'vitest';
import { RESULT_REASONS, RESULT_STATES } from './results-rules';
import {
  fieldWords,
  isKnownWarning,
  metaChecklist,
  reasonWords,
  sendAgainWords,
  stateName,
  warningWords,
} from './results-words';

describe('codes the screen does not know', () => {
  it('get a neutral sentence that does not repeat the code', () => {
    expect(warningWords('brand_new_warning')).not.toContain('brand_new_warning');
    expect(reasonWords('brand_new_reason')).not.toContain('brand_new_reason');
    expect(sendAgainWords('brand_new_state', 'meta')).not.toContain('brand_new_state');
    expect(isKnownWarning('brand_new_warning')).toBe(false);
  });

  it('every reason and state the server names today has its own words', () => {
    const neutral = reasonWords('brand_new_reason');
    for (const r of RESULT_REASONS) expect(reasonWords(r)).not.toBe(neutral);
    for (const s of RESULT_STATES) expect(stateName(s)).not.toBe(stateName('brand_new' as never));
  });

  it('a platform that is switched off is told in words when Send again is refused', () => {
    expect(sendAgainWords('switched_off', 'meta')).toContain('switched off');
    expect(sendAgainWords('switched_off', 'meta')).toContain('Meta');
  });

  it('a field error has words or falls to the shared words', () => {
    expect(fieldWords('account_id', 'invalid')).toContain('digits');
    expect(fieldWords('something_else', 'invalid')).toBeNull();
  });
});

describe('what the server will send later (13a part 2)', () => {
  it('has words ready for its warnings and its token error', () => {
    expect(isKnownWarning('test_dataset_is_live')).toBe(true);
    expect(isKnownWarning('token_not_checked')).toBe(true);
    expect(isKnownWarning('whatsapp_no_test')).toBe(true);
    expect(fieldWords('event', 'whatsapp_not_possible')).toContain('Meta takes only');
    expect(fieldWords('token', 'refused_by_meta')).toContain('Nothing was saved');
  });

  it('keeps the four go-live points, and every link goes to a page of Meta', () => {
    const points = metaChecklist();
    expect(points).toHaveLength(4);
    for (const p of points)
      if (p.link)
        expect(p.link.href).toMatch(
          /^https:\/\/(www\.facebook\.com\/business\/help|developers\.facebook\.com\/)/,
        );
  });
});
