import { describe, expect, it } from 'vitest';
import {
  addDays,
  bundlePhase,
  invoiceIsVoid,
  lastDay,
  needsRenewal,
  paymentTone,
  RENEW_WITHIN_DAYS,
  todayUtc,
} from './billing-rules';

const bundle = { starts_on: '2030-01-01', ends_on: '2030-04-01' };

describe('bundle phase', () => {
  it('trusts the days left the server counted, not the browser date', () => {
    // the browser says it is far in the future; the server says 12 days are left, so it is running
    expect(bundlePhase({ ...bundle, days_left: 12 }, '2031-06-01')).toBe('running');
    expect(bundlePhase({ ...bundle, days_left: 0 }, '2030-01-15')).toBe('ended');
    // 100 days left on a bundle that ends 2030-04-01 puts the server's today before the start: not started yet
    expect(bundlePhase({ ...bundle, days_left: 100 }, '2030-02-01')).toBe('upcoming');
  });

  it('falls back to the browser date when no count came', () => {
    expect(bundlePhase(bundle, '2029-12-31')).toBe('upcoming');
    expect(bundlePhase(bundle, '2030-01-01')).toBe('running');
    expect(bundlePhase(bundle, '2030-03-31')).toBe('running');
    expect(bundlePhase(bundle, '2030-04-01')).toBe('ended');
  });

  it('counts today in UTC, the day the server counts from', () => {
    expect(todayUtc(Date.UTC(2030, 2, 31, 23, 59))).toBe('2030-03-31');
    expect(todayUtc(Date.UTC(2030, 3, 1, 0, 0))).toBe('2030-04-01');
  });

  it('reads the last covered day as the day before ends_on, across a month and a year', () => {
    expect(lastDay('2030-04-01')).toBe('2030-03-31');
    expect(lastDay('2031-01-01')).toBe('2030-12-31');
    expect(lastDay('not a date')).toBe('not a date');
    expect(addDays('2030-03-31', 1)).toBe('2030-04-01');
  });
});

describe('the renewal note', () => {
  it('starts at 30 days left and not before', () => {
    expect(RENEW_WITHIN_DAYS).toBe(30);
    expect(needsRenewal('running', 31, false)).toBe(false);
    expect(needsRenewal('running', 30, false)).toBe(true);
    expect(needsRenewal('running', 1, false)).toBe(true);
  });

  it('is shown for an ended bundle, never for one that has not started, and not when a renewal is recorded', () => {
    expect(needsRenewal('ended', 0, false)).toBe(true);
    expect(needsRenewal('upcoming', 10, false)).toBe(false);
    expect(needsRenewal('running', 5, true)).toBe(false);
    expect(needsRenewal('ended', 0, true)).toBe(false);
  });

  it('stays quiet when the server sent no days left for a running bundle', () => {
    expect(needsRenewal('running', undefined, false)).toBe(false);
  });
});

describe('payment and invoice states', () => {
  it('maps the payment state to a tone (the word is always shown too)', () => {
    expect(paymentTone('recorded_paid')).toBe('success');
    expect(paymentTone('recorded_unpaid')).toBe('warning');
  });

  it('knows a void invoice', () => {
    expect(invoiceIsVoid({ state: 'void' })).toBe(true);
    expect(invoiceIsVoid({ state: 'issued' })).toBe(false);
  });
});
