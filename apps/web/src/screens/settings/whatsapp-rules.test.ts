import { i18n } from '@lingui/core';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  actionsOf,
  attentionOf,
  BOUNDS,
  CHECKLIST_ORDER,
  categoryWhy,
  checkId,
  checkPhone,
  checkSecret,
  checkWindow,
  checkWindowMinutes,
  minutesToTime,
  overviewState,
  slots,
  timeToMinutes,
} from './whatsapp-rules';
import { blockedWords, checklistWords, errorCodeWords } from './whatsapp-words';

beforeAll(() => {
  i18n.load('en', {});
  i18n.activate('en');
});

const conn = (over: Record<string, unknown> = {}) => ({
  status: 'active' as const,
  checklist_complete: true,
  health: { unhealthy: false, needs_rotation: false, quality_rating: 'high' as const },
  ...over,
});

describe('overview state', () => {
  it('never says connected without a list from the server', () => {
    expect(overviewState(undefined)).toEqual({ kind: 'unknown' });
  });
  it('is none for an empty list or only removed numbers', () => {
    expect(overviewState([])).toEqual({ kind: 'none' });
    expect(overviewState([conn({ status: 'removed' })])).toEqual({ kind: 'none' });
  });
  it('is connected only when nothing is wrong', () => {
    expect(overviewState([conn()])).toEqual({ kind: 'connected', count: 1 });
  });
  it('needs attention when unhealthy, a token needs rotating or the checklist is open', () => {
    expect(
      overviewState([conn({ health: { unhealthy: true, needs_rotation: false, quality_rating: null } })])
        .kind,
    ).toBe('attention');
    expect(
      overviewState([conn({ health: { unhealthy: false, needs_rotation: true, quality_rating: null } })])
        .kind,
    ).toBe('attention');
    expect(overviewState([conn({ checklist_complete: false })]).kind).toBe('attention');
  });
  it('is paused when every number is paused', () => {
    expect(overviewState([conn({ status: 'disabled' })])).toEqual({ kind: 'paused', count: 1 });
  });
  it('orders what is most urgent first', () => {
    expect(
      attentionOf(
        conn({
          health: { unhealthy: true, needs_rotation: true, quality_rating: 'low' },
          checklist_complete: false,
        }),
      ),
    ).toBe('needs_rotation');
    expect(attentionOf(conn({ health: null }))).toBe('ok');
  });
});

describe('actions', () => {
  it('offers pause or resume, never both, and nothing for a removed one', () => {
    expect(actionsOf('active')).toMatchObject({ pause: true, resume: false });
    expect(actionsOf('disabled')).toMatchObject({ pause: false, resume: true });
    expect(actionsOf('removed')).toEqual({ pause: false, resume: false, rotate: false, remove: false });
  });
});

describe('templates', () => {
  const base = {
    awaiting_platform_category: false,
    platform_category: 'transactional',
    provider_category: 'UTILITY',
    effective_category: 'transactional',
  } as const;
  it('tells why the category is what it is', () => {
    expect(categoryWhy({ ...base, awaiting_platform_category: true })).toBe('waiting');
    expect(categoryWhy(base)).toBe('follows_provider');
    expect(
      categoryWhy({
        ...base,
        platform_category: 'marketing',
        provider_category: 'UTILITY',
        effective_category: 'marketing',
      }),
    ).toBe('platform_set');
    expect(categoryWhy({ ...base, provider_category: 'MARKETING', effective_category: 'marketing' })).toBe(
      'recategorized',
    );
  });
  it('has words for every blocked reason and every error code', () => {
    expect(blockedWords(null)).toBeNull();
    for (const r of ['awaiting_platform_category', 'not_approved', 'recategorized_to_marketing'] as const)
      expect(blockedWords(r)).toBeTruthy();
    for (const c of [
      'keys_refused',
      'channel_unavailable',
      'provider_failed',
      'invalid_input',
      'not_found',
      null,
    ] as const) {
      expect(errorCodeWords(c).length).toBeGreaterThan(10);
      expect(errorCodeWords(c)).not.toMatch(/_/); // never the code itself
    }
  });
  it('has words for every checklist item', () => {
    for (const i of CHECKLIST_ORDER) expect(checklistWords(i)).not.toBe(checklistWords('x'));
  });
});

describe('connect form checks', () => {
  it('checks ids, secrets and the number', () => {
    expect(checkId('')).toBe('required');
    expect(checkId('a b')).toBe('format');
    expect(checkId('abc_123-X')).toBeNull();
    expect(checkSecret('')).toBe('required');
    expect(checkSecret('x'.repeat(501))).toBe('tooLong');
    expect(checkPhone('  ')).toBe('required');
    expect(checkPhone('+971 50 000 0000')).toBeNull();
  });
});

describe('contact-time windows', () => {
  it('converts minutes and times', () => {
    expect(minutesToTime(540)).toBe('09:00');
    expect(timeToMinutes('17:30')).toBe(1050);
    expect(timeToMinutes('25:00')).toBeNull();
  });
  it('holds each window to its bounds and an hour at least', () => {
    expect(BOUNDS.morning).toEqual({ min: 360, max: 780 });
    expect(checkWindow('morning', '09:00', '12:00')).toBe('ok');
    expect(checkWindow('morning', '05:00', '12:00')).toBe('out_of_bounds');
    expect(checkWindow('morning', '12:00', '14:00')).toBe('out_of_bounds');
    expect(checkWindow('evening', '17:00', '17:30')).toBe('too_short');
    expect(checkWindow('evening', '18:00', '17:00')).toBe('out_of_bounds');
    expect(checkWindow('evening', '', '17:00')).toBe('invalid');
  });
});

describe('window slots', () => {
  it('offers half-hour choices inside the bounds, an hour apart at least, and keeps an odd saved value', () => {
    const starts = slots('morning', 'start', 540);
    expect(starts[0]).toBe(360);
    expect(starts.at(-1)).toBe(720);
    expect(slots('evening', 'end', 1200)).toEqual(
      [1020, 1050, 1080, 1110, 1140, 1170, 1200, 1230, 1260, 1290, 1320].filter((m) => m >= 1020 + 0),
    );
    expect(slots('morning', 'start', 555)).toContain(555);
    expect(checkWindowMinutes('morning', 540, 570)).toBe('too_short');
    expect(checkWindowMinutes('morning', 540, 540)).toBe('out_of_bounds');
  });
});
