import { describe, expect, it } from 'vitest';
import {
  type BillingOnline,
  invoiceOf,
  payableBundles,
  payStep,
  renewalOn,
  waiting,
} from './billing-online-rules';

const bundle = (id: string, payment_state: 'recorded_paid' | 'recorded_unpaid') => ({
  id,
  term_months: 3 as const,
  starts_on: '2026-12-01',
  ends_on: '2027-03-01',
  payment_state,
});
const online = (over: Partial<BillingOnline> = {}): BillingOnline => ({
  provider: { name: 'stripe', enabled: true },
  links: [],
  renewal: null,
  ...over,
});
const link = (state: 'requested' | 'open', url: string | null = null) => ({
  id: 'l1',
  bundle_id: 'b1',
  state,
  url,
  created_at: '2026-12-26T09:00:00Z',
});

describe('pay online', () => {
  it('only unpaid bundles can be paid', () => {
    expect(
      payableBundles(bundle('a', 'recorded_paid'), bundle('b', 'recorded_unpaid')).map((b) => b.id),
    ).toEqual(['b']);
    expect(payableBundles(null, null)).toEqual([]);
  });
  it('pay, then wait while the link is made, then open the provider page', () => {
    expect(payStep(online(), 'b1')).toEqual({ kind: 'pay' });
    expect(payStep(online({ links: [link('requested')] }), 'b1')).toEqual({ kind: 'wait' });
    expect(payStep(online({ links: [link('open', 'https://pay.example.invalid/x')] }), 'b1')).toEqual({
      kind: 'open',
      url: 'https://pay.example.invalid/x',
    });
    expect(waiting(online({ links: [link('requested')] }))).toBe(true);
    expect(waiting(online({ links: [link('open', 'https://pay.example.invalid/x')] }))).toBe(false);
  });
  it('renewal being turned off reads off', () => {
    const r = (state: 'active' | 'cancel_requested') =>
      online({
        renewal: {
          state,
          term_months: 3,
          amount_minor: 1,
          currency: 'AED',
          url: null,
          last_charged_at: null,
          cancelled_at: null,
        },
      });
    expect(renewalOn(r('active'))).toBe(true);
    expect(renewalOn(r('cancel_requested'))).toBe(false);
  });
});

describe('the amount beside Pay now', () => {
  it('is the issued invoice of the same period; a replaced one does not count', () => {
    const inv = (state: 'issued' | 'void', amount_minor: number) => ({
      number: 1,
      period_start: '2026-12-01',
      period_end: '2027-03-01',
      amount_minor,
      currency: 'AED',
      state,
      issued_at: '2026-11-28T09:00:00Z',
    });
    expect(invoiceOf(bundle('b', 'recorded_unpaid'), [inv('void', 1), inv('issued', 2)])?.amount_minor).toBe(
      2,
    );
    expect(invoiceOf(bundle('b', 'recorded_unpaid'), [inv('void', 1)])).toBeNull();
  });
});
