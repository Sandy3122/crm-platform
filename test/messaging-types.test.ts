import { describe, expect, it } from 'vitest';
import {
  MESSAGE_STATUSES,
  type MessageStatus,
  MessagingError,
  type MessagingErrorCode,
  mergeStatus,
  parkedIdentifier,
  WEBHOOK_BODY_CAP_BYTES,
} from '../src/platform/messaging/index.ts';

describe('mergeStatus', () => {
  it('never lowers a delivered or read message and is the same for a repeat', () => {
    for (const a of MESSAGE_STATUSES) {
      expect(mergeStatus(a, a)).toBe(a);
    }
    expect(mergeStatus('read', 'sent')).toBe('read');
    expect(mergeStatus('delivered', 'accepted')).toBe('delivered');
    expect(mergeStatus('accepted', 'read')).toBe('read'); // a skipped event is fine
  });
  it('failed ends an undelivered message, never a delivered one, and then stays', () => {
    expect(mergeStatus('accepted', 'failed')).toBe('failed');
    expect(mergeStatus('sent', 'failed')).toBe('failed');
    expect(mergeStatus('delivered', 'failed')).toBe('delivered');
    expect(mergeStatus('read', 'failed')).toBe('read');
    for (const s of MESSAGE_STATUSES) expect(mergeStatus('failed', s)).toBe('failed');
  });
  it('reaches read under any order of delivery events (a late or duplicate event cannot undo progress)', () => {
    const events: MessageStatus[] = ['sent', 'delivered', 'read', 'sent', 'delivered'];
    const orders: MessageStatus[][] = [
      events,
      [...events].reverse(),
      ['read', 'sent', 'sent', 'delivered', 'delivered'],
    ];
    for (const order of orders) {
      let s: MessageStatus = 'accepted';
      for (const e of order) s = mergeStatus(s, e);
      expect(s).toBe('read');
    }
  });
});

describe('MessagingError', () => {
  const codes: MessagingErrorCode[] = [
    'auth_failed',
    'rate_limited',
    'invalid_request',
    'template_unknown',
    'template_not_approved',
    'not_found',
    'unavailable',
    'outcome_unknown',
    'unsupported',
  ];
  it('has a fixed message built from the code, and only outcome_unknown says a patient may have it', () => {
    for (const c of codes) {
      const e = new MessagingError(c);
      expect(e.message).toBe(`messaging: ${c}`);
      expect(e.sent).toBe(c === 'outcome_unknown' ? 'unknown' : 'no');
    }
  });
  it('keeps the retry time of a rate limit', () => {
    const at = new Date('2026-01-05T09:01:00Z');
    expect(new MessagingError('rate_limited', { retryAt: at }).retryAt).toEqual(at);
  });
});

describe('parking rule', () => {
  it('the body cap is 256 KiB', () => {
    expect(WEBHOOK_BODY_CAP_BYTES).toBe(262144);
  });
  it('a parked identifier is a keyed hash: stable, not the value, different per key', () => {
    const key = 'synthetic-key-0123456789';
    const a = parkedIdentifier('971500000001', key);
    expect(a).toBe(parkedIdentifier('971500000001', key));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toContain('971500000001');
    expect(parkedIdentifier('971500000001', 'another-synthetic-key-9876')).not.toBe(a);
    expect(parkedIdentifier('971500000002', key)).not.toBe(a);
  });
  it('a number with or without a plus sign or spaces parks as the same identifier', () => {
    const key = 'synthetic-key-0123456789';
    expect(parkedIdentifier('+971 500000001', key)).toBe(parkedIdentifier('971500000001', key));
    expect(parkedIdentifier('wamid-synthetic-1', key)).not.toBe(parkedIdentifier('wamidsynthetic1', key));
  });
  it('refuses a short key', () => {
    expect(() => parkedIdentifier('x', 'short')).toThrow();
  });
});
