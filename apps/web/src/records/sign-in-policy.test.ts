// The pure rules behind Settings > Account > Sign-in policy: which stored list is which choice, and when a change is
// stricter (it holds sessions that get through today, so the screen asks first).
import { describe, expect, it } from 'vitest';
import { choiceOf, isTighter, methodsOf } from './sign-in-policy';

describe('sign-in policy choices', () => {
  it('names the four accepted lists, whatever their order, and nothing else', () => {
    expect(choiceOf(['email_otp'])).toBe('email_otp');
    expect(choiceOf(['passkey', 'totp'])).toBe('totp_or_passkey');
    expect(choiceOf(['totp', 'passkey'])).toBe('totp_or_passkey');
    expect(choiceOf(['totp', 'totp'])).toBeNull();
    expect(choiceOf(['email_otp', 'totp'])).toBeNull();
    expect(choiceOf([])).toBeNull();
    expect(methodsOf('totp_or_passkey')).toEqual(['totp', 'passkey']);
  });

  it('a change is stricter when a session that gets through today would be held', () => {
    expect(isTighter(['email_otp'], ['totp'])).toBe(true);
    expect(isTighter(['email_otp'], ['totp', 'passkey'])).toBe(true);
    expect(isTighter(['totp', 'passkey'], ['totp'])).toBe(true);
    expect(isTighter(['totp'], ['passkey'])).toBe(true);
    expect(isTighter(['totp'], ['totp', 'passkey'])).toBe(false);
    expect(isTighter(['totp'], ['totp'])).toBe(false);
    expect(isTighter(['totp', 'passkey'], ['email_otp'])).toBe(false);
  });
});
