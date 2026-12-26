import type { BusinessBilling, PanelBundle } from '@ops/api/money';
import { describe, expect, it } from 'vitest';
import {
  CONFIRM_GUARD_MS,
  confirmReady,
  dueBundles,
  minorToInput,
  nextStart,
  openLinkOf,
  parseAmount,
  renewalLive,
} from './money';

const b = (over: Partial<PanelBundle>): PanelBundle => ({
  id: 'b1',
  termMonths: 3,
  startsOn: '2027-01-01',
  endsOn: '2027-04-01',
  paymentState: 'recorded_unpaid',
  replacedBy: null,
  replaces: null,
  recordedAt: '2026-12-26T09:00:00Z',
  invoice: { number: 1, amountMinor: 1000, currency: 'AED', state: 'issued' },
  ...over,
});

describe('amounts: typed in major units, sent in minor units', () => {
  it('joins the digits as text, with the currency digits; refuses what is not a plain amount', () => {
    expect(parseAmount('1200', 'AED')).toBe(120000);
    expect(parseAmount('1,200.5', 'AED')).toBe(120050);
    expect(parseAmount('0.29', 'INR')).toBe(29);
    expect(parseAmount('500', 'JPY')).toBe(500);
    expect(parseAmount('1.5', 'JPY')).toBeNull();
    expect(parseAmount('1.234', 'AED')).toBeNull();
    expect(parseAmount('1.234', 'BHD')).toBe(1234);
    for (const bad of ['', '-5', 'abc', '1e3', '12.3.4']) expect(parseAmount(bad, 'AED')).toBeNull();
  });
  it('shows minor units back as an input value', () => {
    expect(minorToInput(120050, 'AED')).toBe('1200.50');
    expect(minorToInput(5, 'AED')).toBe('0.05');
    expect(minorToInput(500, 'JPY')).toBe('500');
  });
});

describe('what can be paid and what is running', () => {
  const billing = (over: Partial<BusinessBilling>): BusinessBilling => ({
    businessId: 'x',
    state: 'active',
    currency: 'AED',
    bundles: [],
    links: [],
    renewal: null,
    attention: [],
    provider: null,
    ...over,
  });
  it('a due bundle is unpaid, not replaced, above zero', () => {
    const list = [
      b({ id: 'a' }),
      b({ id: 'p', paymentState: 'recorded_paid' }),
      b({ id: 'v', paymentState: 'void' }),
      b({ id: 'z', invoice: { number: 2, amountMinor: 0, currency: 'AED', state: 'issued' } }),
    ];
    expect(dueBundles(list).map((x) => x.id)).toEqual(['a']);
    expect(nextStart(list)).toBe('2027-04-01');
    expect(nextStart([], new Date('2026-12-26T10:00:00Z'))).toBe('2026-12-26');
  });
  it('an open link is requested or open; a renewal being stopped is not live', () => {
    const link = (state: 'open' | 'paid') => ({
      id: state,
      bundleId: 'a',
      provider: 'stripe' as const,
      state,
      url: null,
      amountMinor: 1,
      currency: 'AED',
      failureCode: null,
      createdAt: '',
      paidAt: null,
    });
    expect(openLinkOf(billing({ links: [link('paid'), link('open')] }), 'a')?.id).toBe('open');
    expect(openLinkOf(billing({ links: [link('paid')] }), 'a')).toBeNull();
    const r = (state: 'active' | 'cancel_requested') =>
      billing({
        renewal: {
          id: 'r',
          provider: 'stripe',
          state,
          termMonths: 3,
          amountMinor: 1,
          currency: 'AED',
          url: null,
          failureCode: null,
          lastChargedAt: null,
          cancelledAt: null,
        },
      });
    expect(renewalLive(r('active'))).toBe(true);
    expect(renewalLive(r('cancel_requested'))).toBe(false);
  });
});

describe('the confirm press after a preview', () => {
  it('counts only once a preview is shown and has been on screen for the guard time', () => {
    expect(confirmReady(null, 10_000)).toBe(false);
    expect(confirmReady(10_000, 10_000 + CONFIRM_GUARD_MS - 1)).toBe(false);
    expect(confirmReady(10_000, 10_000 + CONFIRM_GUARD_MS)).toBe(true);
  });
});
